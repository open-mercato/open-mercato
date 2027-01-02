import type { EntityManager } from '@mikro-orm/postgresql'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { CheckoutSession } from '../data/entities'
import { readCartCheckoutView, type CartCheckoutView } from './cartCheckoutView'
import { writeSessionEvent } from './sessionEvents'

type ResolvingContainer = SoftResolver & { resolve: (name: string) => unknown }

type CartUnlockService = {
  unlock: (input: {
    cartId: string
    tenantId: string
    organizationId: string
    checkoutSessionId: string
    checkoutAttempt: number
  }) => Promise<unknown>
}

export type StaleHolderScope = { tenantId: string; organizationId: string }

type HolderSession = Pick<CheckoutSession, 'status' | 'submitAttempt' | 'submitProgress' | 'failureCode'>

/**
 * §6 "Stale acquisition after a reopen", item 2: a holder is stale only when its session can
 * provably never use that lock again. `failed` at `compensating` and `completed` at
 * `order_confirmed` with a null `failure_code` keep their lock.
 */
export function isStaleCartHolder(session: HolderSession, holderAttempt: number): boolean {
  if (session.submitAttempt !== holderAttempt) return true
  switch (session.status) {
    case 'open':
    case 'awaiting_approval':
    case 'canceled':
    case 'expired':
      return true
    case 'failed':
      return session.submitProgress !== 'compensating'
    case 'completed':
      return session.submitProgress === 'cart_converted' || session.failureCode === 'cart_conversion_lost'
    default:
      return false
  }
}

/**
 * Releases the lock of a stale holder with the holder's own `(checkoutSessionId, checkoutAttempt)`
 * pair, so a live attempt's lock is never touched, and records a `recovery` event on the holder.
 * Returns the cart view to continue with: re-read after a release, the given one otherwise. A
 * failed release is reported and leaves the caller's own guards to answer.
 */
export async function releaseStaleCartHolder(
  container: ResolvingContainer,
  input: { cartId: string; view: CartCheckoutView },
  scope: StaleHolderScope,
): Promise<CartCheckoutView> {
  const { view } = input
  const holderSessionId = view.checkoutSessionId
  const holderAttempt = view.checkoutAttempt
  if (view.status !== 'locked' || !holderSessionId || holderAttempt === null || holderAttempt === undefined) return view

  const cartService = tryResolve<CartUnlockService>(container, 'cartService')
  if (!cartService || typeof cartService.unlock !== 'function') return view

  const em = (container.resolve('em') as EntityManager).fork()
  const holder = await findOneWithDecryption(
    em,
    CheckoutSession,
    { id: holderSessionId, cartId: input.cartId, ...scope, deletedAt: null },
    undefined,
    scope,
  )
  if (!holder || !isStaleCartHolder(holder, holderAttempt)) return view

  try {
    await cartService.unlock({
      cartId: input.cartId,
      ...scope,
      checkoutSessionId: holderSessionId,
      checkoutAttempt: holderAttempt,
    })
  } catch (error) {
    if (!(isCrudHttpError(error) && error.status === 404)) {
      reportTelemetryError(error, {
        module: 'checkout',
        code: 'checkout.stale_holder_release_failed',
        attributes: { sessionId: holderSessionId, attempt: holderAttempt },
      })
      return view
    }
  }

  await writeSessionEvent(em, {
    ...scope,
    sessionId: holderSessionId,
    kind: 'recovery',
    actor: 'system',
    payload: { reason: 'stale_holder', holderSessionId, holderAttempt, status: holder.status },
  })
  return (await readCartCheckoutView(container, { cartId: input.cartId, ...scope })) ?? view
}
