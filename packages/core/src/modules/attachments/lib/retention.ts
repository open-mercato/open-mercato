import type { EntityManager } from '@mikro-orm/postgresql'
import { createRoutedQueueProducer, type Queue } from '@open-mercato/queue'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  DEFAULT_RETENTION_BUDGET_MS,
  RETENTION_PRUNE_QUEUE,
  retentionPruneCoalesceKey,
  runRetentionModulePrune,
  type PruneBatchStepResult,
  type PruneInBatchesResult,
  type RetentionContinuationQueue,
  type RetentionPruneLogger,
  type RetentionPrunePayload,
  type RunRetentionModulePruneResult,
} from '@open-mercato/shared/lib/retention/prune'
import {
  registerRetentionSchedule,
  type RegisterRetentionScheduleResult,
  type RetentionScheduleContainer,
  type RetentionScheduleTransactionOptions,
} from '@open-mercato/shared/lib/retention/schedule'
import {
  computeRetentionCutoff,
  readRetentionDays,
  type ReadRetentionWindowOptions,
} from '@open-mercato/shared/lib/retention/windows'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { AttachmentService } from './attachment-service'

export const ATTACHMENTS_MODULE_ID = 'attachments'
export const ATTACHMENTS_TABLE = 'attachments'
export const AI_CHAT_DRAFT_ENTITY_ID = 'ai-chat-draft'
export const ATTACHMENTS_RETENTION_WORKER_ID = 'attachments:retention-prune'
export const ATTACHMENTS_RETENTION_SCHEDULE_KEY = 'attachments:retention-prune'

export const AI_CHAT_DRAFTS_RETENTION_ENV_VAR = 'OM_ATTACHMENTS_AI_CHAT_DRAFTS_RETENTION_DAYS'
export const DEFAULT_AI_CHAT_DRAFTS_RETENTION_DAYS = 30
export const DEFAULT_AI_CHAT_DRAFTS_BATCH_SIZE = 100

/**
 * Optional cross-module DI boundary owned by `ai_assistant`.
 * Returns the subset of attachment ids not referenced by any `ai_chat_messages`
 * (including soft-deleted rows not yet pruned) or `ai_pending_actions`.
 */
export const AI_CHAT_ATTACHMENT_REFERENCES_DI_KEY = 'aiChatAttachmentReferences'

export interface AiChatAttachmentReferencesLike {
  filterUnreferenced(ids: readonly string[]): Promise<string[]>
}

export type AttachmentReleaseServiceLike = Pick<AttachmentService, 'releaseScoped'>

export interface AiChatDraftCandidate {
  id: string
  recordId: string
  tenantId: string | null
  organizationId: string | null
  partitionCode: string
  createdAtCursor: string
}

type RawAiChatDraftCandidateRow = {
  id: string
  record_id: string
  tenant_id: string | null
  organization_id: string | null
  partition_code: string
  created_at_cursor: string
}

const GLOBAL_UNAVAILABLE_LOGGED_KEY = Symbol.for(
  '@open-mercato/attachments.aiChatReferencesUnavailableLogged.v1',
)

const logger = createLogger(ATTACHMENTS_MODULE_ID).child({ component: 'retention' })

function getUnavailableLoggedState(): { logged: boolean } {
  const globals = globalThis as unknown as Record<symbol, { logged: boolean } | undefined>
  let state = globals[GLOBAL_UNAVAILABLE_LOGGED_KEY]
  if (!state || typeof state !== 'object') {
    state = { logged: false }
    globals[GLOBAL_UNAVAILABLE_LOGGED_KEY] = state
  }
  return state
}

function logAiChatAttachmentReferencesUnavailableOnce(activeLogger: RetentionPruneLogger): void {
  const state = getUnavailableLoggedState()
  if (state.logged) return
  state.logged = true
  activeLogger.warn(
    'Skipping unused AI chat draft retention because aiChatAttachmentReferences service is not registered',
    {
      moduleId: ATTACHMENTS_MODULE_ID,
      table: ATTACHMENTS_TABLE,
      dependency: AI_CHAT_ATTACHMENT_REFERENCES_DI_KEY,
    },
  )
}

/**
 * Test-only: clears the process-wide warn-once flag for missing
 * `aiChatAttachmentReferences`.
 */
export function resetAttachmentsRetentionWarningsForTests(): void {
  getUnavailableLoggedState().logged = false
}

export function readAiChatDraftsRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    AI_CHAT_DRAFTS_RETENTION_ENV_VAR,
    DEFAULT_AI_CHAT_DRAFTS_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

