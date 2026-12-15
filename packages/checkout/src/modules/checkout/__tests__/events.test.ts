import { eventsConfig } from '../events'

const SESSION_EVENT_IDS = [
  'checkout.session.created',
  'checkout.session.stepChanged',
  'checkout.session.submitted',
  'checkout.session.completed',
  'checkout.session.failed',
  'checkout.session.cancelled',
  'checkout.session.expired',
  'checkout.session.approvalRequested',
  'checkout.session.approval_approved',
  'checkout.session.approval_rejected',
  'checkout.payment.initiated',
  'checkout.payment.succeeded',
  'checkout.payment.failed',
  'checkout.compensation.executed',
  'checkout.compensation.failed',
  'checkout.cartTemplate.created',
  'checkout.cartTemplate.updated',
  'checkout.cartTemplate.deleted',
  'checkout.cartTemplate.reordered',
]

describe('checkout events', () => {
  const declared = new Map(eventsConfig.events.map((event) => [event.id, event]))

  it('declares every session, payment, compensation and cart-template event of the spec table', () => {
    for (const id of SESSION_EVENT_IDS) {
      expect(declared.has(id)).toBe(true)
    }
    expect(declared.has('checkout.session.canceled')).toBe(false)
  })

  it('never bridges a session event to the browser', () => {
    for (const id of SESSION_EVENT_IDS) {
      expect(declared.get(id)?.clientBroadcast).not.toBe(true)
    }
  })
})
