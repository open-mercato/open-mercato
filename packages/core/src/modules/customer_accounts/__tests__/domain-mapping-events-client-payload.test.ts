import { projectClientEventPayload } from '@open-mercato/events/client-event-payload'
import { getDeclaredEvent } from '@open-mercato/shared/modules/events'
import { eventsConfig } from '../events'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const DOMAIN_ID = '33333333-3333-4333-8333-333333333333'
const REPLACED_DOMAIN_ID = '44444444-4444-4444-8444-444444444444'
const SECRET_HOSTNAME = 'staging-portal-secret.acme.example'
const REPLACED_HOSTNAME = 'legacy-portal-secret.acme.example'
const FAILURE_REASON = 'CNAME target points to internal-lb-01.corp.example instead of expected target'
const DETECTED_RECORD_VALUE = 'internal-lb-01.corp.example'

const DOMAIN_MAPPING_EVENT_IDS = [
  'customer_accounts.domain_mapping.created',
  'customer_accounts.domain_mapping.verified',
  'customer_accounts.domain_mapping.activated',
  'customer_accounts.domain_mapping.dns_failed',
  'customer_accounts.domain_mapping.tls_failed',
  'customer_accounts.domain_mapping.deleted',
  'customer_accounts.domain_mapping.replaced',
] as const

const FORBIDDEN_CLIENT_FIELDS = [
  'hostname',
  'replacedHostname',
  'replacedDomainId',
  'reason',
  'detectedRecords',
  'status',
  'retryCount',
] as const

describe('customer_accounts domain_mapping browser SSE event payload projection (#14673)', () => {
  it('declares safe clientPayloadFields allowlists on all seven domain_mapping events', () => {
    for (const eventId of DOMAIN_MAPPING_EVENT_IDS) {
      const event = eventsConfig.events.find((entry) => entry.id === eventId)
      expect(event?.clientBroadcast).toBe(true)
      expect(event?.clientPayloadFields).toEqual(['id', 'organizationId', 'tenantId'])

      for (const forbidden of FORBIDDEN_CLIENT_FIELDS) {
        expect(event?.clientPayloadFields).not.toContain(forbidden)
      }

      const declared = getDeclaredEvent(eventId)
      expect(declared?.clientBroadcast).toBe(true)
      expect(declared?.clientPayloadFields).toEqual(['id', 'organizationId', 'tenantId'])
    }
  })

  it.each<{
    eventId: (typeof DOMAIN_MAPPING_EVENT_IDS)[number]
    serverPayload: Record<string, unknown>
  }>([
    {
      eventId: 'customer_accounts.domain_mapping.created',
      serverPayload: {
        id: DOMAIN_ID,
        hostname: SECRET_HOSTNAME,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        status: 'pending',
      },
    },
    {
      eventId: 'customer_accounts.domain_mapping.verified',
      serverPayload: {
        id: DOMAIN_ID,
        hostname: SECRET_HOSTNAME,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
      },
    },
    {
      eventId: 'customer_accounts.domain_mapping.activated',
      serverPayload: {
        id: DOMAIN_ID,
        hostname: SECRET_HOSTNAME,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
      },
    },
    {
      eventId: 'customer_accounts.domain_mapping.dns_failed',
      serverPayload: {
        id: DOMAIN_ID,
        hostname: SECRET_HOSTNAME,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        reason: FAILURE_REASON,
        detectedRecords: [{ type: 'CNAME', value: DETECTED_RECORD_VALUE }],
      },
    },
    {
      eventId: 'customer_accounts.domain_mapping.tls_failed',
      serverPayload: {
        id: DOMAIN_ID,
        hostname: SECRET_HOSTNAME,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        reason: FAILURE_REASON,
        retryCount: 2,
      },
    },
    {
      eventId: 'customer_accounts.domain_mapping.deleted',
      serverPayload: {
        id: DOMAIN_ID,
        hostname: SECRET_HOSTNAME,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
      },
    },
    {
      eventId: 'customer_accounts.domain_mapping.replaced',
      serverPayload: {
        id: DOMAIN_ID,
        hostname: SECRET_HOSTNAME,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        replacedDomainId: REPLACED_DOMAIN_ID,
        replacedHostname: REPLACED_HOSTNAME,
      },
    },
  ])('projects $eventId to ids only while keeping the full server payload intact', ({ eventId, serverPayload }) => {
    const definition = getDeclaredEvent(eventId)
    expect(definition?.clientPayloadFields).toBeDefined()

    const projected = projectClientEventPayload(serverPayload, definition!.clientPayloadFields!)

    expect(projected).toEqual({
      id: DOMAIN_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
    })

    for (const forbidden of FORBIDDEN_CLIENT_FIELDS) {
      expect(projected).not.toHaveProperty(forbidden)
    }

    const serialized = JSON.stringify(projected)
    expect(serialized).not.toContain(SECRET_HOSTNAME)
    expect(serialized).not.toContain(REPLACED_HOSTNAME)
    expect(serialized).not.toContain(FAILURE_REASON)
    expect(serialized).not.toContain(DETECTED_RECORD_VALUE)

    // Server-side payload object remains unmodified for server subscribers.
    expect(serverPayload.hostname).toBe(SECRET_HOSTNAME)
  })
})
