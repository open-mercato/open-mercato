import type { EntityManager } from '@mikro-orm/postgresql'
import { IsolationLevel } from '@mikro-orm/core'
import { createRoutedQueueProducer, type Queue } from '@open-mercato/queue'
import type { AttachmentService } from '@open-mercato/core/modules/attachments'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  createRetentionBudget,
  DEFAULT_RETENTION_BATCH_SIZE,
  DEFAULT_RETENTION_BUDGET_MS,
  extractAffectedRowCount,
  pruneInBatches,
  RETENTION_PRUNE_QUEUE,
  retentionPruneCoalesceKey,
  type PruneInBatchesResult,
  type RetentionBudget,
  type RetentionContinuationQueue,
  type RetentionMutationResult,
  type RetentionPruneLogger,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import {
  registerModuleRetentionSchedules,
  type RegisterRetentionScheduleResult,
  type RetentionScheduleContainer,
  type RetentionScheduleTransactionOptions,
} from '@open-mercato/shared/lib/retention/schedule'
import privacy from '../privacy'
import {
  readRetentionDays,
  type ReadRetentionWindowOptions,
} from '@open-mercato/shared/lib/retention/windows'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { pruneScopedIdMappings } from '@open-mercato/core/modules/data_sync/lib/id-mapping'
import { readRunInput } from '@open-mercato/core/modules/data_sync/lib/run-input'
import { lockAndFindRunningOverlap, type SyncRunService } from '@open-mercato/core/modules/data_sync/lib/sync-run-service'
import { createCursor, SYNC_EXCEL_UPLOAD_OWNER, SYNC_EXCEL_UPLOAD_PARTITION, uploadRowMappingType } from './upload-storage'

export const SYNC_EXCEL_MODULE_ID = 'sync_excel'
export const SYNC_EXCEL_UPLOADS_TABLE = 'sync_excel_uploads'
export const SYNC_EXCEL_RETENTION_QUEUE = RETENTION_PRUNE_QUEUE
export const SYNC_EXCEL_RETENTION_WORKER_ID = 'sync_excel:retention-prune'
export const SYNC_EXCEL_RETENTION_SCHEDULE_KEY = 'sync_excel:retention-prune'

export const SYNC_EXCEL_UPLOADS_RETENTION_ENV_VAR = 'OM_SYNC_EXCEL_SYNC_EXCEL_UPLOADS_RETENTION_DAYS'
export const DEFAULT_SYNC_EXCEL_UPLOADS_RETENTION_DAYS = 30

export const PRUNABLE_SYNC_EXCEL_UPLOAD_STATUSES = [
  'uploaded',
  'previewed',
  'completed',
  'failed',
] as const

export const ACTIVE_SYNC_EXCEL_UPLOAD_STATUSES = ['importing'] as const

export const ACTIVE_SYNC_RUN_STATUSES = ['pending', 'running', 'paused'] as const

const ACTIVE_SYNC_RUN_STATUS_SET = new Set<string>(ACTIVE_SYNC_RUN_STATUSES)

const logger = createLogger(SYNC_EXCEL_MODULE_ID).child({ component: 'retention' })

export type SyncExcelAttachmentReleaser = Pick<AttachmentService, 'releaseScoped'>

export interface SyncExcelRunStatusReader {
  findRunningOverlap?: SyncRunService['findRunningOverlap']
  getRun: (
    runId: string,
    scope: { organizationId: string; tenantId: string },
    options?: { disableIdentityMap: boolean },
  ) => Promise<{ status: string } | null>
}

export interface SyncExcelUploadRetentionCandidate {
  id: string
  attachmentId: string
  organizationId: string
  tenantId: string
  status: string
  syncRunId: string | null
  createdAtCursor: string
}

interface RawSyncExcelUploadCandidateRow {
  id: string
  attachment_id: string
  organization_id: string
  tenant_id: string
  status: string
  sync_run_id: string | null
  created_at?: Date | string
  created_at_cursor?: string
}

export function readSyncExcelUploadsRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    SYNC_EXCEL_UPLOADS_RETENTION_ENV_VAR,
    DEFAULT_SYNC_EXCEL_UPLOADS_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

type SyncExcelRetentionContinuationProducer = Pick<Queue<RetentionPrunePayload>, 'name' | 'enqueue'>

let continuationQueue: SyncExcelRetentionContinuationProducer | null = null

export function getSyncExcelRetentionContinuationQueue(): SyncExcelRetentionContinuationProducer {
  continuationQueue ??= createRoutedQueueProducer<RetentionPrunePayload>(
    RETENTION_PRUNE_QUEUE,
    {
      concurrency: 1,
      coalesceBy: retentionPruneCoalesceKey,
    },
  )
  return continuationQueue
}

