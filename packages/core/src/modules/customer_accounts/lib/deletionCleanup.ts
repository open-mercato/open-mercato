import type { EntityManager } from '@mikro-orm/postgresql'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { CustomerUser } from '../data/entities'
import { emitCustomerAccountsEvent } from '../events'

const logger = createLogger('customer_accounts').child({ component: 'deletion-cleanup' })

export const CUSTOMER_ACCOUNTS_DELETION_CLEANUP_QUEUE = 'customer-accounts-deletion-cleanup'
export const CUSTOMER_ACCOUNTS_DELETION_CLEANUP_SCHEDULE_KEY = 'customer_accounts:reconcile-deletion-cleanups'

export const DELETION_CLEANUP_LEASE_MS = 30_000
export const DELETION_CLEANUP_BASE_BACKOFF_SECONDS = 5
export const DELETION_CLEANUP_MAX_BACKOFF_SECONDS = 300
export const DELETION_CLEANUP_MAX_ATTEMPTS = 20

export type UserDeletionCleanupIntent = {
  id: string
  email: string
  tenantId: string
  organizationId: string
  payloadTenantId?: string
  payloadOrganizationId?: string | null
  deletedBy?: string | null
  attempts?: number
}

export type ReconcilePendingUserDeletionCleanupsResult = {
  processed: number
  succeeded: number
  failed: number
}

type PendingDeletionCleanupRow = {
  id: string
  tenant_id: string
  organization_id: string
  deletion_cleanup_deleted_by: string | null
  deletion_cleanup_attempts: number
}

type DeletionCleanupDatabase = {
  customer_users: {
    id: string
    tenant_id: string
    organization_id: string
    deletion_cleanup_pending_at: Date | null
    deletion_cleanup_deleted_by: string | null
    deletion_cleanup_next_attempt_at: Date | null
    deletion_cleanup_attempts: number
  }
}

export function erasedEmailForCustomerUser(userId: string): string {
  return `erased+${userId}@erased.invalid`
}

export function computeDeletionCleanupBackoffSeconds(attempts: number): number {
  const safeAttempts = Math.max(0, Math.min(10, Math.floor(attempts)))
  return Math.min(
    DELETION_CLEANUP_MAX_BACKOFF_SECONDS,
    DELETION_CLEANUP_BASE_BACKOFF_SECONDS * (2 ** safeAttempts),
  )
}

export async function dispatchUserDeletionCleanup(
  em: EntityManager,
  intent: UserDeletionCleanupIntent,
  options?: { now?: Date; rethrowOnError?: boolean },
): Promise<boolean> {
  const eventPayload = {
    id: intent.id,
    email: intent.email,
    tenantId: intent.payloadTenantId ?? intent.tenantId,
    organizationId: intent.payloadOrganizationId !== undefined ? intent.payloadOrganizationId : intent.organizationId,
    ...(intent.deletedBy ? { deletedBy: intent.deletedBy } : {}),
  }

  try {
    await emitCustomerAccountsEvent(
      'customer_accounts.user.deleted',
      eventPayload,
      {
        ...organizationEventScope({ tenantId: intent.tenantId, organizationId: intent.organizationId }),
        persistent: true,
      },
    )
  } catch (err: unknown) {
    const now = options?.now ?? new Date()
    const priorAttempts = Math.max(0, Math.floor(intent.attempts ?? 0))
    const nextAttempts = priorAttempts + 1
    const backoffSeconds = computeDeletionCleanupBackoffSeconds(priorAttempts)
    const nextAttemptAt = options?.rethrowOnError
      ? now
      : new Date(now.getTime() + backoffSeconds * 1000)

    const attributes = {
      userId: intent.id,
      tenantId: intent.tenantId,
      organizationId: intent.organizationId,
      attempts: nextAttempts,
    }
    logger.error('Failed to enqueue persistent customer_accounts.user.deleted cleanup event', { err, ...attributes })
    reportTelemetryError(err, {
      module: 'customer_accounts',
      code: 'customer_accounts.deletion_cleanup_enqueue_failed',
      attributes,
    })

    if (nextAttempts >= DELETION_CLEANUP_MAX_ATTEMPTS) {
      logger.error('Dead-lettered customer user deletion cleanup after maximum attempts', attributes)
      reportTelemetryError(err, {
        module: 'customer_accounts',
        code: 'customer_accounts.deletion_cleanup_dead_lettered',
        attributes,
      })
    }

    if (typeof em?.nativeUpdate === 'function') {
      try {
        await em.nativeUpdate(
          CustomerUser,
          {
            id: intent.id,
            tenantId: intent.tenantId,
            organizationId: intent.organizationId,
            deletionCleanupPendingAt: { $ne: null },
          },
          {
            deletionCleanupAttempts: nextAttempts,
            deletionCleanupNextAttemptAt: nextAttemptAt,
          },
        )
      } catch (updateError: unknown) {
        logger.warn('Failed to update customer user deletion cleanup retry schedule', {
          err: updateError,
          ...attributes,
        })
        reportTelemetryError(updateError, {
          module: 'customer_accounts',
          code: 'customer_accounts.deletion_cleanup_backoff_update_failed',
          attributes,
        })
      }
    }

    if (options?.rethrowOnError) {
      throw err
    }
    return false
  }

  if (typeof em?.nativeUpdate === 'function') {
    try {
      await em.nativeUpdate(
        CustomerUser,
        {
          id: intent.id,
          tenantId: intent.tenantId,
          organizationId: intent.organizationId,
          deletionCleanupPendingAt: { $ne: null },
        },
        {
          deletionCleanupPendingAt: null,
          deletionCleanupDeletedBy: null,
          deletionCleanupNextAttemptAt: null,
          deletionCleanupAttempts: 0,
        },
      )
    } catch (clearError: unknown) {
      logger.warn('Failed to clear pending customer user deletion cleanup intent after enqueue', {
        err: clearError,
        userId: intent.id,
        tenantId: intent.tenantId,
        organizationId: intent.organizationId,
      })
      reportTelemetryError(clearError, {
        module: 'customer_accounts',
        code: 'customer_accounts.deletion_cleanup_clear_failed',
        attributes: {
          userId: intent.id,
          tenantId: intent.tenantId,
          organizationId: intent.organizationId,
        },
      })
    }
  }

  return true
}

