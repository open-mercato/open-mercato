import { runInNewContext } from 'node:vm'
import { GET, POST, DELETE } from '../domain-mappings'
import { POST as verify } from '../domain-mappings/[id]/verify'
import { POST as healthCheck } from '../domain-mappings/[id]/health-check'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import { guards as domainGuards } from '../../../data/guards'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string) =>
      key === 'customer_accounts.domainMapping.dns.txtNameTooLong'
        ? 'localized TXT hostname guidance'
        : key,
  }),
}))

const mockGetAuth = jest.fn()
const mockUserHasAllFeatures = jest.fn()
const mockFind = jest.fn()
const mockResolveFeatureOrganizationAccess = jest.fn()
const mockFilterOrganizationIds = jest.fn()
const mockResolveOrganizationScope = jest.fn()
const mockGuard = jest.fn()
const mockAfterSuccess = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockService = {
  register: jest.fn(),
  findById: jest.fn(),
  findByOrganization: jest.fn(),
  resolveByHostname: jest.fn(),
  remove: jest.fn(),
  verify: jest.fn(),
  healthCheck: jest.fn(),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuth(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFind(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScope(...args),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationA = '22222222-2222-4222-8222-222222222222'
const organizationB = '33333333-3333-4333-8333-333333333333'
const userId = '44444444-4444-4444-8444-444444444444'
const mappingId = '55555555-5555-4555-8555-555555555555'
const feature = 'customer_accounts.domain.manage'
const baseUrl = 'http://localhost/api/customer_accounts/admin/domain-mappings'

function mapping(organizationId = organizationA, id = mappingId) {
  return {
    id,
    hostname: 'portal.example.test',
    organizationId,
    tenantId,
    provider: 'traefik',
    status: 'pending',
    verifiedAt: null,
    lastDnsCheckAt: null,
    dnsFailureReason: null,
    tlsFailureReason: null,
    tlsRetryCount: 0,
    createdAt: new Date('2026-10-01T00:00:00Z'),
    updatedAt: new Date('2026-10-01T00:00:00Z'),
  }
}

function createRequest(organizationId: string) {
  return new Request(baseUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hostname: 'portal.example.test', organizationId }),
  })
}

const actions = [
  {
    name: 'delete',
    invoke: () => DELETE(new Request(`${baseUrl}?id=${mappingId}`, { method: 'DELETE' })),
    mutation: mockService.remove,
  },
  {
    name: 'verify',
    invoke: () => verify(new Request(`${baseUrl}/${mappingId}/verify`, { method: 'POST' }), {
      params: Promise.resolve({ id: mappingId }),
    }),
    mutation: mockService.verify,
  },
  {
    name: 'health check',
    invoke: () => healthCheck(new Request(`${baseUrl}/${mappingId}/health-check`, { method: 'POST' }), {
      params: Promise.resolve({ id: mappingId }),
    }),
    mutation: mockService.healthCheck,
  },
]

beforeEach(() => {
  jest.resetAllMocks()
  registerMutationGuards([])
  mockCreateRequestContainer.mockImplementation(async () => ({
    resolve: (name: string) => {
      if (name === 'crudMutationGuardService') return { validateMutation: mockGuard, afterMutationSuccess: mockAfterSuccess }
      if (name === 'rbacService') return {
        userHasAllFeatures: mockUserHasAllFeatures,
        resolveFeatureOrganizationAccess: mockResolveFeatureOrganizationAccess,
      }
      if (name === 'em') return { find: mockFind }
      if (name === 'domainMappingService') return mockService
      throw new Error(`[internal] Unexpected service: ${name}`)
    },
  }))
  mockGetAuth.mockResolvedValue({ sub: userId, tenantId, orgId: organizationA })
  mockResolveOrganizationScope.mockResolvedValue({
    selectedId: organizationA,
    filterIds: [organizationA],
    allowedIds: [organizationA, organizationB],
    tenantId,
  })
  mockUserHasAllFeatures.mockImplementation(async (_userId: string, _features: string[], scope: { organizationId: string }) => (
    scope.organizationId === organizationA
  ))
  mockFilterOrganizationIds.mockReturnValue([organizationA])
  mockResolveFeatureOrganizationAccess.mockResolvedValue({
    unrestricted: false, filterOrganizationIds: mockFilterOrganizationIds,
  })
  mockFind.mockResolvedValue([])
  mockGuard.mockResolvedValue(null)
  mockService.findById.mockResolvedValue(mapping())
  mockService.findByOrganization.mockResolvedValue([])
  mockService.resolveByHostname.mockResolvedValue(null)
  mockService.register.mockResolvedValue(mapping())
  mockService.verify.mockResolvedValue({ domainMapping: mapping(), diagnostics: null })
  mockService.healthCheck.mockResolvedValue(mapping())
})

