import { CheckoutSessionEvent } from '../../data/entities'
import { redactSessionEventPayload, writeSessionEvent } from '../sessionEvents'

describe('redactSessionEventPayload', () => {
  it('drops PII-named keys recursively and keeps ids, codes, amounts and statuses', () => {
    const redacted = redactSessionEventPayload({
      sessionId: 'session-1',
      status: 'open',
      amount: 10,
      active: true,
      email: 'buyer@example.com',
      phone: '+1-555-0100',
      shippingAddress: { line1: '1 Main St', city: 'Springfield' },
      billingAddress: { line1: '1 Main St' },
      firstName: 'Ada',
      lastName: 'Lovelace',
      cardNumber: '4111111111111111',
      gatewaySecret: 'sk_live_xxx',
      sessionToken: 'plain-token',
      ip: '127.0.0.1',
      userAgent: 'Mozilla/5.0',
      nested: { email: 'nested@example.com', code: 'CODE1' },
      changedKeys: ['email', 'phone'],
      at: new Date('2026-12-14T10:00:00Z'),
      callback: () => undefined,
    })

    expect(redacted).toEqual({
      sessionId: 'session-1',
      status: 'open',
      amount: 10,
      active: true,
      nested: { code: 'CODE1' },
      changedKeys: ['email', 'phone'],
      at: '2026-12-14T10:00:00.000Z',
    })
  })

  it('maps a missing payload to null', () => {
    expect(redactSessionEventPayload(null)).toBeNull()
    expect(redactSessionEventPayload(undefined)).toBeNull()
  })
})

describe('writeSessionEvent', () => {
  it('persists one append-only row with the redacted payload', async () => {
    const em = {
      create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
      persist: jest.fn(),
      flush: jest.fn(async () => undefined),
    }

    await writeSessionEvent(em as never, {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      sessionId: 'session-1',
      kind: 'session_canceled',
      actor: 'buyer',
      payload: { reason: 'buyer', email: 'buyer@example.com' },
    })

    expect(em.create).toHaveBeenCalledWith(CheckoutSessionEvent, {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      sessionId: 'session-1',
      kind: 'session_canceled',
      actor: 'buyer',
      payload: { reason: 'buyer' },
    })
    expect(em.persist).toHaveBeenCalledTimes(1)
    expect(em.flush).toHaveBeenCalledTimes(1)
  })
})
