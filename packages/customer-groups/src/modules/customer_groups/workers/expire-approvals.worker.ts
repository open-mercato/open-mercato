import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { expirePendingApprovals } from '../lib/expireApprovals'
import { CUSTOMER_GROUPS_EXPIRE_APPROVALS_QUEUE } from '../lib/queues'
import type { PortalApprovalRbac } from '../lib/approvalPortalAudience'

const logger = createLogger('customer_groups').child({ component: 'expire-approvals-worker' })

export type ExpireApprovalsTickPayload = {
  scope?: { tenantId?: string | null }
  tenantId?: string | null
}

export const metadata: WorkerMeta = {
  queue: CUSTOMER_GROUPS_EXPIRE_APPROVALS_QUEUE,
  id: 'customer_groups:expire-approvals',
  concurrency: 1,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

export default async function handle(job: QueuedJob<ExpireApprovalsTickPayload>, ctx: HandlerContext): Promise<void> {
  const raw = (job?.payload ?? {}) as ExpireApprovalsTickPayload
  const tenantId = raw.scope?.tenantId ?? raw.tenantId ?? null
  if (!tenantId) {
    logger.warn('customer_groups:expire-approvals skipping tick: payload has no tenantId', { payload: raw })
    return
  }

  try {
    const em = ctx.resolve<EntityManager>('em').fork()
    const rbac = tryResolve<PortalApprovalRbac>(ctx, 'customerRbacService') ?? null
    const result = await expirePendingApprovals({ em, rbac, tenantId })
    if (result.expiredCount > 0) {
      logger.info('customer_groups:expire-approvals expired approvals', { tenantId, ...result })
    }
  } catch (error) {
    logger.error('customer_groups:expire-approvals tick failed', { tenantId, err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'customer_groups', code: 'customer_groups.expire_approvals.failed' })
    throw error
  }
}
