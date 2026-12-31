import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { DEFAULT_APPROVAL_EXPIRY_DAYS, readApprovalExpiryDays } from '../lib/approvalGate'
import { CART_MARK_ABANDONED_QUEUE } from '../lib/queues'
import { sweepAbandonedCarts, type CartCodeServiceLike } from '../lib/sweepers'

const logger = createLogger('cart')

/**
 * Scheduler tick payload. Fired by the `@open-mercato/scheduler` interval entry registered in
 * `lib/scheduling.ts` (`cart:mark-abandoned:<tenantId>`). The scheduler adds `tenantId` at the
 * top level of the enqueued payload on top of the configured `targetPayload`, so accept either
 * shape (mirrors `push_notifications/workers/reclaim-stuck.worker.ts`).
 */
export type CartSweepTickPayload = {
  scope?: { tenantId?: string | null }
  tenantId?: string | null
}

export const metadata: WorkerMeta = {
  queue: CART_MARK_ABANDONED_QUEUE,
  id: 'cart:mark-abandoned',
  concurrency: 1,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

/** §9a.5: a failing config read keeps the default bound; the sweep still runs. */
async function readApprovalExpiryDaysBestEffort(ctx: HandlerContext, tenantId: string): Promise<number> {
  try {
    return await readApprovalExpiryDays(ctx, tenantId)
  } catch (error) {
    reportTelemetryError(error, { module: 'cart', code: 'cart.approval_expiry_read_failed' })
    return DEFAULT_APPROVAL_EXPIRY_DAYS
  }
}

export default async function handle(job: QueuedJob<CartSweepTickPayload>, ctx: HandlerContext): Promise<void> {
  const raw = (job?.payload ?? {}) as CartSweepTickPayload
  const tenantId = raw.scope?.tenantId ?? raw.tenantId ?? null
  if (!tenantId) {
    logger.warn('cart:mark-abandoned skipping tick — payload has no tenantId', { payload: raw })
    return
  }

  const em = (ctx.resolve('em') as EntityManager).fork()
  try {
    const codeService = ctx.resolve<CartCodeServiceLike>('promotionCodeService')
    const approvalExpiryDays = await readApprovalExpiryDaysBestEffort(ctx, tenantId)
    const result = await sweepAbandonedCarts(em, { tenantId }, new Date(), { codeService, approvalExpiryDays })
    if (result.transitioned > 0) {
      logger.info('cart:mark-abandoned swept carts', { tenantId, transitioned: result.transitioned })
    }
  } catch (error) {
    logger.error('cart:mark-abandoned sweep failed', {
      tenantId,
      error: error instanceof Error ? error.message : String(error),
    })
    throw error
  }
}
