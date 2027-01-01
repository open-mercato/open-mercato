import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { MikroORM } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { AttachmentPartition } from '@open-mercato/core/modules/attachments/data/entities'
import { DataExitPart, DataExitPartFile, DataExitRun, DataExitRunItem } from '../data/entities'
import { erasureReportExpiry, resolveDataExitConfig, retentionExpiry } from '../lib/config'
import { createDbRunPorts } from '../lib/runService'
import {
  createErasureRunRecord,
  createRunRecord,
  finalizeErasureRun,
  finalizeRun,
  requestResume,
  retryErasureRun,
  type CreateErasureRunInput,
} from '../lib/runStore'
import { processDataExitRun } from '../lib/runWorker'
import { createDataExitSubjectErasureService } from '../lib/subjectErasureService'
import * as registry from '../lib/subjectRegistry'
import { createDataExitSubjectService } from '../lib/subjectService'
import { runExpireSweep } from '../lib/sweepService'
import { readZip } from './helpers/zip-reader'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('Data Exit run recovery', () => {
  let postgres: StartedTestContainer | undefined
  let orm: Awaited<ReturnType<typeof MikroORM.init>>
  const config = resolveDataExitConfig({})

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'postgres',
      user: 'postgres',
      password,
      entities: [DataExitRun, DataExitRunItem, DataExitPart, DataExitPartFile, AttachmentPartition],
    })
    await orm.schema.create()
    config.workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'om-run-recovery-'))
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
    if (path.basename(config.workspaceDir).startsWith('om-run-recovery-')) {
      await fs.rm(config.workspaceDir, { recursive: true, force: true })
    }
  })

  function erasure(): CreateErasureRunInput {
    const subject = { kind: 'customers:person', id: randomUUID() }
    return {
      tenantId: randomUUID(), organizationId: randomUUID(), mode: 'anonymize', erasurePolicy: 'strict',
      subjectRequest: { subjects: [subject] }, subjectKeys: [subject.id], planHash: randomUUID(),
      reasonCode: null, ticketRef: null, requestedByUserId: null, requiresApproval: false, approvalExpiresAt: null,
    }
  }

  it('rejects overlap across modes and scopes but permits disjoint and self retries', async () => {
    const em = orm.em.fork()
    const input = erasure()
    const first = await createErasureRunRecord(em, input)
    await finalizeRun(em, first.id, { status: 'failed' })
    const second = await createErasureRunRecord(em.fork(), { ...input, organizationId: null, mode: 'hard_delete' })
    await expect(retryErasureRun(em, first.id)).rejects.toMatchObject({ code: 'already_in_progress' })
    await finalizeRun(em, second.id, { status: 'failed' })
    const disjoint = await createErasureRunRecord(em.fork(), { ...input, subjectKeys: [randomUUID()] })
    expect(disjoint.status).toBe('queued')
    await finalizeRun(em, first.id, { status: 'incomplete' })
    await expect(retryErasureRun(em, first.id)).resolves.toMatchObject({ status: 'queued' })
  })

  it('admits only one of a concurrent retry and creation for intersecting subjects', async () => {
    const em = orm.em.fork()
    const input = erasure()
    const first = await createErasureRunRecord(em, input)
    await finalizeRun(em, first.id, { status: 'failed' })
    const results = await Promise.allSettled([
      retryErasureRun(em, first.id),
      createErasureRunRecord(em.fork(), { ...input, subjectKeys: [randomUUID(), ...input.subjectKeys] }),
    ])
    expect(results.filter((result) => result.status === 'rejected')).toMatchObject([{ reason: { code: 'already_in_progress' } }])
    expect(await em.count(DataExitRun, { tenantId: input.tenantId, status: 'queued' })).toBe(1)
  })

  it('keeps recovered and legacy erasure certificates available until the report deadline', async () => {
    const em = orm.em.fork()
    const container = createContainer().register({ em: asValue(em) })
    const service = createDataExitSubjectErasureService({ em, container })
    const now = new Date()
    const archiveExpiry = retentionExpiry({ mode: 'plain' }, config, now)
    const reportExpiry = erasureReportExpiry(config, now)
    const input = erasure()
    const run = await createErasureRunRecord(em, input)
    await finalizeRun(em, run.id, { status: 'failed', retentionExpiresAt: archiveExpiry })
    await em.nativeUpdate(DataExitRun, { id: run.id }, { retentionExpiresAt: archiveExpiry })
    expect((await retryErasureRun(em, run.id)).retentionExpiresAt).toBeNull()
    await finalizeErasureRun(em, run.id, {
      status: 'completed', items: [], scrubbedSubjectRequest: null, reportExpiresAt: reportExpiry,
      checkpoint: {
        version: 1, via: 'api', lockedSubjects: [], escalatedSubjects: [], touchedRefs: [],
        deletedRefs: [], anonymizedRefs: [], filesToDelete: [], receiptWatermark: 0,
        cleanupWatermark: 0, domainEffectsCommitted: true,
      },
      report: {
        schemaVersion: 1, runId: run.id, tenantId: run.tenantId, organizationId: input.organizationId,
        mode: 'anonymize', policy: 'strict', via: 'api', reasonCode: null, ticketRef: null,
        requestedByUserId: null, approvedByUserId: null, startedAt: null, finishedAt: now.toISOString(),
        subjects: [], identifierKinds: [], escalatedSubjects: [], classes: [], notCovered: [], knownLimits: [],
        backupRestoreNotice: '', totals: { deleted: 0, anonymized: 1, retained: 0, filesDeleted: 0 },
        certificateSha256: 'certificate',
      },
    })
    await em.nativeUpdate(DataExitRun, { id: run.id }, { retentionExpiresAt: archiveExpiry })
    await runExpireSweep(container, archiveExpiry, config)
    const recovered = await em.fork().findOneOrFail(DataExitRun, run.id)
    expect(service.getCertificate(recovered, archiveExpiry)).toMatchObject({ ok: true, sha256: 'certificate' })
    await runExpireSweep(container, reportExpiry, config)
    expect(service.getCertificate(await em.fork().findOneOrFail(DataExitRun, run.id), reportExpiry))
      .toMatchObject({ ok: false, status: 410 })
  })

  it('rebuilds incomplete subject ZIPs after a transient handler failure without retaining old parts', async () => {
    const em = orm.em.fork()
    const subject = { kind: 'customers:person', id: randomUUID() }
    const run = await createRunRecord(em, {
      tenantId: randomUUID(), organizationId: randomUUID(), kind: 'subject', mode: 'plain',
      subjectRequest: { subjects: [subject] }, includeFiles: false, partSizeBytes: 67108864,
      moduleIds: null, scheduledFor: null, requestedByUserId: null,
    })
    const exportSubject = jest.fn()
      .mockRejectedValueOnce(new Error('transient failure'))
      .mockResolvedValue({ sections: [{ key: 'person', records: [subject] }] })
    const driver = {
      prepareStoragePath: () => path.join(config.workspaceDir, randomUUID()),
      async store({ buffer, storagePath }: { buffer: Buffer; storagePath: string }) {
        await fs.writeFile(storagePath, buffer)
        return { storagePath }
      },
      deleteStrict: (_partition: string, storagePath: string) => fs.unlink(storagePath),
    }
    const container = createContainer().register({
      em: asValue(em),
      customersPrivacyHandler: asValue({ exportSubject }),
      storageDriverFactory: asValue({ resolveForPartition: async () => driver }),
    })
    const moduleRegistry = registry.buildSubjectPrivacyRegistry([{
      id: 'customers',
      privacy: { dataClasses: [{
        id: 'customers.people', subjectKinds: [subject.kind], tables: ['customer_entities'],
        handler: 'customersPrivacyHandler', eraseMode: 'delete', identifierKinds: ['person_id'],
      }] },
    }])
    const registrySpy = jest.spyOn(registry, 'buildSubjectPrivacyRegistry').mockReturnValue(moduleRegistry)
    try {
      const ports = createDbRunPorts(container, config)
      await expect(processDataExitRun(run.id, { ports, config })).resolves.toMatchObject({ outcome: 'incomplete' })
      const failed = await em.fork().findOneOrFail(DataExitRun, run.id)
      expect(failed.resumable).toBe(true)
      const service = createDataExitSubjectService({ em, container })
      const scope = { tenantId: run.tenantId, organizationId: run.organizationId ?? null }
      const actor = {
        ...scope, isSuperAdmin: false, userId: null, allowedOrganizationIds: [run.organizationId!],
        features: ['data_exit.subject_export'],
      }
      const link = { ...scope, runId: run.id }
      await expect(service.getRunStates!(actor, [link])).resolves.toEqual([
        { ...link, action: 'export', status: 'incomplete', retryable: true },
      ])
      await expect(service.getRunStates!({ ...actor, features: [] }, [link])).resolves.toEqual([])
      await expect(service.getRunStates!(actor, [{ ...link, organizationId: randomUUID() }]))
        .rejects.toMatchObject({ code: 'scope_forbidden' })
      await expect(service.getRunStates!(actor, [{ ...link, tenantId: randomUUID() }]))
        .rejects.toMatchObject({ code: 'scope_forbidden' })
      const oldPart = await em.fork().findOneOrFail(DataExitPart, { runId: run.id })
      await expect(requestResume(em, failed, undefined, { allowIncompleteSubject: true })).resolves.toMatchObject({ ok: true })
      await expect(processDataExitRun(run.id, { ports, config })).resolves.toMatchObject({ outcome: 'completed' })
      expect(exportSubject).toHaveBeenCalledTimes(2)
      await expect(fs.stat(oldPart.storageKey)).rejects.toMatchObject({ code: 'ENOENT' })
      const parts = await em.fork().find(DataExitPart, { runId: run.id })
      expect(parts).toHaveLength(1)
      const entries = readZip(parts[0].storageKey)
      expect(entries.filter((entry) => entry.name === 'subject.json')).toHaveLength(1)
      expect(JSON.parse(entries.find((entry) => entry.name === 'subject.json')!.data.toString())).toMatchObject({ status: 'complete' })
      expect(JSON.parse(entries.find((entry) => entry.name === 'modules/customers/person.jsonl')!.data.toString())).toEqual(subject)
    } finally {
      registrySpy.mockRestore()
    }
  })
})
