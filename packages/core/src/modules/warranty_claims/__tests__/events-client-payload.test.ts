import { projectClientEventPayload } from '@open-mercato/events/client-event-payload'
import { getDeclaredEvent } from '@open-mercato/shared/modules/events'
import { eventsConfig } from '../events'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const CLAIM_ID = '33333333-3333-4333-8333-333333333333'
const CUSTOMER_ID = '44444444-4444-4444-8444-444444444444'
const ASSIGNEE_ID = '55555555-5555-4555-8555-555555555555'
const DELIVERY_ID = '66666666-6666-4666-8666-666666666666'

const EXPECTED_BROADCAST_EVENTS = [
  'warranty_claims.claim.status_changed',
  'warranty_claims.claim.sla_at_risk',
  'warranty_claims.claim.sla_breached',
  'warranty_claims.claim.escalated',
] as const

const FORBIDDEN_CLIENT_FIELDS = [
  'claimNumber',
  'externalRef',
  'claimType',
  'status',
  'fromStatus',
  'toStatus',
  'customerId',
  'customerName',
  'progressPct',
  'elapsedBusinessMillis',
  'slaDueAt',
  'deliveryId',
  'level',
  'escalationLevel',
  'reassignToUserId',
] as const

describe('warranty_claims client event payload projection', () => {
  it('declares an ID-and-scope clientPayloadFields allowlist on every clientBroadcast event', () => {
    const broadcastEvents = eventsConfig.events.filter((event) => event.clientBroadcast === true)
    expect(broadcastEvents.map((event) => event.id)).toEqual([...EXPECTED_BROADCAST_EVENTS])

    for (const event of broadcastEvents) {
      expect(Array.isArray(event.clientPayloadFields)).toBe(true)
      expect(event.clientPayloadFields).toEqual(['id', 'claimId', 'organizationId', 'tenantId'])

      for (const forbidden of FORBIDDEN_CLIENT_FIELDS) {
        expect(event.clientPayloadFields).not.toContain(forbidden)
      }

      const registered = getDeclaredEvent(event.id)
      expect(registered?.clientBroadcast).toBe(true)
      expect(registered?.clientPayloadFields).toEqual(event.clientPayloadFields)
    }
  })

  it('projects warranty_claims.claim.status_changed without claimNumber, externalRef, status, or customerId', () => {
    const definition = getDeclaredEvent('warranty_claims.claim.status_changed')
    expect(definition?.clientPayloadFields).toBeDefined()

    const serverPayload: Record<string, unknown> = {
      id: CLAIM_ID,
      claimId: CLAIM_ID,
      claimNumber: 'WTY-000142',
      externalRef: 'EXT-REF-SECRET-42',
      claimType: 'warranty',
      status: 'in_review',
      fromStatus: 'submitted',
      toStatus: 'in_review',
      customerId: CUSTOMER_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
    }

    const projected = projectClientEventPayload(serverPayload, definition!.clientPayloadFields!)

    expect(projected).toEqual({
      id: CLAIM_ID,
      claimId: CLAIM_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
    })
    for (const forbidden of FORBIDDEN_CLIENT_FIELDS) {
      expect(projected).not.toHaveProperty(forbidden)
    }
    const serialized = JSON.stringify(projected)
    expect(serialized).not.toContain('WTY-000142')
    expect(serialized).not.toContain('EXT-REF-SECRET-42')
    expect(serialized).not.toContain(CUSTOMER_ID)
    expect(serialized).not.toContain('in_review')
    expect(serialized).not.toContain('submitted')

    // Server payload stays intact for server-side subscribers and notifications.
    expect(serverPayload.claimNumber).toBe('WTY-000142')
    expect(serverPayload.externalRef).toBe('EXT-REF-SECRET-42')
    expect(serverPayload.customerId).toBe(CUSTOMER_ID)
  })

  it.each([
    'warranty_claims.claim.sla_at_risk',
    'warranty_claims.claim.sla_breached',
  ] as const)('projects %s without claimNumber, customerId, status, or SLA timing details', (eventId) => {
    const definition = getDeclaredEvent(eventId)
    expect(definition?.clientPayloadFields).toBeDefined()

    const serverPayload: Record<string, unknown> = {
      id: CLAIM_ID,
      claimId: CLAIM_ID,
      claimNumber: 'RMA-000889',
      claimType: 'return',
      status: 'in_review',
      customerId: CUSTOMER_ID,
      progressPct: 87.5,
      elapsedBusinessMillis: 12_345_000,
      slaDueAt: '2026-12-30T18:00:00.000Z',
      deliveryId: DELIVERY_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
    }

    const projected = projectClientEventPayload(serverPayload, definition!.clientPayloadFields!)

    expect(projected).toEqual({
      id: CLAIM_ID,
      claimId: CLAIM_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
    })
    const serialized = JSON.stringify(projected)
    expect(serialized).not.toContain('RMA-000889')
    expect(serialized).not.toContain(CUSTOMER_ID)
    expect(serialized).not.toContain(DELIVERY_ID)
    expect(serialized).not.toContain('87.5')
    expect(serialized).not.toContain('2026-12-30T18:00:00.000Z')
    expect(serverPayload.claimNumber).toBe('RMA-000889')
    expect(serverPayload.progressPct).toBe(87.5)
  })

  it('projects warranty_claims.claim.escalated without claimNumber, externalRef, customerId, or escalation details', () => {
    const definition = getDeclaredEvent('warranty_claims.claim.escalated')
    expect(definition?.clientPayloadFields).toBeDefined()

    const serverPayload: Record<string, unknown> = {
      id: CLAIM_ID,
      claimId: CLAIM_ID,
      claimNumber: 'WTY-000999',
      externalRef: 'EXT-ESC-999',
      claimType: 'warranty',
      status: 'in_review',
      customerId: CUSTOMER_ID,
      level: 2,
      escalationLevel: 2,
      reassignToUserId: ASSIGNEE_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
    }

    const projected = projectClientEventPayload(serverPayload, definition!.clientPayloadFields!)

    expect(projected).toEqual({
      id: CLAIM_ID,
      claimId: CLAIM_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
    })
    const serialized = JSON.stringify(projected)
    expect(serialized).not.toContain('WTY-000999')
    expect(serialized).not.toContain('EXT-ESC-999')
    expect(serialized).not.toContain(CUSTOMER_ID)
    expect(serialized).not.toContain(ASSIGNEE_ID)
    expect(serverPayload.escalationLevel).toBe(2)
    expect(serverPayload.reassignToUserId).toBe(ASSIGNEE_ID)
  })
})
