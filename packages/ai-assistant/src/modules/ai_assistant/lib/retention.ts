import type { EntityManager } from '@mikro-orm/postgresql'
import type { Queue } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  DEFAULT_RETENTION_BATCH_SIZE,
  DEFAULT_RETENTION_BUDGET_MS,
  extractAffectedRowCount,
  RETENTION_PRUNE_QUEUE,
  retentionPruneCoalesceKey,
  runRetentionModulePrune,
  type RetentionContinuationQueue,
  type RetentionMutationResult,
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
  readRetentionDays,
  type ReadRetentionWindowOptions,
} from '@open-mercato/shared/lib/retention/windows'

export const AI_ASSISTANT_MODULE_ID = 'ai_assistant'

export const AI_CHAT_CONVERSATIONS_TABLE = 'ai_chat_conversations'
export const AI_CHAT_CONVERSATION_PARTICIPANTS_TABLE = 'ai_chat_conversation_participants'
export const AI_CHAT_MESSAGES_TABLE = 'ai_chat_messages'
export const AI_PENDING_ACTIONS_TABLE = 'ai_pending_actions'
export const AI_MODERATION_FLAGS_TABLE = 'ai_moderation_flags'

export const AI_ASSISTANT_RETENTION_WORKER_ID = 'ai_assistant:retention-prune'
export const AI_ASSISTANT_RETENTION_SCHEDULE_KEY = 'ai_assistant:retention-prune'

export const AI_CHAT_CONVERSATIONS_RETENTION_ENV_VAR =
  'OM_AI_ASSISTANT_AI_CHAT_CONVERSATIONS_RETENTION_DAYS'
export const DEFAULT_AI_CHAT_CONVERSATIONS_RETENTION_DAYS = 30

export const AI_CHAT_MESSAGES_RETENTION_ENV_VAR =
  'OM_AI_ASSISTANT_AI_CHAT_MESSAGES_RETENTION_DAYS'
export const DEFAULT_AI_CHAT_MESSAGES_RETENTION_DAYS = 30

export const AI_PENDING_ACTIONS_RETENTION_ENV_VAR =
  'OM_AI_ASSISTANT_AI_PENDING_ACTIONS_RETENTION_DAYS'
export const DEFAULT_AI_PENDING_ACTIONS_RETENTION_DAYS = 90

export const AI_MODERATION_FLAGS_RETENTION_ENV_VAR =
  'OM_AI_ASSISTANT_AI_MODERATION_FLAGS_RETENTION_DAYS'
export const DEFAULT_AI_MODERATION_FLAGS_RETENTION_DAYS = 365

export const TERMINAL_AI_PENDING_ACTION_STATUSES = [
  'confirmed',
  'cancelled',
  'expired',
  'failed',
] as const

const logger = createLogger(AI_ASSISTANT_MODULE_ID).child({ component: 'retention' })

export function readAiChatConversationsRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    AI_CHAT_CONVERSATIONS_RETENTION_ENV_VAR,
    DEFAULT_AI_CHAT_CONVERSATIONS_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

export function readAiChatMessagesRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    AI_CHAT_MESSAGES_RETENTION_ENV_VAR,
    DEFAULT_AI_CHAT_MESSAGES_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

export function readAiPendingActionsRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    AI_PENDING_ACTIONS_RETENTION_ENV_VAR,
    DEFAULT_AI_PENDING_ACTIONS_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

export function readAiModerationFlagsRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    AI_MODERATION_FLAGS_RETENTION_ENV_VAR,
    DEFAULT_AI_MODERATION_FLAGS_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

type AiAssistantRetentionContinuationProducer = Pick<
  Queue<RetentionPrunePayload>,
  'name' | 'enqueue'
>

let continuationQueue: AiAssistantRetentionContinuationProducer | null = null

