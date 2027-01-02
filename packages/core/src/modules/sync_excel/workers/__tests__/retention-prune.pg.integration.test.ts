/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MikroORM, PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import type { QueuedJob } from '@open-mercato/queue'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS } from '@open-mercato/shared/lib/retention/windows'
import {
  Attachment,
  AttachmentDocumentExtraction,
  AttachmentDocumentSection,
  AttachmentPartition,
} from '../../../attachments/data/entities'
import { DefaultAttachmentService } from '../../../attachments/lib/attachment-service'
import type { StorageDriver, StorageDriverFactory } from '../../../attachments/lib/drivers'
import { SyncExternalIdMapping } from '../../../integrations/data/entities'
import { createExternalIdMappingService } from '../../../data_sync/lib/id-mapping'
import { SyncCursor, SyncRun } from '../../../data_sync/data/entities'
import { withRunInput } from '../../../data_sync/lib/run-input'
import { createSyncRunService } from '../../../data_sync/lib/sync-run-service'
import { SyncExcelUpload, type SyncExcelUploadStatus } from '../../data/entities'
import {
  DEFAULT_SYNC_EXCEL_UPLOADS_RETENTION_DAYS,
  SYNC_EXCEL_MODULE_ID,
  SYNC_EXCEL_RETENTION_SCHEDULE_KEY,
  SYNC_EXCEL_UPLOADS_RETENTION_ENV_VAR,
} from '../../lib/retention'
import { createCursor, SYNC_EXCEL_UPLOAD_OWNER, SYNC_EXCEL_UPLOAD_PARTITION, uploadRowMappingType } from '../../lib/upload-storage'
import { Migration20260329181120_sync_excel } from '../../migrations/Migration20260329181120_sync_excel'
import {
  Migration20261214234500_sync_excel_retention_indexes,
  SYNC_EXCEL_RETENTION_INDEXES,
} from '../../migrations/Migration20261214234500_sync_excel_retention_indexes'
import { setup as syncExcelSetup } from '../../setup'
import syncExcelRetentionHandle, { handleSyncExcelRetentionPruneJob } from '../retention-prune'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const HOUR_MS = 3_600_000
const UPLOAD_WINDOW_MS = DEFAULT_SYNC_EXCEL_UPLOADS_RETENTION_DAYS * DAY_MS

function collectMigrationSql(
  migrationClass: { prototype: { up: () => void | Promise<void>; down?: () => void | Promise<void> } },
  direction: 'up' | 'down',
): string[] {
  const instance = Object.create(migrationClass.prototype) as {
    up: () => void
    down: () => void
  }
  const statements: string[] = []
  Object.defineProperty(instance, 'addSql', {
    value: (sql: string) => statements.push(sql),
  })
  instance[direction]()
  return statements
}

