import type { CheckoutSessionStatus } from '../../data/entities'
import {
  VALID_CHECKOUT_SESSION_TRANSITIONS,
  assertValidCheckoutSessionTransition,
  isValidCheckoutSessionTransition,
} from '../session-status-machine'

const STATUSES: CheckoutSessionStatus[] = [
  'open',
  'awaiting_approval',
  'submitting',
  'awaiting_payment',
  'completed',
  'failed',
  'canceled',
  'expired',
]

const ALLOWED: Array<[CheckoutSessionStatus, CheckoutSessionStatus]> = [
  ['open', 'awaiting_approval'],
  ['open', 'submitting'],
  ['open', 'canceled'],
  ['open', 'expired'],
  ['awaiting_approval', 'open'],
  ['awaiting_approval', 'failed'],
  ['awaiting_approval', 'canceled'],
  ['awaiting_approval', 'expired'],
  ['submitting', 'awaiting_payment'],
  ['submitting', 'completed'],
  ['submitting', 'failed'],
  ['submitting', 'open'],
  ['awaiting_payment', 'completed'],
  ['awaiting_payment', 'failed'],
  ['failed', 'completed'],
]

const allowedKeys = new Set(ALLOWED.map(([from, to]) => `${from}->${to}`))
const pairs = STATUSES.flatMap((from) => STATUSES.map((to) => [from, to] as const))

describe('checkout session status machine', () => {
  it('declares every status', () => {
    expect(Object.keys(VALID_CHECKOUT_SESSION_TRANSITIONS).sort()).toEqual([...STATUSES].sort())
  })

  it.each(pairs)('%s -> %s follows the transition table', (from, to) => {
    const expected = from === to || allowedKeys.has(`${from}->${to}`)
    expect(isValidCheckoutSessionTransition(from, to)).toBe(expected)
    if (expected) {
      expect(() => assertValidCheckoutSessionTransition(from, to)).not.toThrow()
    } else {
      expect(() => assertValidCheckoutSessionTransition(from, to)).toThrow(
        expect.objectContaining({
          status: 409,
          body: expect.objectContaining({ code: 'invalid_session_transition', currentStatus: from, requestedStatus: to }),
        }),
      )
    }
  })

  it('keeps completed, canceled and expired terminal and lets failed be promoted to completed only', () => {
    expect(VALID_CHECKOUT_SESSION_TRANSITIONS.completed).toEqual([])
    expect(VALID_CHECKOUT_SESSION_TRANSITIONS.canceled).toEqual([])
    expect(VALID_CHECKOUT_SESSION_TRANSITIONS.expired).toEqual([])
    expect(VALID_CHECKOUT_SESSION_TRANSITIONS.failed).toEqual(['completed'])
  })
})
