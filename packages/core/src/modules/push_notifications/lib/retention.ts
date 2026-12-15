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
import type { PushDeliveryStatus } from '../data/entities'

export const PUSH_NOTIFICATIONS_MODULE_ID = 'push_notifications'
export const PUSH_NOTIFICATION_DELIVERIES_TABLE = 'push_notification_deliveries'
export const PUSH_NOTIFICATIONS_RETENTION_WORKER_ID = 'push_notifications:retention-prune'
export const PUSH_NOTIFICATIONS_RETENTION_SCHEDULE_KEY = 'push_notifications:retention-prune'

export const PUSH_NOTIFICATION_DELIVERIES_RETENTION_ENV_VAR =
  'OM_PUSH_NOTIFICATIONS_PUSH_NOTIFICATION_DELIVERIES_RETENTION_DAYS'
export const DEFAULT_PUSH_NOTIFICATION_DELIVERIES_RETENTION_DAYS = 30

export const TERMINAL_PUSH_DELIVERY_STATUSES: readonly PushDeliveryStatus[] = [
  'sent',
  'failed',
  'skipped',
  'expired',
] as const

const logger = createLogger(PUSH_NOTIFICATIONS_MODULE_ID).child({ component: 'retention' })

export function readPushNotificationDeliveriesRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    PUSH_NOTIFICATION_DELIVERIES_RETENTION_ENV_VAR,
    DEFAULT_PUSH_NOTIFICATION_DELIVERIES_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

type PushNotificationsRetentionContinuationProducer = Pick<Queue<RetentionPrunePayload>, 'name' | 'enqueue'>

let continuationQueue: PushNotificationsRetentionContinuationProducer | null = null

export function getPushNotificationsRetentionContinuationQueue(): PushNotificationsRetentionContinuationProducer {
  continuationQueue ??= createRoutedQueueProducer<RetentionPrunePayload>(
    RETENTION_PRUNE_QUEUE,
    {
      concurrency: 1,
      coalesceBy: retentionPruneCoalesceKey,
    },
  )
  return continuationQueue
}

export function resetPushNotificationsRetentionContinuationQueueForTests(): void {
  continuationQueue = null
}

/**
 * Deletes one bounded batch of terminal push notification delivery rows (`sent`,
 * `failed`, `skipped`, or `expired`) whose `updated_at` is strictly older than
 * `cutoff`.
 *
 * Non-terminal deliveries (`pending`, including retryable rows with `next_retry_at`,
 * and in-flight `sending` rows) are never eligible. The full eligibility predicate
 * is repeated on the outer DELETE so a row whose state or `updated_at` changed
 * concurrently after selection is left alone.
 */
export async function deleteExpiredPushNotificationDeliveriesBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
  },
): Promise<number> {
  const { cutoff, batchSize } = options
  const result = await em.execute(
    `delete from push_notification_deliveries
     where id in (
       select id from push_notification_deliveries
       where status in ('sent', 'failed', 'skipped', 'expired')
         and updated_at < ?
       limit ?
     )
       and status in ('sent', 'failed', 'skipped', 'expired')
       and updated_at < ?`,
    [cutoff, batchSize, cutoff],
    'run',
  )
  return extractAffectedRowCount(result as RetentionMutationResult)
}

export interface PrunePushNotificationsOperationalDataOptions {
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

export async function prunePushNotificationsOperationalData(
  options: PrunePushNotificationsOperationalDataOptions,
): Promise<RunRetentionModulePruneResult> {
  const now = options.now ?? new Date()
  const activeLogger = options.logger ?? logger
  const batchSize = options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE

  const windowDays = readPushNotificationDeliveriesRetentionDays({
    env: options.env,
    logger: activeLogger,
  })

  const continuation = options.continuationQueue
    ? {
        queue: options.continuationQueue,
        payload: { module: PUSH_NOTIFICATIONS_MODULE_ID },
        coalesceKey: retentionPruneCoalesceKey({ module: PUSH_NOTIFICATIONS_MODULE_ID }) ?? undefined,
      }
    : undefined

  return runRetentionModulePrune({
    moduleId: PUSH_NOTIFICATIONS_MODULE_ID,
    em: options.em,
    now,
    budgetMs: options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS,
    clock: options.clock,
    continuation,
    logger: activeLogger,
    logReport: options.logReport,
    rules: [
      {
        table: PUSH_NOTIFICATION_DELIVERIES_TABLE,
        action: 'delete',
        windowDays,
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em: txEm, batchSize: limit, cutoff }) => {
          if (!cutoff) return 0
          return deleteExpiredPushNotificationDeliveriesBatch(txEm, { cutoff, batchSize: limit })
        },
      },
    ],
  })
}

/**
 * Registers the system-scoped operational retention cron schedule for
 * `push_notifications`. Called from `setup.ts` (`seedDefaults`) and the
 * `configs.register-retention-schedules` upgrade action.
 *
 * Intentionally omits `isEnabled` via `registerRetentionSchedule` so newly
 * created schedules start enabled and operator-disabled schedules remain
 * disabled across repeated registrations.
 */
export async function registerPushNotificationsRetentionSchedule(
  container: RetentionScheduleContainer | null | undefined,
  options?: RetentionScheduleTransactionOptions,
): Promise<RegisterRetentionScheduleResult> {
  return registerRetentionSchedule(
    container,
    {
      moduleId: PUSH_NOTIFICATIONS_MODULE_ID,
      queue: RETENTION_PRUNE_QUEUE,
      key: PUSH_NOTIFICATIONS_RETENTION_SCHEDULE_KEY,
      name: 'Push notification deliveries retention prune',
      description:
        'Prunes terminal push notification delivery logs on an installation-wide daily schedule.',
    },
    options,
  )
}