export function resetSyncExcelRetentionContinuationQueueForTests(): void {
  continuationQueue = null
}

function encodeUploadCursor(createdAtCursor: string, id: string): string {
  return `${createdAtCursor}|${id}`
}

function decodeUploadCursor(cursor: string): { createdAtCursor: string; id: string } | null {
  const sep = cursor.lastIndexOf('|')
  if (sep <= 0 || sep === cursor.length - 1) return null
  const createdAtCursor = cursor.slice(0, sep)
  const id = cursor.slice(sep + 1)
  if (!createdAtCursor || !id) return null
  return { createdAtCursor, id }
}

function formatCreatedAtCursor(row: RawSyncExcelUploadCandidateRow): string {
  if (typeof row.created_at_cursor === 'string' && row.created_at_cursor.length > 0) {
    return row.created_at_cursor
  }
  if (row.created_at instanceof Date) {
    return row.created_at.toISOString()
  }
  return String(row.created_at ?? '')
}

/**
 * Selects one keyset-paginated batch of expired `sync_excel_uploads` rows
 * whose `created_at` is strictly older than `cutoff`, ordered by `(created_at, id)`.
 *
 * An importing upload needs a linked run to verify its status. Microsecond precision is preserved
 * in `created_at_cursor` so keyset pagination never re-reads a skipped row.
 */
export async function selectPrunableSyncExcelUploadsBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
    cursor?: string
  },
): Promise<SyncExcelUploadRetentionCandidate[]> {
  const { cutoff, batchSize, cursor } = options
  const decodedCursor = cursor ? decodeUploadCursor(cursor) : null

  const rows = decodedCursor
    ? await em.execute<RawSyncExcelUploadCandidateRow[]>(
        `select id,
                attachment_id,
                organization_id,
                tenant_id,
                status,
                sync_run_id,
                to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_at_cursor
         from sync_excel_uploads
         where (status in ('uploaded', 'previewed', 'completed', 'failed')
           or (status = 'importing' and sync_run_id is not null))
           and created_at < ?
           and (created_at, id) > (?::timestamptz, ?::uuid)
         order by created_at asc, id asc
         limit ?`,
        [cutoff, decodedCursor.createdAtCursor, decodedCursor.id, batchSize],
      )
    : await em.execute<RawSyncExcelUploadCandidateRow[]>(
        `select id,
                attachment_id,
                organization_id,
                tenant_id,
                status,
                sync_run_id,
                to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_at_cursor
         from sync_excel_uploads
         where (status in ('uploaded', 'previewed', 'completed', 'failed')
           or (status = 'importing' and sync_run_id is not null))
           and created_at < ?
         order by created_at asc, id asc
         limit ?`,
        [cutoff, batchSize],
      )

  if (!Array.isArray(rows)) return []
  return rows.map((row) => ({
    id: row.id,
    attachmentId: row.attachment_id,
    organizationId: row.organization_id,
    tenantId: row.tenant_id,
    status: row.status,
    syncRunId: row.sync_run_id ?? null,
    createdAtCursor: formatCreatedAtCursor(row),
  }))
}

async function hasActiveLinkedSyncRun(
  candidate: SyncExcelUploadRetentionCandidate,
  syncRunService: SyncExcelRunStatusReader | null | undefined,
  activeLogger: RetentionPruneLogger,
): Promise<boolean> {
  if (!syncRunService) return candidate.status === 'importing' || !!candidate.syncRunId
  const scope = { tenantId: candidate.tenantId, organizationId: candidate.organizationId }
  try {
    if (candidate.syncRunId) {
      const run = await syncRunService.getRun(candidate.syncRunId, scope, { disableIdentityMap: true })
      if (run && ACTIVE_SYNC_RUN_STATUS_SET.has(run.status)) return true
      if (!run && candidate.status === 'importing') return true
    } else if (candidate.status === 'importing') {
      return true
    }
    return false
  } catch (error) {
    // Fail safe: preserve the upload until its linked sync run status can be confirmed.
    activeLogger.error('Failed to verify linked sync run status during sync_excel retention prune', {
      moduleId: SYNC_EXCEL_MODULE_ID,
      err: error,
    })
    reportTelemetryError(error, {
      module: SYNC_EXCEL_MODULE_ID,
      code: 'sync_excel.retention_sync_run_check_failed',
    })
    return true
  }
}

/**
 * Atomically deletes one eligible `sync_excel_uploads` row and releases its
 * privately stored attachment through `attachmentService.releaseScoped`.
 *
 * - Repeats the full eligibility predicate (`status in (...) and created_at < ?`)
 *   on the DELETE so a concurrent transition to `importing` leaves both the upload
 *   row and its stored file untouched.
 * - Passes `{ em: txEm, flush: false }` inside the transaction and invokes the
 *   returned provider cleanup only after commit so provider bytes are never deleted
 *   before the DB transaction commits.
 * - Treats `404` (attachment already absent or owned by another module/partition) and
 *   `409` (attachment still referenced by another record's assignment) as boundary
 *   preservations: the shared/foreign attachment stays intact while the expired
 *   `sync_excel_uploads` staging row (`sample_rows`) is removed.
 * - Rolls back the upload delete on any unexpected storage/DB failure so no stored
 *   file is orphaned.
 */
