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
import { resolveWebhookSecretRotationGraceMs } from './secret-rotation'

export const WEBHOOKS_MODULE_ID = 'webhooks'
export const WEBHOOK_DELIVERIES_TABLE = 'webhook_deliveries'
export const WEBHOOK_INGESTIONS_TABLE = 'webhook_ingestions'
export const WEBHOOK_INBOUND_RECEIPTS_TABLE = 'webhook_inbound_receipts'
export const WEBHOOKS_TABLE = 'webhooks'
export const WEBHOOKS_RETENTION_WORKER_ID = 'webhooks:retention-prune'
export const WEBHOOKS_RETENTION_SCHEDULE_KEY = 'webhooks:retention-prune'

export const WEBHOOK_DELIVERIES_RETENTION_ENV_VAR = 'OM_WEBHOOKS_WEBHOOK_DELIVERIES_RETENTION_DAYS'
export const DEFAULT_WEBHOOK_DELIVERIES_RETENTION_DAYS = 30

export const WEBHOOK_INGESTIONS_RETENTION_ENV_VAR = 'OM_WEBHOOKS_WEBHOOK_INGESTIONS_RETENTION_DAYS'
export const DEFAULT_WEBHOOK_INGESTIONS_RETENTION_DAYS = 30

export const WEBHOOK_INBOUND_RECEIPTS_RETENTION_ENV_VAR = 'OM_WEBHOOKS_WEBHOOK_INBOUND_RECEIPTS_RETENTION_DAYS'
export const DEFAULT_WEBHOOK_INBOUND_RECEIPTS_RETENTION_DAYS = 30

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

export function readWebhookInboundReceiptsRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    WEBHOOK_INBOUND_RECEIPTS_RETENTION_ENV_VAR,
    DEFAULT_WEBHOOK_INBOUND_RECEIPTS_RETENTION_DAYS,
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
 * In-flight `received` and `processing` ingestions are always preserved. The full
 * eligibility predicate is repeated on the outer DELETE so any row whose state changed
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

/**
 * Deletes one bounded batch of completed inbound webhook deduplication receipts
 * (`dispatch_queued = true`, `received_event_published = true`, no active delivery claim)
 * whose `created_at` timestamp is strictly older than `cutoff`.
 */
export async function deleteCompletedWebhookInboundReceiptsBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
  },
): Promise<number> {
  const { cutoff, batchSize } = options
  const result = await em.execute(
    `delete from webhook_inbound_receipts
     where id in (
       select id from webhook_inbound_receipts
       where dispatch_queued = true
         and received_event_published = true
         and delivery_claim_token is null
         and created_at < ?
       limit ?
     )
       and dispatch_queued = true
       and received_event_published = true
       and delivery_claim_token is null
       and created_at < ?`,
    [cutoff, batchSize, cutoff],
    'run',
  )
  return extractAffectedRowCount(result as RetentionMutationResult)
}

/**
 * Clears one bounded batch of expired `previous_secret` values on `webhooks` once the
 * configured secret-rotation grace window has elapsed.
 */
export async function clearExpiredWebhookPreviousSecretsBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    now: Date
    batchSize: number
  },
): Promise<number> {
  const { cutoff, now, batchSize } = options
  const result = await em.execute(
    `update webhooks
     set previous_secret = null,
         previous_secret_set_at = null,
         updated_at = ?
     where id in (
       select id from webhooks
       where previous_secret is not null
         and (previous_secret_set_at is null or previous_secret_set_at < ?)
       limit ?
     )
       and previous_secret is not null
       and (previous_secret_set_at is null or previous_secret_set_at < ?)`,
    [now, cutoff, batchSize, cutoff],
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
  const inboundReceiptsWindowDays = readWebhookInboundReceiptsRetentionDays({
    env: options.env,
    logger: activeLogger,
  })
  const rotationGraceMs = resolveWebhookSecretRotationGraceMs({ env: options.env })
  const expiredSecretCutoff = new Date(now.getTime() - rotationGraceMs)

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
      {
        table: WEBHOOK_INBOUND_RECEIPTS_TABLE,
        action: 'delete',
        windowDays: inboundReceiptsWindowDays,
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em: txEm, batchSize: limit, cutoff }) => {
          if (!cutoff) return 0
          return deleteCompletedWebhookInboundReceiptsBatch(txEm, { cutoff, batchSize: limit })
        },
      },
      {
        table: WEBHOOKS_TABLE,
        action: 'clear',
        cutoff: expiredSecretCutoff,
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em: txEm, batchSize: limit, cutoff }) => {
          if (!cutoff) return 0
          return clearExpiredWebhookPreviousSecretsBatch(txEm, { cutoff, now, batchSize: limit })
        },
      },
    ],
  })
}

export async function registerWebhooksRetentionSchedule(
  container: RetentionScheduleContainer | null | undefined,
  options?: RetentionScheduleTransactionOptions,
): Promise<RegisterRetentionScheduleResult> {
  const [result] = await registerModuleRetentionSchedules(
    container,
    WEBHOOKS_MODULE_ID,
    privacy,
    options,
  )
  return result
}
