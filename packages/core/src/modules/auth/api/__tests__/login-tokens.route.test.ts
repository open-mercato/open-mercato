/** @jest-environment node */
import { POST as issue } from '@open-mercato/core/modules/auth/api/login-tokens/route'
import { GET as exchangeGet, POST as exchangePost } from '@open-mercato/core/modules/auth/api/login-tokens/exchange/route'
import { getAuthFromRequest, resolveAuthFromRequestDetailed } from '@open-mercato/shared/lib/auth/server'
import { isStaffTenantActive } from '@open-mercato/core/modules/auth/lib/tenantEligibility'
import { assertActorCanAccessUserTarget, isUserEffectivelySuperAdmin } from '@open-mercato/core/modules/auth/lib/grantChecks'
import { consumeLoginToken, issueLoginToken, peekLoginToken } from '@open-mercato/core/modules/auth/lib/loginTokens'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'
const HOME_ORG_ID = '55555555-5555-4555-8555-555555555555'
const USER_ID = '44444444-4444-4444-8444-444444444444'
const RAW_TOKEN = 'b'.repeat(64)

const mockFindOne = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
}))

const rbacMock: {
  loadAcl: jest.Mock
  getGrantedFeatures?: jest.Mock
  loadAclsForOrganizationsWithEntityManager?: jest.Mock
} = { loadAcl: jest.fn() }
const authServiceMock = {
  createSession: jest.fn(),
  deleteSessionById: jest.fn(async () => undefined),
  getUserRoles: jest.fn(async () => ['employee']),
  updateLastLoginAt: jest.fn(async () => undefined),
}
let mfaAdmissionMock: { admit: jest.Mock } | null = null
const containerMock = {
  resolve: jest.fn((name: string) => {
    if (name === 'rbacService') return rbacMock
    if (name === 'authService') return authServiceMock
    if (name === 'loginMfaAdmissionService') return mfaAdmissionMock
    if (name === 'em') return {}
    return null
  }),
}
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => containerMock,
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
  resolveAuthFromRequestDetailed: jest.fn(),
  isSuperAdminAuth: (auth: Record<string, unknown> | null) => auth?.isSuperAdmin === true,
}))
jest.mock('@open-mercato/shared/lib/auth/jwt', () => ({ signJwt: jest.fn(() => 'jwt-token') }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))
jest.mock('@open-mercato/core/modules/auth/lib/rateLimitCheck', () => ({
  checkAuthRateLimit: jest.fn(async () => ({ error: null, compoundKey: null })),
}))
jest.mock('@open-mercato/core/modules/auth/lib/tenantEligibility', () => ({
  isStaffTenantActive: jest.fn(async () => true),
}))
jest.mock('@open-mercato/core/modules/auth/lib/grantChecks', () => ({
  assertActorCanAccessUserTarget: jest.fn(async () => undefined),
  isUserEffectivelySuperAdmin: jest.fn(async () => false),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({ allowedIds: null })),
}))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn(async () => ({ ok: true, runAfterSuccess: async () => undefined })),
}))
jest.mock('@open-mercato/core/modules/auth/events', () => ({
  emitAuthEvent: jest.fn(async () => undefined),
}))
jest.mock('@open-mercato/core/modules/auth/lib/loginTokens', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/auth/lib/loginTokens')
  return { ...actual, issueLoginToken: jest.fn(), consumeLoginToken: jest.fn(), peekLoginToken: jest.fn() }
})

const getAuthMock = getAuthFromRequest as jest.MockedFunction<typeof getAuthFromRequest>
const resolveAuthDetailedMock = resolveAuthFromRequestDetailed as jest.MockedFunction<typeof resolveAuthFromRequestDetailed>
const assertActorCanAccessMock = assertActorCanAccessUserTarget as jest.MockedFunction<typeof assertActorCanAccessUserTarget>
const isSuperAdminTargetMock = isUserEffectivelySuperAdmin as jest.MockedFunction<typeof isUserEffectivelySuperAdmin>
const resolveOrgScopeMock = resolveOrganizationScopeForRequest as jest.MockedFunction<typeof resolveOrganizationScopeForRequest>
const tenantActiveMock = isStaffTenantActive as jest.MockedFunction<typeof isStaffTenantActive>
const issueMock = issueLoginToken as jest.MockedFunction<typeof issueLoginToken>
const consumeMock = consumeLoginToken as jest.MockedFunction<typeof consumeLoginToken>
const peekMock = peekLoginToken as jest.MockedFunction<typeof peekLoginToken>