export async function pruneSingleSyncExcelUpload(
  em: EntityManager,
  candidate: SyncExcelUploadRetentionCandidate,
  options: {
    cutoff: Date
    attachmentService: SyncExcelAttachmentReleaser
    logger?: RetentionPruneLogger
  },
): Promise<boolean> {
  const activeLogger = options.logger ?? logger
  const releaseScoped = options.attachmentService.releaseScoped
  if (typeof releaseScoped !== 'function') {
    throw new Error('[internal] attachmentService.releaseScoped is required for sync_excel retention')
  }

  const outcome = await em.transactional(async (txEm) => {
    const active = await lockAndFindRunningOverlap(txEm, 'sync_excel', 'customers.person', 'import', {
      tenantId: candidate.tenantId,
      organizationId: candidate.organizationId,
    })
    if (active && readRunInput(active)?.initialCursor === createCursor(candidate.id, 0)) {
      return { deleted: false as const, cleanup: undefined }
    }
    const deleteResult = await txEm.execute(
      `delete from sync_excel_uploads
       where id = ?
         and organization_id = ?
         and tenant_id = ?
         and status = ?
         and sync_run_id is not distinct from ?::uuid
         and (status in ('uploaded', 'previewed', 'completed', 'failed')
           or (status = 'importing' and sync_run_id is not null))
         and created_at < ?`,
      [candidate.id, candidate.organizationId, candidate.tenantId, candidate.status, candidate.syncRunId, options.cutoff],
      'run',
    )
    const deletedCount = extractAffectedRowCount(deleteResult as RetentionMutationResult)
    if (deletedCount === 0) {
      return { deleted: false as const, cleanup: undefined }
    }

    await pruneScopedIdMappings(txEm, SYNC_EXCEL_MODULE_ID, uploadRowMappingType(candidate.id), {
      tenantId: candidate.tenantId,
      organizationId: candidate.organizationId,
    })

    try {
      const cleanup = await releaseScoped.call(
        options.attachmentService,
        {
          attachmentId: candidate.attachmentId,
          tenantId: candidate.tenantId,
          organizationId: candidate.organizationId,
          expectedOwner: {
            entityId: SYNC_EXCEL_UPLOAD_OWNER,
            recordId: candidate.id,
          },
          expectedAssignment: {
            type: SYNC_EXCEL_UPLOAD_OWNER,
            id: candidate.id,
          },
          expectedPartitionCode: SYNC_EXCEL_UPLOAD_PARTITION,
        },
        { em: txEm, flush: false },
      )
      return { deleted: true as const, cleanup }
    } catch (error) {
      if (isCrudHttpError(error) && (error.status === 404 || error.status === 409)) {
        // 404: attachment already deleted or belongs to a foreign owner/partition.
        // 409: attachment is still assigned to another record.
        // In both cases the foreign/shared artifact remains untouched while the
        // expired sync_excel_uploads staging row is removed.
        return { deleted: true as const, cleanup: undefined }
      }
      throw error
    }
  }, { isolationLevel: IsolationLevel.READ_COMMITTED })

  if (!outcome.deleted) {
    return false
  }

  if (typeof outcome.cleanup === 'function') {
    try {
      await outcome.cleanup()
    } catch (cleanupError) {
      activeLogger.error('Post-commit attachment cleanup failed during sync_excel retention prune', {
        moduleId: SYNC_EXCEL_MODULE_ID,
        err: cleanupError,
      })
      reportTelemetryError(cleanupError, {
        module: SYNC_EXCEL_MODULE_ID,
        code: 'sync_excel.retention_attachment_cleanup_failed',
      })
    }
  }

  return true
}

export async function pruneSyncExcelUploadsBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
    cursor?: string
    budget?: RetentionBudget
    attachmentService: SyncExcelAttachmentReleaser
    syncRunService?: SyncExcelRunStatusReader | null
    logger?: RetentionPruneLogger
  },
): Promise<{
  affected: number
  scanned: number
  hasMore: boolean
  nextCursor: string | null
}> {
  const activeLogger = options.logger ?? logger
  const candidates = await selectPrunableSyncExcelUploadsBatch(em, {
    cutoff: options.cutoff,
    batchSize: options.batchSize,
    cursor: options.cursor,
  })

  if (candidates.length === 0) {
    return {
      affected: 0,
      scanned: 0,
      hasMore: false,
      nextCursor: null,
    }
  }

  let affected = 0
  let scanned = 0
  let lastCursor: string | null = null
  let stoppedForBudget = false

  for (let index = 0; index < candidates.length; index += 1) {
    if (index > 0 && options.budget?.isExhausted()) {
      stoppedForBudget = true
      break
    }

    const candidate = candidates[index]
    scanned += 1
    lastCursor = encodeUploadCursor(candidate.createdAtCursor, candidate.id)

    if (await hasActiveLinkedSyncRun(candidate, options.syncRunService, activeLogger)) {
      continue
    }

    try {
      const deleted = await pruneSingleSyncExcelUpload(em, candidate, {
        cutoff: options.cutoff,
        attachmentService: options.attachmentService,
        logger: activeLogger,
      })
      if (deleted) {
        affected += 1
      }
    } catch (error) {
      activeLogger.error('Failed to prune expired sync_excel upload row', {
        moduleId: SYNC_EXCEL_MODULE_ID,
        table: SYNC_EXCEL_UPLOADS_TABLE,
        err: error,
      })
      reportTelemetryError(error, {
        module: SYNC_EXCEL_MODULE_ID,
        code: 'sync_excel.retention_row_failed',
      })
    }
  }

  const hasMore = stoppedForBudget || candidates.length >= options.batchSize
  return {
    affected,
    scanned,
    hasMore,
    nextCursor: hasMore ? lastCursor : null,
  }
}

export interface PruneSyncExcelUploadsOptions {
  em: EntityManager
  attachmentService?: SyncExcelAttachmentReleaser | null
  syncRunService?: SyncExcelRunStatusReader | null
  now?: Date
  batchSize?: number
  budgetMs?: number
  maxBatches?: number
  clock?: () => number
  env?: ReadRetentionWindowOptions['env']
  continuationQueue?: RetentionContinuationQueue<RetentionPrunePayload> | null
  logger?: RetentionPruneLogger
  logReport?: boolean
}

export async function pruneSyncExcelUploads(
  options: PruneSyncExcelUploadsOptions,
): Promise<PruneInBatchesResult> {
  const now = options.now ?? new Date()
  const activeLogger = options.logger ?? logger
  const clock = options.clock ?? (() => Date.now())
  const budgetMs = options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS
  const windowDays = readSyncExcelUploadsRetentionDays({
    env: options.env,
    logger: activeLogger,
  })

  if (windowDays !== null && typeof options.attachmentService?.releaseScoped !== 'function') {
    const error = new Error(
      '[internal] attachmentService with releaseScoped is required to prune sync_excel_uploads',
    )
    activeLogger.error('Attachment service unavailable for sync_excel operational retention prune', {
      moduleId: SYNC_EXCEL_MODULE_ID,
      table: SYNC_EXCEL_UPLOADS_TABLE,
      err: error,
    })
    reportTelemetryError(error, {
      module: SYNC_EXCEL_MODULE_ID,
      code: 'sync_excel.retention_attachment_service_unavailable',
    })
    throw error
  }

  const continuationPayload: RetentionPrunePayload = { module: SYNC_EXCEL_MODULE_ID }
  const continuation = options.continuationQueue
    ? {
        queue: options.continuationQueue,
        payload: continuationPayload,
        coalesceKey: retentionPruneCoalesceKey(continuationPayload) ?? undefined,
      }
    : undefined

  const budget = createRetentionBudget(budgetMs, clock)

  return pruneInBatches<EntityManager, string, RetentionPrunePayload>({
    moduleId: SYNC_EXCEL_MODULE_ID,
    table: SYNC_EXCEL_UPLOADS_TABLE,
    action: 'delete',
    em: options.em,
    transactional: false,
    windowDays,
    now,
    batchSize: options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE,
    budget,
    maxBatches: options.maxBatches,
    clock,
    continuation,
    logger: activeLogger,
    logReport: options.logReport,
    runBatch: async ({ em, batchSize, cursor, cutoff }) => {
      if (!cutoff || !options.attachmentService) {
        return { affected: 0, scanned: 0, hasMore: false, nextCursor: null }
      }
      return pruneSyncExcelUploadsBatch(em, {
        cutoff,
        batchSize,
        cursor,
        budget,
        attachmentService: options.attachmentService,
        syncRunService: options.syncRunService,
        logger: activeLogger,
      })
    },
  })
}

export async function registerSyncExcelRetentionSchedule(
  container: RetentionScheduleContainer | null | undefined,
  options?: RetentionScheduleTransactionOptions,
): Promise<RegisterRetentionScheduleResult> {
  const [result] = await registerModuleRetentionSchedules(
    container,
    SYNC_EXCEL_MODULE_ID,
    privacy,
    options,
  )
  return result
}
