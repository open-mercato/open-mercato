import type { EntityManager } from '@mikro-orm/postgresql'
import { CustomerUser } from '../../data/entities'
import type { CustomerSessionService } from '../../services/customerSessionService'
import type { CustomerUserService } from '../../services/customerUserService'
import { createCustomerAccountsPrivacyHandler } from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PORTAL_USER_ID = '44444444-4444-4444-8444-444444444444'

describe('customerAccountsPrivacyHandler.lockSubject & eraseSubject', () => {
  it('locks portal user by revoking sessions and deactivating account', async () => {
    const user = {
      id: PORTAL_USER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      email: 'portal@example.com',
      isActive: true,
    }
    const em = {
      findOne: jest.fn(async (entity: unknown) => (entity === CustomerUser ? user : null)),
      nativeUpdate: jest.fn(async () => 1),
      count: jest.fn(async () => 1),
    } as unknown as EntityManager
    const revokeAllUserSessions = jest.fn(async () => undefined)
    const anonymize = jest.fn(async () => true)
    const hardDelete = jest.fn(async () => true)

    const handler = createCustomerAccountsPrivacyHandler(em, {
      customerSessionService: { revokeAllUserSessions } as unknown as CustomerSessionService,
      customerUserService: { anonymize, hardDelete } as unknown as CustomerUserService,
    })

    const locked = await handler.lockSubject!(
      { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, subject: { kind: 'customer_accounts:user', id: PORTAL_USER_ID }, lookup: {} },
      { runId: 'r1', receiptId: 'rc1', leaseToken: 'l1' },
    )
    expect(locked).toEqual({ locked: true })
    expect(revokeAllUserSessions).toHaveBeenCalledWith(PORTAL_USER_ID)
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      CustomerUser,
      expect.objectContaining({ id: PORTAL_USER_ID }),
      expect.objectContaining({ isActive: false }),
    )

    const anon = await handler.eraseSubject!(
      { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, subject: { kind: 'customer_accounts:user', id: PORTAL_USER_ID }, lookup: {} },
      { dryRun: false, mode: 'anonymize' },
    )
    expect(anonymize).toHaveBeenCalledWith(PORTAL_USER_ID, { tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(anon.anonymized).toBe(1)
    expect(anon.anonymizedRefs).toEqual([
      { entityType: 'customer_accounts:customer_user', recordId: PORTAL_USER_ID, organizationId: ORG_ID },
    ])

    const hard = await handler.eraseSubject!(
      { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, subject: { kind: 'customer_accounts:user', id: PORTAL_USER_ID }, lookup: {} },
      { dryRun: false, mode: 'hard_delete' },
    )
    expect(hardDelete).toHaveBeenCalledWith(PORTAL_USER_ID, { tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(hard.deletedRefs).toEqual([
      { entityType: 'customer_accounts:customer_user', recordId: PORTAL_USER_ID, organizationId: ORG_ID },
    ])
  })
})
