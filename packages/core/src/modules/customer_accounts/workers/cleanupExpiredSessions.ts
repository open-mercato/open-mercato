import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { isDatabaseRuntimeEnabled } from '@open-mercato/shared/lib/db/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  createRetentionBudget,
  DEFAULT_RETENTION_BUDGET_MS,
} from '@open-mercato/shared/lib/retention/prune'
import {
  getTelemetryRuntime,
  reportTelemetryError,
} from '@open-mercato/shared/lib/telemetry/runtime'
import { runCustomerMaintenanceTenant } from '../database'
import {
  createCustomerAccountsContinuationConfig,
  CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_QUEUE,
  CUSTOMER_ACCOUNTS_MODULE_ID,
  enqueueCustomerAccountsRetentionContinuation,
  isValidCustomerAccountsCleanupPayload,
  readCustomerSessionsRetentionDays,
  runCustomerSessionsRetentionPrune,
} from '../lib/retention'

export const metadata: WorkerMeta = {
  queue: CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_QUEUE,
  id: 'customer_accounts:cleanup-expired-sessions',
  concurrency: 1,
}

const logger = createLogger(CUSTOMER_ACCOUNTS_MODULE_ID).child({
  component: 'cleanup-expired-sessions',
})

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

export default async function handle(job: QueuedJob, ctx: HandlerContext): Promise<void> {
  if (!isValidCustomerAccountsCleanupPayload(job?.payload)) {
    logger.warn('Skipping customer sessions retention prune due to invalid payload', {
      queue: CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_QUEUE,
    })
    return
  }

  const em = ctx.resolve<EntityManager>('em')
  const now = new Date()

  if (!isDatabaseRuntimeEnabled()) {
    await runCustomerSessionsRetentionPrune({
      em,
      now,
      continuation: createCustomerAccountsContinuationConfig(
        CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_QUEUE,
      ),
      logger,
    })
    return
  }

  if (readCustomerSessionsRetentionDays({ logger }) === null) {
    await runCustomerSessionsRetentionPrune({ em, now, logger })
    return
  }

  const tenants: unknown = await em.getConnection().execute(
    'select distinct users.tenant_id from customer_user_sessions sessions join customer_users users on users.id = sessions.user_id',
  )
  if (!Array.isArray(tenants)) {
    throw new Error('[internal] Invalid customer cleanup tenant discovery result')
  }

  const budget = createRetentionBudget(DEFAULT_RETENTION_BUDGET_MS)
  let hasMore = false

  for (const row of tenants as Array<{ tenant_id: string }>) {
    if (budget.isExhausted()) {
      hasMore = true
      break
    }
    try {
      const result = await runCustomerMaintenanceTenant(
        { tenantId: row.tenant_id },
        ctx,
        (container) =>
          runCustomerSessionsRetentionPrune({
            em: container.resolve<EntityManager>('em'),
            tenantId: row.tenant_id,
            now,
            budget,
            logger,
          }),
      )
      if (result.hasMore) {
        hasMore = true
      }
    } catch {
      getTelemetryRuntime()?.reportError(
        new Error('[internal] Customer sessions cleanup tenant failed binding validation or execution'),
        {
          module: CUSTOMER_ACCOUNTS_MODULE_ID,
          code: 'customer_accounts.sessions_cleanup_tenant_failed',
        },
      )
    }
  }

  if (hasMore) {
    try {
      await enqueueCustomerAccountsRetentionContinuation(CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_QUEUE)
    } catch (error) {
      logger.error('Failed to enqueue customer sessions retention continuation', { err: error })
      reportTelemetryError(error, {
        module: CUSTOMER_ACCOUNTS_MODULE_ID,
        code: 'retention.continuation_enqueue_failed',
        attributes: { table: 'customer_user_sessions', action: 'delete' },
      })
    }
  }
}
