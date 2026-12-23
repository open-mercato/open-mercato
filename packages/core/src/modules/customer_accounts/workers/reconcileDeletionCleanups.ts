import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { isDatabaseRuntimeEnabled } from '@open-mercato/shared/lib/db/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { runCustomerMaintenanceTenant } from '../database'
import {
  CUSTOMER_ACCOUNTS_DELETION_CLEANUP_QUEUE,
  CUSTOMER_ACCOUNTS_DELETION_CLEANUP_SCHEDULE_KEY,
  reconcilePendingUserDeletionCleanups,
} from '../lib/deletionCleanup'
import { CUSTOMER_ACCOUNTS_MODULE_ID, isValidCustomerAccountsCleanupPayload } from '../lib/retention'

export const metadata: WorkerMeta = {
  queue: CUSTOMER_ACCOUNTS_DELETION_CLEANUP_QUEUE,
  id: CUSTOMER_ACCOUNTS_DELETION_CLEANUP_SCHEDULE_KEY,
  concurrency: 1,
}

const logger = createLogger(CUSTOMER_ACCOUNTS_MODULE_ID).child({
  component: 'reconcile-deletion-cleanups',
})

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

export default async function handle(job: QueuedJob, ctx: HandlerContext): Promise<void> {
  if (!isValidCustomerAccountsCleanupPayload(job?.payload)) {
    logger.warn('Skipping customer deletion cleanup reconciliation due to invalid payload', {
      queue: CUSTOMER_ACCOUNTS_DELETION_CLEANUP_QUEUE,
    })
    return
  }

  const em = ctx.resolve<EntityManager>('em')
  const now = new Date()

  if (!isDatabaseRuntimeEnabled()) {
    const result = await reconcilePendingUserDeletionCleanups(em, {
      allowAllTenants: true,
      now,
    })
    if (result.processed > 0) {
      logger.info('Reconciled pending customer user deletion cleanups', result)
    }
    return
  }

  const tenants: unknown = await em.getConnection().execute(
    'select distinct tenant_id from customer_users where deletion_cleanup_pending_at is not null',
  )
  if (!Array.isArray(tenants)) {
    throw new Error('[internal] Invalid customer deletion cleanup tenant discovery result')
  }

  for (const row of tenants as Array<{ tenant_id: string }>) {
    try {
      const result = await runCustomerMaintenanceTenant(
        { tenantId: row.tenant_id },
        ctx,
        (container) =>
          reconcilePendingUserDeletionCleanups(container.resolve<EntityManager>('em'), {
            tenantId: row.tenant_id,
            now,
          }),
      )
      if (result.processed > 0) {
        logger.info('Reconciled pending customer user deletion cleanups for tenant', {
          tenantId: row.tenant_id,
          ...result,
        })
      }
    } catch {
      getTelemetryRuntime()?.reportError(
        new Error('[internal] Customer deletion cleanup tenant failed binding validation or execution'),
        {
          module: CUSTOMER_ACCOUNTS_MODULE_ID,
          code: 'customer_accounts.deletion_cleanup_tenant_failed',
        },
      )
    }
  }
}