describe('domain mapping list authorization', () => {
  it('restricts the mapping query to bulk-authorized organizations', async () => {
    const organizations = [{ id: organizationA, ancestorIds: [] }, { id: organizationB, ancestorIds: [] }]
    mockFind.mockResolvedValueOnce(organizations).mockResolvedValueOnce([mapping()])

    const response = await GET(new Request(baseUrl))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.domainMappings).toHaveLength(1)
    expect(body.domainMappings[0].organizationId).toBe(organizationA)
    expect(body.domainMappings[0]).toMatchObject({
      ownershipRecord: { name: '_om-verify.portal.example.test', value: `open-mercato-verification=${mappingId}` },
      verificationExpiresAt: '2026-10-03T00:00:00.000Z',
    })
    expect(mockResolveFeatureOrganizationAccess).toHaveBeenCalledTimes(1)
    expect(mockResolveFeatureOrganizationAccess).toHaveBeenCalledWith(userId, [feature], { tenantId })
    expect(mockUserHasAllFeatures).toHaveBeenCalledTimes(1)
    expect(mockFind).toHaveBeenNthCalledWith(1,
      expect.anything(), expect.anything(), { tenant: tenantId, deletedAt: null },
      { fields: ['id', 'ancestorIds'] }, { tenantId },
    )
    expect(mockFilterOrganizationIds).toHaveBeenCalledWith(organizations)
    expect(mockFind).toHaveBeenNthCalledWith(2,
      expect.anything(), expect.anything(), expect.objectContaining({ tenantId, organizationId: { $in: [organizationA] }, deletedAt: null }),
      { orderBy: { createdAt: 'desc' } }, { tenantId, organizationId: organizationA },
    )
  })

  it('keeps unrestricted access tenant-scoped without organization enumeration under All organizations', async () => {
    mockResolveOrganizationScope.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId,
    })
    mockResolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: true })
    mockFind.mockResolvedValue([mapping(), mapping(organizationB)])

    const response = await GET(new Request(baseUrl))

    expect(response.status).toBe(200)
    expect((await response.json()).domainMappings).toHaveLength(2)
    expect(mockFind).toHaveBeenCalledTimes(1)
    expect(mockFind).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), expect.objectContaining({ tenantId, deletedAt: null }), { orderBy: { createdAt: 'desc' } },
      { tenantId, organizationId: null },
    )
  })

  it('narrows unrestricted access to the selected organization from om_selected_org', async () => {
    mockResolveOrganizationScope.mockResolvedValue({
      selectedId: organizationB,
      filterIds: [organizationB],
      allowedIds: null,
      tenantId,
    })
    mockUserHasAllFeatures.mockResolvedValue(true)
    mockResolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: true })
    mockFind.mockResolvedValue([mapping(organizationB)])

    const response = await GET(new Request(baseUrl))

    expect(response.status).toBe(200)
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith(userId, [feature], { tenantId, organizationId: organizationB })
    expect(mockFind).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), expect.objectContaining({ tenantId, organizationId: { $in: [organizationB] }, deletedAt: null }),
      { orderBy: { createdAt: 'desc' } }, { tenantId, organizationId: organizationB },
    )
  })

  it('authorizes GET against a non-home selected organization without requiring the feature in home auth.orgId', async () => {
    mockResolveOrganizationScope.mockResolvedValue({
      selectedId: organizationB,
      filterIds: [organizationB],
      allowedIds: [organizationB],
      tenantId,
    })
    mockUserHasAllFeatures.mockImplementation(async (_sub: string, _features: string[], scope: { organizationId: string }) => (
      scope.organizationId === organizationB
    ))
    mockFilterOrganizationIds.mockReturnValue([organizationB])
    mockFind.mockResolvedValueOnce([{ id: organizationB, ancestorIds: [] }]).mockResolvedValueOnce([mapping(organizationB)])

    const response = await GET(new Request(baseUrl))

    expect(response.status).toBe(200)
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith(userId, [feature], { tenantId, organizationId: organizationB })
    expect(mockUserHasAllFeatures).not.toHaveBeenCalledWith(userId, [feature], { tenantId, organizationId: organizationA })
  })

  it('returns 422 and expires om_selected_org on GET when selectionRejected is true', async () => {
    mockResolveOrganizationScope.mockResolvedValue({
      selectedId: null,
      filterIds: [organizationA],
      allowedIds: [organizationA],
      tenantId,
      selectionRejected: true,
    })

    const response = await GET(new Request(baseUrl))

    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ ok: false, code: 'organization_selection_invalid' })
    expect(response.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0')
    expect(mockFind).not.toHaveBeenCalled()
  })

  it('returns 422 without expiring om_selected_org on POST and DELETE when selectionRejected is true', async () => {
    mockResolveOrganizationScope.mockResolvedValue({
      selectedId: null,
      filterIds: [organizationA],
      allowedIds: [organizationA],
      tenantId,
      selectionRejected: true,
    })

    const postRes = await POST(createRequest(organizationA))
    expect(postRes.status).toBe(422)
    expect(await postRes.json()).toMatchObject({ ok: false, code: 'organization_selection_invalid' })
    expect(postRes.headers.get('set-cookie')).toBeNull()
    expect(mockService.register).not.toHaveBeenCalled()

    const deleteRes = await DELETE(new Request(`${baseUrl}?id=${mappingId}`, { method: 'DELETE' }))
    expect(deleteRes.status).toBe(422)
    expect(await deleteRes.json()).toMatchObject({ ok: false, code: 'organization_selection_invalid' })
    expect(deleteRes.headers.get('set-cookie')).toBeNull()
    expect(mockService.remove).not.toHaveBeenCalled()
  })

  it('returns 403 on GET, POST, and DELETE when organization scope is explicitly empty', async () => {
    mockResolveOrganizationScope.mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId,
    })

    expect((await GET(new Request(baseUrl))).status).toBe(403)
    expect((await POST(createRequest(organizationA))).status).toBe(403)
    expect((await DELETE(new Request(`${baseUrl}?id=${mappingId}`, { method: 'DELETE' }))).status).toBe(403)
    expect(mockFind).not.toHaveBeenCalled()
    expect(mockService.register).not.toHaveBeenCalled()
    expect(mockService.remove).not.toHaveBeenCalled()
  })

  it('returns 400 on malformed ?organizationId= (even for unrestricted principals) and malformed ?id= on DELETE', async () => {
    mockResolveOrganizationScope.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId,
    })
    mockUserHasAllFeatures.mockResolvedValue(true)

    const getRes = await GET(new Request(`${baseUrl}?organizationId=not-a-uuid`))
    expect(getRes.status).toBe(400)
    expect(await getRes.json()).toEqual({
      ok: false,
      error: 'customer_accounts.domainMapping.errors.invalidOrganizationId',
    })
    expect(mockFind).not.toHaveBeenCalled()

    const deleteRes = await DELETE(new Request(`${baseUrl}?id=not-a-uuid`, { method: 'DELETE' }))
    expect(deleteRes.status).toBe(400)
    expect(await deleteRes.json()).toEqual({
      ok: false,
      error: 'customer_accounts.domainMapping.errors.invalidId',
    })
    expect(mockService.findById).not.toHaveBeenCalled()
    expect(mockService.remove).not.toHaveBeenCalled()
  })

  it('returns 404 (not 403) on DELETE when mapping belongs to an organization outside allowedIds', async () => {
    mockResolveOrganizationScope.mockResolvedValue({
      selectedId: organizationA,
      filterIds: [organizationA],
      allowedIds: [organizationA],
      tenantId,
    })
    mockService.findById.mockResolvedValue(mapping(organizationB))

    const deleteRes = await DELETE(new Request(`${baseUrl}?id=${mappingId}`, { method: 'DELETE' }))
    expect(deleteRes.status).toBe(404)
    expect(mockGuard).not.toHaveBeenCalled()
    expect(mockService.remove).not.toHaveBeenCalled()
  })

  it('uses an empty organization constraint when bulk authorization denies every organization', async () => {
    mockFilterOrganizationIds.mockReturnValue([])

    const response = await GET(new Request(baseUrl))

    expect(response.status).toBe(200)
    expect((await response.json()).domainMappings).toEqual([])
    expect(mockFind).toHaveBeenLastCalledWith(
      expect.anything(), expect.anything(), expect.objectContaining({ tenantId, organizationId: { $in: [] }, deletedAt: null }),
      { orderBy: { createdAt: 'desc' } }, { tenantId, organizationId: organizationA },
    )
  })

  it('denies an explicit unauthorized organization filter before loading mappings', async () => {
    const response = await GET(new Request(`${baseUrl}?organizationId=${organizationB}`))

    expect(response.status).toBe(403)
    expect(mockFind).not.toHaveBeenCalled()
  })

  it('keeps authorized organization filters scoped to the tenant', async () => {
    mockFind.mockResolvedValue([mapping()])

    const response = await GET(new Request(`${baseUrl}?organizationId=${organizationA}`))

    expect(response.status).toBe(200)
    expect(mockResolveFeatureOrganizationAccess).not.toHaveBeenCalled()
    expect(mockFind).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), expect.objectContaining({ tenantId, organizationId: organizationA, deletedAt: null }),
      { orderBy: { createdAt: 'desc' } }, { tenantId, organizationId: organizationA },
    )
  })

  it('rejects a session without a tenant before loading mappings', async () => {
    mockGetAuth.mockResolvedValue({ sub: userId, tenantId: null, orgId: organizationA })

    expect((await GET(new Request(baseUrl))).status).toBe(401)
    expect(mockFind).not.toHaveBeenCalled()
  })
})