export async function getAiAssistantRetentionContinuationQueue(): Promise<AiAssistantRetentionContinuationProducer> {
  if (continuationQueue) return continuationQueue
  const { createRoutedQueueProducer } = await import('@open-mercato/queue')
  continuationQueue ??= createRoutedQueueProducer<RetentionPrunePayload>(
    RETENTION_PRUNE_QUEUE,
    {
      concurrency: 1,
      coalesceBy: retentionPruneCoalesceKey,
    },
  )
  return continuationQueue
}

export function resetAiAssistantRetentionContinuationQueueForTests(): void {
  continuationQueue = null
}

interface DeletedConversationRow {
  id: string
  tenant_id: string
  organization_id: string | null
  conversation_id: string
}

export interface DeleteSoftDeletedAiChatConversationsBatchResult {
  conversationsDeleted: number
  participantsDeleted: number
  messagesDeleted: number
}

/**
 * Hard-deletes one bounded batch of soft-deleted AI chat conversations
 * (`deleted_at < cutoff`) together with their participants and messages inside
 * the caller's transaction.
 *
 * Live conversations (`deleted_at is null`) and recently soft-deleted
 * conversations (`deleted_at >= cutoff`) are preserved. If another conversation
 * row still shares `(tenant_id, organization_id, conversation_id)`, its
 * participants and live messages are preserved while only soft-deleted messages
 * past `cutoff` are removed. Does not delete attachment records or stored files;
 * unreferenced `ai-chat-draft` uploads are released by the `attachments` pruner
 * via `aiChatAttachmentReferences`.
 */
export async function deleteSoftDeletedAiChatConversationsBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
  },
): Promise<DeleteSoftDeletedAiChatConversationsBatchResult> {
  const { cutoff, batchSize } = options
  const deletedRows = await em.execute<DeletedConversationRow[]>(
    `delete from ai_chat_conversations
     where id in (
       select id from ai_chat_conversations
       where deleted_at is not null
         and deleted_at < ?
       limit ?
     )
       and deleted_at is not null
       and deleted_at < ?
     returning id, tenant_id, organization_id, conversation_id`,
    [cutoff, batchSize, cutoff],
    'all',
  )

  const rows = Array.isArray(deletedRows) ? deletedRows : []
  if (rows.length === 0) {
    return {
      conversationsDeleted: 0,
      participantsDeleted: 0,
      messagesDeleted: 0,
    }
  }

  const targetsJson = JSON.stringify(
    rows.map((row) => ({
      tenant_id: row.tenant_id,
      organization_id: row.organization_id ?? null,
      conversation_id: row.conversation_id,
    })),
  )

  const participantsResult = await em.execute(
    `delete from ai_chat_conversation_participants as p
     using (
       select distinct d.tenant_id, d.organization_id, d.conversation_id
       from jsonb_to_recordset(?::jsonb) as d(
         tenant_id uuid,
         organization_id uuid,
         conversation_id text
       )
       where not exists (
         select 1
         from ai_chat_conversations as remaining
         where remaining.tenant_id = d.tenant_id
           and remaining.organization_id is not distinct from d.organization_id
           and remaining.conversation_id = d.conversation_id
       )
     ) as target
     where p.tenant_id = target.tenant_id
       and p.organization_id is not distinct from target.organization_id
       and p.conversation_id = target.conversation_id`,
    [targetsJson],
    'run',
  )

  const messagesResult = await em.execute(
    `delete from ai_chat_messages as m
     using (
       select distinct
         d.tenant_id,
         d.organization_id,
         d.conversation_id,
         exists (
           select 1
           from ai_chat_conversations as remaining
           where remaining.tenant_id = d.tenant_id
             and remaining.organization_id is not distinct from d.organization_id
             and remaining.conversation_id = d.conversation_id
         ) as has_remaining_conversation
       from jsonb_to_recordset(?::jsonb) as d(
         tenant_id uuid,
         organization_id uuid,
         conversation_id text
       )
     ) as target
     where m.tenant_id = target.tenant_id
       and m.organization_id is not distinct from target.organization_id
       and m.conversation_id = target.conversation_id
       and (
         not target.has_remaining_conversation
         or (m.deleted_at is not null and m.deleted_at < ?)
       )`,
    [targetsJson, cutoff],
    'run',
  )

  return {
    conversationsDeleted: rows.length,
    participantsDeleted: extractAffectedRowCount(participantsResult as RetentionMutationResult),
    messagesDeleted: extractAffectedRowCount(messagesResult as RetentionMutationResult),
  }
}