export async function reconcilePendingUserDeletionCleanups(
  em: EntityManager,
  options?: { tenantId?: string; allowAllTenants?: boolean; limit?: number; now?: Date },
): Promise<ReconcilePendingUserDeletionCleanupsResult> {
  if (options?.tenantId === undefined && options?.allowAllTenants !== true) {
    throw new Error('[internal] Customer deletion cleanup reconciliation requires tenantId or explicit allowAllTenants')
  }
  const now = options?.now ?? new Date()
  const limit = Math.max(1, Math.min(500, Math.floor(options?.limit ?? 50)))
  const leaseUntil = new Date(now.getTime() + DELETION_CLEANUP_LEASE_MS)
  // Fork to isolate Kysely transaction and unit-of-work state per reconciliation pass.
  const workingEm = typeof em.fork === 'function' ? em.fork() : em
  const db = workingEm.getKysely<DeletionCleanupDatabase>()

  const claimed: PendingDeletionCleanupRow[] = await db.transaction().execute(async (trx) => {
    let query = trx
      .selectFrom('customer_users')
      .select(['id'])
      .where('deletion_cleanup_pending_at', 'is not', null)
      .where('deletion_cleanup_attempts', '<', DELETION_CLEANUP_MAX_ATTEMPTS)
      .where((eb) =>
        eb.or([
          eb('deletion_cleanup_next_attempt_at', 'is', null),
          eb('deletion_cleanup_next_attempt_at', '<=', now),
        ]),
      )
      .orderBy('deletion_cleanup_next_attempt_at', 'asc')
      .orderBy('deletion_cleanup_pending_at', 'asc')
      .orderBy('id', 'asc')
      .limit(limit)
      .forUpdate()
      .skipLocked()

    if (options?.tenantId !== undefined) {
      query = query.where('tenant_id', '=', options.tenantId)
    }

    const dueRows = await query.execute()
    if (dueRows.length === 0) return []

    const ids = dueRows.map((row) => row.id)
    let update = trx
      .updateTable('customer_users')
      .set({ deletion_cleanup_next_attempt_at: leaseUntil })
      .where('id', 'in', ids)
      .where('deletion_cleanup_pending_at', 'is not', null)

    if (options?.tenantId !== undefined) {
      update = update.where('tenant_id', '=', options.tenantId)
    }

    return update
      .returning([
        'id',
        'tenant_id',
        'organization_id',
        'deletion_cleanup_deleted_by',
        'deletion_cleanup_attempts',
      ])
      .execute()
  })

  let succeeded = 0
  let failed = 0
  for (const row of claimed) {
    const ok = await dispatchUserDeletionCleanup(
      workingEm,
      {
        id: row.id,
        email: erasedEmailForCustomerUser(row.id),
        tenantId: row.tenant_id,
        organizationId: row.organization_id,
        deletedBy: row.deletion_cleanup_deleted_by,
        attempts: row.deletion_cleanup_attempts,
      },
      { now, rethrowOnError: false },
    )
    if (ok) succeeded += 1
    else failed += 1
  }

  return {
    processed: claimed.length,
    succeeded,
    failed,
  }
}
