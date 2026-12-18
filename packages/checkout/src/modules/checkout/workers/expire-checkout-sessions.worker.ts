import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { CheckoutSession, type CheckoutSessionStatus } from '../data/entities'
import { emitAfterCommit, writeSessionEvent, type PendingCheckoutEvent } from '../lib/sessionEvents'
import { assertValidCheckoutSessionTransition } from '../lib/session-status-machine'

export const CHECKOUT_EXPIRE_SESSIONS_QUEUE = 'checkout-expire-sessions'

export const DEFAULT_EXPIRE_SESSIONS_BATCH_SIZE = 100

const EXPIRABLE_STATUSES: CheckoutSessionStatus[] = ['open', 'awaiting_approval']

export type ExpireCheckoutSessionsJob = {
  tenantId: string
  organizationId: string
  batchSize?: number
}

export const metadata: WorkerMeta = {
  queue: CHECKOUT_EXPIRE_SESSIONS_QUEUE,
  id: 'checkout:expire-checkout-sessions',
  concurrency: 1,
}

type HandlerContext = JobContext & { resolve: <T = unknown>(name: string) => T }
type ExpiryScope = { tenantId: string; organizationId: string }
type OverdueSession = Pick<CheckoutSession, 'id' | 'status' | 'cartId' | 'expiresAt'>

function readJobPayload(job: QueuedJob<ExpireCheckoutSessionsJob>): ExpiryScope & { batchSize: number } {
  const payload = job.payload
  if (!payload || typeof payload.tenantId !== 'string' || !payload.tenantId || typeof payload.organizationId !== 'string' || !payload.organizationId) {
    throw new Error('[internal] tenantId and organizationId are required in ExpireCheckoutSessionsJob')
  }
  const batchSize = payload.batchSize ?? DEFAULT_EXPIRE_SESSIONS_BATCH_SIZE
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new Error('[internal] batchSize must be a positive safe integer')
  }
  return { tenantId: payload.tenantId, organizationId: payload.organizationId, batchSize }
}

/**
 * §12: moves one overdue session to `expired` with a status CAS pinned to the observed status.
 * Only the CAS winner records `session_expired` and owes `checkout.session.expired`; a session a
 * buyer, a supersede or a submit already moved is skipped. Such sessions hold no pay-link slot and
 * no cart state, so nothing else is released.
 */
export async function expireOneCheckoutSession(
  em: EntityManager,
  session: Pick<OverdueSession, 'id' | 'status' | 'cartId'>,
  scope: ExpiryScope,
): Promise<PendingCheckoutEvent | null> {
  const fromStatus = session.status
  assertValidCheckoutSessionTransition(fromStatus, 'expired')
  return em.fork().transactional(async (tx) => {
    const affected = await tx.nativeUpdate(
      CheckoutSession,
      { id: session.id, ...scope, status: fromStatus },
      { status: 'expired', updatedAt: new Date() },
    )
    if (affected === 0) return null
    await writeSessionEvent(tx, {
      ...scope,
      sessionId: session.id,
      kind: 'session_expired',
      actor: 'system',
      payload: { fromStatus },
    })
    return {
      eventId: 'checkout.session.expired',
      payload: { sessionId: session.id, ...scope, cartId: session.cartId, fromStatus },
    }
  })
}

export default async function handle(job: QueuedJob<ExpireCheckoutSessionsJob>, ctx: HandlerContext): Promise<void> {
  const { batchSize, ...scope } = readJobPayload(job)
  const em = (ctx.resolve('em') as EntityManager).fork()
  const cutoff = new Date()
  const baseFilter: FilterQuery<CheckoutSession> = {
    ...scope,
    deletedAt: null,
    status: { $in: EXPIRABLE_STATUSES },
    expiresAt: { $lt: cutoff },
  }
  let cursor: { expiresAt: Date; id: string } | null = null
  let firstFailure: unknown = null

  while (true) {
    const where: FilterQuery<CheckoutSession> = cursor
      ? {
          $and: [
            baseFilter,
            { $or: [{ expiresAt: { $gt: cursor.expiresAt } }, { expiresAt: cursor.expiresAt, id: { $gt: cursor.id } }] },
          ],
        }
      : baseFilter
    const overdue: OverdueSession[] = await findWithDecryption(
      em,
      CheckoutSession,
      where,
      { limit: batchSize, orderBy: { expiresAt: 'ASC', id: 'ASC' }, fields: ['id', 'status', 'cartId', 'expiresAt'] },
      scope,
    )
    for (const session of overdue) {
      try {
        const event = await expireOneCheckoutSession(em, session, scope)
        if (event) await emitAfterCommit([event])
      } catch (error) {
        firstFailure ??= error
        reportTelemetryError(error, {
          module: 'checkout',
          code: 'checkout.session_expiry_failed',
          attributes: { sessionId: session.id, tenantId: scope.tenantId, organizationId: scope.organizationId },
        })
      }
    }
    if (overdue.length < batchSize) break
    const last = overdue[overdue.length - 1]
    cursor = { expiresAt: last.expiresAt, id: last.id }
  }

  if (firstFailure) throw firstFailure
}
