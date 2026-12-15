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

export const PAYMENT_GATEWAYS_MODULE_ID = 'payment_gateways'
export const GATEWAY_TRANSACTIONS_TABLE = 'gateway_transactions'
export const PAYMENT_GATEWAYS_RETENTION_WORKER_ID = 'payment_gateways:retention-prune'
export const PAYMENT_GATEWAYS_RETENTION_SCHEDULE_KEY = 'payment_gateways:retention-prune'

export const GATEWAY_TRANSACTIONS_RETENTION_ENV_VAR =
  'OM_PAYMENT_GATEWAYS_GATEWAY_TRANSACTIONS_RETENTION_DAYS'
export const DEFAULT_GATEWAY_TRANSACTIONS_RETENTION_DAYS = 90

export const CLEARABLE_GATEWAY_TRANSACTION_STATUSES = ['failed', 'cancelled', 'expired'] as const

const logger = createLogger(PAYMENT_GATEWAYS_MODULE_ID).child({ component: 'retention' })

export function readGatewayTransactionsRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    GATEWAY_TRANSACTIONS_RETENTION_ENV_VAR,
    DEFAULT_GATEWAY_TRANSACTIONS_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

type PaymentGatewaysRetentionContinuationProducer = Pick<
  Queue<RetentionPrunePayload>,
  'name' | 'enqueue'
>

let continuationQueue: PaymentGatewaysRetentionContinuationProducer | null = null

export function getPaymentGatewaysRetentionContinuationQueue(): PaymentGatewaysRetentionContinuationProducer {
  continuationQueue ??= createRoutedQueueProducer<RetentionPrunePayload>(
    RETENTION_PRUNE_QUEUE,
    {
      concurrency: 1,
      coalesceBy: retentionPruneCoalesceKey,
    },
  )
  return continuationQueue
}

export function resetPaymentGatewaysRetentionContinuationQueueForTests(): void {
  continuationQueue = null
}

/**
 * Clears one bounded batch of provider session payloads (`gateway_metadata`,
 * `client_secret`, `redirect_url`) on unpaid terminal gateway transactions
 * (`failed`, `cancelled`, `expired`) whose `updated_at` timestamp is strictly
 * older than `cutoff` and that still carry at least one non-null payload column.
 *
 * Rows stay in place with all payment amounts, identifiers, statuses, webhook
 * evidence, reconciliation state, requested refunds, and operation retry rows
 * preserved. Active and settled statuses (`pending`, `authorized`, `captured`,
 * `partially_captured`, `refunded`, `partially_refunded`, `unknown`) are never
 * touched, and `gateway_payment_operations`, `gateway_session_initializations`,
 * and `gateway_webhook_events` are untouched.
 *
 * The full eligibility predicate (including the non-null guard) is repeated on
 * the outer UPDATE so any row that changed concurrently after selection is left
 * alone and repeated runs are exact no-ops.
 */
export async function clearTerminalGatewayTransactionPayloadsBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
  },
): Promise<number> {
  const { cutoff, batchSize } = options
  const result = await em.execute(
    `update gateway_transactions
     set gateway_metadata = null,
         client_secret = null,
         redirect_url = null
     where id in (
       select id from gateway_transactions
       where unified_status in ('failed', 'cancelled', 'expired')
         and updated_at < ?
         and (
           gateway_metadata is not null
           or client_secret is not null
           or redirect_url is not null
         )
       limit ?
     )
       and unified_status in ('failed', 'cancelled', 'expired')
       and updated_at < ?
       and (
         gateway_metadata is not null
         or client_secret is not null
         or redirect_url is not null
       )`,
    [cutoff, batchSize, cutoff],
    'run',
  )
  return extractAffectedRowCount(result as RetentionMutationResult)
}

export interface PrunePaymentGatewaysOperationalDataOptions {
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

export async function prunePaymentGatewaysOperationalData(
  options: PrunePaymentGatewaysOperationalDataOptions,
): Promise<RunRetentionModulePruneResult> {
  const now = options.now ?? new Date()
  const activeLogger = options.logger ?? logger
  const batchSize = options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE

  const transactionsWindowDays = readGatewayTransactionsRetentionDays({
    env: options.env,
    logger: activeLogger,
  })

  const continuation = options.continuationQueue
    ? {
        queue: options.continuationQueue,
        payload: { module: PAYMENT_GATEWAYS_MODULE_ID },
        coalesceKey: retentionPruneCoalesceKey({ module: PAYMENT_GATEWAYS_MODULE_ID }) ?? undefined,
      }
    : undefined

  return runRetentionModulePrune({
    moduleId: PAYMENT_GATEWAYS_MODULE_ID,
    em: options.em,
    now,
    budgetMs: options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS,
    clock: options.clock,
    continuation,
    logger: activeLogger,
    logReport: options.logReport,
    rules: [
      {
        table: GATEWAY_TRANSACTIONS_TABLE,
        action: 'clear',
        windowDays: transactionsWindowDays,
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em: txEm, batchSize: limit, cutoff }) => {
          if (!cutoff) return 0
          return clearTerminalGatewayTransactionPayloadsBatch(txEm, { cutoff, batchSize: limit })
        },
      },
    ],
  })
}

export async function registerPaymentGatewaysRetentionSchedule(
  container: RetentionScheduleContainer | null | undefined,
  options?: RetentionScheduleTransactionOptions,
): Promise<RegisterRetentionScheduleResult> {
  return registerRetentionSchedule(
    container,
    {
      moduleId: PAYMENT_GATEWAYS_MODULE_ID,
      queue: RETENTION_PRUNE_QUEUE,
      key: PAYMENT_GATEWAYS_RETENTION_SCHEDULE_KEY,
      name: 'Payment gateways operational retention prune',
      description:
        'Clears provider session payloads on failed, cancelled, and expired gateway transactions past their retention window on an installation-wide daily schedule.',
    },
    options,
  )
}