const ORIGINAL_ENV = { ...process.env }

function issueRequest(body: Record<string, unknown>) {
  return new Request('http://localhost/api/auth/login-tokens', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

const targetUser = { id: USER_ID, tenantId: TENANT_ID, organizationId: ORG_ID, email: 'demo@example.com', isConfirmed: true }

describe('POST /api/auth/login-tokens', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    process.env = { ...ORIGINAL_ENV, OM_LOGIN_TOKENS_ENABLED: 'true' }
    mockFindOne.mockResolvedValue(targetUser)
    rbacMock.loadAcl.mockResolvedValue({ isSuperAdmin: false, features: ['auth.login_tokens.issue'] })
    delete rbacMock.getGrantedFeatures
    delete rbacMock.loadAclsForOrganizationsWithEntityManager
    resolveOrgScopeMock.mockResolvedValue({ selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT_ID })
    assertActorCanAccessMock.mockResolvedValue(undefined)
    isSuperAdminTargetMock.mockResolvedValue(false)
    mfaAdmissionMock = null
    getAuthMock.mockResolvedValue({ sub: 'api_key:1', keyId: 'key-1', isApiKey: true, tenantId: TENANT_ID, orgId: null })
    issueMock.mockImplementation(async (_em, input) => ({
      token: RAW_TOKEN,
      record: {
        id: 'login-token-1',
        expiresAt: new Date('2026-12-21T10:01:00.000Z'),
        sessionExpiresAt: input.sessionExpiresAt,
      },
    }) as never)
  })

  afterAll(() => {
    process.env = { ...ORIGINAL_ENV }
  })

  test('returns 404 while the feature flag is off', async () => {
    process.env.OM_LOGIN_TOKENS_ENABLED = 'false'
    const res = await issue(issueRequest({ userId: USER_ID }))
    expect(res.status).toBe(404)
    expect(issueMock).not.toHaveBeenCalled()
  })

  test('issues a token for an API key in the same tenant', async () => {
    const res = await issue(issueRequest({ userId: USER_ID, embedded: true, redirect: '/backend/customers', sessionTtlSeconds: 900 }))
    expect(res.status).toBe(201)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = await res.json()
    expect(body.token).toBe(RAW_TOKEN)
    expect(body.exchangePath).toBe(`/api/auth/login-tokens/exchange?token=${RAW_TOKEN}`)
    expect(issueMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      embedded: true,
      redirectPath: '/backend/customers',
      issuedBy: 'api_key:key-1',
      ttlSeconds: 60,
    }))
  })

  test('returns an exchange path that carries the configured base path', async () => {
    process.env.OM_BASE_PATH = '/app'
    const res = await issue(issueRequest({ userId: USER_ID }))
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.exchangePath).toBe(`/app/api/auth/login-tokens/exchange?token=${RAW_TOKEN}`)
  })

  test('refuses interactive sessions of non-super-admin users', async () => {
    getAuthMock.mockResolvedValue({ sub: 'admin-user', tenantId: TENANT_ID, orgId: ORG_ID })
    const res = await issue(issueRequest({ userId: USER_ID }))
    expect(res.status).toBe(403)
    expect(issueMock).not.toHaveBeenCalled()
  })

  test.each([
    [['auth.*']],
    [['*']],
    [[]],
  ])('refuses API keys whose grant is not explicit (%j)', async (features) => {
    rbacMock.loadAcl.mockResolvedValue({ isSuperAdmin: false, features })
    const res = await issue(issueRequest({ userId: USER_ID }))
    expect(res.status).toBe(403)
    expect(issueMock).not.toHaveBeenCalled()
  })

  test('refuses cross-tenant issuance for non-super-admin API keys and scopes user lookup to caller tenant', async () => {
    mockFindOne.mockResolvedValue({ ...targetUser, tenantId: OTHER_TENANT_ID })
    const res = await issue(issueRequest({ userId: USER_ID }))
    expect(res.status).toBe(404)
    expect(issueMock).not.toHaveBeenCalled()
    expect(mockFindOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ id: USER_ID, tenantId: TENANT_ID, deletedAt: null }),
      {},
      expect.objectContaining({ tenantId: TENANT_ID }),
    )
  })

  test('refuses a tenant hint that does not match the target user', async () => {
    const res = await issue(issueRequest({ userId: USER_ID, tenantId: OTHER_TENANT_ID }))
    expect(res.status).toBe(404)
  })

  test('allows super-admin API keys to issue across tenants and passes wildcard caller userFeatures to mutation guards', async () => {
    getAuthMock.mockResolvedValue({ sub: 'api_key:2', keyId: 'key-2', isApiKey: true, isSuperAdmin: true, tenantId: TENANT_ID, orgId: null })
    mockFindOne.mockResolvedValue({ ...targetUser, tenantId: OTHER_TENANT_ID })
    const res = await issue(issueRequest({ userId: USER_ID }))
    expect(res.status).toBe(201)
    expect(runRouteMutationGuards).toHaveBeenCalledWith(expect.objectContaining({
      auth: expect.objectContaining({
        tenantId: OTHER_TENANT_ID,
        userId: 'api_key:2',
        userFeatures: ['*'],
      }),
    }))
  })

  test('refuses super-admin targets', async () => {
    isSuperAdminTargetMock.mockResolvedValue(true)
    const res = await issue(issueRequest({ userId: USER_ID }))
    expect(res.status).toBe(403)
    expect(issueMock).not.toHaveBeenCalled()
  })

  test('refuses non-human user targets', async () => {
    mockFindOne.mockResolvedValue({ ...targetUser, kind: 'agent' })
    const res = await issue(issueRequest({ userId: USER_ID }))
    expect(res.status).toBe(404)
    expect(issueMock).not.toHaveBeenCalled()
  })

  test('refuses multi-role tenant API key lacking explicit grant in target user organization', async () => {
    rbacMock.loadAcl.mockImplementation(async (_sub: string, scope: { organizationId?: string | null }) => {
      if (scope.organizationId === null) return { isSuperAdmin: false, features: ['auth.login_tokens.issue', 'auth.*'] }
      return { isSuperAdmin: false, features: ['auth.*'] }
    })
    const res = await issue(issueRequest({ userId: USER_ID }))
    expect(res.status).toBe(403)
    expect(issueMock).not.toHaveBeenCalled()
  })

  test.each([
    'https://evil.example/backend',
    '//evil.example/backend',
    'backend',
    '/backend//evil.example',
  ])('rejects unsafe redirect %s', async (redirect) => {
    const res = await issue(issueRequest({ userId: USER_ID, redirect }))
    expect(res.status).toBe(422)
  })

  test('rejects unknown fields', async () => {
    const res = await issue(issueRequest({ userId: USER_ID, roles: ['superadmin'] }))
    expect(res.status).toBe(422)
  })

  test.each([
    { label: 'empty filterIds and allowedIds', scope: { selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT_ID } },
    { label: 'empty filterIds with null allowedIds', scope: { selectedId: null, filterIds: [], allowedIds: null, tenantId: TENANT_ID } },
    { label: 'null filterIds with empty allowedIds', scope: { selectedId: null, filterIds: null, allowedIds: [], tenantId: TENANT_ID } },
  ])('fails closed with 403 when organization scope is explicitly empty ($label)', async ({ scope }) => {
    resolveOrgScopeMock.mockResolvedValueOnce(scope)
    const res = await issue(issueRequest({ userId: USER_ID }))
    expect(res.status).toBe(403)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(rbacMock.loadAcl).not.toHaveBeenCalled()
    expect(mockFindOne).not.toHaveBeenCalled()
    expect(issueMock).not.toHaveBeenCalled()
  })

  test('fails closed with 422 organization_selection_invalid when selectionRejected is true', async () => {
    resolveOrgScopeMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [ORG_ID],
      allowedIds: [ORG_ID],
      tenantId: TENANT_ID,
      selectionRejected: true,
    })
    const res = await issue(issueRequest({ userId: USER_ID }))
    expect(res.status).toBe(422)
    expect(res.headers.get('cache-control')).toBe('no-store')
    await expect(res.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(rbacMock.loadAcl).not.toHaveBeenCalled()
    expect(mockFindOne).not.toHaveBeenCalled()
    expect(issueMock).not.toHaveBeenCalled()
  })

  test('resolves interactive caller superadmin status against authorized org scope instead of raw home auth.orgId', async () => {
    getAuthMock.mockResolvedValue({ sub: 'user-1', tenantId: TENANT_ID, orgId: HOME_ORG_ID })
    resolveOrgScopeMock.mockResolvedValueOnce({
      selectedId: ORG_ID,
      filterIds: [ORG_ID],
      allowedIds: [ORG_ID],
      tenantId: TENANT_ID,
    })
    rbacMock.loadAcl.mockResolvedValue({ isSuperAdmin: false, features: [] })

    const res = await issue(issueRequest({ userId: USER_ID }))
    expect(res.status).toBe(403)
    expect(rbacMock.loadAcl).toHaveBeenCalledWith('user-1', {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    expect(rbacMock.loadAcl).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ organizationId: HOME_ORG_ID }))
  })

  test('evaluates explicit API key grant, target guard, user lookup, and mutation guard features in authorized org scope rather than raw home auth.orgId', async () => {
    const getGrantedFeaturesMock = jest.fn(async (_sub: string, scope: { tenantId: string | null; organizationId: string | null }) => {
      if (scope.organizationId === ORG_ID) return ['auth.login_tokens.issue', 'guard.org_b']
      return ['guard.home_org_a']
    })
    rbacMock.getGrantedFeatures = getGrantedFeaturesMock
    getAuthMock.mockResolvedValue({
      sub: 'api_key:cross-org',
      keyId: 'key-cross-org',
      isApiKey: true,
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
    })
    const authorizedScope = {
      selectedId: ORG_ID,
      filterIds: [ORG_ID],
      allowedIds: [ORG_ID],
      tenantId: TENANT_ID,
    }
    resolveOrgScopeMock.mockResolvedValueOnce(authorizedScope)
    rbacMock.loadAcl.mockImplementation(async (_sub: string, scope: { organizationId?: string | null }) => {
      if (scope.organizationId === ORG_ID) return { isSuperAdmin: false, features: ['auth.login_tokens.issue'] }
      return { isSuperAdmin: false, features: ['auth.*'] }
    })

    const res = await issue(issueRequest({ userId: USER_ID }))
    expect(res.status).toBe(201)
    expect(rbacMock.loadAcl).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ organizationId: HOME_ORG_ID }))
    expect(mockFindOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        id: USER_ID,
        tenantId: TENANT_ID,
        deletedAt: null,
        organizationId: { $in: [ORG_ID] },
      }),
      {},
      expect.objectContaining({ tenantId: TENANT_ID }),
    )
    expect(assertActorCanAccessMock).toHaveBeenCalledWith(expect.objectContaining({
      actorUserId: 'api_key:cross-org',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      targetUserId: USER_ID,
      actorIsSuperAdmin: false,
      organizationScope: authorizedScope,
    }))
    expect(getGrantedFeaturesMock).toHaveBeenCalledWith('api_key:cross-org', {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    expect(runRouteMutationGuards).toHaveBeenCalledWith(expect.objectContaining({
      auth: expect.objectContaining({
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        organizationScope: authorizedScope,
        userId: 'api_key:cross-org',
        userFeatures: ['auth.login_tokens.issue', 'guard.org_b'],
      }),
    }))
  })

  test('refuses API key whose selected org only holds wildcard auth.* even when raw home auth.orgId has explicit issue grant', async () => {
    getAuthMock.mockResolvedValue({
      sub: 'api_key:split',
      keyId: 'key-split',
      isApiKey: true,
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
    })
    resolveOrgScopeMock.mockResolvedValueOnce({
      selectedId: ORG_ID,
      filterIds: [ORG_ID],
      allowedIds: [HOME_ORG_ID, ORG_ID],
      tenantId: TENANT_ID,
    })
    mockFindOne.mockResolvedValue({ ...targetUser, organizationId: HOME_ORG_ID })
    rbacMock.loadAcl.mockImplementation(async (_sub: string, scope: { organizationId?: string | null }) => {
      if (scope.organizationId === HOME_ORG_ID) return { isSuperAdmin: false, features: ['auth.login_tokens.issue'] }
      return { isSuperAdmin: false, features: ['auth.*'] }
    })

    const res = await issue(issueRequest({ userId: USER_ID }))
    expect(res.status).toBe(403)
    expect(mockFindOne).not.toHaveBeenCalled()
    expect(issueMock).not.toHaveBeenCalled()
    expect(rbacMock.loadAcl).toHaveBeenCalledWith('api_key:split', {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    expect(rbacMock.loadAcl).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ organizationId: HOME_ORG_ID }))
  })

  test('allows multi-org API key without selectedId when explicit grant holds in target org and refuses org with only wildcard', async () => {
    getAuthMock.mockResolvedValue({
      sub: 'api_key:multi',
      keyId: 'key-multi',
      isApiKey: true,
      tenantId: TENANT_ID,
      orgId: null,
    })
    rbacMock.loadAcl.mockImplementation(async (_sub: string, scope: { organizationId?: string | null }) => {
      if (scope.organizationId === ORG_ID) return { isSuperAdmin: false, features: ['auth.login_tokens.issue'] }
      return { isSuperAdmin: false, features: ['auth.*'] }
    })

    resolveOrgScopeMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [HOME_ORG_ID, ORG_ID],
      allowedIds: [HOME_ORG_ID, ORG_ID],
      tenantId: TENANT_ID,
    })
    mockFindOne.mockResolvedValueOnce({ ...targetUser, organizationId: ORG_ID })
    const allowedRes = await issue(issueRequest({ userId: USER_ID }))
    expect(allowedRes.status).toBe(201)

    resolveOrgScopeMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [HOME_ORG_ID, ORG_ID],
      allowedIds: [HOME_ORG_ID, ORG_ID],
      tenantId: TENANT_ID,
    })
    mockFindOne.mockResolvedValueOnce({ ...targetUser, organizationId: HOME_ORG_ID })
    const refusedRes = await issue(issueRequest({ userId: USER_ID }))
    expect(refusedRes.status).toBe(403)
  })

  test('batches multi-org API key explicit grant lookup via loadAclsForOrganizationsWithEntityManager when available', async () => {
    const loadBatchMock = jest.fn(async () => new Map([
      [HOME_ORG_ID, { isSuperAdmin: false, features: ['auth.*'], organizations: [HOME_ORG_ID] }],
      [ORG_ID, { isSuperAdmin: false, features: ['auth.login_tokens.issue'], organizations: [ORG_ID] }],
    ]))
    rbacMock.loadAclsForOrganizationsWithEntityManager = loadBatchMock
    getAuthMock.mockResolvedValue({
      sub: 'api_key:batched',
      keyId: 'key-batched',
      isApiKey: true,
      tenantId: TENANT_ID,
      orgId: null,
    })
    resolveOrgScopeMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [HOME_ORG_ID, ORG_ID],
      allowedIds: [HOME_ORG_ID, ORG_ID],
      tenantId: TENANT_ID,
    })
    rbacMock.loadAcl.mockImplementation(async (_sub: string, scope: { organizationId?: string | null }) => {
      if (scope.organizationId === ORG_ID) return { isSuperAdmin: false, features: ['auth.login_tokens.issue'] }
      return { isSuperAdmin: false, features: ['auth.*'] }
    })

    const res = await issue(issueRequest({ userId: USER_ID }))
    expect(res.status).toBe(201)
    expect(loadBatchMock).toHaveBeenCalledTimes(1)
    expect(loadBatchMock).toHaveBeenCalledWith(expect.anything(), 'api_key:batched', {
      tenantId: TENANT_ID,
      organizationIds: [HOME_ORG_ID, ORG_ID],
    })
  })

  test('refuses API key when ACL organizations exclude the evaluated organization even if features include auth.login_tokens.issue', async () => {
    getAuthMock.mockResolvedValue({
      sub: 'api_key:pinned',
      keyId: 'key-pinned',
      isApiKey: true,
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
    })
    resolveOrgScopeMock.mockResolvedValueOnce({
      selectedId: ORG_ID,
      filterIds: [ORG_ID],
      allowedIds: [ORG_ID],
      tenantId: TENANT_ID,
    })
    rbacMock.loadAcl.mockResolvedValueOnce({
      isSuperAdmin: false,
      features: ['auth.login_tokens.issue'],
      organizations: [HOME_ORG_ID],
    })

    const singleRes = await issue(issueRequest({ userId: USER_ID }))
    expect(singleRes.status).toBe(403)
    expect(mockFindOne).not.toHaveBeenCalled()

    const loadBatchMock = jest.fn(async () => new Map([
      [HOME_ORG_ID, { isSuperAdmin: false, features: ['auth.*'], organizations: [HOME_ORG_ID] }],
      [ORG_ID, { isSuperAdmin: false, features: ['auth.login_tokens.issue'], organizations: [HOME_ORG_ID] }],
    ]))
    rbacMock.loadAclsForOrganizationsWithEntityManager = loadBatchMock
    resolveOrgScopeMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [HOME_ORG_ID, ORG_ID],
      allowedIds: [HOME_ORG_ID, ORG_ID],
      tenantId: TENANT_ID,
    })

    const batchedRes = await issue(issueRequest({ userId: USER_ID }))
    expect(batchedRes.status).toBe(403)
    expect(mockFindOne).not.toHaveBeenCalled()
  })

  test('loads mutation guard callerFeatures in effective org (not raw home auth.orgId) when target user has null organizationId', async () => {
    getAuthMock.mockResolvedValue({
      sub: 'api_key:tenant-wide',
      keyId: 'key-tw',
      isApiKey: true,
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
    })
    resolveOrgScopeMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_ID,
    })
    mockFindOne.mockResolvedValueOnce({ ...targetUser, organizationId: null })
    rbacMock.loadAcl.mockResolvedValue({ isSuperAdmin: false, features: ['auth.login_tokens.issue'] })

    const res = await issue(issueRequest({ userId: USER_ID }))
    expect(res.status).toBe(201)
    expect(rbacMock.loadAcl).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ organizationId: HOME_ORG_ID }))
    expect(runRouteMutationGuards).toHaveBeenCalledWith(expect.objectContaining({
      auth: expect.objectContaining({
        tenantId: TENANT_ID,
        organizationId: null,
        userFeatures: ['auth.login_tokens.issue'],
      }),
    }))
  })
})

