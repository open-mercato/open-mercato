import { projectClientEventPayload } from '@open-mercato/events/client-event-payload'
import { getDeclaredEvent } from '@open-mercato/shared/modules/events'
import { eventsConfig } from '../events'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const WEBHOOK_ID = '33333333-3333-4333-8333-333333333333'
const DELIVERY_ID = '44444444-4444-4444-8444-444444444444'
const INGESTION_ID = '55555555-5555-4555-8555-555555555555'
const EVENT_TYPE = 'sales.order.paid'
const ERROR_MESSAGE = 'connect ECONNREFUSED 10.24.0.8:8443 (internal billing endpoint)'
const SOURCE_KEY = 'stripe_live_billing'
const HANDLER_ID = 'billing:reconcile-payment'

const DELIVERY_EVENT_IDS = [
  'webhooks.delivery.succeeded',
  'webhooks.delivery.failed',
  'webhooks.delivery.exhausted',
] as const

const FORBIDDEN_CLIENT_FIELDS = [
  'errorMessage',
  'eventType',
  'responseStatus',
  'durationMs',
  'willRetry',
  'sourceKey',
  'handlerId',
] as const

describe('webhooks browser SSE event payload projection (#14673)', () => {
  it('declares safe clientPayloadFields allowlists on delivery events and inbound.handler_failed', () => {
    for (const eventId of DELIVERY_EVENT_IDS) {
      const event = eventsConfig.events.find((entry) => entry.id === eventId)
      expect(event?.clientBroadcast).toBe(true)
      expect(event?.clientPayloadFields).toEqual(['deliveryId', 'webhookId', 'organizationId', 'tenantId'])

      for (const forbidden of FORBIDDEN_CLIENT_FIELDS) {
        expect(event?.clientPayloadFields).not.toContain(forbidden)
      }

      const declared = getDeclaredEvent(eventId)
      expect(declared?.clientBroadcast).toBe(true)
      expect(declared?.clientPayloadFields).toEqual(['deliveryId', 'webhookId', 'organizationId', 'tenantId'])
    }

    const inboundFailed = eventsConfig.events.find((entry) => entry.id === 'webhooks.inbound.handler_failed')
    expect(inboundFailed?.clientBroadcast).toBe(true)
    expect(inboundFailed?.clientPayloadFields).toEqual(['ingestionId', 'organizationId', 'tenantId'])

    for (const forbidden of FORBIDDEN_CLIENT_FIELDS) {
      expect(inboundFailed?.clientPayloadFields).not.toContain(forbidden)
    }

    const declaredInboundFailed = getDeclaredEvent('webhooks.inbound.handler_failed')
    expect(declaredInboundFailed?.clientBroadcast).toBe(true)
    expect(declaredInboundFailed?.clientPayloadFields).toEqual(['ingestionId', 'organizationId', 'tenantId'])
  })

  it.each<{
    label: string
    eventId: (typeof DELIVERY_EVENT_IDS)[number]
    serverPayload: Record<string, unknown>
  }>([
    {
      label: 'webhooks.delivery.succeeded',
      eventId: 'webhooks.delivery.succeeded',
      serverPayload: {
        deliveryId: DELIVERY_ID,
        webhookId: WEBHOOK_ID,
        eventType: EVENT_TYPE,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
      },
    },
    {
      label: 'webhooks.delivery.failed (network error)',
      eventId: 'webhooks.delivery.failed',
      serverPayload: {
        deliveryId: DELIVERY_ID,
        webhookId: WEBHOOK_ID,
        eventType: EVENT_TYPE,
        errorMessage: ERROR_MESSAGE,
        durationMs: 142,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        willRetry: true,
      },
    },
    {
      label: 'webhooks.delivery.failed (HTTP status)',
      eventId: 'webhooks.delivery.failed',
      serverPayload: {
        deliveryId: DELIVERY_ID,
        webhookId: WEBHOOK_ID,
        eventType: EVENT_TYPE,
        responseStatus: 502,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        willRetry: true,
      },
    },
    {
      label: 'webhooks.delivery.failed (URL safety failure)',
      eventId: 'webhooks.delivery.failed',
      serverPayload: {
        deliveryId: DELIVERY_ID,
        webhookId: WEBHOOK_ID,
        eventType: EVENT_TYPE,
        errorMessage: ERROR_MESSAGE,
        durationMs: 0,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        willRetry: false,
      },
    },
    {
      label: 'webhooks.delivery.exhausted',
      eventId: 'webhooks.delivery.exhausted',
      serverPayload: {
        deliveryId: DELIVERY_ID,
        webhookId: WEBHOOK_ID,
        eventType: EVENT_TYPE,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        errorMessage: ERROR_MESSAGE,
      },
    },
  ])('projects $label to deliveryId, webhookId, and scope only while keeping server payload intact', ({ eventId, serverPayload }) => {
    const definition = getDeclaredEvent(eventId)
    expect(definition?.clientPayloadFields).toBeDefined()

    const projected = projectClientEventPayload(serverPayload, definition!.clientPayloadFields!)

    expect(projected).toEqual({
      deliveryId: DELIVERY_ID,
      webhookId: WEBHOOK_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
    })

    for (const forbidden of FORBIDDEN_CLIENT_FIELDS) {
      expect(projected).not.toHaveProperty(forbidden)
    }

    const serialized = JSON.stringify(projected)
    expect(serialized).not.toContain(EVENT_TYPE)
    expect(serialized).not.toContain(ERROR_MESSAGE)

    // Server-side payload object remains unmodified for server subscribers.
    expect(serverPayload.eventType).toBe(EVENT_TYPE)
  })

  it('projects webhooks.inbound.handler_failed to ingestionId and scope only without errorMessage or handler details', () => {
    const definition = getDeclaredEvent('webhooks.inbound.handler_failed')
    expect(definition?.clientPayloadFields).toBeDefined()

    const serverPayload: Record<string, unknown> = {
      ingestionId: INGESTION_ID,
      sourceKey: SOURCE_KEY,
      eventType: EVENT_TYPE,
      handlerId: HANDLER_ID,
      errorMessage: ERROR_MESSAGE,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    }

    const projected = projectClientEventPayload(serverPayload, definition!.clientPayloadFields!)

    expect(projected).toEqual({
      ingestionId: INGESTION_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
    })

    for (const forbidden of FORBIDDEN_CLIENT_FIELDS) {
      expect(projected).not.toHaveProperty(forbidden)
    }

    const serialized = JSON.stringify(projected)
    expect(serialized).not.toContain(ERROR_MESSAGE)
    expect(serialized).not.toContain(SOURCE_KEY)
    expect(serialized).not.toContain(EVENT_TYPE)
    expect(serialized).not.toContain(HANDLER_ID)

    // Server-side payload object remains unmodified for server subscribers.
    expect(serverPayload.errorMessage).toBe(ERROR_MESSAGE)
    expect(serverPayload.handlerId).toBe(HANDLER_ID)
  })
})
