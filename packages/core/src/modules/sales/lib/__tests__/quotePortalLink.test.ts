/** @jest-environment node */
import type { AppContainer } from '@open-mercato/shared/lib/di/container'

const mockLoadSettings = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockBuildPortalQuoteFilter = jest.fn()
const mockResolvePortalRoot = jest.fn()
const mockUrlForCustomerOrg = jest.fn()
const mockHasRegistry = jest.fn()
const mockIsModuleEnabled = jest.fn()
const mockReportError = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

jest.mock('../quoteViewTracking', () => ({
  loadQuoteCustomerSettings: (...args: unknown[]) => mockLoadSettings(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('../portalQuoteVisibility', () => ({
  buildPortalQuoteFilter: (...args: unknown[]) => mockBuildPortalQuoteFilter(...args),
}))

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  hasEnabledModulesRegistry: () => mockHasRegistry(),
  isModuleEnabled: (id: string) => mockIsModuleEnabled(id),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerUrl', () => ({
  resolveCustomerPortalRoot: (...args: unknown[]) => mockResolvePortalRoot(...args),
  urlForCustomerOrg: (...args: unknown[]) => mockUrlForCustomerOrg(...args),
}))

import { customerUserCanSignIn, resolveQuotePortalLink } from '../quotePortalLink'

const TENANT = '00000000-0000-4000-8000-000000000001'
const ORG = '00000000-0000-4000-8000-000000000002'
const QUOTE_ID = '00000000-0000-4000-8000-000000000003'
const USER = '00000000-0000-4000-8000-000000000004'

const quote = { id: QUOTE_ID, tenantId: TENANT, organizationId: ORG }

function portalUser(overrides: Record<string, unknown> = {}) {
  return {
    id: USER,
    tenantId: TENANT,
    organizationId: ORG,
    email: 'buyer@example.com',
    displayName: 'Buyer',
    personEntityId: 'person',
    customerEntityId: 'company',
    passwordHash: 'hash',
    emailVerifiedAt: new Date('2026-01-01T00:00:00Z'),
    lockedUntil: null,
    isActive: true,
    deletedAt: null,
    ...overrides,
  }
}

type Services = {
  featureTogglesService?: { getBoolConfig: jest.Mock }
  customerUserService?: { findByEmail: jest.Mock }
  customerRbacService?: { userHasAllFeatures: jest.Mock }
}

function defaultServices(): Required<Services> {
  return {
    featureTogglesService: { getBoolConfig: jest.fn().mockResolvedValue({ ok: true, value: true }) },
    customerUserService: { findByEmail: jest.fn().mockResolvedValue(portalUser()) },
    customerRbacService: { userHasAllFeatures: jest.fn().mockResolvedValue(true) },
  }
}

function makeContainer(services: Services) {
  const resolved: string[] = []
  const em = { fork: () => em }
  const container = {
    resolve: (name: string) => {
      resolved.push(name)
      if (name === 'em') return em
      const service = services[name as keyof Services]
      if (service) return service
      const error = new Error(`Could not resolve '${name}'.`)
      error.name = 'AwilixResolutionError'
      throw error
    },
  } as unknown as AppContainer
  return { container, resolved }
}

async function resolveWith(services: Services = defaultServices()) {
  const { container, resolved } = makeContainer(services)
  const result = await resolveQuotePortalLink({ container, quote, recipientEmail: 'buyer@example.com' })
  return { result, resolved }
}

describe('resolveQuotePortalLink', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    process.env = { ...originalEnv, NODE_ENV: 'test' }
    mockLoadSettings.mockResolvedValue({ portalLinksEnabled: true })
    mockHasRegistry.mockReturnValue(false)
    mockIsModuleEnabled.mockReturnValue(true)
    mockBuildPortalQuoteFilter.mockResolvedValue({ $or: [{ customerEntityId: 'company' }] })
    mockFindOneWithDecryption.mockResolvedValue({ id: QUOTE_ID })
    mockResolvePortalRoot.mockResolvedValue('https://portal.example.com/acme/portal')
    mockUrlForCustomerOrg.mockResolvedValue(`https://portal.example.com/acme/portal/quotes/${QUOTE_ID}`)
  })

  afterAll(() => {
    process.env = originalEnv
  })

  test('returns the portal URL when every condition holds', async () => {
    const services = defaultServices()
    const { result } = await resolveWith(services)
    expect(result).toEqual({ url: `https://portal.example.com/acme/portal/quotes/${QUOTE_ID}` })
    expect(mockUrlForCustomerOrg).toHaveBeenCalledWith(ORG, `/quotes/${QUOTE_ID}`, expect.objectContaining({ container: expect.anything() }))
    expect(services.customerUserService.findByEmail).toHaveBeenCalledWith('buyer@example.com', TENANT)
    expect(services.customerRbacService.userHasAllFeatures).toHaveBeenCalledWith(
      USER,
      ['portal.quotes.view', 'portal.quotes.accept'],
      { tenantId: TENANT, organizationId: ORG },
    )
    expect(services.featureTogglesService.getBoolConfig).toHaveBeenCalledWith('portal_enabled', TENANT)
    expect(mockBuildPortalQuoteFilter).toHaveBeenCalledWith(
      expect.anything(),
      {
        tenantId: TENANT,
        orgId: ORG,
        customerUserId: USER,
        personEntityId: 'person',
        customerEntityId: 'company',
        email: 'buyer@example.com',
        displayName: 'Buyer',
      },
      expect.anything(),
    )
  })

  test('portal links off resolves no portal service', async () => {
    mockLoadSettings.mockResolvedValue({ portalLinksEnabled: false })
    const { result, resolved } = await resolveWith()
    expect(result).toBeNull()
    expect(resolved).toEqual(['em'])
  })

  test('customer_accounts disabled gives null', async () => {
    mockHasRegistry.mockReturnValue(true)
    mockIsModuleEnabled.mockReturnValue(false)
    expect((await resolveWith()).result).toBeNull()
  })

  test('production without PLATFORM_PORTAL_BASE_URL gives null', async () => {
    process.env = { ...process.env, NODE_ENV: 'production' }
    delete process.env.PLATFORM_PORTAL_BASE_URL
    expect((await resolveWith()).result).toBeNull()
    process.env.PLATFORM_PORTAL_BASE_URL = 'https://portal.example.com'
    expect((await resolveWith()).result).not.toBeNull()
  })

  test.each(['featureTogglesService', 'customerUserService', 'customerRbacService'] as const)(
    'an unregistered %s gives null',
    async (name) => {
      const services: Services = defaultServices()
      delete services[name]
      expect((await resolveWith(services)).result).toBeNull()
    },
  )

  test('portal_enabled off or unreadable gives null', async () => {
    const services = defaultServices()
    services.featureTogglesService.getBoolConfig.mockResolvedValue({ ok: true, value: false })
    expect((await resolveWith(services)).result).toBeNull()
    services.featureTogglesService.getBoolConfig.mockResolvedValue({ ok: false })
    expect((await resolveWith(services)).result).toBeNull()
  })

  test.each([
    ['no portal user', null],
    ['an inactive user', portalUser({ isActive: false })],
    ['a deleted user', portalUser({ deletedAt: new Date() })],
    ['a user of another organization', portalUser({ organizationId: '00000000-0000-4000-8000-0000000000ff' })],
    ['a user without a password', portalUser({ passwordHash: null })],
    ['a user with an unverified email', portalUser({ emailVerifiedAt: null })],
    ['a locked user', portalUser({ lockedUntil: new Date(Date.now() + 60_000) })],
  ])('%s gives null', async (_label, user) => {
    const services = defaultServices()
    services.customerUserService.findByEmail.mockResolvedValue(user)
    expect((await resolveWith(services)).result).toBeNull()
  })

  test('missing portal.quotes.view or portal.quotes.accept gives null', async () => {
    const services = defaultServices()
    services.customerRbacService.userHasAllFeatures.mockResolvedValue(false)
    expect((await resolveWith(services)).result).toBeNull()
  })

  test('a quote not addressed to the recipient gives null', async () => {
    mockBuildPortalQuoteFilter.mockResolvedValueOnce(null)
    expect((await resolveWith()).result).toBeNull()
    mockFindOneWithDecryption.mockResolvedValueOnce(null)
    expect((await resolveWith()).result).toBeNull()
  })

  test('an unresolvable portal root gives null', async () => {
    mockResolvePortalRoot.mockResolvedValue(null)
    expect((await resolveWith()).result).toBeNull()
    expect(mockUrlForCustomerOrg).not.toHaveBeenCalled()
  })

  test('a throwing call gives null', async () => {
    mockUrlForCustomerOrg.mockRejectedValue(new Error('PLATFORM_PORTAL_BASE_URL is required in production.'))
    expect((await resolveWith()).result).toBeNull()
    const services = defaultServices()
    services.customerUserService.findByEmail.mockRejectedValue(new Error('db down'))
    expect((await resolveWith(services)).result).toBeNull()
    mockLoadSettings.mockRejectedValue(new Error('settings unavailable'))
    expect((await resolveWith()).result).toBeNull()
    expect(mockReportError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ module: 'sales', code: 'sales.quote_portal_link_resolution_failed' }),
    )
  })

  test('a planned miss is not reported as an error', async () => {
    mockReportError.mockClear()
    mockResolvePortalRoot.mockResolvedValue(null)
    expect((await resolveWith()).result).toBeNull()
    expect(mockReportError).not.toHaveBeenCalled()
  })
})

describe('customerUserCanSignIn', () => {
  const now = new Date('2026-12-03T10:00:00Z')
  test('requires a password, a verified email and no active lock', () => {
    expect(customerUserCanSignIn({ passwordHash: 'h', emailVerifiedAt: now, lockedUntil: null }, now)).toBe(true)
    expect(customerUserCanSignIn({ passwordHash: 'h', emailVerifiedAt: now, lockedUntil: new Date('2026-12-03T09:00:00Z') }, now)).toBe(true)
    expect(customerUserCanSignIn({ passwordHash: 'h', emailVerifiedAt: now, lockedUntil: new Date('2026-12-03T11:00:00Z') }, now)).toBe(false)
    expect(customerUserCanSignIn({ passwordHash: null, emailVerifiedAt: now, lockedUntil: null }, now)).toBe(false)
    expect(customerUserCanSignIn({ passwordHash: 'h', emailVerifiedAt: null, lockedUntil: null }, now)).toBe(false)
  })
})