function makeJob(payload: unknown): QueuedJob<RetentionPrunePayload> {
  return {
    id: `pg-sync-excel-ret-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath)
    return true
  } catch {
    return false
  }
}

function createTempDiskDriver(rootDir: string): StorageDriver {
  const resolveFile = (partitionCode: string, storagePath: string) =>
    path.join(rootDir, partitionCode, storagePath)

  return {
    key: 'local',
    async store(payload) {
      const storagePath = payload.storagePath ?? `${payload.orgId ?? 'org'}/${payload.tenantId ?? 'tenant'}/${randomUUID()}_${payload.fileName}`
      const fullPath = resolveFile(payload.partitionCode, storagePath)
      await fs.mkdir(path.dirname(fullPath), { recursive: true })
      await fs.writeFile(fullPath, payload.buffer)
      return { storagePath }
    },
    async read(partitionCode, storagePath) {
      const buffer = await fs.readFile(resolveFile(partitionCode, storagePath))
      return { buffer, contentType: 'text/csv' }
    },
    async delete(partitionCode, storagePath) {
      await fs.rm(resolveFile(partitionCode, storagePath), { force: true })
    },
    async toLocalPath(partitionCode, storagePath) {
      return {
        filePath: resolveFile(partitionCode, storagePath),
        cleanup: async () => undefined,
      }
    },
  }
}

describeWithPostgres('TC-SYNC-EXCEL-RET-001 against disposable real PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>> | undefined
  let storageRoot = ''
  let diskDriver!: StorageDriver

  const savedEnv = {
    uploads: process.env[SYNC_EXCEL_UPLOADS_RETENTION_ENV_VAR],
    encryption: process.env.TENANT_DATA_ENCRYPTION,
  }

  function em(): EntityManager {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM not initialized')
    return orm.em
  }

  function fork(): EntityManager {
    return em().fork()
  }

  function makeAttachmentService(): DefaultAttachmentService {
    const driverFactory = {
      resolveForPartition: async () => diskDriver,
      resolveForAttachment: () => diskDriver,
    } as unknown as StorageDriverFactory
    return new DefaultAttachmentService(fork(), driverFactory)
  }

  function makeContext() {
    const attachmentService = makeAttachmentService()
    const syncRunService = createSyncRunService(fork())
    return {
      jobId: `pg-sync-excel-ret-${randomUUID()}`,
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      hasRegistration: (name: string) =>
        name === 'em' || name === 'attachmentService' || name === 'dataSyncRunService',
      resolve: <T = unknown>(name: string) => {
        if (name === 'em') return em() as unknown as T
        if (name === 'attachmentService') return attachmentService as unknown as T
        if (name === 'dataSyncRunService') return syncRunService as unknown as T
        throw new Error(`[internal] unexpected resolve(${name})`)
      },
    }
  }

  async function seedSyncRun(input: {
    tenantId: string
    organizationId: string
    status: SyncRun['status']
  }): Promise<string> {
    const id = randomUUID()
    const now = new Date()
    await fork().execute(
      `insert into sync_runs
        (id, integration_id, entity_type, direction, status, created_count, updated_count,
         skipped_count, failed_count, batches_completed, organization_id, tenant_id, created_at, updated_at)
       values (?, 'sync_excel', 'customers.person', 'import', ?, 0, 0, 0, 0, 0, ?, ?, ?, ?)`,
      [id, input.status, input.organizationId, input.tenantId, now, now],
    )
    return id
  }

  async function seedAttachmentOnDisk(input: {
    tenantId: string
    organizationId: string
    entityId: string
    recordId: string
    partitionCode?: string
    fileName?: string
    storagePath?: string
    assignments?: Array<{ type: string; id: string }>
    content?: string
  }): Promise<{ attachmentId: string; storagePath: string; diskPath: string }> {
    const attachmentId = randomUUID()
    const partitionCode = input.partitionCode ?? SYNC_EXCEL_UPLOAD_PARTITION
    const fileName = input.fileName ?? `import-${attachmentId.slice(0, 8)}.csv`
    const buffer = Buffer.from(input.content ?? 'firstName,email\nAda,ada@example.invalid\n')

    let storagePath = input.storagePath
    if (!storagePath) {
      const stored = await diskDriver.store({
        partitionCode,
        orgId: input.organizationId,
        tenantId: input.tenantId,
        fileName,
        buffer,
      })
      storagePath = stored.storagePath
    }
    const diskPath = path.join(storageRoot, partitionCode, storagePath)
    const assignments = input.assignments ?? [{ type: input.entityId, id: input.recordId }]
    const now = new Date()

    await fork().execute(
      `insert into attachments
        (id, entity_id, record_id, organization_id, tenant_id, partition_code, file_name,
         mime_type, file_size, storage_driver, storage_path, storage_metadata, url, created_at)
       values (?, ?, ?, ?, ?, ?, ?, 'text/csv', ?, 'local', ?, ?::jsonb, ?, ?)`,
      [
        attachmentId,
        input.entityId,
        input.recordId,
        input.organizationId,
        input.tenantId,
        partitionCode,
        fileName,
        buffer.length,
        storagePath,
        JSON.stringify({ assignments }),
        `/api/attachments/file/${attachmentId}`,
        now,
      ],
    )

    return { attachmentId, storagePath, diskPath }
  }

  async function seedUploadWithFile(input: {
    tenantId: string
    organizationId: string
    status: SyncExcelUploadStatus
    createdAt: Date
    syncRunId?: string | null
    attachmentOverride?: {
      entityId?: string
      recordId?: string
      partitionCode?: string
      storagePath?: string
      assignments?: Array<{ type: string; id: string }>
    }
  }): Promise<{ uploadId: string; attachmentId: string; storagePath: string; diskPath: string }> {
    const uploadId = randomUUID()
    const fileName = `leads-${input.status}-${uploadId.slice(0, 8)}.csv`
    const attachment = await seedAttachmentOnDisk({
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      entityId: input.attachmentOverride?.entityId ?? SYNC_EXCEL_UPLOAD_OWNER,
      recordId: input.attachmentOverride?.recordId ?? uploadId,
      partitionCode: input.attachmentOverride?.partitionCode ?? SYNC_EXCEL_UPLOAD_PARTITION,
      fileName,
      storagePath: input.attachmentOverride?.storagePath,
      assignments: input.attachmentOverride?.assignments,
    })

    await fork().execute(
      `insert into sync_excel_uploads
        (id, attachment_id, filename, mime_type, file_size, entity_type, headers, sample_rows,
         total_rows, status, sync_run_id, organization_id, tenant_id, created_at, updated_at)
       values (?, ?, ?, 'text/csv', 64, 'customers.person', '["firstName","email"]'::jsonb,
         '[{"firstName":"Ada","email":"ada@example.invalid"}]'::jsonb, 1, ?, ?, ?, ?, ?, ?)`,
      [
        uploadId,
        attachment.attachmentId,
        fileName,
        input.status,
        input.syncRunId ?? null,
        input.organizationId,
        input.tenantId,
        input.createdAt,
        input.createdAt,
      ],
    )

    return { uploadId, ...attachment }
  }

  async function readUploadIds(): Promise<string[]> {
    const rows = await fork().execute<Array<{ id: string }>>(
      'select id from sync_excel_uploads order by id asc',
    )
    return rows.map((row) => row.id)
  }

  async function readAttachmentIds(): Promise<string[]> {
    const rows = await fork().execute<Array<{ id: string }>>(
      'select id from attachments order by id asc',
    )
    return rows.map((row) => row.id)
  }

  beforeAll(async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'sync-excel-ret-pg-'))
    diskDriver = createTempDiskDriver(storageRoot)

    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'sync_excel_ret_pg_test',
        POSTGRES_USER: 'sync_excel_ret_pg_test',
        POSTGRES_PASSWORD: 'sync_excel_ret_pg_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()

    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'sync_excel_ret_pg_test',
      user: 'sync_excel_ret_pg_test',
      password: 'sync_excel_ret_pg_test',
      entities: [
        Attachment,
        AttachmentPartition,
        AttachmentDocumentExtraction,
        AttachmentDocumentSection,
        SyncRun,
        SyncExternalIdMapping,
        SyncCursor,
        SyncExcelUpload,
      ],
      debug: false,
    })

    // Create attachment & data_sync schemas via ORM, and apply sync_excel's own migrations
    // verbatim to verify both the table migration and the non-transactional CONCURRENTLY index migration.
    await orm.schema.create()
    const conn = orm.em.getConnection()
    await conn.execute('drop table if exists "sync_excel_uploads";')
    for (const sql of collectMigrationSql(Migration20260329181120_sync_excel, 'up')) {
      await conn.execute(sql)
    }
    for (const sql of collectMigrationSql(Migration20261214234500_sync_excel_retention_indexes, 'up')) {
      await conn.execute(sql)
    }
  }, 120_000)

  beforeEach(async () => {
    delete process.env[SYNC_EXCEL_UPLOADS_RETENTION_ENV_VAR]
    const f = fork()
    await f.execute('delete from sync_excel_uploads')
    await f.execute('delete from attachment_document_sections')
    await f.execute('delete from attachment_document_extractions')
    await f.execute('delete from attachments')
    await f.execute('delete from sync_runs')
  })

  afterAll(async () => {
    if (savedEnv.uploads === undefined) delete process.env[SYNC_EXCEL_UPLOADS_RETENTION_ENV_VAR]
    else process.env[SYNC_EXCEL_UPLOADS_RETENTION_ENV_VAR] = savedEnv.uploads
    if (savedEnv.encryption === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = savedEnv.encryption

    await orm?.close(true)
    await postgres?.stop()
    if (storageRoot) {
      await fs.rm(storageRoot, { recursive: true, force: true })
    }
  }, 30_000)

  it('prunes old eligible uploads and their private files across two tenants, preserves young, active imports/runs, and artifact boundaries, and is idempotent on rerun', async () => {
    const tenantA = { tenantId: randomUUID(), organizationId: randomUUID() }
    const tenantB = { tenantId: randomUUID(), organizationId: randomUUID() }
    const now = Date.now()
    const pastCutoff = new Date(now - UPLOAD_WINDOW_MS - 2 * HOUR_MS)
    const insideWindow = new Date(now - UPLOAD_WINDOW_MS + 4 * HOUR_MS)

    // Tenant A: terminal & abandoned old rows -> ELIGIBLE
    const runACompleted = await seedSyncRun({ ...tenantA, status: 'completed' })
    const runAFailed = await seedSyncRun({ ...tenantA, status: 'failed' })
    const runACancelled = await seedSyncRun({ ...tenantA, status: 'cancelled' })
    const oldAUploaded = await seedUploadWithFile({ ...tenantA, status: 'uploaded', createdAt: pastCutoff })
    const oldAPreviewed = await seedUploadWithFile({ ...tenantA, status: 'previewed', createdAt: pastCutoff })
    const oldACompleted = await seedUploadWithFile({ ...tenantA, status: 'completed', createdAt: pastCutoff, syncRunId: runACompleted })
    const oldAFailed = await seedUploadWithFile({ ...tenantA, status: 'failed', createdAt: pastCutoff, syncRunId: runAFailed })
    const oldACancelledLink = await seedUploadWithFile({ ...tenantA, status: 'importing', createdAt: pastCutoff, syncRunId: runACancelled })

    // Tenant A: active & young controls -> PRESERVED
    const youngACompleted = await seedUploadWithFile({ ...tenantA, status: 'completed', createdAt: insideWindow })
    const activeAImporting = await seedUploadWithFile({ ...tenantA, status: 'importing', createdAt: pastCutoff })
    const runARunning = await seedSyncRun({ ...tenantA, status: 'running' })
    const runAPaused = await seedSyncRun({ ...tenantA, status: 'paused' })
    const oldALinkedRunning = await seedUploadWithFile({ ...tenantA, status: 'importing', createdAt: pastCutoff, syncRunId: runARunning })
    const oldALinkedPaused = await seedUploadWithFile({ ...tenantA, status: 'uploaded', createdAt: pastCutoff, syncRunId: runAPaused })

    // Tenant A: source-file / artifact boundaries
    // 1) Attachment also assigned to a customer record (409 shared boundary) -> upload deleted, attachment & file KEPT
    const sharedUploadId = randomUUID()
    const sharedAssignmentAtt = await seedAttachmentOnDisk({
      ...tenantA,
      entityId: SYNC_EXCEL_UPLOAD_OWNER,
      recordId: sharedUploadId,
      assignments: [
        { type: SYNC_EXCEL_UPLOAD_OWNER, id: sharedUploadId },
        { type: 'customers:person', id: randomUUID() },
      ],
    })
    await fork().execute(
      `insert into sync_excel_uploads
        (id, attachment_id, filename, mime_type, file_size, entity_type, headers, sample_rows,
         total_rows, status, sync_run_id, organization_id, tenant_id, created_at, updated_at)
       values (?, ?, 'shared-assignment.csv', 'text/csv', 64, 'customers.person', '["firstName"]'::jsonb,
         '[{"firstName":"Grace"}]'::jsonb, 1, 'completed', null, ?, ?, ?, ?)`,
      [sharedUploadId, sharedAssignmentAtt.attachmentId, tenantA.organizationId, tenantA.tenantId, pastCutoff, pastCutoff],
    )

    // 2) Two Attachment rows sharing the same underlying storage_path -> upload & its attachment removed, sibling attachment & disk bytes KEPT
    const sharedBytesUpload = await seedUploadWithFile({ ...tenantA, status: 'completed', createdAt: pastCutoff })
    const siblingAttSharingBytes = await seedAttachmentOnDisk({
      ...tenantA,
      entityId: 'customers:person',
      recordId: randomUUID(),
      storagePath: sharedBytesUpload.storagePath,
    })

    // 3) Unrelated foreign attachment in another module -> completely untouched
    const foreignAtt = await seedAttachmentOnDisk({
      ...tenantA,
      entityId: 'customers:person',
      recordId: randomUUID(),
    })

    // Tenant B: installation-wide pruning + active & young controls
    const oldBCompleted = await seedUploadWithFile({ ...tenantB, status: 'completed', createdAt: pastCutoff })
    const oldBUploaded = await seedUploadWithFile({ ...tenantB, status: 'uploaded', createdAt: pastCutoff })
    const youngBCompleted = await seedUploadWithFile({ ...tenantB, status: 'completed', createdAt: insideWindow })
    const activeBImporting = await seedUploadWithFile({ ...tenantB, status: 'importing', createdAt: pastCutoff })
    const runBPending = await seedSyncRun({ ...tenantB, status: 'pending' })
    const oldBLinkedPending = await seedUploadWithFile({ ...tenantB, status: 'previewed', createdAt: pastCutoff, syncRunId: runBPending })
    const runBCancelled = await seedSyncRun({ ...tenantB, status: 'cancelled' })
    const oldBResuming = await seedUploadWithFile({ ...tenantB, status: 'importing', createdAt: pastCutoff, syncRunId: runBCancelled })
    await fork().nativeUpdate(SyncRun, { ...tenantB, id: runBPending }, {
      parameters: withRunInput(null, {
        mapping: { entityType: 'customers.person', fields: [], matchStrategy: 'email' },
        initialCursor: createCursor(oldBResuming.uploadId, 0),
      }),
    })

    const mappings = createExternalIdMappingService(fork())
    const prunedType = uploadRowMappingType(oldACompleted.uploadId)
    const retainedType = uploadRowMappingType(oldBResuming.uploadId)
    await mappings.storeExternalIdMapping('sync_excel', prunedType, randomUUID(), 'row-1', tenantA)
    await mappings.storeExternalIdMapping('sync_excel', prunedType, randomUUID(), 'row-1', tenantB)
    await mappings.storeExternalIdMapping('sync_excel', retainedType, randomUUID(), 'row-1', tenantB)
    await mappings.storeExternalIdMapping('sync_excel', 'customers.person', randomUUID(), 'row-1', tenantA)

    // Run 1 via worker entrypoint
    await syncExcelRetentionHandle(makeJob({ module: SYNC_EXCEL_MODULE_ID }), makeContext())

    expect(await mappings.lookupLocalId('sync_excel', prunedType, 'row-1', tenantA)).toBeNull()
    expect(await mappings.lookupLocalId('sync_excel', prunedType, 'row-1', tenantB)).toBeTruthy()
    expect(await mappings.lookupLocalId('sync_excel', retainedType, 'row-1', tenantB)).toBeTruthy()
    expect(await mappings.lookupLocalId('sync_excel', 'customers.person', 'row-1', tenantA)).toBeTruthy()
    const remainingUploads = new Set(await readUploadIds())
    const remainingAttachments = new Set(await readAttachmentIds())

    // Deleted eligible uploads across both tenants
    for (const removed of [
      oldAUploaded,
      oldAPreviewed,
      oldACompleted,
      oldAFailed,
      oldACancelledLink,
      oldBCompleted,
      oldBUploaded,
    ]) {
      expect(remainingUploads.has(removed.uploadId)).toBe(false)
      expect(remainingAttachments.has(removed.attachmentId)).toBe(false)
      expect(await pathExists(removed.diskPath)).toBe(false)
    }

    // Shared-assignment upload row removed, but shared attachment & file bytes preserved
    expect(remainingUploads.has(sharedUploadId)).toBe(false)
    expect(remainingAttachments.has(sharedAssignmentAtt.attachmentId)).toBe(true)
    expect(await pathExists(sharedAssignmentAtt.diskPath)).toBe(true)

    // Shared-bytes upload & its attachment removed, sibling attachment & disk bytes preserved
    expect(remainingUploads.has(sharedBytesUpload.uploadId)).toBe(false)
    expect(remainingAttachments.has(sharedBytesUpload.attachmentId)).toBe(false)
    expect(remainingAttachments.has(siblingAttSharingBytes.attachmentId)).toBe(true)
    expect(await pathExists(sharedBytesUpload.diskPath)).toBe(true)

    // Foreign attachment completely untouched
    expect(remainingAttachments.has(foreignAtt.attachmentId)).toBe(true)
    expect(await pathExists(foreignAtt.diskPath)).toBe(true)

    // Preserved young, active importing, and active linked sync run uploads across both tenants
    for (const preserved of [
      youngACompleted,
      activeAImporting,
      oldALinkedRunning,
      oldALinkedPaused,
      youngBCompleted,
      activeBImporting,
      oldBLinkedPending,
      oldBResuming,
    ]) {
      expect(remainingUploads.has(preserved.uploadId)).toBe(true)
      expect(remainingAttachments.has(preserved.attachmentId)).toBe(true)
      expect(await pathExists(preserved.diskPath)).toBe(true)
    }

    // Run 2: strict idempotency
    const secondRun = await handleSyncExcelRetentionPruneJob(
      makeJob({ module: SYNC_EXCEL_MODULE_ID }),
      makeContext(),
      { logReport: false },
    )
    expect(secondRun).toMatchObject({
      affected: 0,
      disabled: false,
      continuationQueued: false,
    })
    expect(await readUploadIds()).toEqual([...remainingUploads].sort())
    expect(await readAttachmentIds()).toEqual([...remainingAttachments].sort())
  })

  it('waits for retry admission and preserves the expired upload while its new run is still pending', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const syncRunId = await seedSyncRun({ ...scope, status: 'cancelled' })
    const createdAt = new Date(Date.now() - UPLOAD_WINDOW_MS - HOUR_MS)
    const upload = await seedUploadWithFile({ ...scope, syncRunId, createdAt, status: 'importing' })
    let finishAdmission!: () => void
    let startedAdmission!: () => void
    const admitted = new Promise<void>((resolve) => { startedAdmission = resolve })
    const pause = new Promise<void>((resolve) => { finishAdmission = resolve })
    const retry = createSyncRunService(fork()).createRun({
      integrationId: 'sync_excel',
      entityType: 'customers.person',
      direction: 'import',
      parameters: withRunInput(null, {
        mapping: { entityType: 'customers.person', fields: [], matchStrategy: 'email' },
        initialCursor: createCursor(upload.uploadId, 0),
      }),
    }, scope, async () => {
      startedAdmission()
      await pause
      return null
    })
    await Promise.race([admitted, retry])
    const pruning = handleSyncExcelRetentionPruneJob(makeJob({ module: SYNC_EXCEL_MODULE_ID }), makeContext())
    let waiting = false
    try {
      const deadline = Date.now() + 3000
      do {
        const locks = await fork().execute("select 1 from pg_locks where locktype = 'advisory' and not granted")
        waiting = locks.length > 0
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10))
      } while (!waiting && Date.now() < deadline)
    } finally {
      finishAdmission()
    }
    const [run, result] = await Promise.all([retry, pruning])
    expect(waiting).toBe(true)
    expect(run.status).toBe('pending')
    expect(result?.affected).toBe(0)
    expect(await readUploadIds()).toEqual([upload.uploadId])
    expect(await pathExists(upload.diskPath)).toBe(true)
  })

  it('respects OM_SYNC_EXCEL_SYNC_EXCEL_UPLOADS_RETENTION_DAYS=0 opt-off without deleting old rows or files', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const pastCutoff = new Date(Date.now() - UPLOAD_WINDOW_MS - 3 * HOUR_MS)
    const oldUpload = await seedUploadWithFile({ ...scope, status: 'completed', createdAt: pastCutoff })

    process.env[SYNC_EXCEL_UPLOADS_RETENTION_ENV_VAR] = '0'
    const result = await handleSyncExcelRetentionPruneJob(
      makeJob({ module: SYNC_EXCEL_MODULE_ID }),
      makeContext(),
      { logReport: false },
    )

    expect(result).toMatchObject({
      disabled: true,
      windowDays: null,
      affected: 0,
      batches: 0,
      continuationQueued: false,
    })
    expect(await readUploadIds()).toEqual([oldUpload.uploadId])
    expect(await readAttachmentIds()).toEqual([oldUpload.attachmentId])
    expect(await pathExists(oldUpload.diskPath)).toBe(true)
  })

  it('drains bounded batches with coalesced continuations until all eligible rows and files are pruned', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const baseMs = Date.now() - UPLOAD_WINDOW_MS - 10 * HOUR_MS
    const seeded = []
    for (let i = 0; i < 5; i += 1) {
      seeded.push(
        await seedUploadWithFile({
          ...scope,
          status: i % 2 === 0 ? 'completed' : 'uploaded',
          createdAt: new Date(baseMs + i * 1_000),
        }),
      )
    }

    const enqueued: Array<{ payload: RetentionPrunePayload; options: unknown }> = []
    const continuationQueue = {
      enqueue: async (payload: RetentionPrunePayload, options?: unknown) => {
        enqueued.push({ payload, options })
      },
    }

    const pass1 = await handleSyncExcelRetentionPruneJob(
      makeJob({ module: SYNC_EXCEL_MODULE_ID }),
      makeContext(),
      { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
    )
    expect(pass1).toMatchObject({
      affected: 2,
      maxBatchesReached: true,
      hasMore: true,
      continuationQueued: true,
    })
    expect(enqueued).toEqual([
      {
        payload: { module: SYNC_EXCEL_MODULE_ID },
        options: { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${SYNC_EXCEL_MODULE_ID}` } },
      },
    ])

    const pass2 = await handleSyncExcelRetentionPruneJob(
      makeJob({ module: SYNC_EXCEL_MODULE_ID }),
      makeContext(),
      { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
    )
    expect(pass2).toMatchObject({
      affected: 2,
      maxBatchesReached: true,
      hasMore: true,
      continuationQueued: true,
    })

    const pass3 = await handleSyncExcelRetentionPruneJob(
      makeJob({ module: SYNC_EXCEL_MODULE_ID }),
      makeContext(),
      { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
    )
    expect(pass3).toMatchObject({
      affected: 1,
      hasMore: false,
      continuationQueued: false,
    })

    expect(await readUploadIds()).toEqual([])
    expect(await readAttachmentIds()).toEqual([])
    for (const item of seeded) {
      expect(await pathExists(item.diskPath)).toBe(false)
    }
  })

  it('rebuilds the non-transactional concurrent partial retention index cleanly (down/up) and PostgreSQL uses it for retention scans', async () => {
    const conn = em().getConnection()
    for (const sql of collectMigrationSql(Migration20261214234500_sync_excel_retention_indexes, 'down')) {
      await conn.execute(sql)
    }
    const afterDown = await conn.execute<Array<{ indexname: string }>>(
      `select indexname from pg_indexes where tablename = 'sync_excel_uploads' and indexname = ?`,
      [SYNC_EXCEL_RETENTION_INDEXES[0].name],
    )
    expect(afterDown).toEqual([])

    for (const sql of collectMigrationSql(Migration20261214234500_sync_excel_retention_indexes, 'up')) {
      await conn.execute(sql)
    }
    const indexState = await conn.execute<Array<{ indexname: string; indisvalid: boolean; indexdef: string }>>(
      `select c.relname as indexname, i.indisvalid, pg_get_indexdef(i.indexrelid) as indexdef
         from pg_index i
         join pg_class c on c.oid = i.indexrelid
        where c.relname = ?`,
      [SYNC_EXCEL_RETENTION_INDEXES[0].name],
    )
    expect(indexState).toHaveLength(1)
    expect(indexState[0]?.indisvalid).toBe(true)
    expect(indexState[0]?.indexdef).toContain('created_at, id')
    expect(indexState[0]?.indexdef).toContain('WHERE')

    // Force planner to evaluate index usability against the exact keyset retention predicate
    await conn.execute('set enable_seqscan = off;')
    try {
      const planRows = await conn.execute<Array<{ 'QUERY PLAN': string }>>(
        `explain select id, attachment_id, organization_id, tenant_id, status, sync_run_id, created_at
           from sync_excel_uploads
          where status in ('uploaded', 'previewed', 'completed', 'failed')
            and created_at < now() - interval '30 days'
          order by created_at asc, id asc
          limit 500`,
      )
      const planText = planRows.map((r) => r['QUERY PLAN']).join('\n')
      expect(planText).toContain(SYNC_EXCEL_RETENTION_INDEXES[0].name)
    } finally {
      await conn.execute('set enable_seqscan = on;')
    }
  })

  it('registers system schedule via setup.seedDefaults while preserving an operator-disabled toggle', async () => {
    const stored = new Map<string, Record<string, unknown> & { isEnabled: boolean }>()
    const register = async (registration: Record<string, unknown> & { id: string; isEnabled?: boolean }) => {
      const existing = stored.get(registration.id)
      const nextIsEnabled = registration.isEnabled !== undefined
        ? registration.isEnabled
        : (existing?.isEnabled ?? true)
      stored.set(registration.id, { ...registration, isEnabled: nextIsEnabled })
    }
    const container = {
      hasRegistration: (name: string) => name === 'schedulerService',
      resolve: (name: string) => {
        if (name === 'integrationCredentialsService') return { save: async () => undefined }
        if (name === 'integrationStateService') return { upsert: async () => undefined }
        if (name === 'schedulerService') return { register }
        throw new Error(`unexpected resolve(${name})`)
      },
    }

    await syncExcelSetup.seedDefaults?.({ container, tenantId: randomUUID(), organizationId: randomUUID() } as never)
    const scheduleId = stableScheduleUuid(SYNC_EXCEL_RETENTION_SCHEDULE_KEY)
    expect(stored.get(scheduleId)?.isEnabled).toBe(true)
    expect('isEnabled' in (stored.get(scheduleId) ?? {})).toBe(true)

    stored.get(scheduleId)!.isEnabled = false
    await syncExcelSetup.seedDefaults?.({ container, tenantId: randomUUID(), organizationId: randomUUID() } as never)
    expect(stored.get(scheduleId)?.isEnabled).toBe(false)
  })
})
