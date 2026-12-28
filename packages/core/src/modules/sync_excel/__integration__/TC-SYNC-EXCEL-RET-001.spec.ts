import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test as base } from '@playwright/test'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import type { AttachmentService } from '@open-mercato/core/modules/attachments'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import type { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS } from '@open-mercato/shared/lib/retention/windows'
import {
  DEFAULT_SYNC_EXCEL_UPLOADS_RETENTION_DAYS,
  SYNC_EXCEL_MODULE_ID,
  SYNC_EXCEL_RETENTION_SCHEDULE_KEY,
  SYNC_EXCEL_UPLOADS_RETENTION_ENV_VAR,
} from '../lib/retention'
import { SYNC_EXCEL_UPLOAD_OWNER, SYNC_EXCEL_UPLOAD_PARTITION } from '../lib/upload-storage'
import type { SyncExcelUploadStatus } from '../data/entities'

export const integrationMeta = {
  dependsOnModules: ['attachments', 'customers', 'data_sync', 'integrations', 'sync_excel'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const appDir = path.join(repoRoot, 'apps', 'mercato')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : appDir

const HOUR_MS = 3_600_000
const UPLOAD_WINDOW_MS = DEFAULT_SYNC_EXCEL_UPLOADS_RETENTION_DAYS * DAY_MS

const test = base.extend<object, { appRuntime: typeof createRequestContainer }>({
  appRuntime: [
    async ({}, use) => {
      const { installNextSubpathResolveHook } = await importFromAppRuntime<
        typeof import('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook')
      >('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook')
      installNextSubpathResolveHook()
      const [{ bootstrapFromAppRoot }, { createRequestContainer: createRuntimeContainer }] =
        await Promise.all([
          importFromAppRuntime<typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')>(
            '@open-mercato/shared/lib/bootstrap/dynamicLoader',
          ),
          importFromAppRuntime<typeof import('@open-mercato/shared/lib/di/container')>(
            '@open-mercato/shared/lib/di/container',
          ),
        ])
      await bootstrapFromAppRoot(runtimeAppRoot)
      await use(createRuntimeContainer)
    },
    { scope: 'worker', timeout: 150_000 },
  ],
})

async function withEnvVars<T>(
  overrides: Record<string, string | undefined>,
  run: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return await run()
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

type TenantFixture = {
  tenantId: string
  organizationId: string
}

function getEm(container: Awaited<ReturnType<typeof createRequestContainer>>): EntityManager {
  return container.resolve<EntityManager>('em').fork()
}

function makeJob(payload: RetentionPrunePayload): QueuedJob<RetentionPrunePayload> {
  return {
    id: `tc-sync-excel-ret-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

function makeWorkerContext(container: Awaited<ReturnType<typeof createRequestContainer>>) {
  return {
    jobId: `tc-sync-excel-ret-${randomUUID()}`,
    attemptNumber: 1,
    queueName: RETENTION_PRUNE_QUEUE,
    hasRegistration: (name: string) =>
      typeof (container as { hasRegistration?: (key: string) => boolean }).hasRegistration === 'function'
        ? (container as { hasRegistration: (key: string) => boolean }).hasRegistration(name)
        : true,
    resolve: <T = unknown>(name: string) => container.resolve<T>(name),
  }
}

async function insertSyncRun(
  em: EntityManager,
  input: {
    tenantId: string
    organizationId: string
    status: 'pending' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled'
  },
): Promise<string> {
  const id = randomUUID()
  const now = new Date()
  await em.execute(
    `insert into sync_runs
      (id, integration_id, entity_type, direction, status, created_count, updated_count,
       skipped_count, failed_count, batches_completed, organization_id, tenant_id, created_at, updated_at)
     values (?, 'sync_excel', 'customers.person', 'import', ?, 0, 0, 0, 0, 0, ?, ?, ?, ?)`,
    [id, input.status, input.organizationId, input.tenantId, now, now],
  )
  return id
}

async function createUploadFixture(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  input: {
    tenantId: string
    organizationId: string
    status: SyncExcelUploadStatus
    createdAt: Date
    syncRunId?: string | null
    extraAssignment?: { type: string; id: string }
  },
): Promise<{ uploadId: string; attachmentId: string }> {
  const attachmentService = container.resolve<AttachmentService>('attachmentService')
  const uploadId = randomUUID()
  const fileName = `tc-sync-excel-ret-${input.status}-${uploadId.slice(0, 8)}.csv`
  const csvBuffer = Buffer.from('firstName,email\nAda,ada@example.invalid\n')
  const assignments = input.extraAssignment
    ? [
        { type: SYNC_EXCEL_UPLOAD_OWNER, id: uploadId },
        input.extraAssignment,
      ]
    : undefined

  const created = await attachmentService.createScoped({
    entityId: SYNC_EXCEL_UPLOAD_OWNER,
    recordId: uploadId,
    partitionCode: SYNC_EXCEL_UPLOAD_PARTITION,
    skipTextExtraction: true,
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    fileName,
    declaredMimeType: 'text/csv',
    buffer: csvBuffer,
    assignments,
  })

  await getEm(container).execute(
    `insert into sync_excel_uploads
      (id, attachment_id, filename, mime_type, file_size, entity_type, headers, sample_rows,
       total_rows, status, sync_run_id, organization_id, tenant_id, created_at, updated_at)
     values (?, ?, ?, 'text/csv', ?, 'customers.person', '["firstName","email"]'::jsonb,
       '[{"firstName":"Ada","email":"ada@example.invalid"}]'::jsonb, 1, ?, ?, ?, ?, ?, ?)`,
    [
      uploadId,
      created.id,
      fileName,
      csvBuffer.length,
      input.status,
      input.syncRunId ?? null,
      input.organizationId,
      input.tenantId,
      input.createdAt,
      input.createdAt,
    ],
  )

  return { uploadId, attachmentId: created.id }
}

async function cleanupFixtures(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  fixtures: TenantFixture[],
): Promise<void> {
  if (fixtures.length === 0) return
  const tenantIds = fixtures.map((f) => f.tenantId)
  const placeholders = tenantIds.map(() => '?').join(', ')
  const em = getEm(container)
  const attachmentService = container.resolve<AttachmentService>('attachmentService')

  const remainingAttachments = await em.execute<Array<{
    id: string
    tenant_id: string
    organization_id: string
    entity_id: string
    record_id: string
    partition_code: string
  }>>(
    `select id, tenant_id, organization_id, entity_id, record_id, partition_code
       from attachments
      where tenant_id in (${placeholders})`,
    tenantIds,
  )

  for (const row of remainingAttachments) {
    if (typeof attachmentService.releaseScoped === 'function') {
      await attachmentService
        .releaseScoped({
          attachmentId: row.id,
          tenantId: row.tenant_id,
          organizationId: row.organization_id,
          expectedOwner: { entityId: row.entity_id, recordId: row.record_id },
          expectedAssignment: { type: row.entity_id, id: row.record_id },
          expectedPartitionCode: row.partition_code,
        })
        .catch(() => undefined)
    }
  }

  await em.execute(`delete from sync_excel_uploads where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(`delete from attachments where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(`delete from attachment_quota_reservations where tenant_id in (${placeholders})`, tenantIds).catch(() => undefined)
  await em.execute(`delete from sync_runs where tenant_id in (${placeholders})`, tenantIds)
}

async function listUploadIds(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  tenantIds: string[],
): Promise<string[]> {
  const placeholders = tenantIds.map(() => '?').join(', ')
  const rows = await getEm(container).execute<Array<{ id: string }>>(
    `select id from sync_excel_uploads where tenant_id in (${placeholders}) order by id asc`,
    tenantIds,
  )
  return rows.map((row) => row.id)
}

async function listAttachmentIds(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  tenantIds: string[],
): Promise<string[]> {
  const placeholders = tenantIds.map(() => '?').join(', ')
  const rows = await getEm(container).execute<Array<{ id: string }>>(
    `select id from attachments where tenant_id in (${placeholders}) order by id asc`,
    tenantIds,
  )
  return rows.map((row) => row.id)
}

test.describe('TC-SYNC-EXCEL-RET-001: sync_excel operational data retention', () => {
  test('prunes old eligible uploads and attachments across two tenants, preserves young/active/shared rows, and is idempotent', async ({
    appRuntime,
  }) => {
    const container = await appRuntime()
    const workerModule = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
      '@open-mercato/core/modules/sync_excel/workers/retention-prune',
    )

    const tenantA: TenantFixture = { tenantId: randomUUID(), organizationId: randomUUID() }
    const tenantB: TenantFixture = { tenantId: randomUUID(), organizationId: randomUUID() }
    const fixtures = [tenantA, tenantB]
    const tenantIds = fixtures.map((f) => f.tenantId)

    try {
      const now = Date.now()
      const pastCutoff = new Date(now - UPLOAD_WINDOW_MS - 2 * HOUR_MS)
      const insideWindow = new Date(now - UPLOAD_WINDOW_MS + 4 * HOUR_MS)

      const em = getEm(container)
      const runACompleted = await insertSyncRun(em, { ...tenantA, status: 'completed' })
      const runARunning = await insertSyncRun(em, { ...tenantA, status: 'running' })
      const runBPaused = await insertSyncRun(em, { ...tenantB, status: 'paused' })

      const oldACompleted = await createUploadFixture(container, { ...tenantA, status: 'completed', createdAt: pastCutoff, syncRunId: runACompleted })
      const oldAUploaded = await createUploadFixture(container, { ...tenantA, status: 'uploaded', createdAt: pastCutoff })
      const oldAShared = await createUploadFixture(container, {
        ...tenantA,
        status: 'completed',
        createdAt: pastCutoff,
        extraAssignment: { type: 'customers:person', id: randomUUID() },
      })
      const youngACompleted = await createUploadFixture(container, { ...tenantA, status: 'completed', createdAt: insideWindow })
      const activeAImporting = await createUploadFixture(container, { ...tenantA, status: 'importing', createdAt: pastCutoff })
      const oldALinkedRunning = await createUploadFixture(container, { ...tenantA, status: 'failed', createdAt: pastCutoff, syncRunId: runARunning })

      const oldBFailed = await createUploadFixture(container, { ...tenantB, status: 'failed', createdAt: pastCutoff })
      const youngBPreviewed = await createUploadFixture(container, { ...tenantB, status: 'previewed', createdAt: insideWindow })
      const activeBImporting = await createUploadFixture(container, { ...tenantB, status: 'importing', createdAt: pastCutoff })
      const oldBLinkedPaused = await createUploadFixture(container, { ...tenantB, status: 'uploaded', createdAt: pastCutoff, syncRunId: runBPaused })

      await withEnvVars({ [SYNC_EXCEL_UPLOADS_RETENTION_ENV_VAR]: undefined }, async () => {
        await workerModule.default(
          makeJob({ module: SYNC_EXCEL_MODULE_ID }),
          makeWorkerContext(container),
        )
      })

      const remainingUploads = new Set(await listUploadIds(container, tenantIds))
      const remainingAttachments = new Set(await listAttachmentIds(container, tenantIds))

      for (const pruned of [oldACompleted, oldAUploaded, oldBFailed]) {
        expect(remainingUploads.has(pruned.uploadId)).toBe(false)
        expect(remainingAttachments.has(pruned.attachmentId)).toBe(false)
      }

      // Shared assignment boundary: staging row pruned, shared attachment preserved
      expect(remainingUploads.has(oldAShared.uploadId)).toBe(false)
      expect(remainingAttachments.has(oldAShared.attachmentId)).toBe(true)

      for (const kept of [
        youngACompleted,
        activeAImporting,
        oldALinkedRunning,
        youngBPreviewed,
        activeBImporting,
        oldBLinkedPaused,
      ]) {
        expect(remainingUploads.has(kept.uploadId)).toBe(true)
        expect(remainingAttachments.has(kept.attachmentId)).toBe(true)
      }

      // Second run is a strict no-op
      const rerun = await withEnvVars({ [SYNC_EXCEL_UPLOADS_RETENTION_ENV_VAR]: undefined }, () =>
        workerModule.handleSyncExcelRetentionPruneJob(
          makeJob({ module: SYNC_EXCEL_MODULE_ID }),
          makeWorkerContext(container),
          { logReport: false },
        ),
      )
      expect(rerun).toMatchObject({ affected: 0, disabled: false })
      expect(await listUploadIds(container, tenantIds)).toEqual([...remainingUploads].sort())
      expect(await listAttachmentIds(container, tenantIds)).toEqual([...remainingAttachments].sort())
    } finally {
      await cleanupFixtures(container, fixtures)
    }
  })

  test('turns sync_excel retention off when OM_SYNC_EXCEL_SYNC_EXCEL_UPLOADS_RETENTION_DAYS=0', async ({
    appRuntime,
  }) => {
    const container = await appRuntime()
    const workerModule = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
      '@open-mercato/core/modules/sync_excel/workers/retention-prune',
    )

    const tenantA: TenantFixture = { tenantId: randomUUID(), organizationId: randomUUID() }
    const fixtures = [tenantA]

    try {
      const pastCutoff = new Date(Date.now() - UPLOAD_WINDOW_MS - 3 * HOUR_MS)
      const oldUpload = await createUploadFixture(container, {
        ...tenantA,
        status: 'completed',
        createdAt: pastCutoff,
      })

      const result = await withEnvVars({ [SYNC_EXCEL_UPLOADS_RETENTION_ENV_VAR]: '0' }, () =>
        workerModule.handleSyncExcelRetentionPruneJob(
          makeJob({ module: SYNC_EXCEL_MODULE_ID }),
          makeWorkerContext(container),
          { logReport: false },
        ),
      )

      expect(result).toMatchObject({ disabled: true, windowDays: null, affected: 0 })
      expect(await listUploadIds(container, [tenantA.tenantId])).toEqual([oldUpload.uploadId])
      expect(await listAttachmentIds(container, [tenantA.tenantId])).toEqual([oldUpload.attachmentId])
    } finally {
      await cleanupFixtures(container, fixtures)
    }
  })

  test('registers system schedule without overwriting an operator-disabled toggle', async ({
    appRuntime,
  }) => {
    const container = await appRuntime()
    const retentionModule = await importFromAppRuntime<typeof import('../lib/retention')>(
      '@open-mercato/core/modules/sync_excel/lib/retention',
    )

    const stored = new Map<string, Record<string, unknown> & { isEnabled: boolean }>()
    const fakeSchedulerService = {
      register: async (registration: Record<string, unknown> & { id: string; isEnabled?: boolean }) => {
        const existing = stored.get(registration.id)
        const nextIsEnabled = registration.isEnabled !== undefined
          ? registration.isEnabled
          : (existing?.isEnabled ?? true)
        stored.set(registration.id, { ...registration, isEnabled: nextIsEnabled })
      },
    }
    const fakeContainer = {
      hasRegistration: (name: string) => name === 'schedulerService',
      resolve: <T = unknown>(name: string): T => {
        if (name === 'schedulerService') return fakeSchedulerService as unknown as T
        throw new Error(`[internal] unexpected resolve(${name})`)
      },
    }

    const scheduleId = stableScheduleUuid(SYNC_EXCEL_RETENTION_SCHEDULE_KEY)
    const first = await retentionModule.registerSyncExcelRetentionSchedule(fakeContainer)
    expect(first).toMatchObject({
      registered: true,
      scheduleId,
      key: SYNC_EXCEL_RETENTION_SCHEDULE_KEY,
      queue: RETENTION_PRUNE_QUEUE,
    })
    expect(stored.get(scheduleId)?.isEnabled).toBe(true)

    stored.get(scheduleId)!.isEnabled = false
    await retentionModule.registerSyncExcelRetentionSchedule(fakeContainer)
    expect(stored.get(scheduleId)?.isEnabled).toBe(false)
    expect(container).toBeDefined()
  })
})
