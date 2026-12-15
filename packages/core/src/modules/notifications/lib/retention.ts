import type { EntityManager } from '@mikro-orm/postgresql'
import { createRoutedQueueProducer, type Queue } from '@open-mercato/queue'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  DEFAULT_RETENTION_BATCH_SIZE,
  DEFAULT_RETENTION_BUDGET_MS,
  RETENTION_PRUNE_QUEUE,
  retentionPruneCoalesceKey,
  runRetentionModulePrune,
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
  readRetentionDays,
  type ReadRetentionWindowOptions,
} from '@open-mercato/shared/lib/retention/windows'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { NOTIFICATION_RESOURCE_KIND } from './routeHelpers'

export const NOTIFICATIONS_MODULE_ID = 'notifications'
export const NOTIFICATIONS_TABLE = 'notifications'
export const NOTIFICATIONS_RETENTION_WORKER_ID = 'notifications:retention-prune'
export const NOTIFICATIONS_RETENTION_SCHEDULE_KEY = 'notifications:retention-prune'

export const NOTIFICATIONS_RETENTION_ENV_VAR = 'OM_NOTIFICATIONS_NOTIFICATIONS_RETENTION_DAYS'
export const DEFAULT_NOTIFICATIONS_RETENTION_DAYS = 90

export const RESOLVED_NOTIFICATION_STATUSES = ['read', 'actioned', 'dismissed'] as const
export const ACTIVE_NOTIFICATION_STATUSES = ['unread'] as const

const logger = createLogger(NOTIFICATIONS_MODULE_ID).child({ component: 'retention' })

export interface NotificationRetentionAffectedScope {
  tenantId: string
  organizationId: string | null
}

export interface NotificationRetentionCacheContainer {
  resolve: <T = unknown>(name: string) => T
}

export interface DeleteNotificationsBatchResult {
  affected: number
  affectedScopes: NotificationRetentionAffectedScope[]
}

export function readNotificationsRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    NOTIFICATIONS_RETENTION_ENV_VAR,
    DEFAULT_NOTIFICATIONS_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

type NotificationsRetentionContinuationProducer = Pick<
  Queue<RetentionPrunePayload>,
  'name' | 'enqueue'
>

let continuationQueue: NotificationsRetentionContinuationProducer | null = null

export function getNotificationsRetentionContinuationQueue(): NotificationsRetentionContinuationProducer {
  continuationQueue ??= createRoutedQueueProducer<RetentionPrunePayload>(
    RETENTION_PRUNE_QUEUE,
    {
      concurrency: 1,
      coalesceBy: retentionPruneCoalesceKey,
    },
  )
  return continuationQueue
}

export function resetNotificationsRetentionContinuationQueueForTests(): void {
  continuationQueue = null
}

function scopeKey(scope: NotificationRetentionAffectedScope): string {
  return `${scope.tenantId}\0${scope.organizationId ?? ''}`
}

function collectAffectedScopes(
  rows: ReadonlyArray<{ tenant_id?: unknown; organization_id?: unknown }>,
  target: Map<string, NotificationRetentionAffectedScope>,
): void {
  for (const row of rows) {
    if (typeof row.tenant_id !== 'string' || row.tenant_id.length === 0) continue
    const organizationId = typeof row.organization_id === 'string' && row.organization_id.length > 0
      ? row.organization_id
      : null
    const scope: NotificationRetentionAffectedScope = {
      tenantId: row.tenant_id,
      organizationId,
    }
    target.set(scopeKey(scope), scope)
  }
}

/**
 * Deletes one bounded batch of eligible notifications:
 * - resolved notifications (`read`, `actioned`, `dismissed`) whose `created_at` is
 *   strictly older than `cutoff`, OR
 * - notifications of any status (including `unread`) whose `expires_at` is set and
 *   strictly older than `cutoff`.
 *
 * Unread notifications without an expiration past the window, young resolved rows, and
 * unrelated delivery/catalogue objects (`notification_types`, `notification_type_overrides`,
 * `notification_preferences`) are never touched. The full eligibility predicate is repeated
 * on the outer DELETE so any row that changed state concurrently after candidate selection
 * is left alone, and `RETURNING tenant_id, organization_id` captures only the exact scopes
 * whose committed rows were deleted for post-commit cache invalidation.
 */
export async function deleteExpiredOrResolvedNotificationsBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
  },
): Promise<DeleteNotificationsBatchResult> {
  const { cutoff, batchSize } = options
  const rawRows = await em.execute(
    `delete from notifications
     where id in (
       select id from (
         (
           select id from notifications
           where status in ('read', 'actioned', 'dismissed')
             and created_at < ?
           limit ?
         )
         union
         (
           select id from notifications
           where expires_at is not null
             and expires_at < ?
           limit ?
         )
       ) as candidates
       limit ?
     )
       and (
         (status in ('read', 'actioned', 'dismissed') and created_at < ?)
         or (expires_at is not null and expires_at < ?)
       )
     returning tenant_id, organization_id`,
    [cutoff, batchSize, cutoff, batchSize, batchSize, cutoff, cutoff],
    'all',
  )

  const rows = Array.isArray(rawRows)
    ? (rawRows as Array<{ tenant_id?: unknown; organization_id?: unknown }>)
    : []
  const scopes = new Map<string, NotificationRetentionAffectedScope>()
  collectAffectedScopes(rows, scopes)

  return {
    affected: rows.length,
    affectedScopes: Array.from(scopes.values()),
  }
}

