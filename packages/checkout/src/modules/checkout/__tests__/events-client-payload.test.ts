import { projectClientEventPayload } from '@open-mercato/events/client-event-payload'
import { getDeclaredEvent } from '@open-mercato/shared/modules/events'
import { eventsConfig } from '../events'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const LINK_ID = '33333333-3333-4333-8333-333333333333'
const TRANSACTION_ID = '44444444-4444-4444-8444-444444444444'
const TEMPLATE_ID = '55555555-5555-4555-8555-555555555555'
const GATEWAY_TX_ID = 'gw_tx_secret_987654'

const EXPECTED_BROADCAST_EVENTS = [
  'checkout.link.published',
  'checkout.link.locked',
  'checkout.transaction.completed',
  'checkout.transaction.failed',
  'checkout.link.usageLimitReached',
] as const

const FORBIDDEN_CLIENT_FIELDS = [
  'slug',
  'templateId',
  'status',
  'paymentStatus',
  'amount',
  'amountExact',
  'currency',
  'gatewayProvider',
  'gatewayTransactionId',
  'occurredAt',
  'email',
  'firstName',
  'lastName',
  'phone',
  'customerData',
] as const

describe('checkout client event payload projection', () => {
  it('declares an ID-and-scope clientPayloadFields allowlist on every clientBroadcast event', () => {
    const broadcastEvents = eventsConfig.events.filter((event) => event.clientBroadcast === true)
    expect(broadcastEvents.map((event) => event.id)).toEqual([...EXPECTED_BROADCAST_EVENTS])

    for (const event of broadcastEvents) {
      expect(Array.isArray(event.clientPayloadFields)).toBe(true)
      expect(event.clientPayloadFields?.length).toBeGreaterThan(0)
      expect(event.clientPayloadFields).toContain('organizationId')
      expect(event.clientPayloadFields).toContain('tenantId')

      for (const forbidden of FORBIDDEN_CLIENT_FIELDS) {
        expect(event.clientPayloadFields).not.toContain(forbidden)
      }

      const registered = getDeclaredEvent(event.id)
      expect(registered?.clientBroadcast).toBe(true)
      expect(registered?.clientPayloadFields).toEqual(event.clientPayloadFields)
    }
  })

  it.each([
    'checkout.transaction.completed',
    'checkout.transaction.failed',
  ] as const)('projects %s without amount, currency, paymentStatus, gateway details, or slug', (eventId) => {
    const definition = getDeclaredEvent(eventId)
    expect(definition?.clientPayloadFields).toBeDefined()

    const isFailed = eventId.endsWith('.failed')
    const serverPayload: Record<string, unknown> = {
      transactionId: TRANSACTION_ID,
      linkId: LINK_ID,
      templateId: TEMPLATE_ID,
      slug: 'vip-invoice-2026-secret',
      status: isFailed ? 'failed' : 'completed',
      paymentStatus: isFailed ? 'declined' : 'captured',
      amount: 1499.95,
      amountExact: '1499.9500',
      currency: 'EUR',
      gatewayProvider: 'stripe',
      gatewayTransactionId: GATEWAY_TX_ID,
      occurredAt: '2026-12-30T12:00:00.000Z',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    }

    const projected = projectClientEventPayload(serverPayload, definition!.clientPayloadFields!)

    expect(projected).toEqual({
      transactionId: TRANSACTION_ID,
      linkId: LINK_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
    })
    for (const forbidden of FORBIDDEN_CLIENT_FIELDS) {
      expect(projected).not.toHaveProperty(forbidden)
    }
    const serialized = JSON.stringify(projected)
    expect(serialized).not.toContain('1499.95')
    expect(serialized).not.toContain('EUR')
    expect(serialized).not.toContain('stripe')
    expect(serialized).not.toContain(GATEWAY_TX_ID)
    expect(serialized).not.toContain('vip-invoice-2026-secret')
    expect(serialized).not.toContain(TEMPLATE_ID)
    expect(serialized).not.toContain('captured')
    expect(serialized).not.toContain('declined')

    // Server payload stays intact for server-side subscribers and notifications.
    expect(serverPayload.amount).toBe(1499.95)
    expect(serverPayload.amountExact).toBe('1499.9500')
    expect(serverPayload.currency).toBe('EUR')
    expect(serverPayload.gatewayProvider).toBe('stripe')
    expect(serverPayload.gatewayTransactionId).toBe(GATEWAY_TX_ID)
  })

  it.each([
    'checkout.link.published',
    'checkout.link.locked',
    'checkout.link.usageLimitReached',
  ] as const)('projects %s to link id and scope without exposing slug', (eventId) => {
    const definition = getDeclaredEvent(eventId)
    expect(definition?.clientPayloadFields).toBeDefined()

    const serverPayload: Record<string, unknown> = {
      id: LINK_ID,
      slug: 'private-pay-link-slug-77',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    }

    const projected = projectClientEventPayload(serverPayload, definition!.clientPayloadFields!)

    expect(projected).toEqual({
      id: LINK_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
    })
    expect(projected).not.toHaveProperty('slug')
    expect(JSON.stringify(projected)).not.toContain('private-pay-link-slug-77')
    expect(serverPayload.slug).toBe('private-pay-link-slug-77')
  })
})
