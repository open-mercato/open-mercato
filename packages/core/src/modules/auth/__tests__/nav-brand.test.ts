/** @jest-environment node */
import { GET } from '@open-mercato/core/modules/auth/api/admin/nav'
import { noopTenantBrandingProvider, type TenantBranding, type TenantBrandingProvider } from '@open-mercato/shared/lib/branding/tenantBranding'

const TENANT_ID = '123e4567-e89b-12d3-a456-426614174001'
const ORG_ID = '123e4567-e89b-12d3-a456-426614174002'
const USER_ID = '123e4567-e89b-12d3-a456-426614174010'

const mockGetAuthFromRequest = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockResolveFeatureCheckContext = jest.fn()
const mockCreateRequestContainer = jest.fn()

let activeProvider: TenantBrandingProvider = noopTenantBrandingProvider
let navCache: Map<string, unknown> | null = null

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  ...jest.requireActual('@open-mercato/shared/security/enabledModulesRegistry'),
  hasEnabledModulesRegistry: () => true,
  isModuleEnabled: (moduleId: string) => moduleId === 'attachments',
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveSupportedLocalesForRequest: jest.fn(async () => ['en']),
  resolveTranslations: jest.fn(async () => ({
    locale: 'en',
    translate: (_key: string, fallback?: string) => fallback ?? '',
  })),
}))

jest.mock('@open-mercato/shared/modules/registry', () => ({
  getBackendRouteManifests: jest.fn(() => []),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  getSelectedOrganizationFromRequest: jest.fn(() => null),
  resolveFeatureCheckContext: (...args: unknown[]) => mockResolveFeatureCheckContext(...args),
}))

jest.mock('@open-mercato/core/modules/auth/services/sidebarPreferencesService', () => ({
  applySidebarPreference: <T,>(groups: T[]) => groups,
  findSidebarPreference: jest.fn(async () => null),
  loadFirstRoleSidebarPreference: jest.fn(async () => null),
}))

describe('GET /api/auth/admin/nav — tenantBranding seam and legacy brand parity', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    navCache = null
    activeProvider = noopTenantBrandingProvider
    mockGetAuthFromRequest.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_ID,
      roles: ['admin'],
    })
    mockResolveFeatureCheckContext.mockResolvedValue({
      organizationId: ORG_ID,
      scope: { tenantId: TENANT_ID, selectedId: ORG_ID },
      allowedOrganizationIds: [ORG_ID],
    })
    mockFindOneWithDecryption.mockResolvedValue(null)
    mockCreateRequestContainer.mockImplementation(async () => ({
      hasRegistration: (key: string) =>
        ['em', 'rbacService', 'cache', 'tenantBrandingProvider'].includes(key),
      resolve: (key: string) => {
        if (key === 'em') return { find: jest.fn(async () => []), findOne: jest.fn(async () => null) }
        if (key === 'rbacService') {
          return {
            getEffectiveFeatures: jest.fn(async () => []),
            userHasAllFeatures: jest.fn(async () => true),
          }
        }
        if (key === 'cache') {
          return {
            get: async (key: string) => navCache?.get(key),
            set: async (key: string, value: unknown) => { navCache?.set(key, value) },
          }
        }
        if (key === 'tenantBrandingProvider') return activeProvider
        return null
      },
    }))
  })

  it('omits tenantBranding for the no-op provider and constructs only one request container', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: ORG_ID,
      name: 'Northwind',
      logoUrl: '/api/attachments/image/org-1',
      logoPreserveAspectRatio: true,
    })

    const res = await GET(new Request('http://localhost/api/auth/admin/nav'))
    expect(res.status).toBe(200)
    const body = await res.json()

    expect('tenantBranding' in body).toBe(false)
    expect(body.brand).toEqual({
      name: 'Northwind',
      logo: {
        src: '/api/attachments/image/org-1',
        alt: 'Northwind logo',
        preserveAspectRatio: true,
      },
    })
    expect(mockCreateRequestContainer).toHaveBeenCalledTimes(1)
  })

  it('keeps legacy brand untouched (with and without org logo) while emitting tenantBranding for custom providers', async () => {
    const customBranding: TenantBranding = {
      productName: 'Acme Cloud',
      logos: {
        light: { src: '/api/branding_profiles/logo/t1/light?v=abc', alt: 'Acme' },
        dark: { src: '/api/branding_profiles/logo/t1/dark?v=def', alt: 'Acme Dark' },
      },
    }
    activeProvider = {
      id: 'branding_profiles',
      resolve: jest.fn(async () => customBranding),
    }

    // Without org logo: brand stays null, tenantBranding populated
    mockFindOneWithDecryption.mockResolvedValueOnce({ id: ORG_ID, name: 'Northwind', logoUrl: null })
    const resWithoutOrgLogo = await GET(new Request('http://localhost/api/auth/admin/nav'))
    const payloadWithoutOrgLogo = await resWithoutOrgLogo.json()
    expect(payloadWithoutOrgLogo.brand).toBeNull()
    expect(payloadWithoutOrgLogo.tenantBranding).toEqual(customBranding)

    // With org logo: legacy brand still carries org logo untouched, tenantBranding carries tenant identity
    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: ORG_ID,
      name: 'Northwind',
      logoUrl: '/api/attachments/image/org-1',
      logoPreserveAspectRatio: false,
    })
    const resWithOrgLogo = await GET(new Request('http://localhost/api/auth/admin/nav'))
    const payloadWithOrgLogo = await resWithOrgLogo.json()
    expect(payloadWithOrgLogo.brand).toEqual({
      name: 'Northwind',
      logo: {
        src: '/api/attachments/image/org-1',
        alt: 'Northwind logo',
        preserveAspectRatio: false,
      },
    })
    expect(payloadWithOrgLogo.tenantBranding).toEqual(customBranding)
  })

  it('supports product-name-only profiles and explicit null after reset', async () => {
    activeProvider = {
      id: 'branding_profiles',
      resolve: jest.fn(async () => ({ productName: 'Name Only Brand' })),
    }
    const resNameOnly = await GET(new Request('http://localhost/api/auth/admin/nav'))
    const payloadNameOnly = await resNameOnly.json()
    expect(payloadNameOnly.brand).toBeNull()
    expect(payloadNameOnly.tenantBranding).toEqual({ productName: 'Name Only Brand' })

    activeProvider = {
      id: 'branding_profiles',
      resolve: jest.fn(async () => null),
    }
    const resReset = await GET(new Request('http://localhost/api/auth/admin/nav'))
    const payloadReset = await resReset.json()
    expect('tenantBranding' in payloadReset).toBe(true)
    expect(payloadReset.tenantBranding).toBeNull()
  })

  it('caches separate branding for each host in the same scope', async () => {
    navCache = new Map()
    const resolve = jest.fn(async ({ host }: Parameters<TenantBrandingProvider['resolve']>[0]) => ({
      productName: host === 'alpha.example' ? 'Alpha' : 'Beta',
    }))
    activeProvider = { id: 'host-branding', varyByHost: true, resolve }

    for (const [host, productName] of [
      ['alpha.example', 'Alpha'],
      ['beta.example', 'Beta'],
      ['alpha.example', 'Alpha'],
    ]) {
      const request = new Request(`https://${host}/api/auth/admin/nav`, { headers: { host } })
      const response = await GET(request)
      expect((await response.json()).tenantBranding).toEqual({ productName })
    }

    expect(resolve).toHaveBeenCalledTimes(2)
    expect(mockFindOneWithDecryption).toHaveBeenCalledTimes(2)
  })
})
