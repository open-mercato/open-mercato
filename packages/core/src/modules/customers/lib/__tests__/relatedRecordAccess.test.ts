import {
  callerCanManageCustomerSettings,
  callerCanViewDealTitles,
  callerHasCustomersFeature,
  resolveCustomersActorId,
} from '../relatedRecordAccess'

const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }

describe('relatedRecordAccess', () => {
  it('prefers auth.sub, then userId, then keyId', () => {
    expect(resolveCustomersActorId({ sub: ' user-1 ', userId: 'user-2', keyId: 'key-1' })).toBe('user-1')
    expect(resolveCustomersActorId({ userId: 'user-2', keyId: 'key-1' })).toBe('user-2')
    expect(resolveCustomersActorId({ keyId: 'key-1' })).toBe('key-1')
    expect(resolveCustomersActorId(null)).toBeNull()
  })

  it('fails closed when rbac is missing or the actor is absent', async () => {
    const container = { resolve: jest.fn(() => undefined) }
    await expect(callerHasCustomersFeature(container, { sub: 'user-1' }, 'customers.deals.view', scope)).resolves.toBe(false)
    await expect(callerCanViewDealTitles(container, null, scope)).resolves.toBe(false)
  })

  it('asks rbacService.userHasAllFeatures for the requested feature', async () => {
    const userHasAllFeatures = jest.fn(async () => true)
    const container = { resolve: jest.fn(() => ({ userHasAllFeatures })) }

    await expect(callerCanViewDealTitles(container, { sub: 'user-1' }, scope)).resolves.toBe(true)
    expect(userHasAllFeatures).toHaveBeenCalledWith('user-1', ['customers.deals.view'], scope)
  })

  it('allows dictionary auto-create for a trusted system actor and otherwise requires settings.manage', async () => {
    const userHasAllFeatures = jest.fn(async (_actor: string, features: string[]) => features.includes('customers.settings.manage'))
    const container = { resolve: jest.fn(() => ({ userHasAllFeatures })) }

    await expect(callerCanManageCustomerSettings({ container, auth: null, systemActor: true }, scope)).resolves.toBe(true)
    expect(userHasAllFeatures).not.toHaveBeenCalled()

    await expect(callerCanManageCustomerSettings({
      container,
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
    }, scope)).resolves.toBe(true)
    expect(userHasAllFeatures).toHaveBeenCalledWith('user-1', ['customers.settings.manage'], scope)

    userHasAllFeatures.mockResolvedValueOnce(false)
    await expect(callerCanManageCustomerSettings({
      container,
      auth: { sub: 'user-2', tenantId: 'tenant-1', orgId: 'org-1' },
    }, scope)).resolves.toBe(false)
  })
})
