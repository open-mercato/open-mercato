/** @jest-environment node */

import { getCurrentCacheTenant } from '@open-mercato/cache/tenantContext'
import { DELETE, GET, PUT } from '../route'

const TENANT_ID = '123e4567-e89b-12d3-a456-426614174001'
const OTHER_TENANT_ID = '123e4567-e89b-12d3-a456-426614174099'
const ORG_ID = '123e4567-e89b-12d3-a456-426614174002'
const ROLE_ID = '123e4567-e89b-12d3-a456-426614174050'
const OTHER_ROLE_ID = '123e4567-e89b-12d3-a456-426614174051'
const UNKNOWN_ROLE_ID = '123e4567-e89b-12d3-a456-426614174052'

const mockGetAuthFromRequest = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockLoadRoleSidebarPreferences = jest.fn()
const mockLoadRoleSidebarPreferenceUpdatedAt = jest.fn()
const mockDeleteByTags = jest.fn()
const mockReportError = jest.fn()

const mockEm = {
  find: jest.fn(),
  findOne: jest.fn(),
  nativeDelete: jest.fn(),
  flush: jest.fn(),
  begin: jest.fn(),
  commit: jest.fn(),
  rollback: jest.fn(),
}

const mockRbacService = { userHasAllFeatures: jest.fn() }

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'rbacService') return mockRbacService
    if (token === 'cache') {
      return { deleteByTags: (tags: string[]) => mockDeleteByTags(getCurrentCacheTenant(), tags) }
    }
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((req: Request) => mockGetAuthFromRequest(req)),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: jest.fn(
    async ({ auth }: { auth?: { orgId?: string | null } }) => auth?.orgId ?? null,
  ),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ locale: 'en' })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

jest.mock('../../../../services/sidebarPreferencesService', () => ({
  loadRoleSidebarPreferences: (...args: unknown[]) => mockLoadRoleSidebarPreferences(...args),
  loadRoleSidebarPreferenceUpdatedAt: (...args: unknown[]) => mockLoadRoleSidebarPreferenceUpdatedAt(...args),
  loadRoleSidebarPreferenceUpdatedAtBatch: jest.fn(),
  findSidebarPreference: jest.fn(),
  loadSidebarPreferenceUpdatedAt: jest.fn(),
  saveRoleSidebarPreference: jest.fn(),
  saveSidebarPreference: jest.fn(),
}))

function roleReadRequest(): Request {
  return new Request(`http://localhost/api/auth/sidebar/preferences?roleId=${ROLE_ID}`, {
    method: 'GET',
  })
}

function putRequest(body: Record<string, unknown>): Request {
  return new Request('http://localhost/api/auth/sidebar/preferences', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('findRoleInScope tenant-scoped query (issue #2730)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockRbacService.userHasAllFeatures.mockResolvedValue(true)
    mockLoadRoleSidebarPreferences.mockResolvedValue(new Map())
    mockLoadRoleSidebarPreferenceUpdatedAt.mockResolvedValue(null)
    mockFindWithDecryption.mockResolvedValue([])
  })

  it('passes a tenant-scoped where clause to the DB query when tenantId is set', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID })
    mockFindOneWithDecryption.mockResolvedValue({ id: ROLE_ID, name: 'Editor', tenantId: TENANT_ID })

    const res = await GET(roleReadRequest())
    expect(res.status).toBe(200)

    expect(mockFindOneWithDecryption).toHaveBeenCalledTimes(1)
    const where = mockFindOneWithDecryption.mock.calls[0][2]
    expect(where).toEqual({
      id: ROLE_ID,
      $or: [{ tenantId: TENANT_ID }, { tenantId: null }],
    })
  })

  it('scopes the DB query to global roles only when tenantId is null', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: null, orgId: null })
    mockFindOneWithDecryption.mockResolvedValue({ id: ROLE_ID, name: 'Global', tenantId: null })

    const res = await GET(roleReadRequest())
    expect(res.status).toBe(200)

    const where = mockFindOneWithDecryption.mock.calls[0][2]
    expect(where).toEqual({ id: ROLE_ID, tenantId: null })
  })

  it('still rejects a cross-tenant role row as a defense-in-depth post-check', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID })
    // Simulate the DB returning a foreign-tenant row (e.g. if the where clause were later weakened).
    mockFindOneWithDecryption.mockResolvedValue({ id: ROLE_ID, name: 'Foreign', tenantId: OTHER_TENANT_ID })

    const res = await GET(roleReadRequest())
    expect(res.status).toBe(404)
  })
})

describe('role sidebar preference cache invalidation', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID })
    mockRbacService.userHasAllFeatures.mockResolvedValue(true)
    const role = { id: ROLE_ID, name: 'Editor', tenantId: TENANT_ID }
    mockFindOneWithDecryption.mockResolvedValue(role)
    mockFindWithDecryption.mockResolvedValue([
      role,
      { id: OTHER_ROLE_ID, name: 'Reviewer', tenantId: TENANT_ID },
    ])
    mockLoadRoleSidebarPreferences.mockResolvedValue(new Map())
    mockLoadRoleSidebarPreferenceUpdatedAt.mockResolvedValue(null)
  })

  it('evicts the role navigation tag when saving a role preference directly', async () => {
    const response = await PUT(putRequest({ scope: { type: 'role', roleId: ROLE_ID } }))

    expect(response.status).toBe(200)
    expect(mockDeleteByTags).toHaveBeenCalledWith(TENANT_ID, ['nav:sidebar:role:Editor'])
  })

  it.each([
    ['applying', { applyToRoles: [ROLE_ID] }, ['nav:sidebar:role:Editor']],
    ['clearing', { clearRoleIds: [OTHER_ROLE_ID, UNKNOWN_ROLE_ID] }, ['nav:sidebar:role:Reviewer']],
    [
      'applying and clearing',
      { applyToRoles: [ROLE_ID], clearRoleIds: [ROLE_ID, OTHER_ROLE_ID] },
      ['nav:sidebar:role:Editor', 'nav:sidebar:role:Reviewer'],
    ],
  ] as const)('evicts the saved user and affected role tags when %s role preferences', async (_operation, body, roleTags) => {
    const response = await PUT(putRequest(body))

    expect(response.status).toBe(200)
    expect(mockDeleteByTags).toHaveBeenCalledTimes(1)
    expect(mockDeleteByTags).toHaveBeenCalledWith(TENANT_ID, [
      'nav:sidebar:user:user-1',
      `nav:sidebar:scope:user-1:${TENANT_ID}:${ORG_ID}:en`,
      ...roleTags,
    ])
  })

  it('reports cache invalidation failures without failing an already-saved role preference', async () => {
    const error = new Error('[internal] cache unavailable')
    mockDeleteByTags.mockRejectedValueOnce(error)

    const response = await PUT(putRequest({ scope: { type: 'role', roleId: ROLE_ID } }))

    expect(response.status).toBe(200)
    expect(mockReportError).toHaveBeenCalledWith(error, {
      module: 'auth',
      code: 'auth.sidebar_cache_invalidation_failed',
    })
  })

  it('evicts the role navigation tag when deleting a role preference directly', async () => {
    const response = await DELETE(new Request(
      `http://localhost/api/auth/sidebar/preferences?roleId=${ROLE_ID}`,
      { method: 'DELETE' },
    ))

    expect(response.status).toBe(200)
    expect(mockDeleteByTags).toHaveBeenCalledWith(TENANT_ID, ['nav:sidebar:role:Editor'])
  })
})
