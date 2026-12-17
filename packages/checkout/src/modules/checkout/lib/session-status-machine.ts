import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CheckoutSessionStatus } from '../data/entities'

/**
 * Legal `CheckoutSession` status transitions (§4.1, §6, §7.2, §7.3, §8.2, §9.0, §12). Callers pair
 * the assertion with a conditional write pinned to the observed status, which is the TOCTOU-safe
 * guard. `failed → completed` is the promotion of a session whose order cancellation lost to a
 * confirm (§7.3).
 */
export const VALID_CHECKOUT_SESSION_TRANSITIONS: Record<CheckoutSessionStatus, CheckoutSessionStatus[]> = {
  open: ['awaiting_approval', 'submitting', 'canceled', 'expired'],
  awaiting_approval: ['open', 'failed', 'canceled', 'expired'],
  submitting: ['awaiting_payment', 'completed', 'failed', 'open'],
  awaiting_payment: ['completed', 'failed'],
  completed: [],
  failed: ['completed'],
  canceled: [],
  expired: [],
}

/** Same-state transitions are idempotent no-ops. */
export function isValidCheckoutSessionTransition(
  from: CheckoutSessionStatus,
  to: CheckoutSessionStatus,
): boolean {
  if (from === to) return true
  const allowed = VALID_CHECKOUT_SESSION_TRANSITIONS[from]
  if (!allowed) return false
  return allowed.includes(to)
}

export function assertValidCheckoutSessionTransition(
  from: CheckoutSessionStatus,
  to: CheckoutSessionStatus,
): void {
  if (isValidCheckoutSessionTransition(from, to)) return
  throw new CrudHttpError(409, {
    error: `[internal] Cannot transition checkout session from "${from}" to "${to}"`,
    code: 'invalid_session_transition',
    currentStatus: from,
    requestedStatus: to,
  })
}