describe('domain registration authorization', () => {
  it('denies creation in another organization before guards or registration', async () => {
    const response = await POST(createRequest(organizationB))

    expect(response.status).toBe(403)
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith(userId, [feature], { tenantId, organizationId: organizationB })
    expect(mockGuard).not.toHaveBeenCalled()
    expect(mockService.register).not.toHaveBeenCalled()
  })

  it('preserves authorized registration and mutation guard callbacks', async () => {
    mockGuard.mockResolvedValue({ ok: true, shouldRunAfterSuccess: true, metadata: { checked: true } })

    expect((await POST(createRequest(organizationA))).status).toBe(201)
    expect(mockService.register).toHaveBeenCalledWith({
      hostname: 'portal.example.test', tenantId, organizationId: organizationA,
    })
    expect(mockAfterSuccess).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: organizationA, resourceId: mappingId, operation: 'create',
    }))
  })

  it('maps a registration refusal from another bundle to a translated conflict', async () => {
    mockService.register.mockRejectedValueOnce(runInNewContext(
      'Object.assign(new Error("internal details"), { code: "domain_registration_conflict", reason: "limit" })',
    ))

    const response = await POST(createRequest(organizationA))

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ ok: false, error: 'customer_accounts.domainMapping.registrationLimit' })
    expect(mockAfterSuccess).not.toHaveBeenCalled()
  })

  it('honors mutation guard rejection for an authorized organization', async () => {
    mockGuard.mockResolvedValue({ ok: false, status: 409, body: { error: 'Conflict' } })

    expect((await POST(createRequest(organizationA))).status).toBe(409)
    expect(mockService.register).not.toHaveBeenCalled()
  })
})