describe('login token exchange', () => {
  const sessionRecord = {
    id: 'login-token-1',
    user: { id: USER_ID },
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    embedded: false,
    redirectPath: '/backend/customers',
    sessionExpiresAt: null as Date | null,
  }

  beforeEach(() => {
    jest.clearAllMocks()
    process.env = { ...ORIGINAL_ENV, OM_LOGIN_TOKENS_ENABLED: 'true' }
    mockFindOne.mockResolvedValue(targetUser)
    tenantActiveMock.mockResolvedValue(true)
    rbacMock.loadAcl.mockResolvedValue({ isSuperAdmin: false })
    isSuperAdminTargetMock.mockResolvedValue(false)
    mfaAdmissionMock = null
    consumeMock.mockResolvedValue({ ...sessionRecord } as never)
    peekMock.mockResolvedValue({ ...sessionRecord } as never)
    resolveAuthDetailedMock.mockResolvedValue({ auth: null, status: 'missing' })
    authServiceMock.createSession.mockResolvedValue({ session: { id: 'session-1' }, token: 'refresh-token' })
  })

  function exchangeUrl(query: string) {
    return new Request(`http://localhost/api/auth/login-tokens/exchange${query}`, { method: 'GET' })
  }

  test('returns 404 while the feature flag is off', async () => {
    process.env.OM_LOGIN_TOKENS_ENABLED = '0'
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(res.status).toBe(404)
  })

  test('redirects malformed tokens to login without consuming anything', async () => {
    const res = await exchangeGet(exchangeUrl('?token=abc'))
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toContain('/login')
    expect(consumeMock).not.toHaveBeenCalled()
    expect(res.headers.get('set-cookie')).toBeNull()
  })

  test('redirects used or expired tokens to login', async () => {
    consumeMock.mockResolvedValue(null)
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toContain('/login')
    expect(authServiceMock.createSession).not.toHaveBeenCalled()
  })

  test('creates a session and redirects to the stored path', async () => {
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(res.status).toBe(303)
    expect(new URL(res.headers.get('location') ?? '', 'http://localhost').pathname).toBe('/backend/customers')
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    const cookies = res.headers.get('set-cookie') ?? ''
    expect(cookies).toContain('auth_token=jwt-token')
    expect(cookies).toContain('session_token=refresh-token')
    expect(cookies).not.toContain('om_embedded=1')
  })

  test('ignores an off-origin redirect override', async () => {
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}&redirect=${encodeURIComponent('https://evil.example/x')}`))
    const location = new URL(res.headers.get('location') ?? '', 'http://localhost')
    expect(location.host).not.toBe('evil.example')
    expect(location.pathname).toBe('/backend/customers')
  })

  test('bounds the session lifetime and sets the embedded cookie as a browser-session cookie when requested', async () => {
    const bound = new Date(Date.now() + 10 * 60 * 1000)
    consumeMock.mockResolvedValue({ ...sessionRecord, embedded: true, sessionExpiresAt: bound } as never)
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(authServiceMock.createSession).toHaveBeenCalledWith(targetUser, bound, { kind: 'login_token', disallowSuperAdmin: true })
    const setCookies = res.headers.getSetCookie()
    const embeddedCookie = setCookies.find((entry) => entry.startsWith('om_embedded=1'))
    expect(embeddedCookie).toBeDefined()
    expect(embeddedCookie).not.toMatch(/Max-Age=/i)
    const cookies = res.headers.get('set-cookie') ?? ''
    expect(cookies).toMatch(/auth_token=jwt-token;[^;]*;[^;]*;\s*Max-Age=(59\d|600);/)
  })

  test('clears an existing embedded cookie when the token is non-embedded', async () => {
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    const embeddedCookie = res.headers.getSetCookie().find((entry) => entry.startsWith('om_embedded='))
    expect(embeddedCookie).toMatch(/^om_embedded=;.*Max-Age=0/i)
  })

  test('refuses super-admin users at exchange time', async () => {
    isSuperAdminTargetMock.mockResolvedValue(true)
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(res.headers.get('location')).toContain('/login')
    expect(authServiceMock.createSession).not.toHaveBeenCalled()
  })

  test('refuses non-human users at exchange time', async () => {
    mockFindOne.mockResolvedValue({ ...targetUser, kind: 'service' })
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(res.headers.get('location')).toContain('/login')
    expect(authServiceMock.createSession).not.toHaveBeenCalled()
  })

  test('rejects cross-site non-navigation GET requests without consuming the token', async () => {
    const res = await exchangeGet(new Request(`http://localhost/api/auth/login-tokens/exchange?token=${RAW_TOKEN}`, {
      method: 'GET',
      headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' },
    }))
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toContain('/login')
    expect(consumeMock).not.toHaveBeenCalled()
  })

  test('fails closed when current session check returns error', async () => {
    resolveAuthDetailedMock.mockResolvedValue({ auth: null, status: 'error' })
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toContain('/login')
    expect(consumeMock).not.toHaveBeenCalled()
  })

  test('enforces MFA challenge when loginMfaAdmissionService requires a second factor', async () => {
    mfaAdmissionMock = {
      admit: jest.fn(async () => ({ status: 'challenge', challengeId: 'chal-1', pendingToken: 'mfa-pending-jwt' })),
    }
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(res.status).toBe(303)
    const location = new URL(res.headers.get('location') ?? '', 'http://localhost')
    expect(location.pathname).toBe('/login')
    expect(location.searchParams.get('mfa')).toBe('sso')
    expect(location.searchParams.get('challengeId')).toBe('chal-1')
    const setCookies = res.headers.getSetCookie()
    expect(setCookies.find((entry) => entry.startsWith('auth_token=mfa-pending-jwt;'))).toBeDefined()
    expect(setCookies.find((entry) => entry.startsWith('session_token=;'))).toBeDefined()
  })

  test('revokes provisional session and fails closed if loginMfaAdmissionService throws', async () => {
    mfaAdmissionMock = {
      admit: jest.fn(async () => { throw new Error('mfa backend down') }),
    }
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toContain('/login')
    expect(authServiceMock.deleteSessionById).toHaveBeenCalledWith('session-1')
  })

  test('refuses deactivated users', async () => {
    mockFindOne.mockResolvedValue({ ...targetUser, isConfirmed: false })
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(res.headers.get('location')).toContain('/login')
    expect(authServiceMock.createSession).not.toHaveBeenCalled()
  })

  test('refuses inactive tenants at exchange time', async () => {
    tenantActiveMock.mockResolvedValue(false)
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toContain('/login')
    expect(authServiceMock.createSession).not.toHaveBeenCalled()
  })

  test('honors OM_SESSION_COOKIE_PREFIX when setting session cookies', async () => {
    process.env.OM_SESSION_COOKIE_PREFIX = '__Host-'
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(res.status).toBe(303)
    const setCookies = res.headers.getSetCookie()
    const authCookie = setCookies.find((entry) => entry.startsWith('__Host-auth_token=jwt-token;'))
    const sessionCookie = setCookies.find((entry) => entry.startsWith('__Host-session_token=refresh-token;'))
    expect(authCookie).toBeDefined()
    expect(sessionCookie).toBeDefined()
    expect(authCookie).toMatch(/;\s*Path=\//i)
    expect(authCookie).toMatch(/;\s*Secure/i)
    expect(sessionCookie).toMatch(/;\s*Secure/i)
  })

  test('rejects oversized POST bodies without consuming the token', async () => {
    const res = await exchangePost(new Request('http://localhost/api/auth/login-tokens/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `token=${RAW_TOKEN}&pad=${'x'.repeat(20_000)}`,
    }))
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toContain('/login')
    expect(consumeMock).not.toHaveBeenCalled()
  })

  test('accepts a form post so the token stays out of the URL', async () => {
    const res = await exchangePost(new Request('http://localhost/api/auth/login-tokens/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: RAW_TOKEN }).toString(),
    }))
    expect(res.status).toBe(303)
    expect(consumeMock).toHaveBeenCalledWith(expect.anything(), RAW_TOKEN, expect.any(Date))
  })

  function formPost(fields: Record<string, string>, headers: Record<string, string> = {}) {
    return new Request('http://localhost/api/auth/login-tokens/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams(fields).toString(),
    })
  }

  function switchFragment(res: Response): URLSearchParams {
    const location = new URL(res.headers.get('location') ?? '', 'http://localhost')
    expect(location.pathname).toBe('/login/switch-account')
    expect(location.search).toBe('')
    return new URLSearchParams(location.hash.slice(1))
  }

  test('asks for confirmation instead of replacing a different user session', async () => {
    resolveAuthDetailedMock.mockResolvedValue({ auth: { sub: 'someone-else', tenantId: TENANT_ID, orgId: ORG_ID } as never, status: 'authenticated' })
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(res.status).toBe(303)
    const fragment = switchFragment(res)
    expect(fragment.get('token')).toBe(RAW_TOKEN)
    expect(fragment.get('confirm')).toBe('1')
    expect(consumeMock).not.toHaveBeenCalled()
    expect(res.headers.get('set-cookie')).toBeNull()
  })

  test('signs in directly when the current session already belongs to the token user', async () => {
    resolveAuthDetailedMock.mockResolvedValue({ auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID } as never, status: 'authenticated' })
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(consumeMock).toHaveBeenCalled()
    expect(res.headers.get('set-cookie') ?? '').toContain('auth_token=jwt-token')
  })

  test('rejects an unusable token before asking to switch', async () => {
    resolveAuthDetailedMock.mockResolvedValue({ auth: { sub: 'someone-else', tenantId: TENANT_ID, orgId: ORG_ID } as never, status: 'authenticated' })
    peekMock.mockResolvedValue(null)
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(new URL(res.headers.get('location') ?? '', 'http://localhost').pathname).toBe('/login')
    expect(consumeMock).not.toHaveBeenCalled()
  })

  test('switches accounts after a same-origin confirmation post and revokes the previous session', async () => {
    resolveAuthDetailedMock.mockResolvedValue({
      auth: { sub: 'someone-else', sid: 'old-session-id', tenantId: TENANT_ID, orgId: ORG_ID } as never,
      status: 'authenticated',
    })
    const res = await exchangePost(formPost(
      { token: RAW_TOKEN, confirmSwitch: '1' },
      { origin: 'http://localhost', 'sec-fetch-site': 'same-origin' },
    ))
    expect(consumeMock).toHaveBeenCalled()
    expect(authServiceMock.deleteSessionById).toHaveBeenCalledWith('old-session-id')
    expect(res.headers.get('set-cookie') ?? '').toContain('auth_token=jwt-token')
  })

  test('ignores confirmSwitch on a GET', async () => {
    resolveAuthDetailedMock.mockResolvedValue({ auth: { sub: 'someone-else', tenantId: TENANT_ID, orgId: ORG_ID } as never, status: 'authenticated' })
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}&confirmSwitch=1`))
    expect(switchFragment(res).get('confirm')).toBe('1')
    expect(consumeMock).not.toHaveBeenCalled()
  })

  test('relays a cross-site post through the switch page without consuming the token', async () => {
    const res = await exchangePost(formPost(
      { token: RAW_TOKEN, confirmSwitch: '1', redirect: '/backend/calendar' },
      { origin: 'https://shell.example', 'sec-fetch-site': 'cross-site' },
    ))
    expect(res.status).toBe(303)
    const fragment = switchFragment(res)
    expect(fragment.get('token')).toBe(RAW_TOKEN)
    expect(fragment.get('redirect')).toBe('/backend/calendar')
    expect(fragment.get('confirm')).toBeNull()
    expect(consumeMock).not.toHaveBeenCalled()
    expect(resolveAuthDetailedMock).not.toHaveBeenCalled()
    expect(res.headers.get('set-cookie')).toBeNull()
  })

  test('revokes the provisional session and fails closed if getUserRoles throws after createSession', async () => {
    authServiceMock.getUserRoles.mockRejectedValueOnce(new Error('roles lookup failed'))
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(res.status).toBe(303)
    expect(new URL(res.headers.get('location') ?? '', 'http://localhost').pathname).toBe('/login')
    expect(authServiceMock.deleteSessionById).toHaveBeenCalledWith('session-1')
    expect(res.headers.get('set-cookie')).toBeNull()
  })

  test('returns 404 before validating Content-Type or reading body on POST when feature flag is off', async () => {
    process.env.OM_LOGIN_TOKENS_ENABLED = 'false'
    const res = await exchangePost(new Request('http://localhost/api/auth/login-tokens/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: RAW_TOKEN }),
    }))
    expect(res.status).toBe(404)
    expect(res.headers.get('cache-control')).toBe('no-store')
  })
})
