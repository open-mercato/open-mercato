import { projectClientEventPayload } from '@open-mercato/events/client-event-payload'
import { getDeclaredEvent } from '@open-mercato/shared/modules/events'
import { eventsConfig } from '../events'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const INVITATION_ID = '44444444-4444-4444-8444-444444444444'
const CUSTOMER_ENTITY_ID = '55555555-5555-4555-8555-555555555555'
const ACTOR_ID = '66666666-6666-4666-8666-666666666666'
const PORTAL_EMAIL = 'portal.customer@example.com'

describe('customer_accounts browser SSE event payload projection (#14661)', () => {
  it('declares safe clientPayloadFields allowlists on user.created and user.invited without email or customerEntityId', () => {
    const createdEvent = eventsConfig.events.find((event) => event.id === 'customer_accounts.user.created')
    const invitedEvent = eventsConfig.events.find((event) => event.id === 'customer_accounts.user.invited')

    expect(createdEvent?.clientBroadcast).toBe(true)
    expect(createdEvent?.clientPayloadFields).toEqual(['id', 'tenantId', 'organizationId'])
    expect(createdEvent?.clientPayloadFields).not.toContain('email')
    expect(createdEvent?.clientPayloadFields).not.toContain('customerEntityId')
    expect(createdEvent?.clientPayloadFields).not.toContain('createdBy')

    expect(invitedEvent?.clientBroadcast).toBe(true)
    expect(invitedEvent?.clientPayloadFields).toEqual(['invitationId', 'tenantId', 'organizationId'])
    expect(invitedEvent?.clientPayloadFields).not.toContain('email')
    expect(invitedEvent?.clientPayloadFields).not.toContain('customerEntityId')
    expect(invitedEvent?.clientPayloadFields).not.toContain('invitedByType')

    const declaredCreated = getDeclaredEvent('customer_accounts.user.created')
    const declaredInvited = getDeclaredEvent('customer_accounts.user.invited')
    expect(declaredCreated?.clientPayloadFields).toEqual(['id', 'tenantId', 'organizationId'])
    expect(declaredInvited?.clientPayloadFields).toEqual(['invitationId', 'tenantId', 'organizationId'])
  })

  it('projects customer_accounts.user.created to id and scope only while keeping server payload intact', () => {
    const definition = getDeclaredEvent('customer_accounts.user.created')
    expect(definition?.clientPayloadFields).toBeDefined()

    const adminCreatePayload: Record<string, unknown> = {
      id: USER_ID,
      email: PORTAL_EMAIL,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      createdBy: ACTOR_ID,
    }
    const signupPayload: Record<string, unknown> = {
      id: USER_ID,
      email: PORTAL_EMAIL,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      emailVerified: false,
    }
    const acceptPayload: Record<string, unknown> = {
      id: USER_ID,
      email: PORTAL_EMAIL,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      invitationId: INVITATION_ID,
    }

    for (const serverPayload of [adminCreatePayload, signupPayload, acceptPayload]) {
      const projected = projectClientEventPayload(serverPayload, definition!.clientPayloadFields!)
      expect(projected).toEqual({
        id: USER_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      })
      expect(projected).not.toHaveProperty('email')
      expect(projected).not.toHaveProperty('createdBy')
      expect(projected).not.toHaveProperty('invitationId')
      expect(projected).not.toHaveProperty('emailVerified')
      expect(JSON.stringify(projected)).not.toContain(PORTAL_EMAIL)
      // Server-side payload object remains unmodified for server subscribers.
      expect(serverPayload.email).toBe(PORTAL_EMAIL)
    }
  })

  it('projects customer_accounts.user.invited to invitationId and scope only without email or customerEntityId', () => {
    const definition = getDeclaredEvent('customer_accounts.user.invited')
    expect(definition?.clientPayloadFields).toBeDefined()

    const staffInvitePayload: Record<string, unknown> = {
      invitationId: INVITATION_ID,
      email: PORTAL_EMAIL,
      customerEntityId: CUSTOMER_ENTITY_ID,
      invitedByType: 'staff',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    }
    const portalInvitePayload: Record<string, unknown> = {
      invitationId: INVITATION_ID,
      email: PORTAL_EMAIL,
      customerEntityId: CUSTOMER_ENTITY_ID,
      invitedByType: 'portal',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    }

    for (const serverPayload of [staffInvitePayload, portalInvitePayload]) {
      const projected = projectClientEventPayload(serverPayload, definition!.clientPayloadFields!)
      expect(projected).toEqual({
        invitationId: INVITATION_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      })
      expect(projected).not.toHaveProperty('email')
      expect(projected).not.toHaveProperty('customerEntityId')
      expect(projected).not.toHaveProperty('invitedByType')
      expect(JSON.stringify(projected)).not.toContain(PORTAL_EMAIL)
      expect(JSON.stringify(projected)).not.toContain(CUSTOMER_ENTITY_ID)
      // Server-side payload object remains unmodified for server subscribers.
      expect(serverPayload.email).toBe(PORTAL_EMAIL)
      expect(serverPayload.customerEntityId).toBe(CUSTOMER_ENTITY_ID)
    }
  })
})
