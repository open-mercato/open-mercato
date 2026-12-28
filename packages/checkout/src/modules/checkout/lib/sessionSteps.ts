import type { CheckoutSession, CheckoutSessionStep } from '../data/entities'

export const CHECKOUT_SESSION_STEPS = ['contact', 'addresses', 'delivery', 'payment', 'review'] as const satisfies readonly CheckoutSessionStep[]

export type CheckoutSessionStepState = Pick<
  CheckoutSession,
  'status' | 'step' | 'email' | 'shippingAddress' | 'billingAddress' | 'billingSameAsShipping' | 'shippingMethod' | 'paymentMethodCode'
>

function hasValue(value: unknown): boolean {
  if (value === null || value === undefined) return false
  if (typeof value === 'string') return value.trim().length > 0
  return true
}

function stepIndex(step: CheckoutSessionStep): number {
  return CHECKOUT_SESSION_STEPS.indexOf(step)
}

/**
 * §5.2: what each step needs before the buyer may leave it forward. `review` is left only by
 * submit, so it never blocks a move.
 */
export function isStepComplete(session: CheckoutSessionStepState, step: CheckoutSessionStep): boolean {
  switch (step) {
    case 'contact':
      return hasValue(session.email)
    case 'addresses':
      return hasValue(session.shippingAddress) && (session.billingSameAsShipping || hasValue(session.billingAddress))
    case 'delivery':
      return hasValue(session.shippingMethod)
    case 'payment':
      return hasValue(session.paymentMethodCode)
    case 'review':
      return true
  }
}

/** Every step is required in Release 5 (§5.2, D-CH1b-2: no skipping for a known buyer yet). */
export function requiredSteps(): CheckoutSessionStep[] {
  return [...CHECKOUT_SESSION_STEPS]
}

/** The steps whose §5.2 requirement is met. `review` has none of its own: submit completes it. */
export function completedSteps(session: CheckoutSessionStepState): CheckoutSessionStep[] {
  return CHECKOUT_SESSION_STEPS.filter((step) => step !== 'review' && isStepComplete(session, step))
}

/**
 * Forward over every step from the current one up to the target's predecessor; backward and
 * the same step are always valid. `incomplete` lists the blocking steps in step order.
 */
export function validateStepMove(
  session: CheckoutSessionStepState,
  to: CheckoutSessionStep,
): { incomplete: CheckoutSessionStep[] } {
  const from = stepIndex(session.step)
  const target = stepIndex(to)
  if (target <= from) return { incomplete: [] }
  const incomplete = CHECKOUT_SESSION_STEPS.slice(from, target).filter((step) => !isStepComplete(session, step))
  return { incomplete }
}

/** Every earlier step, plus each later step whose preceding steps from the current one are complete. */
export function availableTransitions(session: CheckoutSessionStepState): CheckoutSessionStep[] {
  if (session.status !== 'open') return []
  return CHECKOUT_SESSION_STEPS.filter((step) => step !== session.step && validateStepMove(session, step).incomplete.length === 0)
}