/**
 * Hard-deletes one bounded batch of AI chat messages that were soft-deleted on
 * their own (`deleted_at < cutoff`) without deleting messages that belong to an
 * unpruned soft-deleted conversation (so disabling or lengthening conversation
 * retention keeps soft-deleted conversation transcripts intact until the
 * conversation rule prunes them).
 *
 * The full eligibility predicate is repeated on the outer DELETE so any row
 * restored concurrently after selection is left alone.
 */
export async function deleteSoftDeletedAiChatMessagesBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
  },
): Promise<number> {
  const { cutoff, batchSize } = options
  const result = await em.execute(
    `delete from ai_chat_messages as m
     where m.id in (
       select cand.id
       from ai_chat_messages as cand
       where cand.deleted_at is not null
         and cand.deleted_at < ?
         and not exists (
           select 1
           from ai_chat_conversations as c
           where c.tenant_id = cand.tenant_id
             and c.organization_id is not distinct from cand.organization_id
             and c.conversation_id = cand.conversation_id
             and c.deleted_at is not null
         )
       limit ?
     )
       and m.deleted_at is not null
       and m.deleted_at < ?
       and not exists (
         select 1
         from ai_chat_conversations as c
         where c.tenant_id = m.tenant_id
           and c.organization_id is not distinct from m.organization_id
           and c.conversation_id = m.conversation_id
           and c.deleted_at is not null
       )`,
    [cutoff, batchSize, cutoff],
    'run',
  )
  return extractAffectedRowCount(result as RetentionMutationResult)
}

/**
 * Deletes one bounded batch of terminal AI pending actions (`confirmed`,
 * `cancelled`, `expired`, `failed`) whose age anchor (`resolved_at`, falling
 * back to `created_at` when `resolved_at` is null) is strictly older than
 * `cutoff`.
 *
 * Active `pending` and `executing` rows are always preserved. The full
 * eligibility predicate is repeated on the outer DELETE so a concurrently
 * executing action is never removed.
 */
export async function deleteResolvedAiPendingActionsBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
  },
): Promise<number> {
  const { cutoff, batchSize } = options
  const result = await em.execute(
    `delete from ai_pending_actions
     where id in (
       select id from ai_pending_actions
       where status in ('confirmed', 'cancelled', 'expired', 'failed')
         and coalesce(resolved_at, created_at) < ?
       limit ?
     )
       and status in ('confirmed', 'cancelled', 'expired', 'failed')
       and coalesce(resolved_at, created_at) < ?`,
    [cutoff, batchSize, cutoff],
    'run',
  )
  return extractAffectedRowCount(result as RetentionMutationResult)
}

/**
 * Deletes one bounded batch of AI moderation flag audit records whose
 * `created_at` timestamp is strictly older than `cutoff`.
 *
 * The full eligibility predicate is repeated on the outer DELETE.
 */
export async function deleteExpiredAiModerationFlagsBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
  },
): Promise<number> {
  const { cutoff, batchSize } = options
  const result = await em.execute(
    `delete from ai_moderation_flags
     where id in (
       select id from ai_moderation_flags
       where created_at < ?
       limit ?
     )
       and created_at < ?`,
    [cutoff, batchSize, cutoff],
    'run',
  )
  return extractAffectedRowCount(result as RetentionMutationResult)
}

