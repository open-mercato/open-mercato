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
  AttachmentPrivacyCleanup,
  AttachmentQuotaReservation,
} from '../../data/entities'
import { DefaultAttachmentService } from '../../lib/attachment-service'
import { StorageDriverFactory } from '../../lib/drivers/driverFactory'
import { LocalStorageDriver } from '../../lib/drivers/localDriver'
import type { AttachmentAssignment } from '../../lib/metadata'
import {
  AI_CHAT_ATTACHMENT_REFERENCES_DI_KEY,
  AI_CHAT_DRAFT_ENTITY_ID,
  AI_CHAT_DRAFTS_RETENTION_ENV_VAR,
  ATTACHMENTS_MODULE_ID,
  ATTACHMENTS_RETENTION_SCHEDULE_KEY,
  DEFAULT_AI_CHAT_DRAFTS_RETENTION_DAYS,
  resetAttachmentsRetentionWarningsForTests,
  type AiChatAttachmentReferencesLike,
} from '../../lib/retention'
import { STORAGE_ROOT_ENV_KEY, resolvePartitionRoot } from '../../lib/storage'
import {
  ATTACHMENTS_RETENTION_INDEXES,
  Migration20261215000000_attachments_retention_indexes,
} from '../../migrations/Migration20261215000000_attachments_retention_indexes'
import { setup as attachmentsSetup } from '../../setup'
import attachmentsRetentionHandle, {
  handleAttachmentsRetentionPruneJob,
} from '../retention-prune'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const HOUR_MS = 3_600_000
const DRAFTS_WINDOW_MS = DEFAULT_AI_CHAT_DRAFTS_RETENTION_DAYS * DAY_MS
const PARTITION_CODE = 'privateAttachments'

