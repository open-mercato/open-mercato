import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isCustomerTenantActive } from '@open-mercato/core/modules/customer_accounts/lib/tenantEligibility'
import { CustomerUser } from '@open-mercato/core/modules/customer_accounts/data/entities'
import { CustomerMfaPrincipalResolver } from '../CustomerMfaPrincipalResolver'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/tenantEligibility', () => ({
  isCustomerTenantActive: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/data/entities', () => ({
  CustomerUser: class CustomerUser {},
}))

const findOneMock = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>
const findManyMock = findWithDecryption as jest.MockedFunction<typeof findWithDecryption>
const tenantActiveMock = isCustomerTenantActive as jest.MockedFunction<typeof isCustomerTenantActive>

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'

class UnregisteredError extends Error {
  constructor(name: string) {
    super(`Could not resolve '${name}'.`)
    this.name = 'AwilixResolutionError'
  }
}

function createContainer(registrations: Record<string, unknown>) {
  return {
    resolve: jest.fn((name: string) => {
      if (name in registrations) return registrations[name]
      throw new UnregisteredError(name)
    }),
  }
}

function createUser(overrides: Record<string, unknown> = {}) {
  return {
    id: USER_ID,
    email: 'customer@example.com',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    isActive: true,
    lockedUntil: null,
    deletedAt: null,
    ...overrides,
  }
}

function createServices(checkLockout = jest.fn(() => false)) {
  return {
    em: { marker: 'em' },
    customerUserService: { checkLockout },
    customerSessionService: { marker: 'session' },
    customerRbacService: { marker: 'rbac' },
  }
}