export interface PruneAiAssistantOperationalDataOptions {
  em: EntityManager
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

export async function pruneAiAssistantOperationalData(
  options: PruneAiAssistantOperationalDataOptions,
): Promise<RunRetentionModulePruneResult> {
  const now = options.now ?? new Date()
  const activeLogger = options.logger ?? logger
  const batchSize = options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE

  const conversationsWindowDays = readAiChatConversationsRetentionDays({
    env: options.env,
    logger: activeLogger,
  })
  const messagesWindowDays = readAiChatMessagesRetentionDays({
    env: options.env,
    logger: activeLogger,
  })
  const pendingActionsWindowDays = readAiPendingActionsRetentionDays({
    env: options.env,
    logger: activeLogger,
  })
  const moderationFlagsWindowDays = readAiModerationFlagsRetentionDays({
    env: options.env,
    logger: activeLogger,
  })

  const continuation = options.continuationQueue
    ? {
        queue: options.continuationQueue,
        payload: { module: AI_ASSISTANT_MODULE_ID },
        coalesceKey: retentionPruneCoalesceKey({ module: AI_ASSISTANT_MODULE_ID }) ?? undefined,
      }
    : undefined

  return runRetentionModulePrune({
    moduleId: AI_ASSISTANT_MODULE_ID,
    em: options.em,
    now,
    budgetMs: options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS,
    clock: options.clock,
    continuation,
    logger: activeLogger,
    logReport: options.logReport,
    rules: [
      {
        table: AI_CHAT_CONVERSATIONS_TABLE,
        action: 'delete',
        windowDays: conversationsWindowDays,
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em: txEm, batchSize: limit, cutoff }) => {
          if (!cutoff) return { affected: 0, scanned: 0, hasMore: false }
          const step = await deleteSoftDeletedAiChatConversationsBatch(txEm, {
            cutoff,
            batchSize: limit,
          })
          return {
            affected: step.conversationsDeleted,
            scanned: step.conversationsDeleted,
            hasMore: step.conversationsDeleted >= limit,
          }
        },
      },
      {
        table: AI_CHAT_MESSAGES_TABLE,
        action: 'delete',
        windowDays: messagesWindowDays,
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em: txEm, batchSize: limit, cutoff }) => {
          if (!cutoff) return 0
          return deleteSoftDeletedAiChatMessagesBatch(txEm, { cutoff, batchSize: limit })
        },
      },
      {
        table: AI_PENDING_ACTIONS_TABLE,
        action: 'delete',
        windowDays: pendingActionsWindowDays,
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em: txEm, batchSize: limit, cutoff }) => {
          if (!cutoff) return 0
          return deleteResolvedAiPendingActionsBatch(txEm, { cutoff, batchSize: limit })
        },
      },
      {
        table: AI_MODERATION_FLAGS_TABLE,
        action: 'delete',
        windowDays: moderationFlagsWindowDays,
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em: txEm, batchSize: limit, cutoff }) => {
          if (!cutoff) return 0
          return deleteExpiredAiModerationFlagsBatch(txEm, { cutoff, batchSize: limit })
        },
      },
    ],
  })
}

export async function registerAiAssistantRetentionSchedule(
  container: RetentionScheduleContainer | null | undefined,
  options?: RetentionScheduleTransactionOptions,
): Promise<RegisterRetentionScheduleResult> {
  return registerRetentionSchedule(
    container,
    {
      moduleId: AI_ASSISTANT_MODULE_ID,
      queue: RETENTION_PRUNE_QUEUE,
      key: AI_ASSISTANT_RETENTION_SCHEDULE_KEY,
      name: 'AI assistant operational retention prune',
      description:
        'Prunes soft-deleted AI chat conversations (with participants and messages), standalone soft-deleted messages, terminal pending actions, and expired moderation flags on an installation-wide daily schedule.',
    },
    options,
  )
}
