/** @jest-environment node */

const TENANT_ID = '123e4567-e89b-12d3-a456-426614174001'
const ORG_ID = '123e4567-e89b-12d3-a456-426614174002'
const USER_ID = '123e4567-e89b-12d3-a456-426614174010'

const mockFindOneWithDecryption = jest.fn()
const mockResolveFeatureCheckContext = jest.fn()
const mockIsModuleEnabled = jest.fn()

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
  isModuleEnabled: (...args: unknown[]) => mockIsModuleEnabled(...args),
}))

jest.mock('@open-mercato/ui/backend/utils/nav', () => ({
  buildAdminNav: jest.fn(async () => []),
  buildSettingsSections: jest.fn(() => []),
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

  it('falls back to null brand for an attachment file logo when attachments is disabled', async () => {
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
  })

  it('falls back to null brand for an attachment image logo with query string when attachments is disabled', async () => {
    mockIsModuleEnabled.mockReturnValue(false)
    mockFindOneWithDecryption.mockResolvedValue({
      id: ORG_ID,
      name: 'Acme',
      logoUrl: '/api/attachments/image/11111111-1111-4111-8111-111111111111/acme.png?width=320&height=320',
      logoPreserveAspectRatio: false,
    })

    const payload = await resolve()

    expect(payload.brand).toBeNull()
  })

  it('exposes an external logo URL even when attachments is disabled', async () => {
    mockIsModuleEnabled.mockReturnValue(false)
    mockFindOneWithDecryption.mockResolvedValue({
      id: ORG_ID,
      name: 'Acme',
      logoUrl: 'https://example.com/logo.svg',
      logoPreserveAspectRatio: true,
    })

    const payload = await resolve()

    expect(mockIsModuleEnabled).not.toHaveBeenCalled()
    expect(payload.brand).toEqual({
      name: 'Acme',
      logo: {
        src: 'https://example.com/logo.svg',
        alt: 'Acme logo',
        preserveAspectRatio: true,
      },
    })
  })

  it('exposes an attachment-backed logo when attachments is enabled', async () => {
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
  })
})
