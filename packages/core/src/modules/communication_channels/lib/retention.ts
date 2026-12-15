import type { EntityManager } from '@mikro-orm/postgresql'
import { createRoutedQueueProducer, type Queue } from '@open-mercato/queue'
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

export const COMMUNICATION_CHANNELS_MODULE_ID = 'communication_channels'
export const CHANNEL_INGEST_DEAD_LETTERS_TABLE = 'channel_ingest_dead_letters'
export const MESSAGE_CHANNEL_LINKS_TABLE = 'message_channel_links'
export const COMMUNICATION_CHANNELS_RETENTION_WORKER_ID = 'communication_channels:retention-prune'
export const COMMUNICATION_CHANNELS_RETENTION_SCHEDULE_KEY = 'communication_channels:retention-prune'

export const CHANNEL_INGEST_DEAD_LETTERS_RETENTION_ENV_VAR =
  'OM_COMMUNICATION_CHANNELS_CHANNEL_INGEST_DEAD_LETTERS_RETENTION_DAYS'
export const DEFAULT_CHANNEL_INGEST_DEAD_LETTERS_RETENTION_DAYS = 30

export const MESSAGE_CHANNEL_LINKS_RETENTION_ENV_VAR =
  'OM_COMMUNICATION_CHANNELS_MESSAGE_CHANNEL_LINKS_RETENTION_DAYS'
export const DEFAULT_MESSAGE_CHANNEL_LINKS_RETENTION_DAYS = 90

export const ACTIVE_OUTBOUND_LINK_STATUSES = ['pending', 'queued'] as const

const logger = createLogger(COMMUNICATION_CHANNELS_MODULE_ID).child({ component: 'retention' })

export function readChannelIngestDeadLettersRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    CHANNEL_INGEST_DEAD_LETTERS_RETENTION_ENV_VAR,
    DEFAULT_CHANNEL_INGEST_DEAD_LETTERS_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

export function readMessageChannelLinksRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    MESSAGE_CHANNEL_LINKS_RETENTION_ENV_VAR,
    DEFAULT_MESSAGE_CHANNEL_LINKS_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

type CommunicationChannelsRetentionContinuationProducer = Pick<
  Queue<RetentionPrunePayload>,
  'name' | 'enqueue'
>

let continuationQueue: CommunicationChannelsRetentionContinuationProducer | null = null

export function getCommunicationChannelsRetentionContinuationQueue(): CommunicationChannelsRetentionContinuationProducer {
  continuationQueue ??= createRoutedQueueProducer<RetentionPrunePayload>(
    RETENTION_PRUNE_QUEUE,
    {
      concurrency: 1,
      coalesceBy: retentionPruneCoalesceKey,
    },
  )
  return continuationQueue
}

export function resetCommunicationChannelsRetentionContinuationQueueForTests(): void {
  continuationQueue = null
}

/**
 * Deletes one bounded batch of `channel_ingest_dead_letters` rows whose
 * `created_at` timestamp is strictly older than `cutoff`.
 *
 * The full age predicate is repeated on the outer DELETE so any row mutated
 * concurrently after selection is left alone.
 */
export async function deleteExpiredChannelIngestDeadLettersBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
  },
): Promise<number> {
  const { cutoff, batchSize } = options
  const result = await em.execute(
    `delete from channel_ingest_dead_letters
     where id in (
       select id from channel_ingest_dead_letters
       where created_at < ?
       limit ?
     )
       and created_at < ?`,
    [cutoff, batchSize, cutoff],
    'run',
  )
  return extractAffectedRowCount(result as RetentionMutationResult)
}

/**
 * Clears `channel_payload` to NULL in one bounded batch of `message_channel_links`
 * rows older than `cutoff` that are either inbound links or outbound links not in
 * an active retry/delivery state (`pending`, `queued`).
 *
 * The row itself and all unrelated columns (`channel_metadata`, `interactive_state`,
 * `channel_content_type`, `delivery_status`, ids) are preserved. Requiring
 * `channel_payload is not null` guarantees repeat runs are idempotent, and repeating
 * the full predicate on the outer UPDATE protects rows retried concurrently back to
 * `pending` or `queued`.
 */
export async function clearExpiredMessageChannelLinkPayloadsBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
  },
): Promise<number> {
  const { cutoff, batchSize } = options
  const result = await em.execute(
    `update message_channel_links
     set channel_payload = null
     where id in (
       select id from message_channel_links
       where created_at < ?
         and channel_payload is not null
         and (
           direction = 'inbound'
           or (direction = 'outbound' and delivery_status not in ('pending', 'queued'))
         )
       limit ?
     )
       and created_at < ?
       and channel_payload is not null
       and (
         direction = 'inbound'
         or (direction = 'outbound' and delivery_status not in ('pending', 'queued'))
       )`,
    [cutoff, batchSize, cutoff],
    'run',
  )
  return extractAffectedRowCount(result as RetentionMutationResult)
}

export interface PruneCommunicationChannelsOperationalDataOptions {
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

export async function pruneCommunicationChannelsOperationalData(
  options: PruneCommunicationChannelsOperationalDataOptions,
): Promise<RunRetentionModulePruneResult> {
  const now = options.now ?? new Date()
  const activeLogger = options.logger ?? logger
  const batchSize = options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE

  const deadLettersWindowDays = readChannelIngestDeadLettersRetentionDays({
    env: options.env,
    logger: activeLogger,
  })
  const messageLinksWindowDays = readMessageChannelLinksRetentionDays({
    env: options.env,
    logger: activeLogger,
  })

  const continuation = options.continuationQueue
    ? {
        queue: options.continuationQueue,
        payload: { module: COMMUNICATION_CHANNELS_MODULE_ID },
        coalesceKey:
          retentionPruneCoalesceKey({ module: COMMUNICATION_CHANNELS_MODULE_ID }) ?? undefined,
      }
    : undefined

  return runRetentionModulePrune({
    moduleId: COMMUNICATION_CHANNELS_MODULE_ID,
    em: options.em,
    now,
    budgetMs: options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS,
    clock: options.clock,
    continuation,
    logger: activeLogger,
    logReport: options.logReport,
    rules: [
      {
        table: CHANNEL_INGEST_DEAD_LETTERS_TABLE,
        action: 'delete',
        windowDays: deadLettersWindowDays,
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em: txEm, batchSize: limit, cutoff }) => {
          if (!cutoff) return 0
          return deleteExpiredChannelIngestDeadLettersBatch(txEm, { cutoff, batchSize: limit })
        },
      },
      {
        table: MESSAGE_CHANNEL_LINKS_TABLE,
        action: 'clear',
        windowDays: messageLinksWindowDays,
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em: txEm, batchSize: limit, cutoff }) => {
          if (!cutoff) return 0
          return clearExpiredMessageChannelLinkPayloadsBatch(txEm, { cutoff, batchSize: limit })
        },
      },
    ],
  })
}

export async function registerCommunicationChannelsRetentionSchedule(
  container: RetentionScheduleContainer | null | undefined,
  options?: RetentionScheduleTransactionOptions,
): Promise<RegisterRetentionScheduleResult> {
  return registerRetentionSchedule(
    container,
    {
      moduleId: COMMUNICATION_CHANNELS_MODULE_ID,
      queue: RETENTION_PRUNE_QUEUE,
      key: COMMUNICATION_CHANNELS_RETENTION_SCHEDULE_KEY,
      name: 'Communication channels operational retention prune',
      description:
        'Prunes old channel ingest dead letters and clears expired message channel link payloads on an installation-wide daily schedule.',
    },
    options,
  )
}