describe.each(actions)('domain $name authorization', ({ invoke, mutation }) => {
  it('checks the stored organization before guards or side effects', async () => {
    mockService.findById.mockResolvedValue(mapping(organizationB))

    expect((await invoke()).status).toBe(403)
    expect(mockService.findById).toHaveBeenCalledWith(mappingId, { tenantId })
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith(userId, [feature], { tenantId, organizationId: organizationB })
    expect(mockGuard).not.toHaveBeenCalled()
    expect(mutation).not.toHaveBeenCalled()
    expect(mockAfterSuccess).not.toHaveBeenCalled()
  })

  it('preserves authorized operations and guard callbacks', async () => {
    mockGuard.mockResolvedValue({ ok: true, shouldRunAfterSuccess: true, metadata: null })

    expect((await invoke()).status).toBe(200)
    expect(mutation).toHaveBeenCalled()
    expect(mockGuard).toHaveBeenCalledWith(expect.objectContaining({ organizationId: organizationA }))
    expect(mockAfterSuccess).toHaveBeenCalledWith(expect.objectContaining({ organizationId: organizationA }))
  })

  it('preserves tenant-scoped not-found handling', async () => {
    mockService.findById.mockResolvedValue(null)

    expect((await invoke()).status).toBe(404)
    expect(mockService.findById).toHaveBeenCalledWith(mappingId, { tenantId })
    expect(mutation).not.toHaveBeenCalled()
  })

  it('honors guard rejection before the authorized operation', async () => {
    mockGuard.mockResolvedValue({ ok: false, status: 409, body: { error: 'Conflict' } })

    expect((await invoke()).status).toBe(409)
    expect(mutation).not.toHaveBeenCalled()
    expect(mockAfterSuccess).not.toHaveBeenCalled()
  })
})

