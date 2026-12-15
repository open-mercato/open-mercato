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

export const WEBHOOKS_MODULE_ID = 'webhooks'
export const WEBHOOK_DELIVERIES_TABLE = 'webhook_deliveries'
export const WEBHOOK_INGESTIONS_TABLE = 'webhook_ingestions'
export const WEBHOOKS_RETENTION_WORKER_ID = 'webhooks:retention-prune'
export const WEBHOOKS_RETENTION_SCHEDULE_KEY = 'webhooks:retention-prune'

export const WEBHOOK_DELIVERIES_RETENTION_ENV_VAR = 'OM_WEBHOOKS_WEBHOOK_DELIVERIES_RETENTION_DAYS'
export const DEFAULT_WEBHOOK_DELIVERIES_RETENTION_DAYS = 30

export const WEBHOOK_INGESTIONS_RETENTION_ENV_VAR = 'OM_WEBHOOKS_WEBHOOK_INGESTIONS_RETENTION_DAYS'
export const DEFAULT_WEBHOOK_INGESTIONS_RETENTION_DAYS = 30

export const TERMINAL_WEBHOOK_DELIVERY_STATUSES = ['delivered', 'failed', 'expired'] as const
export const TERMINAL_WEBHOOK_INGESTION_STATUSES = ['processed', 'failed', 'duplicate'] as const

const logger = createLogger(WEBHOOKS_MODULE_ID).child({ component: 'retention' })

export function readWebhookDeliveriesRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    WEBHOOK_DELIVERIES_RETENTION_ENV_VAR,
    DEFAULT_WEBHOOK_DELIVERIES_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

export function readWebhookIngestionsRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    WEBHOOK_INGESTIONS_RETENTION_ENV_VAR,
    DEFAULT_WEBHOOK_INGESTIONS_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

type WebhooksRetentionContinuationProducer = Pick<Queue<RetentionPrunePayload>, 'name' | 'enqueue'>

let continuationQueue: WebhooksRetentionContinuationProducer | null = null

export function getWebhooksRetentionContinuationQueue(): WebhooksRetentionContinuationProducer {
  continuationQueue ??= createRoutedQueueProducer<RetentionPrunePayload>(
    RETENTION_PRUNE_QUEUE,
    {
      concurrency: 1,
      coalesceBy: retentionPruneCoalesceKey,
    },
  )
  return continuationQueue
}

export function resetWebhooksRetentionContinuationQueueForTests(): void {
  continuationQueue = null
}

/**
 * Deletes one bounded batch of terminal webhook deliveries (`delivered`, `failed`,
 * `expired`) whose `updated_at` timestamp is strictly older than `cutoff`.
 *
 * Active `pending` and `sending` deliveries are always preserved. The full
 * eligibility predicate is repeated on the outer DELETE so a row that changed state
 * concurrently after selection (for example, a failed delivery retried back to
 * `pending`) is left alone.
 */
export async function deleteTerminalWebhookDeliveriesBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
  },
): Promise<number> {
  const { cutoff, batchSize } = options
  const result = await em.execute(
    `delete from webhook_deliveries
     where id in (
       select id from webhook_deliveries
       where status in ('delivered', 'failed', 'expired')
         and updated_at < ?
       limit ?
     )
       and status in ('delivered', 'failed', 'expired')
       and updated_at < ?`,
    [cutoff, batchSize, cutoff],
    'run',
  )
  return extractAffectedRowCount(result as RetentionMutationResult)
}

/**
 * Deletes one bounded batch of terminal inbound webhook ingestions (`processed`,
 * `failed`, `duplicate`) whose `updated_at` timestamp is strictly older than `cutoff`.
 *
 * In-flight `received` and `processing` ingestions are always preserved, and
 * `webhook_inbound_receipts` is intentionally never pruned because it serves as
 * replay defence for senders without a timestamp header. The full eligibility
 * predicate is repeated on the outer DELETE so any row whose state changed
 * concurrently after selection is left alone.
 */
export async function deleteTerminalWebhookIngestionsBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
  },
): Promise<number> {
  const { cutoff, batchSize } = options
  const result = await em.execute(
    `delete from webhook_ingestions
     where id in (
       select id from webhook_ingestions
       where status in ('processed', 'failed', 'duplicate')
         and updated_at < ?
       limit ?
     )
       and status in ('processed', 'failed', 'duplicate')
       and updated_at < ?`,
    [cutoff, batchSize, cutoff],
    'run',
  )
  return extractAffectedRowCount(result as RetentionMutationResult)
}

export interface PruneWebhooksOperationalDataOptions {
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

export async function pruneWebhooksOperationalData(
  options: PruneWebhooksOperationalDataOptions,
): Promise<RunRetentionModulePruneResult> {
  const now = options.now ?? new Date()
  const activeLogger = options.logger ?? logger
  const batchSize = options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE

  const deliveriesWindowDays = readWebhookDeliveriesRetentionDays({
    env: options.env,
    logger: activeLogger,
  })
  const ingestionsWindowDays = readWebhookIngestionsRetentionDays({
    env: options.env,
    logger: activeLogger,
  })

  const continuation = options.continuationQueue
    ? {
        queue: options.continuationQueue,
        payload: { module: WEBHOOKS_MODULE_ID },
        coalesceKey: retentionPruneCoalesceKey({ module: WEBHOOKS_MODULE_ID }) ?? undefined,
      }
    : undefined

  return runRetentionModulePrune({
    moduleId: WEBHOOKS_MODULE_ID,
    em: options.em,
    now,
    budgetMs: options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS,
    clock: options.clock,
    continuation,
    logger: activeLogger,
    logReport: options.logReport,
    rules: [
      {
        table: WEBHOOK_DELIVERIES_TABLE,
        action: 'delete',
        windowDays: deliveriesWindowDays,
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em: txEm, batchSize: limit, cutoff }) => {
          if (!cutoff) return 0
          return deleteTerminalWebhookDeliveriesBatch(txEm, { cutoff, batchSize: limit })
        },
      },
      {
        table: WEBHOOK_INGESTIONS_TABLE,
        action: 'delete',
        windowDays: ingestionsWindowDays,
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em: txEm, batchSize: limit, cutoff }) => {
          if (!cutoff) return 0
          return deleteTerminalWebhookIngestionsBatch(txEm, { cutoff, batchSize: limit })
        },
      },
    ],
  })
}

export async function registerWebhooksRetentionSchedule(
  container: RetentionScheduleContainer | null | undefined,
  options?: RetentionScheduleTransactionOptions,
): Promise<RegisterRetentionScheduleResult> {
  return registerRetentionSchedule(
    container,
    {
      moduleId: WEBHOOKS_MODULE_ID,
      queue: RETENTION_PRUNE_QUEUE,
      key: WEBHOOKS_RETENTION_SCHEDULE_KEY,
      name: 'Webhooks operational retention prune',
      description: 'Prunes terminal webhook deliveries and inbound webhook ingestions past their retention window on an installation-wide daily schedule.',
    },
    options,
  )
}