type AttachmentsRetentionContinuationProducer = Pick<
  Queue<RetentionPrunePayload>,
  'name' | 'enqueue'
>

let continuationQueue: AttachmentsRetentionContinuationProducer | null = null

export function getAttachmentsRetentionContinuationQueue(): AttachmentsRetentionContinuationProducer {
  continuationQueue ??= createRoutedQueueProducer<RetentionPrunePayload>(
    RETENTION_PRUNE_QUEUE,
    {
      concurrency: 1,
      coalesceBy: retentionPruneCoalesceKey,
    },
  )
  return continuationQueue
}

export function resetAttachmentsRetentionContinuationQueueForTests(): void {
  continuationQueue = null
}

export function encodeAiChatDraftCursor(candidate: Pick<AiChatDraftCandidate, 'createdAtCursor' | 'id'>): string {
  return `${candidate.createdAtCursor}|${candidate.id}`
}

export function decodeAiChatDraftCursor(
  cursor: string | undefined,
): { createdAtCursor: string; id: string } | null {
  if (!cursor) return null
  const separator = cursor.indexOf('|')
  if (separator <= 0 || separator >= cursor.length - 1) return null
  const createdAtCursor = cursor.slice(0, separator).trim()
  const id = cursor.slice(separator + 1).trim()
  if (!createdAtCursor || !id) return null
  return { createdAtCursor, id }
}

/**
 * Selects one bounded page of `ai-chat-draft` attachments whose `created_at` is
 * strictly older than `cutoff`, ordered by `(created_at asc, id asc)` using
 * microsecond-preserving keyset pagination backed by
 * `attachments_ai_chat_draft_created_at_idx`.
 */
export async function selectExpiredAiChatDraftCandidatesBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
    cursor?: string
  },
): Promise<AiChatDraftCandidate[]> {
  const { cutoff, batchSize, cursor } = options
  const decoded = decodeAiChatDraftCursor(cursor)

  const rows = decoded
    ? await em.execute<RawAiChatDraftCandidateRow[]>(
        `select
           id,
           record_id,
           tenant_id,
           organization_id,
           partition_code,
           to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_at_cursor
         from attachments
         where entity_id = ?
           and created_at < ?
           and (created_at, id) > (?::timestamptz, ?::uuid)
         order by created_at asc, id asc
         limit ?`,
        [AI_CHAT_DRAFT_ENTITY_ID, cutoff, decoded.createdAtCursor, decoded.id, batchSize],
      )
    : await em.execute<RawAiChatDraftCandidateRow[]>(
        `select
           id,
           record_id,
           tenant_id,
           organization_id,
           partition_code,
           to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_at_cursor
         from attachments
         where entity_id = ?
           and created_at < ?
         order by created_at asc, id asc
         limit ?`,
        [AI_CHAT_DRAFT_ENTITY_ID, cutoff, batchSize],
      )

  return rows.map((row) => ({
    id: String(row.id),
    recordId: String(row.record_id),
    tenantId: row.tenant_id ? String(row.tenant_id) : null,
    organizationId: row.organization_id ? String(row.organization_id) : null,
    partitionCode: String(row.partition_code),
    createdAtCursor: String(row.created_at_cursor),
  }))
}

export interface PruneExpiredAiChatDraftsBatchOptions {
  em: EntityManager
  cutoff: Date
  batchSize: number
  cursor?: string
  remainingBudgetMs?: number
  clock?: () => number
  aiChatAttachmentReferences: AiChatAttachmentReferencesLike
  attachmentService: AttachmentReleaseServiceLike
  logger?: RetentionPruneLogger
}

/**
 * Scans one bounded page of expired `ai-chat-draft` candidates, delegates reference
 * filtering to the optional `aiChatAttachmentReferences` DI boundary, and releases
 * each unreferenced candidate through `attachmentService.releaseScoped` with its
 * own primary assignment `{ type: 'ai-chat-draft', id: recordId }`.
 *
 * Rows that are referenced by active or soft-deleted AI messages/pending actions,
 * or that carry any additional library assignment (causing `releaseScoped` to throw
 * HTTP 409), are preserved and skipped cleanly while keyset pagination advances.
 */