/**
 * Invalidates notification read caches (`GET /api/notifications` and
 * `GET /api/notifications/unread-count`, tagged under `notifications.notification`
 * per tenant + organization / tenant-wide collection tags for every affected user)
 * once per distinct affected `(tenantId, organizationId)` scope, matching
 * `notificationService.cleanupExpired()` and `deleteBySource()`.
 */
export async function invalidateNotificationRetentionCaches(
  container: NotificationRetentionCacheContainer | null | undefined,
  affectedScopes: readonly NotificationRetentionAffectedScope[],
  activeLogger: RetentionPruneLogger = logger,
): Promise<number> {
  if (!container || affectedScopes.length === 0) return 0

  const deduped = new Map<string, NotificationRetentionAffectedScope>()
  for (const scope of affectedScopes) {
    deduped.set(scopeKey(scope), {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId ?? null,
    })
  }

  let invalidatedCount = 0
  for (const scope of deduped.values()) {
    try {
      await invalidateCrudCache(
        container as Parameters<typeof invalidateCrudCache>[0],
        NOTIFICATION_RESOURCE_KIND,
        {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
        },
        scope.tenantId,
        'deleted',
      )
      invalidatedCount += 1
    } catch (error) {
      activeLogger.error('Failed to invalidate notification cache after retention prune', {
        moduleId: NOTIFICATIONS_MODULE_ID,
        err: error,
      })
      reportTelemetryError(error, {
        module: NOTIFICATIONS_MODULE_ID,
        code: 'notifications.retention_cache_invalidate_failed',
      })
    }
  }

  return invalidatedCount
}

export interface PruneNotificationsOperationalDataOptions {
  em: EntityManager
  container?: NotificationRetentionCacheContainer | null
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

export interface PruneNotificationsOperationalDataResult extends RunRetentionModulePruneResult {
  affectedScopes: NotificationRetentionAffectedScope[]
  invalidatedScopeCount: number
}

export async function pruneNotificationsOperationalData(
  options: PruneNotificationsOperationalDataOptions,
): Promise<PruneNotificationsOperationalDataResult> {
  const now = options.now ?? new Date()
  const activeLogger = options.logger ?? logger
  const batchSize = options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE

  const windowDays = readNotificationsRetentionDays({
    env: options.env,
    logger: activeLogger,
  })

  const continuation = options.continuationQueue
    ? {
        queue: options.continuationQueue,
        payload: { module: NOTIFICATIONS_MODULE_ID },
        coalesceKey: retentionPruneCoalesceKey({ module: NOTIFICATIONS_MODULE_ID }) ?? undefined,
      }
    : undefined

  const committedAffectedScopes = new Map<string, NotificationRetentionAffectedScope>()

  const pruneResult = await runRetentionModulePrune({
    moduleId: NOTIFICATIONS_MODULE_ID,
    em: options.em,
    now,
    budgetMs: options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS,
    clock: options.clock,
    continuation,
    logger: activeLogger,
    logReport: options.logReport,
    rules: [
      {
        table: NOTIFICATIONS_TABLE,
        action: 'delete',
        windowDays,
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em: txEm, batchSize: limit, cutoff }) => {
          if (!cutoff) return 0
          const batchResult = await deleteExpiredOrResolvedNotificationsBatch(txEm, {
            cutoff,
            batchSize: limit,
          })
          for (const scope of batchResult.affectedScopes) {
            committedAffectedScopes.set(scopeKey(scope), scope)
          }
          return batchResult.affected
        },
      },
    ],
  })

  const affectedScopes = Array.from(committedAffectedScopes.values())
  const invalidatedScopeCount = await invalidateNotificationRetentionCaches(
    options.container,
    affectedScopes,
    activeLogger,
  )

  return {
    ...pruneResult,
    affectedScopes,
    invalidatedScopeCount,
  }
}

export async function registerNotificationsRetentionSchedule(
  container: RetentionScheduleContainer | null | undefined,
  options?: RetentionScheduleTransactionOptions,
): Promise<RegisterRetentionScheduleResult> {
  return registerRetentionSchedule(
    container,
    {
      moduleId: NOTIFICATIONS_MODULE_ID,
      queue: RETENTION_PRUNE_QUEUE,
      key: NOTIFICATIONS_RETENTION_SCHEDULE_KEY,
      name: 'Notifications operational retention prune',
      description:
        'Prunes resolved and expired notifications past their retention window on an installation-wide daily schedule.',
    },
    options,
  )
}