describe('domain ownership TXT proof, stale delete, and request-scoped guards (#9146)', () => {
  it.each(actions.filter(({ name }) => name !== 'delete'))('maps a concurrent removal during $name to 404', async ({ invoke, mutation }) => {
    mutation.mockRejectedValueOnce(runInNewContext(
      'Object.assign(new Error("internal details"), { code: "domain_mapping_unavailable" })',
    ))

    const response = await invoke()

    expect(response.status).toBe(404)
    expect(mockAfterSuccess).not.toHaveBeenCalled()
  })

  afterEach(() => {
    registerMutationGuards([])
  })

  it('forwards optimistic-lock expected version and returns 409 on stale DELETE', async () => {
    mockService.remove.mockRejectedValueOnce(new CrudHttpError(409, {
      error: 'Record changed',
      code: 'optimistic_lock_conflict',
      currentUpdatedAt: '2026-10-02T00:00:00.000Z',
      expectedUpdatedAt: '2026-10-01T00:00:00.000Z',
    }))

    const response = await DELETE(new Request(`${baseUrl}?id=${mappingId}`, {
      method: 'DELETE',
      headers: { 'x-om-ext-optimistic-lock-expected-updated-at': '2026-10-01T00:00:00.000Z' },
    }))

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'optimistic_lock_conflict' })
    expect(mockService.remove).toHaveBeenCalledWith(mappingId, expect.objectContaining({
      tenantId,
      expectedUpdatedAt: '2026-10-01T00:00:00.000Z',
      container: expect.any(Object),
    }))
    expect(mockAfterSuccess).not.toHaveBeenCalled()
  })

  it('returns documented 409 when TLS health-check runs before DNS ownership verification', async () => {
    mockService.healthCheck.mockRejectedValueOnce(new CrudHttpError(409, {
      error: 'Unverified',
      code: 'domain_mapping_not_verified',
    }))

    const response = await healthCheck(new Request(`${baseUrl}/${mappingId}/health-check`, { method: 'POST' }), {
      params: Promise.resolve({ id: mappingId }),
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      ok: false,
      error: 'customer_accounts.domainMapping.dns.txtUnverified',
      code: 'domain_mapping_not_verified',
    })
    expect(mockAfterSuccess).not.toHaveBeenCalled()
  })

  it('translates the overlong TXT name field error before returning 400', async () => {
    const hostname = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(51)].join('.')
    const response = await POST(new Request(baseUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hostname, organizationId: organizationA }),
    }))
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      issues: { fieldErrors: { hostname: ['localized TXT hostname guidance'] } },
    })
    expect(mockService.register).not.toHaveBeenCalled()
  })

  it('refuses a registry guard transformation into an unauthorized organization', async () => {
    registerMutationGuards([{
      moduleId: 'customer_accounts',
      guards: [{
        id: 'test.org-swap',
        targetEntity: 'customer_accounts.domain_mapping',
        operations: ['create'],
        validate: async () => ({ ok: true, modifiedPayload: { organizationId: organizationB } }),
      }],
    }])

    expect((await POST(createRequest(organizationA))).status).toBe(400)
    expect(mockService.register).not.toHaveBeenCalled()
  })

  it('reuses the route request container across first-party domain guards without creating extra containers', async () => {
    registerMutationGuards([{ moduleId: 'customer_accounts', guards: domainGuards }])

    expect((await POST(createRequest(organizationA))).status).toBe(201)
    expect(mockCreateRequestContainer).toHaveBeenCalledTimes(1)

    mockCreateRequestContainer.mockClear()
    expect((await DELETE(new Request(`${baseUrl}?id=${mappingId}`, { method: 'DELETE' }))).status).toBe(200)
    expect(mockCreateRequestContainer).toHaveBeenCalledTimes(1)
  })

  it('returns localized 409 response from orgLimitGuard when an organization already has 2 domains', async () => {
    registerMutationGuards([{ moduleId: 'customer_accounts', guards: domainGuards }])
    mockService.findByOrganization.mockResolvedValueOnce([
      mapping(organizationA, '55555555-5555-4555-8555-555555555551'),
      mapping(organizationA, '55555555-5555-4555-8555-555555555552'),
    ])

    const response = await POST(createRequest(organizationA))

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      ok: false,
      error: 'customer_accounts.domainMapping.registrationLimit',
      guardId: 'customer_accounts.domain_mapping.org-limit',
    })
    expect(mockService.register).not.toHaveBeenCalled()
    expect(mockAfterSuccess).not.toHaveBeenCalled()
  })

  it('returns localized 409 response from hostnameUniqueGuard when an active domain belongs to another organization', async () => {
    registerMutationGuards([{ moduleId: 'customer_accounts', guards: domainGuards }])
    mockService.resolveByHostname.mockResolvedValueOnce({
      domainMappingId: mappingId,
      hostname: 'portal.example.test',
      tenantId,
      organizationId: organizationB,
      orgSlug: null,
      status: 'active',
    })

    const response = await POST(createRequest(organizationA))

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      ok: false,
      error: 'customer_accounts.domainMapping.alreadyClaimed',
      guardId: 'customer_accounts.domain_mapping.hostname-unique',
    })
    expect(mockService.register).not.toHaveBeenCalled()
    expect(mockAfterSuccess).not.toHaveBeenCalled()
  })
})