export async function pruneExpiredAiChatDraftsBatch(
  options: PruneExpiredAiChatDraftsBatchOptions,
): Promise<PruneBatchStepResult<string>> {
  const {
    em,
    cutoff,
    batchSize,
    cursor,
    remainingBudgetMs,
    aiChatAttachmentReferences,
    attachmentService,
  } = options
  const activeLogger = options.logger ?? logger
  const clock = options.clock ?? (() => Date.now())
  const batchDeadlineMs =
    typeof remainingBudgetMs === 'number' && Number.isFinite(remainingBudgetMs)
      ? clock() + Math.max(0, remainingBudgetMs)
      : Number.POSITIVE_INFINITY

  if (typeof attachmentService.releaseScoped !== 'function') {
    throw new Error('[internal] attachmentService.releaseScoped is required for chat draft retention')
  }

  const candidates = await selectExpiredAiChatDraftCandidatesBatch(em, {
    cutoff,
    batchSize,
    cursor,
  })
  if (candidates.length === 0) {
    return {
      affected: 0,
      scanned: 0,
      hasMore: false,
      nextCursor: null,
    }
  }

  const scopedCandidates = candidates.filter(
    (candidate): candidate is AiChatDraftCandidate & { tenantId: string; organizationId: string } =>
      Boolean(
        candidate.tenantId
          && candidate.tenantId.trim().length > 0
          && candidate.organizationId
          && candidate.organizationId.trim().length > 0
          && candidate.recordId.trim().length > 0,
      ),
  )

  const pageHasMore = candidates.length >= batchSize
  const pageCursor = encodeAiChatDraftCursor(candidates[candidates.length - 1]!)

  if (scopedCandidates.length === 0) {
    return {
      affected: 0,
      scanned: candidates.length,
      hasMore: pageHasMore,
      nextCursor: pageHasMore ? pageCursor : null,
    }
  }

  const candidateIdSet = new Set(scopedCandidates.map((candidate) => candidate.id))
  const unreferencedIds = await aiChatAttachmentReferences.filterUnreferenced(
    scopedCandidates.map((candidate) => candidate.id),
  )
  const unreferencedSet = new Set(
    unreferencedIds.filter((id) => typeof id === 'string' && candidateIdSet.has(id)),
  )

  if (unreferencedSet.size === 0) {
    return {
      affected: 0,
      scanned: candidates.length,
      hasMore: pageHasMore,
      nextCursor: pageHasMore ? pageCursor : null,
    }
  }

  let affected = 0
  let lastProcessedIndex = -1
  let stoppedEarly = false

  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index]!
    if (unreferencedSet.has(candidate.id) && candidate.tenantId && candidate.organizationId) {
      if (lastProcessedIndex >= 0 && clock() >= batchDeadlineMs) {
        stoppedEarly = true
        break
      }

      try {
        const releaseEm = typeof em.fork === 'function' ? em.fork() : em
        await attachmentService.releaseScoped(
          {
            attachmentId: candidate.id,
            tenantId: candidate.tenantId,
            organizationId: candidate.organizationId,
            expectedOwner: {
              entityId: AI_CHAT_DRAFT_ENTITY_ID,
              recordId: candidate.recordId,
            },
            expectedAssignment: {
              type: AI_CHAT_DRAFT_ENTITY_ID,
              id: candidate.recordId,
            },
            expectedPartitionCode: candidate.partitionCode,
          },
          { em: releaseEm },
        )
        affected += 1
      } catch (error) {
        if (isCrudHttpError(error) && (error.status === 409 || error.status === 404)) {
          // 409: shared assignment (referenced by another record) — preserve.
          // 404: concurrently deleted or reassigned — idempotent skip.
        } else {
          activeLogger.error('Failed to release expired AI chat draft attachment', {
            moduleId: ATTACHMENTS_MODULE_ID,
            table: ATTACHMENTS_TABLE,
            err: error,
          })
          reportTelemetryError(error, {
            module: ATTACHMENTS_MODULE_ID,
            code: 'attachments.retention_draft_release_failed',
          })
        }
      }
    }
    lastProcessedIndex = index
  }

  if (stoppedEarly) {
    const cursorRow = candidates[lastProcessedIndex]!
    return {
      affected,
      scanned: lastProcessedIndex + 1,
      hasMore: true,
      nextCursor: encodeAiChatDraftCursor(cursorRow),
    }
  }

  return {
    affected,
    scanned: candidates.length,
    hasMore: pageHasMore,
    nextCursor: pageHasMore ? pageCursor : null,
  }
}

