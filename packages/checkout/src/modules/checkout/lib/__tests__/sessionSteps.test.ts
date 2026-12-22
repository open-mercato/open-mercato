import type { CheckoutSessionStep } from '../../data/entities'
import {
  CHECKOUT_SESSION_STEPS,
  availableTransitions,
  completedSteps,
  isStepComplete,
  requiredSteps,
  validateStepMove,
  type CheckoutSessionStepState,
} from '../sessionSteps'

const address = { addressLine1: 'Main 1', city: 'Warsaw', postalCode: '00-001', country: 'PL' }

const REQUIREMENTS: Record<Exclude<CheckoutSessionStep, 'review'>, Partial<CheckoutSessionStepState>> = {
  contact: { email: 'buyer@example.com' },
  addresses: { shippingAddress: address, billingSameAsShipping: true },
  delivery: { shippingMethod: { deliveryMethodCode: 'flat', cost: '5.00' } },
  payment: { paymentMethodCode: 'stripe' },
}

function sessionWith(step: CheckoutSessionStep, completedPrefix: number): CheckoutSessionStepState {
  const base: CheckoutSessionStepState = {
    status: 'open',
    step,
    email: null,
    shippingAddress: null,
    billingAddress: null,
    billingSameAsShipping: false,
    shippingMethod: null,
    paymentMethodCode: null,
  }
  const filled = CHECKOUT_SESSION_STEPS.slice(0, completedPrefix).filter(
    (entry): entry is Exclude<CheckoutSessionStep, 'review'> => entry !== 'review',
  )
  return filled.reduce<CheckoutSessionStepState>((state, entry) => ({ ...state, ...REQUIREMENTS[entry] }), base)
}

function expectedIncomplete(from: number, to: number, completedPrefix: number): CheckoutSessionStep[] {
  if (to <= from) return []
  const result: CheckoutSessionStep[] = []
  for (let index = from; index < to; index += 1) {
    const step = CHECKOUT_SESSION_STEPS[index]
    if (step !== 'review' && index >= completedPrefix) result.push(step)
  }
  return result
}

describe('sessionSteps', () => {
  it('orders the steps contact → addresses → delivery → payment → review and requires all of them', () => {
    expect(CHECKOUT_SESSION_STEPS).toEqual(['contact', 'addresses', 'delivery', 'payment', 'review'])
    expect(requiredSteps()).toEqual(['contact', 'addresses', 'delivery', 'payment', 'review'])
  })

  describe('the 5×5 move table for every prefix of completed steps', () => {
    for (let completedPrefix = 0; completedPrefix <= 4; completedPrefix += 1) {
      for (let from = 0; from < CHECKOUT_SESSION_STEPS.length; from += 1) {
        for (let to = 0; to < CHECKOUT_SESSION_STEPS.length; to += 1) {
          const fromStep = CHECKOUT_SESSION_STEPS[from]
          const toStep = CHECKOUT_SESSION_STEPS[to]
          it(`${completedPrefix} complete: ${fromStep} → ${toStep}`, () => {
            const session = sessionWith(fromStep, completedPrefix)
            expect(validateStepMove(session, toStep)).toEqual({
              incomplete: expectedIncomplete(from, to, completedPrefix),
            })
          })
        }
      }
    }
  })

  it('lists every incomplete step in step order on a forward jump', () => {
    const session = { ...sessionWith('contact', 0), paymentMethodCode: 'stripe' }
    expect(validateStepMove(session, 'review')).toEqual({ incomplete: ['contact', 'addresses', 'delivery'] })
  })

  it('needs a billing address unless billing is the same as shipping', () => {
    const shippingOnly = { ...sessionWith('addresses', 0), shippingAddress: address }
    expect(isStepComplete(shippingOnly, 'addresses')).toBe(false)
    expect(isStepComplete({ ...shippingOnly, billingAddress: address }, 'addresses')).toBe(true)
    expect(isStepComplete({ ...shippingOnly, billingSameAsShipping: true }, 'addresses')).toBe(true)
  })

  it('treats a blank e-mail as missing and review as never blocking', () => {
    expect(isStepComplete({ ...sessionWith('contact', 0), email: '   ' }, 'contact')).toBe(false)
    expect(isStepComplete(sessionWith('review', 0), 'review')).toBe(true)
  })

  it('reports the completed steps, review excluded', () => {
    expect(completedSteps(sessionWith('contact', 0))).toEqual([])
    expect(completedSteps(sessionWith('delivery', 2))).toEqual(['contact', 'addresses'])
    expect(completedSteps(sessionWith('review', 4))).toEqual(['contact', 'addresses', 'delivery', 'payment'])
  })

  it('offers every earlier step and each later step reachable over complete steps', () => {
    expect(availableTransitions(sessionWith('contact', 0))).toEqual([])
    expect(availableTransitions(sessionWith('contact', 1))).toEqual(['addresses'])
    expect(availableTransitions(sessionWith('addresses', 2))).toEqual(['contact', 'delivery'])
    expect(availableTransitions(sessionWith('delivery', 2))).toEqual(['contact', 'addresses'])
    expect(availableTransitions(sessionWith('contact', 4))).toEqual(['addresses', 'delivery', 'payment', 'review'])
    expect(availableTransitions(sessionWith('review', 4))).toEqual(['contact', 'addresses', 'delivery', 'payment'])
  })

  it('offers no transition once the session left open', () => {
    expect(availableTransitions({ ...sessionWith('addresses', 4), status: 'awaiting_approval' })).toEqual([])
    expect(availableTransitions({ ...sessionWith('addresses', 4), status: 'canceled' })).toEqual([])
  })
})
