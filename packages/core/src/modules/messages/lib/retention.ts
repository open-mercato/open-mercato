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

export const MESSAGES_MODULE_ID = 'messages'
export const MESSAGE_ACCESS_TOKENS_TABLE = 'message_access_tokens'
export const MESSAGES_RETENTION_WORKER_ID = 'messages:retention-prune'
export const MESSAGES_RETENTION_SCHEDULE_KEY = 'messages:retention-prune'

export const MESSAGE_ACCESS_TOKENS_RETENTION_ENV_VAR = 'OM_MESSAGES_MESSAGE_ACCESS_TOKENS_RETENTION_DAYS'
export const DEFAULT_MESSAGE_ACCESS_TOKENS_RETENTION_DAYS = 1

const logger = createLogger(MESSAGES_MODULE_ID).child({ component: 'retention' })

export function readMessageAccessTokensRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    MESSAGE_ACCESS_TOKENS_RETENTION_ENV_VAR,
    DEFAULT_MESSAGE_ACCESS_TOKENS_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

type MessagesRetentionContinuationProducer = Pick<Queue<RetentionPrunePayload>, 'name' | 'enqueue'>

let continuationQueue: MessagesRetentionContinuationProducer | null = null

export function getMessagesRetentionContinuationQueue(): MessagesRetentionContinuationProducer {
  continuationQueue ??= createRoutedQueueProducer<RetentionPrunePayload>(
    RETENTION_PRUNE_QUEUE,
    {
      concurrency: 1,
      coalesceBy: retentionPruneCoalesceKey,
    },
  )
  return continuationQueue
}

export function resetMessagesRetentionContinuationQueueForTests(): void {
  continuationQueue = null
}

/**
 * Deletes one bounded batch of expired message access tokens whose `expires_at`
 * is strictly older than `cutoff`.
 *
 * Unexpired tokens remain active (even after previous views) because message access
 * tokens may be viewed multiple times until expiry. The full predicate is repeated
 * on the outer DELETE so a concurrently extended row is never removed.
 */
export async function deleteExpiredMessageAccessTokensBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
  },
): Promise<number> {
  const { cutoff, batchSize } = options
  const result = await em.execute(
    `delete from message_access_tokens
     where id in (
       select id from message_access_tokens
       where expires_at < ?
       limit ?
     )
       and expires_at < ?`,
    [cutoff, batchSize, cutoff],
    'run',
  )
  return extractAffectedRowCount(result as RetentionMutationResult)
}

export interface PruneMessagesOperationalDataOptions {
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

export async function pruneMessagesOperationalData(
  options: PruneMessagesOperationalDataOptions,
): Promise<RunRetentionModulePruneResult> {
  const now = options.now ?? new Date()
  const activeLogger = options.logger ?? logger
  const batchSize = options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE

  const windowDays = readMessageAccessTokensRetentionDays({
    env: options.env,
    logger: activeLogger,
  })

  const continuation = options.continuationQueue
    ? {
        queue: options.continuationQueue,
        payload: { module: MESSAGES_MODULE_ID },
        coalesceKey: retentionPruneCoalesceKey({ module: MESSAGES_MODULE_ID }) ?? undefined,
      }
    : undefined

  return runRetentionModulePrune({
    moduleId: MESSAGES_MODULE_ID,
    em: options.em,
    now,
    budgetMs: options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS,
    clock: options.clock,
    continuation,
    logger: activeLogger,
    logReport: options.logReport,
    rules: [
      {
        table: MESSAGE_ACCESS_TOKENS_TABLE,
        action: 'delete',
        windowDays,
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em: txEm, batchSize: limit, cutoff }) => {
          if (!cutoff) return 0
          return deleteExpiredMessageAccessTokensBatch(txEm, { cutoff, batchSize: limit })
        },
      },
    ],
  })
}

export async function registerMessagesRetentionSchedule(
  container: RetentionScheduleContainer | null | undefined,
  options?: RetentionScheduleTransactionOptions,
): Promise<RegisterRetentionScheduleResult> {
  return registerRetentionSchedule(
    container,
    {
      moduleId: MESSAGES_MODULE_ID,
      queue: RETENTION_PRUNE_QUEUE,
      key: MESSAGES_RETENTION_SCHEDULE_KEY,
      name: 'Messages access token retention prune',
      description: 'Prunes expired message access tokens on an installation-wide daily schedule.',
    },
    options,
  )
}
