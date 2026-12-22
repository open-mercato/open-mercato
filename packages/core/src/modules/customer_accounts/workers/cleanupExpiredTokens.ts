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
  CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_QUEUE,
  CUSTOMER_ACCOUNTS_MODULE_ID,
  enqueueCustomerAccountsRetentionContinuation,
  isValidCustomerAccountsCleanupPayload,
  runCustomerTokensRetentionPrune,
} from '../lib/retention'

export const metadata: WorkerMeta = {
  queue: CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_QUEUE,
  id: 'customer_accounts:cleanup-expired-tokens',
  concurrency: 1,
}

const logger = createLogger(CUSTOMER_ACCOUNTS_MODULE_ID).child({
  component: 'cleanup-expired-tokens',
})

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

export default async function handle(job: QueuedJob, ctx: HandlerContext): Promise<void> {
  if (!isValidCustomerAccountsCleanupPayload(job?.payload)) {
    logger.warn('Skipping customer tokens retention prune due to invalid payload', {
      queue: CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_QUEUE,
    })
    return
  }

  const em = ctx.resolve<EntityManager>('em')
  const now = new Date()

  if (!isDatabaseRuntimeEnabled()) {
    await runCustomerTokensRetentionPrune({
      em,
      now,
      continuation: createCustomerAccountsContinuationConfig(
        CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_QUEUE,
      ),
      logger,
    })
    return
  }

  const tenants: unknown = await em.getConnection().execute(
    'select tenant_id from customer_users union select tenant_id from customer_user_invitations',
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
      const summary = await runCustomerMaintenanceTenant(
        { tenantId: row.tenant_id },
        ctx,
        async (container) => {
          const result = await runCustomerTokensRetentionPrune({
            em: container.resolve<EntityManager>('em'),
            tenantId: row.tenant_id,
            now,
            budget,
            logger,
          })
          if (result.errors.length > 0) {
            throw new Error('[internal] Customer tokens cleanup tenant execution failed')
          }
          return result
        },
      )
      if (summary.hasMore) {
        hasMore = true
      }
    } catch {
      getTelemetryRuntime()?.reportError(
        new Error('[internal] Customer tokens cleanup tenant failed binding validation or execution'),
        {
          module: CUSTOMER_ACCOUNTS_MODULE_ID,
          code: 'customer_accounts.tokens_cleanup_tenant_failed',
        },
      )
    }
  }

  if (hasMore) {
    try {
      await enqueueCustomerAccountsRetentionContinuation(CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_QUEUE)
    } catch (error) {
      logger.error('Failed to enqueue customer tokens retention continuation', { err: error })
      reportTelemetryError(error, {
        module: CUSTOMER_ACCOUNTS_MODULE_ID,
        code: 'retention.continuation_enqueue_failed',
      })
    }
  }
}
