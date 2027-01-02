/** @jest-environment node */
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { commandRegistry } from '@open-mercato/shared/lib/commands'
import { POST } from '@open-mercato/core/modules/entities/api/encryption'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { ALL_ORGANIZATIONS_COOKIE_VALUE } from '@open-mercato/core/modules/directory/constants'

const HOME_ORG_ID = '00000000-0000-4000-8000-0000000000a1'
const ORG_A_ID = '00000000-0000-4000-8000-0000000000a2'
const ORG_B_ID = '00000000-0000-4000-8000-0000000000a3'
const MANAGE_FEATURE = 'entities.definitions.manage'

const organizations = [HOME_ORG_ID, ORG_A_ID, ORG_B_ID].map((id) => ({ id, descendantIds: [], ancestorIds: [] }))

type AclSnapshot = { isSuperAdmin: boolean; features: string[]; organizations: string[] | null }

let mockAuth: AuthContext
let mockAcl: AclSnapshot
let mockFeatureOrganizationIds: string[] | null

const mockMapRepo = { find: jest.fn(async () => []) }
const mockEm = {
  getRepository: () => mockMapRepo,
  findOne: jest.fn(async () => null),
  find: jest.fn(async (entity: unknown, where: { id?: { $in?: string[] } } | undefined) => {
    if (entity !== Organization) return []
    const requestedIds = where?.id?.$in
    return requestedIds
      ? organizations.filter((organization) => requestedIds.includes(organization.id))
      : organizations
  }),
}
const mockRbac = {
  loadAcl: jest.fn(async () => mockAcl),
  resolveFeatureOrganizationAccess: jest.fn(async () => (
    mockFeatureOrganizationIds === null
      ? { unrestricted: true, filterOrganizationIds: () => [] }
      : { unrestricted: false, filterOrganizationIds: () => mockFeatureOrganizationIds ?? [] }
  )),
}
const mockEncSvc = { invalidateMap: jest.fn(async () => {}) }
const mockUpsertCanonicalEncryptionMap = jest.fn(async (..._args: unknown[]) => ({
  id: 'saved-map',
  updatedAt: new Date('2020-01-02T12:00:00.000Z'),
}))
const mockCommandBus = {
  execute: async (id: string, { input, ctx }: { input: unknown; ctx: never }) => ({
    result: await commandRegistry.get(id)!.execute(input, ctx),
    logEntry: null,
  }),
}
const mockContainer = {
  resolve: (name: string) => {
    if (name === 'commandBus') return mockCommandBus
    if (name === 'em') return mockEm
    if (name === 'rbacService') return mockRbac
    if (name === 'tenantEncryptionService') return mockEncSvc
    throw new Error(`not registered: ${name}`)
  },
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => mockContainer,
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => mockAuth,
}))

jest.mock('@open-mercato/core/modules/entities/lib/encryption-maps', () => ({
  ...jest.requireActual('@open-mercato/core/modules/entities/lib/encryption-maps'),
  upsertCanonicalEncryptionMap: (...args: unknown[]) => mockUpsertCanonicalEncryptionMap(...args),
}))

function buildAuth(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    sub: 'user-1',
    tenantId: 'tenant-1',
    orgId: HOME_ORG_ID,
    isSuperAdmin: false,
    roles: ['admin'],
    ...overrides,
  } as AuthContext
}

function buildSaveRequest(selectedOrganization: string | null): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (selectedOrganization) headers.cookie = `om_selected_org=${selectedOrganization}`
  return new Request('http://x/api/entities/encryption', {
    method: 'POST',
    body: JSON.stringify({ entityId: 'customers:customer_person_profile', fields: [{ field: 'primary_email' }] }),
    headers,
  })
}

describe('POST /api/entities/encryption with the real organization scope resolver', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.OM_ORG_SCOPE_CACHE_TTL_MS
    mockAuth = buildAuth()
    mockAcl = { isSuperAdmin: false, features: [MANAGE_FEATURE], organizations: [ORG_A_ID, ORG_B_ID] }
    mockFeatureOrganizationIds = null
  })

  describe('admin whose visibility list leaves out its home organization', () => {
    it.each([
      ['the all-organizations cookie', ALL_ORGANIZATIONS_COOKIE_VALUE],
      ['no organization cookie', null],
    ])('cannot write the tenant-wide map with %s', async (_label, selectedOrganization) => {
      const res = await POST(buildSaveRequest(selectedOrganization))

      expect(res.status).toBe(400)
      await expect(res.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
      expect(mockMapRepo.find).not.toHaveBeenCalled()
      expect(mockUpsertCanonicalEncryptionMap).not.toHaveBeenCalled()
      expect(mockEncSvc.invalidateMap).not.toHaveBeenCalled()
    })

    it('still writes the map of a selected organization it can see', async () => {
      const res = await POST(buildSaveRequest(ORG_A_ID))

      expect(res.status).toBe(200)
      expect(mockUpsertCanonicalEncryptionMap).toHaveBeenCalledWith(mockEm, expect.objectContaining({
        tenantId: 'tenant-1',
        organizationId: ORG_A_ID,
      }))
    })
  })

  it('rejects the tenant-wide write when the feature gate narrowed the scope to some organizations', async () => {
    mockAuth = buildAuth({ orgId: null })
    mockAcl = { isSuperAdmin: false, features: [MANAGE_FEATURE], organizations: null }
    mockFeatureOrganizationIds = [ORG_A_ID]
    const request = buildSaveRequest(null)

    const featureContext = await resolveFeatureCheckContext({
      container: mockContainer as unknown as AwilixContainer,
      auth: mockAuth,
      request,
      requiredFeatures: [MANAGE_FEATURE],
    })
    const res = await POST(request)

    expect(featureContext.organizationId).toBe(ORG_A_ID)
    expect(featureContext.scope.selectedId).toBeNull()
    expect(res.status).toBe(400)
    expect(mockUpsertCanonicalEncryptionMap).not.toHaveBeenCalled()
  })

  it.each([
    ['an admin without a visibility list', { isSuperAdmin: false, features: [MANAGE_FEATURE], organizations: null }, false],
    ['a superadmin', { isSuperAdmin: true, features: ['*'], organizations: null }, true],
  ])('lets %s write the tenant-wide map with all organizations selected', async (_label, acl, isSuperAdmin) => {
    mockAuth = buildAuth({ isSuperAdmin })
    mockAcl = acl

    const res = await POST(buildSaveRequest(ALL_ORGANIZATIONS_COOKIE_VALUE))

    expect(res.status).toBe(200)
    expect(mockUpsertCanonicalEncryptionMap).toHaveBeenCalledWith(mockEm, expect.objectContaining({
      tenantId: 'tenant-1',
      organizationId: null,
    }))
    expect(mockEncSvc.invalidateMap).toHaveBeenCalledWith('customers:customer_person_profile', 'tenant-1', null)
  })
})
