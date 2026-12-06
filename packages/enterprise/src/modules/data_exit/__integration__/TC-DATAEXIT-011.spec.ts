import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { asValue, createContainer } from 'awilix'
import { MikroORM, PostgreSqlDriver } from '@mikro-orm/postgresql'
import { resolveIntegrationDatabaseUrl, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { DataExitPart, DataExitRun } from '@open-mercato/enterprise/modules/data_exit/data/entities'
import { resolveDataExitConfig, retentionExpiry } from '@open-mercato/enterprise/modules/data_exit/lib/config'
import { requestCancel, requestResume } from '@open-mercato/enterprise/modules/data_exit/lib/runStore'
import { createExpirePorts } from '@open-mercato/enterprise/modules/data_exit/lib/sweepService'
import { expireRuns } from '@open-mercato/enterprise/modules/data_exit/lib/sweeps'

test('TC-DATAEXIT-011: expiry respects a resumed run and queued cancellation restores plain retention', async () => {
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
      entities: [DataExitRun, DataExitPart],
    })
  }

  await withClient((client) => client.query(`create schema "${schema}"`))
  try {
    await withClient(async (client) => {
      await client.query(`create table "${schema}".data_exit_runs (like public.data_exit_runs including all)`)
      await client.query(`create table "${schema}".data_exit_parts (like public.data_exit_parts including all)`)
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
  } finally {
    try {
      await Promise.all(connections.map((connection) => connection.close(true)))
    } finally {
      await withClient((client) => client.query(`drop schema "${schema}" cascade`))
    }
  }
})
