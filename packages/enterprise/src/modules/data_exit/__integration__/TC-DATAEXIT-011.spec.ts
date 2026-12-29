import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test } from '@playwright/test'
import { asValue, createContainer } from 'awilix'
import { MikroORM, PostgreSqlDriver } from '@mikro-orm/postgresql'
import { resolveIntegrationDatabaseUrl, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { DataExitPart, DataExitPartFile, DataExitRun, DataExitRunItem } from '@open-mercato/enterprise/modules/data_exit/data/entities'
import { resolveDataExitConfig, retentionExpiry } from '@open-mercato/enterprise/modules/data_exit/lib/config'
import { claimRun, deletePendingPartUpload, persistSeal, registerPartUpload, requestCancel, requestResume } from '@open-mercato/enterprise/modules/data_exit/lib/runStore'
import { createDataExitPrivacyHandler } from '@open-mercato/enterprise/modules/data_exit/lib/privacy'
import { createLocalWorkspace } from '@open-mercato/enterprise/modules/data_exit/lib/localWorkspace'
import { createExpirePorts, runExpireSweep } from '@open-mercato/enterprise/modules/data_exit/lib/sweepService'
import { expireRuns } from '@open-mercato/enterprise/modules/data_exit/lib/sweeps'

test('TC-DATAEXIT-011: expiry and upload recovery respect cancellation, retention, and resume', async () => {
  const schema = `data_exit_expiry_${randomUUID().replaceAll('-', '')}`
  const now = new Date()
  const runId = randomUUID()
  const partId = randomUUID()
  const storedParts = new Set(['test-part.zip'])
  const connections: Array<Awaited<ReturnType<typeof openConnection>>> = []

  function openConnection() {
    return MikroORM.init({
      driver: PostgreSqlDriver,
      clientUrl: resolveIntegrationDatabaseUrl(),
      schema,
      driverOptions: { options: `-c search_path=${schema},pg_catalog` },
      entities: [DataExitRun, DataExitPart, DataExitPartFile, DataExitRunItem],
    })
  }

  await withClient((client) => client.query(`create schema "${schema}"`))
  try {
    await withClient(async (client) => {
      await client.query(`create table "${schema}".data_exit_runs (like public.data_exit_runs including all)`)
      await client.query(`create table "${schema}".data_exit_parts (like public.data_exit_parts including all)`)
      await client.query(`create table "${schema}".data_exit_part_files (like public.data_exit_part_files including all)`)
      await client.query(`create table "${schema}".data_exit_run_items (like public.data_exit_run_items including all)`)
      await client.query(`create table "${schema}".encryption_maps (like public.encryption_maps including all)`)
    })
    const expiryConnection = await openConnection()
    connections.push(expiryConnection)
    const resumeConnection = await openConnection()
    connections.push(resumeConnection)
    const expiry = expiryConnection.em.fork()
    const resume = resumeConnection.em.fork()
    expiry.create(DataExitRun, {
      id: runId, tenantId: randomUUID(), status: 'failed', mode: 'plain', partSizeBytes: '65536',
      resumable: true, retentionExpiresAt: now,
    })
    expiry.create(DataExitPart, {
      id: partId, runId, seq: 1, storageKey: 'test-part.zip', sizeBytes: '64',
      sha256: '0'.repeat(64), sealedAt: now,
    })
    await expiry.flush()
    const ports = createExpirePorts(createContainer().register({ em: asValue(expiry) }))
    const removeStored: typeof ports.removeStored = async (_scope, key) => {
      const fenced = await resume.fork().findOneOrFail(DataExitRun, runId)
      expect(fenced).toMatchObject({ status: 'expired', resumable: false })
      expect(await requestResume(resume, fenced, now)).toEqual({ ok: false, code: 'not_resumable' })
      storedParts.delete(key)
    }

    const skip = await expireRuns({
      ...ports,
      async listExpired(cutoff) {
        const candidates = await ports.listExpired(cutoff)
        expect(candidates.map((candidate) => candidate.id)).toEqual([runId])
        const run = await resume.findOneOrFail(DataExitRun, runId)
        expect(await requestResume(resume, run, now)).toMatchObject({ ok: true, enqueue: true })
        return candidates
      },
      removeStored,
    }, now)
    expect(skip).toEqual({ expired: 0, partsDeleted: 0, failed: 0 })
    expect(storedParts.has('test-part.zip')).toBe(true)
    const queued = await resume.fork().findOneOrFail(DataExitRun, runId)
    expect(queued).toMatchObject({ status: 'queued', retentionExpiresAt: null })
    expect((await expiry.fork().findOneOrFail(DataExitPart, partId)).deletedAt).toBeNull()

    const cancelAt = new Date(now.getTime() + 1000)
    const expiresAt = retentionExpiry(queued, resolveDataExitConfig(), cancelAt)
    expect(await requestCancel(resume, queued, cancelAt)).toMatchObject({
      ok: true, run: { status: 'cancelled', retentionExpiresAt: expiresAt },
    })
    expect(await expireRuns({ ...ports, removeStored }, cancelAt)).toEqual({ expired: 0, partsDeleted: 0, failed: 0 })
    const storageError = new Error('[internal] Test storage temporarily unavailable')
    expect(await expireRuns({
      ...ports,
      removeStored: async () => { throw storageError },
      onError: (error, failedRunId) => {
        expect(error).toBe(storageError)
        expect(failedRunId).toBe(runId)
      },
    }, expiresAt)).toEqual({ expired: 0, partsDeleted: 0, failed: 1 })
    expect(storedParts.has('test-part.zip')).toBe(true)
    expect(await expireRuns({ ...ports, removeStored }, expiresAt)).toEqual({ expired: 1, partsDeleted: 1, failed: 0 })
    expect(await expireRuns({ ...ports, removeStored }, expiresAt)).toEqual({ expired: 0, partsDeleted: 0, failed: 0 })
    expect(storedParts.size).toBe(0)
    expect((await expiry.fork().findOneOrFail(DataExitPart, partId)).deletedAt).toEqual(expiresAt)
    const staleRunId = randomUUID()
    const oldLeaseId = randomUUID()
    const orphanKey = 'interrupted-upload.zip'
    const fencedKey = 'fenced-upload.zip'
    const staleHeartbeat = new Date(now.getTime() - 120_000)
    expiry.create(DataExitRun, {
      id: staleRunId, tenantId: randomUUID(), status: 'running', mode: 'plain', partSizeBytes: '65536',
      leaseId: oldLeaseId, lastHeartbeatAt: staleHeartbeat, cancelRequested: true,
    })
    expiry.create(DataExitPart, {
      id: randomUUID(), runId: staleRunId, seq: 1, storageKey: 'earlier-plain-part.zip',
      sizeBytes: '64', sha256: '0'.repeat(64), sealedAt: staleHeartbeat,
    })
    await expiry.flush()
    await registerPartUpload(expiry, staleRunId, orphanKey, oldLeaseId)
    await registerPartUpload(expiry, staleRunId, fencedKey, oldLeaseId)
    storedParts.add(orphanKey)
    const beginUpload = Promise.withResolvers<void>()
    const finishUpload = Promise.withResolvers<void>()
    const before = await expiry.fork().findOneOrFail(DataExitRun, staleRunId)
    const sealedPart = {
      seq: 2, filePath: '', fileName: 'part-0002.zip', sizeBytes: 64, sha256: '0'.repeat(64),
      oversize: false, entries: 0, attachmentIds: [],
    }
    const checkpoint = {
      partSeq: 2, items: [], parts: [], writtenAttachmentIds: [], pendingAttachmentIds: [],
      failedFiles: [], startedAt: now.toISOString(),
    }
    const upload = persistSeal(expiry, staleRunId, sealedPart, fencedKey, checkpoint, oldLeaseId, async () => {
      storedParts.add(fencedKey)
      beginUpload.resolve()
      await finishUpload.promise
    })
    const fenced = expect(upload).rejects.toMatchObject({ code: 'lease_lost' })
    try {
      await Promise.race([beginUpload.promise, upload])
      const config = resolveDataExitConfig()
      const cancelled = await claimRun(resume, staleRunId, { maxParallelRuns: 1, config, now })
      expect(cancelled).toMatchObject({
        kind: 'cancelled',
        run: { status: 'cancelled', resumable: true, leaseId: null, retentionExpiresAt: retentionExpiry(before, config, now) },
      })
      expect(await requestResume(resume, before, now)).toMatchObject({ ok: true, enqueue: true })
    } finally {
      finishUpload.resolve()
      await fenced
    }
    await expect(deletePendingPartUpload(resume, staleRunId, fencedKey, async () => {
      storedParts.delete(fencedKey)
    })).resolves.toBe(true)
    const successor = await resume.fork().findOneOrFail(DataExitRun, staleRunId)
    expect(successor).toMatchObject({ status: 'queued', retentionExpiresAt: null, leaseId: null })
    expect(await expiry.fork().count(DataExitPart, { runId: staleRunId })).toBe(1)

    const successorExpiry = retentionExpiry(successor, resolveDataExitConfig(), now)
    await requestCancel(resume, successor, now)
    storedParts.add('earlier-plain-part.zip')
    await expect(expireRuns({
      ...ports,
      removeStored: async (_scope, key) => { storedParts.delete(key) },
      async removePendingUploads(candidate) {
        const run = await expiry.fork().findOneOrFail(DataExitRun, { id: candidate.id, status: 'expired' })
        for (const key of run.checkpoint?.pendingPartUploads ?? []) {
          await deletePendingPartUpload(expiry, run.id, key, async () => { storedParts.delete(key) })
        }
      },
    }, successorExpiry)).resolves.toEqual({ expired: 1, partsDeleted: 1, failed: 0 })
    expect(storedParts.size).toBe(0)
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dx-expiry-'))
    try {
      const prefix = path.join(workspaceDir, `data-exit-${staleRunId}`)
      const abandoned = await fs.mkdtemp(`${prefix}-${oldLeaseId}-work-`)
      const oldLock = new DatabaseSync(path.join(abandoned, 'writer.sqlite'))
      oldLock.exec('BEGIN EXCLUSIVE')
      try {
        await fs.writeFile(path.join(abandoned, 'ready'), '')
        await fs.writeFile(path.join(abandoned, 'partial.zip'), 'unsealed')
      } finally {
        oldLock.close()
      }
      const live = await createLocalWorkspace(`${prefix}-${randomUUID()}`)
      try {
        const livePart = path.join(live.directory, 'live.zip')
        await fs.writeFile(livePart, 'successor')
        const terminal = await expiry.fork().findOneOrFail(DataExitRun, staleRunId)
        const container = createContainer().register({ em: asValue(expiry) })
        await expect(runExpireSweep(container, successorExpiry, { ...resolveDataExitConfig(), workspaceDir }))
          .resolves.toEqual({
            expired: 0,
            partsDeleted: 0,
            failed: 0,
            approvalsExpired: 0,
            incompleteScrubbed: 0,
            reportsPurged: 0,
          })
        await expect(fs.stat(abandoned)).rejects.toMatchObject({ code: 'ENOENT' })
        await expect(fs.readFile(livePart, 'utf8')).resolves.toBe('successor')
        const expired = await expiry.fork().findOneOrFail(DataExitRun, staleRunId)
        expect(expired).toMatchObject({ status: 'expired', checkpoint: terminal.checkpoint })
      } finally {
        await live.close()
      }
    } finally {
      await fs.rm(workspaceDir, { recursive: true, force: true })
    }
    const adoptedRunId = randomUUID()
    const adoptedLeaseId = randomUUID()
    const adoptedKey = 'adopted-upload.zip'
    const duplicateKey = 'failed-checkpoint.zip'
    expiry.create(DataExitRun, {
      id: adoptedRunId, tenantId: randomUUID(), status: 'running', mode: 'plain', partSizeBytes: '65536',
      leaseId: adoptedLeaseId, lastHeartbeatAt: now,
    })
    await expiry.flush()
    await registerPartUpload(expiry, adoptedRunId, adoptedKey, adoptedLeaseId)
    await persistSeal(expiry, adoptedRunId, sealedPart, adoptedKey, checkpoint, adoptedLeaseId, async () => {
      storedParts.add(adoptedKey)
    })
    const removeAdopted = async () => { storedParts.delete(adoptedKey) }
    await expect(deletePendingPartUpload(resume, adoptedRunId, adoptedKey, removeAdopted)).resolves.toBe(false)

    await registerPartUpload(expiry, adoptedRunId, duplicateKey, adoptedLeaseId)
    await expect(persistSeal(expiry, adoptedRunId, sealedPart, duplicateKey, checkpoint, adoptedLeaseId, async () => {
      storedParts.add(duplicateKey)
    })).rejects.toThrow()
    await expect(deletePendingPartUpload(resume, adoptedRunId, duplicateKey, async () => {
      storedParts.delete(duplicateKey)
    })).resolves.toBe(true)
    expect([...storedParts]).toEqual([adoptedKey])

    const subjectRunId = randomUUID()
    const subjectTenantId = randomUUID()
    const subjectId = randomUUID()
    const subjectLeaseId = randomUUID()
    const pendingSubjectKey = 'subject-upload.zip'
    expiry.create(DataExitRun, {
      id: subjectRunId, tenantId: subjectTenantId, status: 'running', kind: 'subject',
      mode: 'plain', partSizeBytes: '65536', leaseId: subjectLeaseId, lastHeartbeatAt: now,
      subjectKeys: [`subject:customers:person:${subjectId}`],
    })
    await expiry.flush()
    await registerPartUpload(expiry, subjectRunId, pendingSubjectKey, subjectLeaseId)

    const subjectUploadEntered = Promise.withResolvers<void>()
    const subjectUploadCanFinish = Promise.withResolvers<void>()
    const subjectUpload = persistSeal(expiry, subjectRunId, sealedPart, pendingSubjectKey, checkpoint, subjectLeaseId, async () => {
      storedParts.add(pendingSubjectKey)
      subjectUploadEntered.resolve()
      await subjectUploadCanFinish.promise
    })
    const rejectedSeal = expect(subjectUpload).rejects.toMatchObject({ code: 'lease_lost' })
    const privacy = createDataExitPrivacyHandler(resume, {
      partStorage: {
        remove: async (_scope, key) => { storedParts.delete(key) },
        removePending: async (_scope, key) => { storedParts.delete(key) },
      },
    })
    await Promise.race([subjectUploadEntered.promise, subjectUpload])
    const erasure = privacy.eraseSubject!(
      { scope: { tenantId: subjectTenantId }, subject: { kind: 'customers:person', id: subjectId }, lookup: {} },
      { dryRun: false, mode: 'hard_delete' },
    )
    try {
      await expect.poll(async () => (await expiry.fork().findOneOrFail(DataExitRun, subjectRunId)).status).toBe('expired')
      expect(storedParts.has(pendingSubjectKey)).toBe(true)
      await expect(requestResume(resume, await resume.fork().findOneOrFail(DataExitRun, subjectRunId), now))
        .resolves.toMatchObject({ ok: false, code: 'not_resumable' })
    } finally {
      subjectUploadCanFinish.resolve()
      await rejectedSeal
      await erasure
    }
    await expect(erasure).resolves.toMatchObject({ pending: null })
    expect(storedParts.has(pendingSubjectKey)).toBe(false)
    expect(await expiry.fork().count(DataExitPart, { runId: subjectRunId })).toBe(0)

  } finally {
    try {
      await Promise.all(connections.map((connection) => connection.close(true)))
    } finally {
      await withClient((client) => client.query(`drop schema "${schema}" cascade`))
    }
  }
})