export interface PruneAttachmentsOperationalDataOptions {
  em: EntityManager
  attachmentService?: AttachmentReleaseServiceLike | null
  aiChatAttachmentReferences?: AiChatAttachmentReferencesLike | null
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

export async function pruneAttachmentsOperationalData(
  options: PruneAttachmentsOperationalDataOptions,
): Promise<RunRetentionModulePruneResult> {
  const now = options.now ?? new Date()
  const activeLogger = options.logger ?? logger
  const clock = options.clock ?? (() => Date.now())
  const batchSize = options.batchSize ?? DEFAULT_AI_CHAT_DRAFTS_BATCH_SIZE

  const windowDays = readAiChatDraftsRetentionDays({
    env: options.env,
    logger: activeLogger,
  })

  if (windowDays !== null && !options.aiChatAttachmentReferences) {
    logAiChatAttachmentReferencesUnavailableOnce(activeLogger)
    const cutoff = computeRetentionCutoff(windowDays, now)
    const skippedResult: PruneInBatchesResult = {
      moduleId: ATTACHMENTS_MODULE_ID,
      table: ATTACHMENTS_TABLE,
      action: 'delete',
      windowDays,
      cutoff,
      disabled: false,
      affected: 0,
      scanned: 0,
      batches: 0,
      durationMs: 0,
      budgetExhausted: false,
      maxBatchesReached: false,
      hasMore: false,
      continuationQueued: false,
    }
    if (options.logReport !== false) {
      activeLogger.info('Operational retention prune completed', {
        moduleId: skippedResult.moduleId,
        table: skippedResult.table,
        action: skippedResult.action,
        windowDays: skippedResult.windowDays,
        cutoff: skippedResult.cutoff ? skippedResult.cutoff.toISOString() : null,
        disabled: skippedResult.disabled,
        skippedReason: 'ai_chat_references_unavailable',
        affected: skippedResult.affected,
        scanned: skippedResult.scanned,
        batches: skippedResult.batches,
        durationMs: skippedResult.durationMs,
        budgetExhausted: skippedResult.budgetExhausted,
        maxBatchesReached: skippedResult.maxBatchesReached,
        continuationQueued: skippedResult.continuationQueued,
      })
    }
    return {
      moduleId: ATTACHMENTS_MODULE_ID,
      results: [skippedResult],
      errors: [],
      totalAffected: 0,
      totalScanned: 0,
      totalBatches: 0,
      durationMs: 0,
      hasMore: false,
      continuationQueued: false,
    }
  }

  const continuation = options.continuationQueue
    ? {
        queue: options.continuationQueue,
        payload: { module: ATTACHMENTS_MODULE_ID },
        coalesceKey: retentionPruneCoalesceKey({ module: ATTACHMENTS_MODULE_ID }) ?? undefined,
      }
    : undefined

  return runRetentionModulePrune<EntityManager, RetentionPrunePayload, string>({
    moduleId: ATTACHMENTS_MODULE_ID,
    em: options.em,
    now,
    budgetMs: options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS,
    clock,
    continuation,
    logger: activeLogger,
    logReport: options.logReport,
    rules: [
      {
        table: ATTACHMENTS_TABLE,
        action: 'delete',
        windowDays,
        batchSize,
        maxBatches: options.maxBatches,
        transactional: false,
        runBatch: async ({ em, batchSize: limit, cursor, cutoff, remainingBudgetMs }) => {
          if (!cutoff) return { affected: 0, scanned: 0, hasMore: false, nextCursor: null }
          const attachmentService = options.attachmentService
          if (!attachmentService || typeof attachmentService.releaseScoped !== 'function') {
            throw new Error(
              '[internal] attachmentService.releaseScoped is required for chat draft retention',
            )
          }
          return pruneExpiredAiChatDraftsBatch({
            em,
            cutoff,
            batchSize: limit,
            cursor,
            remainingBudgetMs,
            clock,
            aiChatAttachmentReferences: options.aiChatAttachmentReferences!,
            attachmentService,
            logger: activeLogger,
          })
        },
      },
    ],
  })
}

export async function registerAttachmentsRetentionSchedule(
  container: RetentionScheduleContainer | null | undefined,
  options?: RetentionScheduleTransactionOptions,
): Promise<RegisterRetentionScheduleResult> {
  return registerRetentionSchedule(
    container,
    {
      moduleId: ATTACHMENTS_MODULE_ID,
      queue: RETENTION_PRUNE_QUEUE,
      key: ATTACHMENTS_RETENTION_SCHEDULE_KEY,
      name: 'Attachments unused AI chat draft retention prune',
      description:
        'Releases unreferenced AI chat draft uploads past their retention window on an installation-wide daily schedule.',
    },
    options,
  )
}

export const registerRetentionSchedules = registerAttachmentsRetentionSchedule