function collectMigrationSql(
  migrationClass: { prototype: { up: () => void; down: () => void } },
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
    id: `pg-attachments-ret-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath)
    return true
  } catch {
    return false
  }
}

describeWithPostgres('TC-ATTACHMENTS-RET-001 against disposable real PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<EntityManager<PostgreSqlDriver>> | undefined
  let tempStorageRoot = ''
  const localDriver = new LocalStorageDriver()

  const savedEnv = {
    draftsRetention: process.env[AI_CHAT_DRAFTS_RETENTION_ENV_VAR],
    storageRoot: process.env[STORAGE_ROOT_ENV_KEY],
  }

  function em(): EntityManager {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM not initialized')
    return orm.em
  }

  function fork(): EntityManager {
    return em().fork()
  }

  function createAttachmentService(): DefaultAttachmentService {
    const serviceEm = fork()
    const factory = new StorageDriverFactory(serviceEm)
    return new DefaultAttachmentService(serviceEm, factory)
  }

  function makeContext(options?: {
    aiChatAttachmentReferences?: AiChatAttachmentReferencesLike | null
    attachmentService?: DefaultAttachmentService
  }) {
    const hasAiRefs = Boolean(options?.aiChatAttachmentReferences)
    const service = options?.attachmentService ?? createAttachmentService()
    return {
      jobId: `pg-attachments-ret-${randomUUID()}`,
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      container: {
        hasRegistration: (name: string) => {
          if (name === AI_CHAT_ATTACHMENT_REFERENCES_DI_KEY) return hasAiRefs
          return name === 'em' || name === 'attachmentService'
        },
      },
      resolve: <T = unknown>(name: string) => {
        if (name === 'em') return em() as unknown as T
        if (name === 'attachmentService') return service as unknown as T
        if (name === AI_CHAT_ATTACHMENT_REFERENCES_DI_KEY && options?.aiChatAttachmentReferences) {
          return options.aiChatAttachmentReferences as unknown as T
        }
        throw new Error(`[internal] unexpected resolve(${name})`)
      },
    }
  }

  async function seedPrivatePartition(): Promise<void> {
    const f = fork()
    await f.execute(
      `insert into attachment_partitions
        (id, code, title, description, storage_driver, is_public, requires_ocr,
         extract_document_structure, index_document_sections, organization_id, tenant_id, created_at, updated_at)
       values (?, ?, 'Private Attachments', 'Disposable PG test partition', 'local', false, false, false, false, null, null, now(), now())`,
      [randomUUID(), PARTITION_CODE],
    )
  }

  async function seedAttachmentFixture(input: {
    tenantId: string
    organizationId: string
    entityId?: string
    recordId?: string
    fileName?: string
    content?: string
    createdAt: Date
    assignments?: AttachmentAssignment[]
    sharedStoragePath?: string
    withDocumentStructure?: boolean
  }): Promise<{
    id: string
    recordId: string
    storagePath: string
    absolutePath: string
  }> {
    const id = randomUUID()
    const entityId = input.entityId ?? AI_CHAT_DRAFT_ENTITY_ID
    const recordId = input.recordId ?? randomUUID()
    const fileName = input.fileName ?? `${id.slice(0, 8)}.txt`
    const buffer = Buffer.from(input.content ?? `fixture-body-${id}`, 'utf8')

    let storagePath: string
    if (input.sharedStoragePath) {
      storagePath = input.sharedStoragePath
    } else {
      const stored = await localDriver.store({
        partitionCode: PARTITION_CODE,
        orgId: input.organizationId,
        tenantId: input.tenantId,
        fileName,
        buffer,
      })
      storagePath = stored.storagePath
    }
    const absolutePath = path.join(resolvePartitionRoot(PARTITION_CODE), storagePath)

    const assignments = input.assignments ?? [{ type: entityId, id: recordId }]
    const f = fork()
    await f.execute(
      `insert into attachments
        (id, entity_id, record_id, organization_id, tenant_id, partition_code,
         file_name, mime_type, file_size, storage_driver, storage_path,
         storage_metadata, url, content, created_at)
       values (?, ?, ?, ?, ?, ?, ?, 'text/plain', ?, 'local', ?, ?::jsonb, ?, null, ?)`,
      [
        id,
        entityId,
        recordId,
        input.organizationId,
        input.tenantId,
        PARTITION_CODE,
        fileName,
        buffer.length,
        storagePath,
        JSON.stringify({ assignments, tags: [] }),
        `/api/attachments/file/${id}`,
        input.createdAt,
      ],
    )

    if (input.withDocumentStructure) {
      const extractionId = randomUUID()
      const sectionId = randomUUID()
      await f.execute(
        `insert into attachment_document_extractions
          (id, tenant_id, organization_id, attachment_id, partition_code, content_sha256,
           engine, engine_version, status, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, 'plain_text', 1, 'completed', ?, ?)`,
        [
          extractionId,
          input.tenantId,
          input.organizationId,
          id,
          PARTITION_CODE,
          'a'.repeat(64),
          input.createdAt,
          input.createdAt,
        ],
      )
      await f.execute(
        `insert into attachment_document_sections
          (id, tenant_id, organization_id, extraction_id, attachment_id, ordinal, depth,
           kind, heading_path, text, char_start, char_end, anchor_key, text_sha256,
           token_estimate, source, created_at)
         values (?, ?, ?, ?, ?, 0, 0, 'paragraph', '[]'::json, 'draft content', 0, 13, 'p-0', ?, 2, 'text', ?)`,
        [sectionId, input.tenantId, input.organizationId, extractionId, id, 'b'.repeat(64), input.createdAt],
      )
    }

    return { id, recordId, storagePath, absolutePath }
  }

  async function readAttachmentIds(): Promise<string[]> {
    const rows = await fork().execute<Array<{ id: string }>>(
      'select id from attachments order by id asc',
    )
    return rows.map((row) => String(row.id)).sort()
  }

  beforeAll(async () => {
    tempStorageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'om-attachments-ret-pg-'))
    process.env[STORAGE_ROOT_ENV_KEY] = tempStorageRoot

    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'attachments_ret_pg_test',
        POSTGRES_USER: 'attachments_ret_pg_test',
        POSTGRES_PASSWORD: 'attachments_ret_pg_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()

    const initializedOrm = await MikroORM.init({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'attachments_ret_pg_test',
      user: 'attachments_ret_pg_test',
      password: 'attachments_ret_pg_test',
      entities: [
        Attachment,
        AttachmentPartition,
        AttachmentPrivacyCleanup,
        AttachmentQuotaReservation,
        AttachmentDocumentExtraction,
        AttachmentDocumentSection,
      ],
      debug: false,
    })
    orm = initializedOrm as unknown as MikroORM<EntityManager<PostgreSqlDriver>>
    await initializedOrm.schema.create()
  }, 120_000)

  beforeEach(async () => {
    delete process.env[AI_CHAT_DRAFTS_RETENTION_ENV_VAR]
    resetAttachmentsRetentionWarningsForTests()
    const f = fork()
    await f.execute('delete from attachment_document_sections')
    await f.execute('delete from attachment_document_extractions')
    await f.execute('delete from attachment_privacy_cleanups')
    await f.execute('delete from attachments')
    await f.execute('delete from attachment_partitions')
    await fs.rm(path.join(tempStorageRoot, PARTITION_CODE), { recursive: true, force: true })
    await seedPrivatePartition()
  })

  afterAll(async () => {
    if (savedEnv.draftsRetention === undefined) {
      delete process.env[AI_CHAT_DRAFTS_RETENTION_ENV_VAR]
    } else {
      process.env[AI_CHAT_DRAFTS_RETENTION_ENV_VAR] = savedEnv.draftsRetention
    }
    if (savedEnv.storageRoot === undefined) {
      delete process.env[STORAGE_ROOT_ENV_KEY]
    } else {
      process.env[STORAGE_ROOT_ENV_KEY] = savedEnv.storageRoot
    }

    await orm?.close(true)
    await postgres?.stop()
    if (tempStorageRoot) {
      await fs.rm(tempStorageRoot, { recursive: true, force: true })
    }
  }, 30_000)

  it('executes the non-transactional concurrent partial index migration cleanly (down/up/up) with valid pg_index state', async () => {
    const downStatements = collectMigrationSql(
      Migration20261215000000_attachments_retention_indexes,
      'down',
    )
    const upStatements = collectMigrationSql(
      Migration20261215000000_attachments_retention_indexes,
      'up',
    )

    for (const statement of downStatements) {
      await fork().execute(statement)
    }
    for (const statement of upStatements) {
      await fork().execute(statement)
    }
    // Re-running up() simulates retry after an interrupted concurrent index build.
    for (const statement of upStatements) {
      await fork().execute(statement)
    }

    const indexName = ATTACHMENTS_RETENTION_INDEXES[0].name
    const pgIndexRows = await fork().execute<
      Array<{ indisvalid: boolean; indexdef: string }>
    >(
      `select i.indisvalid, pi.indexdef
       from pg_index i
       join pg_class c on c.oid = i.indexrelid
       join pg_indexes pi on pi.indexname = c.relname
       where c.relname = ?`,
      [indexName],
    )

    expect(pgIndexRows).toHaveLength(1)
    expect(pgIndexRows[0]?.indisvalid).toBe(true)
    expect(pgIndexRows[0]?.indexdef).toContain('created_at, id')
    expect(pgIndexRows[0]?.indexdef).toContain(`entity_id = 'ai-chat-draft'::text`)
  })

  it('releases stale unreferenced drafts across two tenants with local file & structure cleanup, preserves live/boundary/referenced/shared/non-draft rows, and is idempotent', async () => {
    const now = new Date('2026-12-15T12:00:00.000Z')
    const cutoff = new Date(now.getTime() - DRAFTS_WINDOW_MS)
    const pastWindow = new Date(cutoff.getTime() - HOUR_MS)
    const insideWindow = new Date(cutoff.getTime() + HOUR_MS)

    const tenantA = { tenantId: randomUUID(), organizationId: randomUUID() }
    const tenantB = { tenantId: randomUUID(), organizationId: randomUUID() }

    const referencedIds = new Set<string>()
    const seedTenant = async (scope: { tenantId: string; organizationId: string }) => {
      // 1. Stale unreferenced draft with document extraction & section -> MUST BE RELEASED + FILE DELETED
      const staleUnreferenced = await seedAttachmentFixture({
        ...scope,
        createdAt: pastWindow,
        withDocumentStructure: true,
      })

      // 2. Young/live draft inside window -> MUST STAY + FILE KEPT
      const youngDraft = await seedAttachmentFixture({
        ...scope,
        createdAt: insideWindow,
      })

      // 3. Exact age-boundary draft (created_at === cutoff) -> MUST STAY + FILE KEPT
      const exactBoundaryDraft = await seedAttachmentFixture({
        ...scope,
        createdAt: cutoff,
      })

      // 4. Stale draft referenced by an active AI message -> MUST STAY + FILE KEPT
      const activeMsgRefDraft = await seedAttachmentFixture({
        ...scope,
        createdAt: pastWindow,
      })
      referencedIds.add(activeMsgRefDraft.id)

      // 5. Stale draft referenced by a soft-deleted AI message / pending action -> MUST STAY + FILE KEPT
      const softDeletedOrActionRefDraft = await seedAttachmentFixture({
        ...scope,
        createdAt: pastWindow,
      })
      referencedIds.add(softDeletedOrActionRefDraft.id)

      // 6. Stale unreferenced draft assigned to another record through library -> releaseScoped 409 -> MUST STAY + FILE KEPT
      const sharedRecordId = randomUUID()
      const librarySharedDraft = await seedAttachmentFixture({
        ...scope,
        recordId: sharedRecordId,
        createdAt: pastWindow,
        assignments: [
          { type: AI_CHAT_DRAFT_ENTITY_ID, id: sharedRecordId },
          { type: 'customers:person', id: randomUUID() },
        ],
      })

      // 7. Stale unreferenced draft sharing physical storage_path with another non-draft row ->
      //    draft row deleted, non-draft row AND physical file MUST STAY!
      const sharedPhysicalDraft = await seedAttachmentFixture({
        ...scope,
        createdAt: pastWindow,
      })
      const sharedPhysicalPeer = await seedAttachmentFixture({
        ...scope,
        entityId: 'customers:person',
        createdAt: pastWindow,
        sharedStoragePath: sharedPhysicalDraft.storagePath,
      })

      // 8. Stale non-draft attachment -> MUST STAY + FILE KEPT
      const staleNonDraft = await seedAttachmentFixture({
        ...scope,
        entityId: 'sales:order',
        createdAt: new Date(cutoff.getTime() - 60 * DAY_MS),
      })

      return {
        staleUnreferenced,
        youngDraft,
        exactBoundaryDraft,
        activeMsgRefDraft,
        softDeletedOrActionRefDraft,
        librarySharedDraft,
        sharedPhysicalDraft,
        sharedPhysicalPeer,
        staleNonDraft,
      }
    }

    const fixA = await seedTenant(tenantA)
    const fixB = await seedTenant(tenantB)

    // Verify all seeded local files exist before pruning.
    for (const fix of [fixA, fixB]) {
      expect(await fileExists(fix.staleUnreferenced.absolutePath)).toBe(true)
      expect(await fileExists(fix.youngDraft.absolutePath)).toBe(true)
      expect(await fileExists(fix.exactBoundaryDraft.absolutePath)).toBe(true)
      expect(await fileExists(fix.activeMsgRefDraft.absolutePath)).toBe(true)
      expect(await fileExists(fix.softDeletedOrActionRefDraft.absolutePath)).toBe(true)
      expect(await fileExists(fix.librarySharedDraft.absolutePath)).toBe(true)
      expect(await fileExists(fix.sharedPhysicalDraft.absolutePath)).toBe(true)
      expect(await fileExists(fix.staleNonDraft.absolutePath)).toBe(true)
    }

    const aiRefs: AiChatAttachmentReferencesLike = {
      filterUnreferenced: jest.fn(async (ids) => ids.filter((id) => !referencedIds.has(id))),
    }

    const firstRun = await handleAttachmentsRetentionPruneJob(
      makeJob({ module: ATTACHMENTS_MODULE_ID }),
      makeContext({ aiChatAttachmentReferences: aiRefs }),
      { now, continuationQueue: null, logReport: false },
    )

    // 2 tenants x (staleUnreferenced + sharedPhysicalDraft) = 4 released rows.
    expect(firstRun?.totalAffected).toBe(4)
    expect(firstRun?.errors).toEqual([])
    expect(firstRun?.hasMore).toBe(false)
    expect(firstRun?.continuationQueued).toBe(false)

    const expectedKeptIds = [fixA, fixB]
      .flatMap((fix) => [
        fix.youngDraft.id,
        fix.exactBoundaryDraft.id,
        fix.activeMsgRefDraft.id,
        fix.softDeletedOrActionRefDraft.id,
        fix.librarySharedDraft.id,
        fix.sharedPhysicalPeer.id,
        fix.staleNonDraft.id,
      ])
      .sort()
    expect(await readAttachmentIds()).toEqual(expectedKeptIds)

    // Verify document structure rows were purged for released drafts.
    const extractionCount = await fork().execute<Array<{ count: string }>>(
      'select count(*)::text as count from attachment_document_extractions',
    )
    const sectionCount = await fork().execute<Array<{ count: string }>>(
      'select count(*)::text as count from attachment_document_sections',
    )
    expect(Number(extractionCount[0]?.count ?? -1)).toBe(0)
    expect(Number(sectionCount[0]?.count ?? -1)).toBe(0)

    // Verify actual local file cleanup vs preservation on disk!
    for (const fix of [fixA, fixB]) {
      expect(await fileExists(fix.staleUnreferenced.absolutePath)).toBe(false)
      expect(await fileExists(fix.youngDraft.absolutePath)).toBe(true)
      expect(await fileExists(fix.exactBoundaryDraft.absolutePath)).toBe(true)
      expect(await fileExists(fix.activeMsgRefDraft.absolutePath)).toBe(true)
      expect(await fileExists(fix.softDeletedOrActionRefDraft.absolutePath)).toBe(true)
      expect(await fileExists(fix.librarySharedDraft.absolutePath)).toBe(true)
      // Shared physical file MUST remain because sharedPhysicalPeer still references it!
      expect(await fileExists(fix.sharedPhysicalPeer.absolutePath)).toBe(true)
      expect(await fileExists(fix.staleNonDraft.absolutePath)).toBe(true)
    }

    // Second run must be completely idempotent (0 affected, preserved rows & files intact).
    const secondRun = await handleAttachmentsRetentionPruneJob(
      makeJob({ module: ATTACHMENTS_MODULE_ID }),
      makeContext({ aiChatAttachmentReferences: aiRefs }),
      { now, continuationQueue: null, logReport: false },
    )
    expect(secondRun?.totalAffected).toBe(0)
    expect(await readAttachmentIds()).toEqual(expectedKeptIds)
  })

  it('skips cleanly and logs once when aiChatAttachmentReferences is unavailable, preserving stale drafts and files', async () => {
    const now = new Date('2026-12-15T12:00:00.000Z')
    const pastWindow = new Date(now.getTime() - DRAFTS_WINDOW_MS - HOUR_MS)
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const staleDraft = await seedAttachmentFixture({ ...scope, createdAt: pastWindow })

    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
    const enqueue = jest.fn()

    const first = await handleAttachmentsRetentionPruneJob(
      makeJob({ module: ATTACHMENTS_MODULE_ID }),
      makeContext({ aiChatAttachmentReferences: null }),
      { now, logger, continuationQueue: { enqueue } },
    )
    const second = await handleAttachmentsRetentionPruneJob(
      makeJob({ module: ATTACHMENTS_MODULE_ID }),
      makeContext({ aiChatAttachmentReferences: null }),
      { now, logger, continuationQueue: { enqueue } },
    )

    expect(first?.totalAffected).toBe(0)
    expect(first?.totalScanned).toBe(0)
    expect(second?.totalAffected).toBe(0)
    expect(enqueue).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(await readAttachmentIds()).toEqual([staleDraft.id])
    expect(await fileExists(staleDraft.absolutePath)).toBe(true)
  })

  it('honors 0 opt-off, preserves admin-disabled schedule in setup.seedDefaults, and ignores unrelated module payloads', async () => {
    const now = new Date('2026-12-15T12:00:00.000Z')
    const pastWindow = new Date(now.getTime() - DRAFTS_WINDOW_MS - HOUR_MS)
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const staleDraft = await seedAttachmentFixture({ ...scope, createdAt: pastWindow })

    const aiRefs: AiChatAttachmentReferencesLike = {
      filterUnreferenced: jest.fn(async (ids) => [...ids]),
    }

    // 0 opt-off via env var
    process.env[AI_CHAT_DRAFTS_RETENTION_ENV_VAR] = '0'
    const disabledResult = await handleAttachmentsRetentionPruneJob(
      makeJob({ module: ATTACHMENTS_MODULE_ID }),
      makeContext({ aiChatAttachmentReferences: aiRefs }),
      { now, continuationQueue: null, logReport: false },
    )
    expect(disabledResult?.results[0]?.disabled).toBe(true)
    expect(disabledResult?.totalAffected).toBe(0)
    expect(aiRefs.filterUnreferenced).not.toHaveBeenCalled()
    expect(await readAttachmentIds()).toEqual([staleDraft.id])
    expect(await fileExists(staleDraft.absolutePath)).toBe(true)

    // Unrelated module payload is ignored by default worker handle
    delete process.env[AI_CHAT_DRAFTS_RETENTION_ENV_VAR]
    await attachmentsRetentionHandle(
      makeJob({ module: 'auth' }),
      makeContext({ aiChatAttachmentReferences: aiRefs }),
    )
    expect(await readAttachmentIds()).toEqual([staleDraft.id])

    // Admin-disabled schedule preserved across repeated setup.seedDefaults
    const schedules = new Map<string, Record<string, unknown> & { isEnabled: boolean }>()
    const scheduleContainer = {
      hasRegistration: (name: string) => name === 'schedulerService',
      resolve: (name: string) => {
        if (name === 'schedulerService') {
          return {
            register: async (reg: Record<string, unknown> & { id: string; isEnabled?: boolean }) => {
              const existing = schedules.get(reg.id)
              schedules.set(reg.id, {
                ...reg,
                isEnabled: reg.isEnabled !== undefined ? reg.isEnabled : (existing?.isEnabled ?? true),
              })
            },
          }
        }
        throw new Error(`unexpected ${name}`)
      },
    }
    const scheduleId = stableScheduleUuid(ATTACHMENTS_RETENTION_SCHEDULE_KEY)

    await attachmentsSetup.seedDefaults?.({
      em: fork(),
      container: scheduleContainer,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    } as never)
    expect(schedules.get(scheduleId)?.isEnabled).toBe(true)

    schedules.get(scheduleId)!.isEnabled = false
    await attachmentsSetup.seedDefaults?.({
      em: fork(),
      container: scheduleContainer,
      tenantId: randomUUID(),
      organizationId: randomUUID(),
    } as never)
    expect(schedules.get(scheduleId)?.isEnabled).toBe(false)
  })

  it('bounds scans with keyset pagination across referenced drafts and ties, queues one coalesced continuation, and drains remaining drafts on continuation', async () => {
    const now = new Date('2026-12-15T12:00:00.000Z')
    // Use identical created_at timestamp across multiple drafts to prove (created_at, id) tie-breaking!
    const tiedOldTimestamp = new Date(now.getTime() - DRAFTS_WINDOW_MS - 2 * HOUR_MS)
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }

    const ref1 = await seedAttachmentFixture({ ...scope, createdAt: tiedOldTimestamp })
    const ref2 = await seedAttachmentFixture({ ...scope, createdAt: tiedOldTimestamp })
    const ref3 = await seedAttachmentFixture({ ...scope, createdAt: tiedOldTimestamp })
    const unref1 = await seedAttachmentFixture({ ...scope, createdAt: tiedOldTimestamp })
    const unref2 = await seedAttachmentFixture({ ...scope, createdAt: tiedOldTimestamp })
    const unref3 = await seedAttachmentFixture({ ...scope, createdAt: tiedOldTimestamp })

    const referencedIds = new Set([ref1.id, ref2.id, ref3.id])
    const aiRefs: AiChatAttachmentReferencesLike = {
      filterUnreferenced: async (ids) => ids.filter((id) => !referencedIds.has(id)),
    }

    const queued: Array<{ payload: RetentionPrunePayload; options?: unknown }> = []
    const firstTick = await handleAttachmentsRetentionPruneJob(
      makeJob({ module: ATTACHMENTS_MODULE_ID }),
      makeContext({ aiChatAttachmentReferences: aiRefs }),
      {
        now,
        batchSize: 2,
        maxBatches: 2,
        continuationQueue: {
          enqueue: async (payload, enqueueOptions) => {
            queued.push({ payload, options: enqueueOptions })
          },
        },
        logReport: false,
      },
    )

    expect(firstTick?.totalBatches).toBe(2)
    expect(firstTick?.totalScanned).toBe(4)
    expect(firstTick?.hasMore).toBe(true)
    expect(firstTick?.continuationQueued).toBe(true)
    expect(queued).toEqual([
      {
        payload: { module: ATTACHMENTS_MODULE_ID },
        options: { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${ATTACHMENTS_MODULE_ID}` } },
      },
    ])

    // Continuation run drains the remaining unreferenced drafts while keeping all 3 referenced drafts.
    const continuationTick = await handleAttachmentsRetentionPruneJob(
      makeJob(queued[0]!.payload),
      makeContext({ aiChatAttachmentReferences: aiRefs }),
      {
        now,
        batchSize: 2,
        continuationQueue: { enqueue: async () => undefined },
        logReport: false,
      },
    )

    expect(continuationTick?.hasMore).toBe(false)
    expect(continuationTick?.continuationQueued).toBe(false)
    expect((firstTick?.totalAffected ?? 0) + (continuationTick?.totalAffected ?? 0)).toBe(3)
    expect(await readAttachmentIds()).toEqual([ref1.id, ref2.id, ref3.id].sort())

    for (const removed of [unref1, unref2, unref3]) {
      expect(await fileExists(removed.absolutePath)).toBe(false)
    }
    for (const kept of [ref1, ref2, ref3]) {
      expect(await fileExists(kept.absolutePath)).toBe(true)
    }
  })
})
