/** @jest-environment node */

const TENANT_ID = '123e4567-e89b-12d3-a456-426614174001'
const ORG_ID = '123e4567-e89b-12d3-a456-426614174002'
const USER_ID = '123e4567-e89b-12d3-a456-426614174010'

const mockFindOneWithDecryption = jest.fn()
const mockResolveFeatureCheckContext = jest.fn()
const mockIsModuleEnabled = jest.fn()
const mockBuildAdminNav = jest.fn()
const mockBuildSettingsSections = jest.fn()

const mockEm = { find: jest.fn(async () => []), findOne: jest.fn(async () => null) }
const mockRbacService = {
  loadAcl: jest.fn(async () => ({ isSuperAdmin: true, features: ['*'] })),
  getEffectiveFeatures: jest.fn(async () => ['*']),
  userHasAllFeatures: jest.fn(async () => true),
}

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'rbacService') return mockRbacService
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: (...args: unknown[]) => mockResolveFeatureCheckContext(...args),
  getSelectedOrganizationFromRequest: jest.fn(() => null),
}))

jest.mock('@open-mercato/core/modules/directory/constants', () => ({
  isAllOrganizationsSelection: (value: string | null) => value === '__all__',
}))

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  filterGrantsByEnabledModules: (grants: string[]) => grants,
  hasEnabledModulesRegistry: () => true,
  isModuleEnabled: (...args: unknown[]) => mockIsModuleEnabled(...args),
}))

jest.mock('@open-mercato/ui/backend/utils/nav', () => ({
  buildAdminNav: (...args: unknown[]) => mockBuildAdminNav(...args),
  buildSettingsSections: (...args: unknown[]) => mockBuildSettingsSections(...args),
  buildProfileSections: jest.fn(() => []),
  computeSettingsPathPrefixes: jest.fn(() => []),
  convertToSectionNavGroups: jest.fn(() => []),
  mergeSectionsWithDiscovered: jest.fn((baseline: unknown) => baseline),
}))

jest.mock('@open-mercato/ui/backend/icons/lucideRegistry', () => ({
  resolveRegisteredLucideIconNode: jest.fn(() => null),
}))

jest.mock('../profile-sections', () => ({
  profileSections: [],
  profilePathPrefixes: [],
}))

jest.mock('@open-mercato/core/modules/auth/services/sidebarPreferencesService', () => ({
  applySidebarPreference: (groups: unknown) => groups,
  loadFirstRoleSidebarPreference: jest.fn(async () => null),
  findSidebarPreference: jest.fn(async () => null),
}))

jest.mock('../installationSuperAdmin', () => ({
  isLiveInstallationSuperAdmin: jest.fn(async () => true),
}))

import { resolveBackendChromePayload } from '../backendChrome'

function resolve() {
  return resolveBackendChromePayload({
    auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID, roles: [] } as never,
    locale: 'en',
    modules: [],
    translate: (_key: string | undefined, fallback: string) => fallback,
    selectedOrganizationId: ORG_ID,
    selectedTenantId: TENANT_ID,
  })
}

describe('resolveBackendChromePayload optional attachments logo gating', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockBuildAdminNav.mockResolvedValue([
      {
        href: '/backend/directory/branding',
        title: 'Organization branding',
        defaultTitle: 'Organization branding',
        groupId: 'settings.sections.directory',
        group: 'Directory',
        groupDefaultName: 'Directory',
        enabled: true,
        hidden: false,
        pageContext: 'settings',
      },
      {
        href: '/backend/directory/organizations',
        title: 'Organizations',
        defaultTitle: 'Organizations',
        groupId: 'settings.sections.directory',
        group: 'Directory',
        groupDefaultName: 'Directory',
        enabled: true,
        hidden: false,
        pageContext: 'settings',
      },
    ])
    mockBuildSettingsSections.mockReturnValue([])
    mockResolveFeatureCheckContext.mockResolvedValue({
      organizationId: ORG_ID,
      scope: {
        selectedId: ORG_ID,
        filterIds: [ORG_ID],
        allowedIds: [ORG_ID],
        tenantId: TENANT_ID,
      },
      allowedOrganizationIds: [ORG_ID],
    })
  })

  it('uses default Open Mercato logo (brand: null) for an attachment logo and hides branding nav when attachments is disabled', async () => {
    mockIsModuleEnabled.mockReturnValue(false)
    mockFindOneWithDecryption.mockResolvedValue({
      id: ORG_ID,
      name: 'Acme',
      logoUrl: '/api/attachments/file/11111111-1111-4111-8111-111111111111',
      logoPreserveAspectRatio: true,
    })

    const payload = await resolve()

    expect(mockIsModuleEnabled).toHaveBeenCalledWith('attachments')
    expect(payload.brand).toBeNull()
    expect(payload.currentOrganization).toEqual({ id: ORG_ID, name: 'Acme' })
    const passedEntries = mockBuildSettingsSections.mock.calls[0][0] as Array<{ href: string }>
    expect(passedEntries.map((entry) => entry.href)).toEqual(['/backend/directory/organizations'])
  })

  it('uses default Open Mercato logo (brand: null) even for an external logo URL when attachments is disabled', async () => {
    mockIsModuleEnabled.mockReturnValue(false)
    mockFindOneWithDecryption.mockResolvedValue({
      id: ORG_ID,
      name: 'Acme',
      logoUrl: 'https://example.com/logo.svg',
      logoPreserveAspectRatio: true,
    })

    const payload = await resolve()

    expect(payload.brand).toBeNull()
  })

  it('exposes custom logo and keeps branding nav when attachments is enabled', async () => {
    mockIsModuleEnabled.mockReturnValue(true)
    mockFindOneWithDecryption.mockResolvedValue({
      id: ORG_ID,
      name: 'Acme',
      logoUrl: '/api/attachments/file/11111111-1111-4111-8111-111111111111',
      logoPreserveAspectRatio: false,
    })

    const payload = await resolve()

    expect(mockIsModuleEnabled).toHaveBeenCalledWith('attachments')
    expect(payload.brand).toEqual({
      name: 'Acme',
      logo: {
        src: '/api/attachments/file/11111111-1111-4111-8111-111111111111',
        alt: 'Acme logo',
        preserveAspectRatio: false,
      },
    })
    const passedEntries = mockBuildSettingsSections.mock.calls[0][0] as Array<{ href: string }>
    expect(passedEntries.map((entry) => entry.href)).toEqual([
      '/backend/directory/branding',
      '/backend/directory/organizations',
    ])
  })
})