describe('CustomerMfaPrincipalResolver', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    tenantActiveMock.mockResolvedValue(true)
  })

  it('reports unavailable and resolves null when customer_accounts services are absent', async () => {
    const resolver = new CustomerMfaPrincipalResolver(createContainer({ em: {} }))

    expect(resolver.isAvailable()).toBe(false)
    expect(resolver.getUserService()).toBeNull()
    expect(resolver.getSessionService()).toBeNull()
    expect(resolver.getRbacService()).toBeNull()
    await expect(resolver.resolve(USER_ID, { tenantId: TENANT_ID })).resolves.toBeNull()
    await expect(resolver.loadActiveUser(USER_ID, TENANT_ID)).resolves.toBeNull()
    expect(findOneMock).not.toHaveBeenCalled()
  })

  it('exposes customer_accounts services when registered', () => {
    const services = createServices()
    const resolver = new CustomerMfaPrincipalResolver(createContainer(services))

    expect(resolver.isAvailable()).toBe(true)
    expect(resolver.getUserService()).toBe(services.customerUserService)
    expect(resolver.getSessionService()).toBe(services.customerSessionService)
    expect(resolver.getRbacService()).toBe(services.customerRbacService)
  })

  it('maps a found customer user to an MFA provider user with tenant scoping', async () => {
    const services = createServices()
    findOneMock.mockResolvedValue(createUser() as never)
    const resolver = new CustomerMfaPrincipalResolver(createContainer(services))

    await expect(resolver.resolve(USER_ID, { tenantId: TENANT_ID })).resolves.toEqual({
      id: USER_ID,
      email: 'customer@example.com',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    expect(findOneMock).toHaveBeenCalledWith(
      services.em,
      CustomerUser,
      { id: USER_ID, deletedAt: null, tenantId: TENANT_ID },
      { refresh: true },
      { tenantId: TENANT_ID },
    )
  })

  it('queries without a tenant filter only when no scope is provided', async () => {
    const services = createServices()
    findOneMock.mockResolvedValue(createUser() as never)
    const resolver = new CustomerMfaPrincipalResolver(createContainer(services))

    await resolver.resolve(USER_ID)

    expect(findOneMock).toHaveBeenCalledWith(services.em, CustomerUser, { id: USER_ID, deletedAt: null }, { refresh: true }, undefined)
  })

  it('returns null for a deleted (not found) or inactive customer user', async () => {
    const resolver = new CustomerMfaPrincipalResolver(createContainer(createServices()))

    findOneMock.mockResolvedValueOnce(null)
    await expect(resolver.resolve(USER_ID, { tenantId: TENANT_ID })).resolves.toBeNull()

    findOneMock.mockResolvedValueOnce(createUser({ isActive: false }) as never)
    await expect(resolver.resolve(USER_ID, { tenantId: TENANT_ID })).resolves.toBeNull()
  })

  describe('loadActiveUser', () => {
    it('returns the full customer user when active, unlocked and the tenant is active', async () => {
      const services = createServices()
      const user = createUser()
      findOneMock.mockResolvedValue(user as never)
      const resolver = new CustomerMfaPrincipalResolver(createContainer(services))

      await expect(resolver.loadActiveUser(USER_ID, TENANT_ID)).resolves.toBe(user)
      expect(findOneMock).toHaveBeenCalledWith(
        services.em,
        CustomerUser,
        { id: USER_ID, deletedAt: null, tenantId: TENANT_ID },
        { refresh: true },
        { tenantId: TENANT_ID },
      )
      expect(tenantActiveMock).toHaveBeenCalledWith(services.em, TENANT_ID)
    })

    it('returns null for an inactive user', async () => {
      findOneMock.mockResolvedValue(createUser({ isActive: false }) as never)
      const resolver = new CustomerMfaPrincipalResolver(createContainer(createServices()))

      await expect(resolver.loadActiveUser(USER_ID, TENANT_ID)).resolves.toBeNull()
    })

    it('returns null for a locked user', async () => {
      const checkLockout = jest.fn(() => true)
      findOneMock.mockResolvedValue(createUser({ lockedUntil: new Date(Date.now() + 60_000) }) as never)
      const resolver = new CustomerMfaPrincipalResolver(createContainer(createServices(checkLockout)))

      await expect(resolver.loadActiveUser(USER_ID, TENANT_ID)).resolves.toBeNull()
      expect(checkLockout).toHaveBeenCalled()
    })

    it('returns null when the tenant is inactive', async () => {
      tenantActiveMock.mockResolvedValue(false)
      findOneMock.mockResolvedValue(createUser() as never)
      const resolver = new CustomerMfaPrincipalResolver(createContainer(createServices()))

      await expect(resolver.loadActiveUser(USER_ID, TENANT_ID)).resolves.toBeNull()
    })

    it('returns null for a deleted (not found) user or a missing tenant id', async () => {
      findOneMock.mockResolvedValue(null)
      const resolver = new CustomerMfaPrincipalResolver(createContainer(createServices()))

      await expect(resolver.loadActiveUser(USER_ID, TENANT_ID)).resolves.toBeNull()
      await expect(resolver.loadActiveUser(USER_ID, '')).resolves.toBeNull()
    })
  })

  describe('listActiveCustomerUserIds', () => {
    test('lists active, non-deleted customer user ids scoped to the tenant and organization', async () => {
      const services = createServices()
      const resolver = new CustomerMfaPrincipalResolver(createContainer(services))
      findManyMock.mockResolvedValueOnce([{ id: 'customer-1' }, { id: 'customer-2' }] as never)

      await expect(
        resolver.listActiveCustomerUserIds({ tenantId: TENANT_ID, organizationId: ORG_ID }),
      ).resolves.toEqual(['customer-1', 'customer-2'])
      expect(findManyMock).toHaveBeenCalledWith(
        services.em,
        CustomerUser,
        { deletedAt: null, isActive: true, tenantId: TENANT_ID, organizationId: ORG_ID },
        { fields: ['id'] },
        { tenantId: TENANT_ID },
      )
    })

    test('returns an empty list when customer accounts are unavailable', async () => {
      const resolver = new CustomerMfaPrincipalResolver(createContainer({ em: { marker: 'em' } }))

      await expect(resolver.listActiveCustomerUserIds({ tenantId: TENANT_ID, organizationId: null })).resolves.toEqual([])
      expect(findManyMock).not.toHaveBeenCalled()
    })
  })
})
