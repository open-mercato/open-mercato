import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { CART_EXPIRE_QUEUE } from '../lib/queues'
import { resolveCartApprovalServiceBestEffort } from '../lib/approvalLifecycle'
import { sweepExpiredCarts, sweepExpiredProposals, type CartCodeServiceLike, type CartSweepOptions, type CartSweepResult, type CartSweepScope } from '../lib/sweepers'

const logger = createLogger('cart')

/** See `mark-abandoned.worker.ts`'s `CartSweepTickPayload` doc comment — identical shape. */
export type CartSweepTickPayload = {
  scope?: { tenantId?: string | null }
  tenantId?: string | null
}

export const metadata: WorkerMeta = {
  queue: CART_EXPIRE_QUEUE,
  id: 'cart:expire',
  concurrency: 1,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

type CartExpireSweep = (em: EntityManager, scope: CartSweepScope, now: Date, options: CartSweepOptions) => Promise<CartSweepResult>

const EXPIRE_SWEEPS: Array<{ label: string; sweep: CartExpireSweep }> = [
  { label: 'carts', sweep: sweepExpiredCarts },
  { label: 'proposals', sweep: sweepExpiredProposals },
]

/**
 * Runs the basket sweep and the proposal sweep, each on its own fork: a failure of one never stops the other.
 * The first failure is rethrown once both have run, so the job retries; both sweeps are idempotent.
 */
export default async function handle(job: QueuedJob<CartSweepTickPayload>, ctx: HandlerContext): Promise<void> {
  const raw = (job?.payload ?? {}) as CartSweepTickPayload
  const tenantId = raw.scope?.tenantId ?? raw.tenantId ?? null
  if (!tenantId) {
    logger.warn('cart:expire skipping tick — payload has no tenantId', { payload: raw })
    return
  }

  const rootEm = ctx.resolve('em') as EntityManager
  let codeService: CartCodeServiceLike
  try {
    codeService = ctx.resolve<CartCodeServiceLike>('promotionCodeService')
  } catch (error) {
    logger.error('cart:expire could not resolve promotionCodeService', {
      tenantId,
      error: error instanceof Error ? error.message : String(error),
    })
    throw error
  }
  const approvalService = resolveCartApprovalServiceBestEffort(ctx)
  const now = new Date()
  let firstError: unknown = null

  for (const { label, sweep } of EXPIRE_SWEEPS) {
    try {
      const result = await sweep(rootEm.fork(), { tenantId }, now, { codeService, approvalService })
      if (result.transitioned > 0) {
        logger.info(`cart:expire swept ${label}`, { tenantId, transitioned: result.transitioned })
      }
    } catch (error) {
      logger.error(`cart:expire ${label} sweep failed`, {
        tenantId,
        error: error instanceof Error ? error.message : String(error),
      })
      firstError ??= error
    }
  }

  if (firstError) throw firstError
}
