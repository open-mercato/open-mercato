/** @jest-environment node */

import { CustomerActivity, CustomerEntity, CustomerInteraction } from '../../../data/entities'
import { LEGACY_ACTIVITY_WRITE } from '../../../lib/interactionCompatibility'
import { DELETE, GET, POST, PUT } from '../route'

const TENANT_ID = '123e4567-e89b-41d3-a456-426614174010'
const OTHER_TENANT_ID = '123e4567-e89b-41d3-a456-426614174099'
const ORG_1 = '123e4567-e89b-41d3-a456-426614174001'
const ORG_2 = '123e4567-e89b-41d3-a456-426614174002'
const ENTITY_ID = '123e4567-e89b-41d3-a456-426614174011'
const ACTIVITY_ID = '123e4567-e89b-41d3-a456-426614174012'

const mockCommandBus = { execute: jest.fn() }
const mockRbacService = { userHasAllFeatures: jest.fn() }
const mockIsSelectionRejectedByFeatureScope = jest.fn(() => false)

const mockEm = {
  find: jest.fn(),
  findOne: jest.fn(),
  findAndCount: jest.fn(),
  count: jest.fn(),
}

const mockContainer = {
  resolve: jest.fn((name: string) => {
    if (name === 'commandBus') return mockCommandBus
    if (name === 'em') return mockEm
    if (name === 'queryEngine') return { query: jest.fn() }
    if (name === 'rbacService') return mockRbacService
    throw new Error(`Unknown dependency: ${name}`)
  }),
}

let mockContext: Record<string, unknown> = {}

jest.mock('../../../lib/interactionFeatureFlags', () => ({
  resolveCustomerInteractionFeatureFlags: jest.fn(),
}))

jest.mock('../../../lib/interactionRequestContext', () => ({
  resolveCustomersRequestContext: jest.fn(async () => mockContext),
}))

jest.mock('../../../lib/interactionReadModel', () => ({
  hydrateCanonicalInteractions: jest.fn(async () => []),
  loadCustomerSummaries: jest.fn(async () => new Map()),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback: string) => fallback,
  })),
}))

jest.mock('../../../lib/interactionCompatibility', () => ({
  ...jest.requireActual('../../../lib/interactionCompatibility'),
  mapInteractionRecordToActivitySummary: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findAndCountWithDecryption: jest.fn((_em: unknown, entity: unknown, where: unknown, options: unknown) =>
    mockEm.findAndCount(entity, where, options),
  ),
  findOneWithDecryption: jest.fn((_em: unknown, entity: unknown, where: unknown, options: unknown) =>
    mockEm.findOne(entity, where, options),
  ),
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  ...jest.requireActual('@open-mercato/core/modules/directory/utils/organizationScope'),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => mockIsSelectionRejectedByFeatureScope(...args),
}))

function setFlags(overrides?: { unified?: boolean; legacyAdapters?: boolean }) {
  const { resolveCustomerInteractionFeatureFlags } = jest.requireMock(
    '../../../lib/interactionFeatureFlags',
  )
  resolveCustomerInteractionFeatureFlags.mockResolvedValue({
    unified: overrides?.unified ?? false,
    legacyAdapters: overrides?.legacyAdapters ?? true,
    externalSync: false,
  })
}

function buildContext(input: {
  organizationIds: string[] | null
  selectedOrganizationId?: string | null
  authOrgId?: string | null
  authSub?: string | null
  authTenantId?: string | null
  scopeTenantId?: string | null
  isSuperAdmin?: boolean
  allowedIds?: string[] | null
  filterIds?: string[] | null
  selectionRejected?: boolean
  omitScope?: boolean
  container?: typeof mockContainer
}) {
  const isSuperAdmin = input.isSuperAdmin === true
  const authTenantId = Object.prototype.hasOwnProperty.call(input, 'authTenantId')
    ? input.authTenantId
    : TENANT_ID
  const scopeTenantId = Object.prototype.hasOwnProperty.call(input, 'scopeTenantId')
    ? input.scopeTenantId
    : TENANT_ID
  const authSub = Object.prototype.hasOwnProperty.call(input, 'authSub')
    ? input.authSub
    : (isSuperAdmin ? 'superadmin-1' : 'user-1')
  const selectedOrganizationId = Object.prototype.hasOwnProperty.call(input, 'selectedOrganizationId')
    ? input.selectedOrganizationId ?? null
    : input.organizationIds?.[0] ?? null
  const authOrgId = Object.prototype.hasOwnProperty.call(input, 'authOrgId')
    ? input.authOrgId ?? null
    : input.organizationIds?.[0] ?? null
  const allowedIds = input.omitScope
    ? undefined
    : (Object.prototype.hasOwnProperty.call(input, 'allowedIds')
        ? input.allowedIds
        : (isSuperAdmin ? null : [ORG_1]))
  const filterIds = Object.prototype.hasOwnProperty.call(input, 'filterIds')
    ? input.filterIds
    : input.organizationIds
  const scope = input.omitScope
    ? undefined
    : {
        selectedId: selectedOrganizationId,
        filterIds,
        allowedIds,
        tenantId: scopeTenantId,
        ...(input.selectionRejected ? { selectionRejected: true } : {}),
      }
  const container = input.container ?? mockContainer
  const auth = {
    sub: authSub,
    tenantId: authTenantId,
    orgId: authOrgId,
    isSuperAdmin,
  }
  return {
    auth,
    em: mockEm,
    organizationIds: input.organizationIds,
    selectedOrganizationId,
    scope,
    container,
    commandContext: {
      container,
      auth,
      organizationScope: scope,
      selectedOrganizationId,
      organizationIds: input.organizationIds,
      request: undefined,
    },
  }
}

function expectNoQueries() {
  expect(mockEm.findAndCount).not.toHaveBeenCalled()
  expect(mockEm.find).not.toHaveBeenCalled()
  expect(mockEm.findOne).not.toHaveBeenCalled()
  expect(mockEm.count).not.toHaveBeenCalled()
}

describe('activities GET organization scoping', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    setFlags()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockEm.findAndCount.mockImplementation(async () => [[], 0])
    mockEm.find.mockImplementation(async () => [])
    mockEm.findOne.mockImplementation(async () => null)
    mockEm.count.mockImplementation(async () => 0)
    jest.requireMock('../../../lib/interactionReadModel').hydrateCanonicalInteractions
      .mockImplementation(async () => [])
  })

  it('returns empty results and does NOT query all orgs when non-superadmin has organizationIds = null', async () => {
    mockContext = buildContext({ organizationIds: null, allowedIds: [ORG_1] })

    const res = await GET(new Request('http://localhost/api/customers/activities?page=1&pageSize=50'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items).toEqual([])
    expect(body.total).toBe(0)
    expectNoQueries()
  })

  it('returns empty results in unified mode when non-superadmin has organizationIds = null', async () => {
    setFlags({ unified: true })
    mockContext = buildContext({ organizationIds: null, allowedIds: [ORG_1] })

    const res = await GET(new Request('http://localhost/api/customers/activities?page=1&pageSize=50'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items).toEqual([])
    expect(body.total).toBe(0)
    expectNoQueries()
  })

  it('returns empty results when scope is absent and organizationIds is null', async () => {
    mockContext = buildContext({ organizationIds: null, omitScope: true })

    const res = await GET(new Request('http://localhost/api/customers/activities?page=1&pageSize=50'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items).toEqual([])
    expect(body.total).toBe(0)
    expectNoQueries()
  })

  it('allows tenant-wide query when user is superadmin and organizationIds is null', async () => {
    mockContext = buildContext({ organizationIds: null, isSuperAdmin: true, allowedIds: null })

    const res = await GET(new Request('http://localhost/api/customers/activities?page=1&pageSize=50'))
    expect(res.status).toBe(200)

    const legacyCall = mockEm.findAndCount.mock.calls.find(
      (args) => args[0] === CustomerActivity,
    )
    expect(legacyCall).toBeDefined()
    const where = legacyCall![1] as Record<string, unknown>
    expect(where.tenantId).toBe(TENANT_ID)
    expect(where.organizationId).toBeUndefined()
  })

  it('allows tenant-wide query when user has unrestricted scope (allowedIds === null) and organizationIds is null', async () => {
    mockContext = buildContext({ organizationIds: null, isSuperAdmin: false, allowedIds: null })

    const res = await GET(new Request('http://localhost/api/customers/activities?page=1&pageSize=50'))
    expect(res.status).toBe(200)

    const legacyCall = mockEm.findAndCount.mock.calls.find(
      (args) => args[0] === CustomerActivity,
    )
    expect(legacyCall).toBeDefined()
    const where = legacyCall![1] as Record<string, unknown>
    expect(where.tenantId).toBe(TENANT_ID)
    expect(where.organizationId).toBeUndefined()
  })

  it('applies organizationId filter when organizationIds is provided', async () => {
    mockContext = buildContext({ organizationIds: [ORG_1], selectedOrganizationId: ORG_1, allowedIds: [ORG_1] })

    const res = await GET(new Request('http://localhost/api/customers/activities?page=1&pageSize=50'))
    expect(res.status).toBe(200)

    const legacyCall = mockEm.findAndCount.mock.calls.find(
      (args) => args[0] === CustomerActivity,
    )
    expect(legacyCall).toBeDefined()
    const where = legacyCall![1] as Record<string, unknown>
    expect(where.organizationId).toEqual({ $in: [ORG_1] })
  })

  it.each([
    { label: 'explicitly empty allowedIds and filterIds', allowedIds: [] as string[], filterIds: [] as string[], isSuperAdmin: false },
    { label: 'explicitly empty allowedIds even with selectionRejected', allowedIds: [] as string[], filterIds: [] as string[], isSuperAdmin: false, selectionRejected: true },
    { label: 'explicitly empty filterIds for restricted user', allowedIds: [ORG_1], filterIds: [] as string[], isSuperAdmin: false },
    { label: 'explicitly empty filterIds for superadmin', allowedIds: null, filterIds: [] as string[], isSuperAdmin: true },
  ])('fails closed with 403 on GET for $label without querying DB or clearing cookie', async ({ allowedIds, filterIds, isSuperAdmin, selectionRejected }) => {
    mockContext = buildContext({
      organizationIds: filterIds,
      selectedOrganizationId: null,
      allowedIds,
      filterIds,
      isSuperAdmin,
      selectionRejected,
    })

    const res = await GET(new Request('http://localhost/api/customers/activities?page=1&pageSize=50'))
    expect(res.status).toBe(403)
    expect(res.headers.get('Deprecation')).toBe('true')
    expect(res.headers.get('set-cookie')).toBeNull()
    expectNoQueries()
  })

  it.each([
    { label: 'missing scope tenantId', scopeTenantId: null as string | null, isSuperAdmin: false },
    { label: 'mismatched scope tenantId for non-superadmin', scopeTenantId: OTHER_TENANT_ID, isSuperAdmin: false },
    { label: 'mismatched scope tenantId for superadmin', scopeTenantId: OTHER_TENANT_ID, isSuperAdmin: true },
  ])('fails closed with 403 on GET for $label', async ({ scopeTenantId, isSuperAdmin }) => {
    mockContext = buildContext({
      organizationIds: [ORG_1],
      selectedOrganizationId: ORG_1,
      allowedIds: isSuperAdmin ? null : [ORG_1],
      scopeTenantId,
      isSuperAdmin,
    })

    const res = await GET(new Request('http://localhost/api/customers/activities?page=1&pageSize=50'))
    expect(res.status).toBe(403)
    expect(res.headers.get('set-cookie')).toBeNull()
    expectNoQueries()
  })

  it('requests preserveScopeSelection from resolveCustomersRequestContext on GET', async () => {
    mockContext = buildContext({ organizationIds: [ORG_1], selectedOrganizationId: ORG_1, allowedIds: [ORG_1] })
    const { resolveCustomersRequestContext } = jest.requireMock('../../../lib/interactionRequestContext')

    const res = await GET(new Request('http://localhost/api/customers/activities?page=1&pageSize=50'))
    expect(res.status).toBe(200)
    expect(resolveCustomersRequestContext).toHaveBeenCalledWith(expect.any(Request), { preserveScopeSelection: true })
  })

  it('fails closed with 403 without clearing cookie on GET when selection was rejected by feature scope', async () => {
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(true)
    mockContext = buildContext({
      organizationIds: [],
      selectedOrganizationId: null,
      allowedIds: [ORG_2],
      filterIds: [],
      selectionRejected: true,
    })

    const res = await GET(
      new Request('http://localhost/api/customers/activities?page=1&pageSize=50', {
        headers: { cookie: `om_selected_org=${ORG_1}` },
      }),
    )
    expect(res.status).toBe(403)
    expect(res.headers.get('Deprecation')).toBe('true')
    expect(res.headers.get('set-cookie')).toBeNull()
    expectNoQueries()
  })

  it('returns 422 organization_selection_invalid and expires om_selected_org cookie on GET when selectionRejected is true', async () => {
    mockContext = buildContext({
      organizationIds: [ORG_2],
      selectedOrganizationId: null,
      allowedIds: [ORG_2],
      selectionRejected: true,
    })

    const res = await GET(
      new Request('http://localhost/api/customers/activities?page=1&pageSize=50', {
        headers: { cookie: `om_selected_org=${ORG_1}` },
      }),
    )
    expect(res.status).toBe(422)
    expect(res.headers.get('Deprecation')).toBe('true')
    expect(res.headers.get('set-cookie')).toContain('om_selected_org=; Path=/; Max-Age=0; SameSite=Lax')
    const body = await res.json()
    expect(body).toMatchObject({ code: 'organization_selection_invalid' })
    expectNoQueries()
  })

  it('returns 422 and expires om_selected_org on GET when concrete cookie mismatches scope.selectedId', async () => {
    mockContext = buildContext({
      organizationIds: [ORG_2],
      selectedOrganizationId: ORG_2,
      allowedIds: [ORG_2],
    })

    const res = await GET(
      new Request('http://localhost/api/customers/activities?page=1&pageSize=50', {
        headers: { cookie: `om_selected_org=${ORG_1}` },
      }),
    )
    expect(res.status).toBe(422)
    expect(res.headers.get('set-cookie')).toContain('om_selected_org=; Path=/; Max-Age=0; SameSite=Lax')
    const body = await res.json()
    expect(body).toMatchObject({ code: 'organization_selection_invalid' })
    expectNoQueries()
  })

  it('fails closed with 403 on GET when selectedOrganizationId is outside allowedIds', async () => {
    mockContext = buildContext({
      organizationIds: [ORG_2],
      selectedOrganizationId: ORG_1,
      allowedIds: [ORG_2],
    })

    const res = await GET(new Request('http://localhost/api/customers/activities?page=1&pageSize=50'))
    expect(res.status).toBe(403)
    expect(res.headers.get('set-cookie')).toBeNull()
    expectNoQueries()
  })
})

describe('activities POST/PUT/DELETE organization scoping', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    setFlags()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockEm.find.mockResolvedValue([])
    mockEm.findOne.mockResolvedValue(null)
    mockCommandBus.execute.mockResolvedValue({ result: { interactionId: ACTIVITY_ID }, logEntry: null })
    mockRbacService.userHasAllFeatures.mockResolvedValue(true)
  })

  it('never falls back to unauthorized home auth.orgId when selectedOrganizationId is null under All organizations', async () => {
    mockContext = buildContext({
      organizationIds: [ORG_2],
      selectedOrganizationId: null,
      authOrgId: ORG_1,
      allowedIds: [ORG_2],
    })
    mockEm.findOne.mockResolvedValueOnce(null)

    const res = await POST(
      new Request('http://localhost/api/customers/activities', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entityId: ENTITY_ID, activityType: 'call', subject: 'Attempt home org fallback' }),
      }),
    )

    expect(res.status).toBe(400)
    expect(res.headers.get('Deprecation')).toBe('true')
    expect(mockEm.findOne).toHaveBeenCalledWith(
      CustomerEntity,
      expect.objectContaining({
        id: ENTITY_ID,
        tenantId: TENANT_ID,
        deletedAt: null,
        organizationId: { $in: [ORG_2] },
      }),
      { fields: ['id', 'organizationId'] },
    )
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('resolves target organization from an authorized entity when selectedOrganizationId is null', async () => {
    mockContext = buildContext({
      organizationIds: [ORG_2],
      selectedOrganizationId: null,
      authOrgId: ORG_1,
      allowedIds: [ORG_2],
    })
    mockEm.findOne.mockResolvedValueOnce({ id: ENTITY_ID, organizationId: ORG_2 })
    mockRbacService.userHasAllFeatures.mockResolvedValueOnce(true)

    const res = await POST(
      new Request('http://localhost/api/customers/activities', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entityId: ENTITY_ID, activityType: 'call', subject: 'Authorized Org B activity' }),
      }),
    )

    expect(res.status).toBe(201)
    expect(mockRbacService.userHasAllFeatures).toHaveBeenCalledWith(
      'user-1',
      ['customers.activities.manage'],
      { tenantId: TENANT_ID, organizationId: ORG_2 },
    )
    expect(mockCommandBus.execute).toHaveBeenCalledWith(
      'customers.interactions.create',
      expect.objectContaining({
        input: expect.objectContaining({
          tenantId: TENANT_ID,
          organizationId: ORG_2,
          entityId: ENTITY_ID,
        }),
        ctx: expect.objectContaining({
          selectedOrganizationId: ORG_2,
          [LEGACY_ACTIVITY_WRITE]: true,
        }),
      }),
    )
  })

  it('allows superadmin under All organizations to resolve target organization from the entity without RBAC lookup', async () => {
    mockContext = buildContext({
      organizationIds: null,
      selectedOrganizationId: null,
      authOrgId: null,
      isSuperAdmin: true,
      allowedIds: null,
    })
    mockEm.findOne.mockResolvedValueOnce({ id: ENTITY_ID, organizationId: ORG_2 })

    const res = await POST(
      new Request('http://localhost/api/customers/activities', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entityId: ENTITY_ID, activityType: 'call', subject: 'Superadmin AllOrgs activity' }),
      }),
    )

    expect(res.status).toBe(201)
    expect(mockRbacService.userHasAllFeatures).not.toHaveBeenCalled()
    expect(mockCommandBus.execute).toHaveBeenCalledWith(
      'customers.interactions.create',
      expect.objectContaining({
        input: expect.objectContaining({
          tenantId: TENANT_ID,
          organizationId: ORG_2,
          entityId: ENTITY_ID,
        }),
        ctx: expect.objectContaining({ selectedOrganizationId: ORG_2 }),
      }),
    )
  })

  it('denies POST with 403 when inferred entity organization lacks customers.activities.manage', async () => {
    mockContext = buildContext({
      organizationIds: null,
      selectedOrganizationId: null,
      authOrgId: ORG_1,
      allowedIds: null,
    })
    mockEm.findOne.mockResolvedValueOnce({ id: ENTITY_ID, organizationId: ORG_1 })
    mockRbacService.userHasAllFeatures.mockResolvedValueOnce(false)

    const res = await POST(
      new Request('http://localhost/api/customers/activities', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entityId: ENTITY_ID, activityType: 'call', subject: 'Forbidden Org A activity' }),
      }),
    )

    expect(res.status).toBe(403)
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('rejects POST, PUT, and DELETE with 403 on explicitly empty organization scope', async () => {
    mockContext = buildContext({
      organizationIds: [],
      selectedOrganizationId: null,
      authOrgId: ORG_1,
      allowedIds: [],
    })

    const postRes = await POST(
      new Request('http://localhost/api/customers/activities', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entityId: ENTITY_ID, activityType: 'call', subject: 'Blocked' }),
      }),
    )
    const putRes = await PUT(
      new Request('http://localhost/api/customers/activities', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: ACTIVITY_ID, subject: 'Blocked' }),
      }),
    )
    const deleteRes = await DELETE(
      new Request('http://localhost/api/customers/activities', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: ACTIVITY_ID }),
      }),
    )

    expect(postRes.status).toBe(403)
    expect(putRes.status).toBe(403)
    expect(deleteRes.status).toBe(403)
    expect(postRes.headers.get('set-cookie')).toBeNull()
    expect(putRes.headers.get('set-cookie')).toBeNull()
    expect(deleteRes.headers.get('set-cookie')).toBeNull()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('rejects POST, PUT, and DELETE with 403 on mismatched or missing tenant scope', async () => {
    mockContext = buildContext({
      organizationIds: [ORG_1],
      selectedOrganizationId: ORG_1,
      allowedIds: [ORG_1],
      scopeTenantId: OTHER_TENANT_ID,
    })

    const postRes = await POST(
      new Request('http://localhost/api/customers/activities', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entityId: ENTITY_ID, activityType: 'call' }),
      }),
    )
    const putRes = await PUT(
      new Request('http://localhost/api/customers/activities', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: ACTIVITY_ID, subject: 'Cross-tenant' }),
      }),
    )
    const deleteRes = await DELETE(
      new Request('http://localhost/api/customers/activities', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: ACTIVITY_ID }),
      }),
    )

    expect(postRes.status).toBe(403)
    expect(putRes.status).toBe(403)
    expect(deleteRes.status).toBe(403)
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('rejects POST, PUT, and DELETE with 403 without clearing cookie when selection is rejected by feature scope', async () => {
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(true)
    mockContext = buildContext({
      organizationIds: [],
      selectedOrganizationId: null,
      authOrgId: ORG_1,
      allowedIds: [ORG_2],
      filterIds: [],
      selectionRejected: true,
    })

    const headers = {
      'content-type': 'application/json',
      cookie: `om_selected_org=${ORG_1}`,
    }
    const postRes = await POST(
      new Request('http://localhost/api/customers/activities', {
        method: 'POST',
        headers,
        body: JSON.stringify({ entityId: ENTITY_ID, activityType: 'call' }),
      }),
    )
    const putRes = await PUT(
      new Request('http://localhost/api/customers/activities', {
        method: 'PUT',
        headers,
        body: JSON.stringify({ id: ACTIVITY_ID, subject: 'Feature rejected' }),
      }),
    )
    const deleteRes = await DELETE(
      new Request('http://localhost/api/customers/activities', {
        method: 'DELETE',
        headers,
        body: JSON.stringify({ id: ACTIVITY_ID }),
      }),
    )

    expect(postRes.status).toBe(403)
    expect(putRes.status).toBe(403)
    expect(deleteRes.status).toBe(403)
    expect(postRes.headers.get('set-cookie')).toBeNull()
    expect(putRes.headers.get('set-cookie')).toBeNull()
    expect(deleteRes.headers.get('set-cookie')).toBeNull()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('rejects POST, PUT, and DELETE with 422 organization_selection_invalid without clearing om_selected_org when selectionRejected is true', async () => {
    mockContext = buildContext({
      organizationIds: [ORG_2],
      selectedOrganizationId: null,
      authOrgId: ORG_1,
      allowedIds: [ORG_2],
      selectionRejected: true,
    })

    const postRes = await POST(
      new Request('http://localhost/api/customers/activities', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entityId: ENTITY_ID, activityType: 'call', subject: 'Rejected selection' }),
      }),
    )
    const putRes = await PUT(
      new Request('http://localhost/api/customers/activities', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: ACTIVITY_ID, subject: 'Rejected selection' }),
      }),
    )
    const deleteRes = await DELETE(
      new Request('http://localhost/api/customers/activities', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: ACTIVITY_ID }),
      }),
    )

    expect(postRes.status).toBe(422)
    expect(putRes.status).toBe(422)
    expect(deleteRes.status).toBe(422)
    expect(await postRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(await putRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(await deleteRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(postRes.headers.get('set-cookie')).toBeNull()
    expect(putRes.headers.get('set-cookie')).toBeNull()
    expect(deleteRes.headers.get('set-cookie')).toBeNull()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('rejects POST, PUT, and DELETE with 422 without clearing cookie when concrete om_selected_org cookie mismatches scope.selectedId', async () => {
    mockContext = buildContext({
      organizationIds: [ORG_2],
      selectedOrganizationId: ORG_2,
      authOrgId: ORG_1,
      allowedIds: [ORG_2],
    })
    const staleHeaders = {
      'content-type': 'application/json',
      cookie: `om_selected_org=${ORG_1}`,
    }

    const postRes = await POST(
      new Request('http://localhost/api/customers/activities', {
        method: 'POST',
        headers: staleHeaders,
        body: JSON.stringify({ entityId: ENTITY_ID, activityType: 'call', subject: 'Mismatched cookie' }),
      }),
    )
    const putRes = await PUT(
      new Request('http://localhost/api/customers/activities', {
        method: 'PUT',
        headers: staleHeaders,
        body: JSON.stringify({ id: ACTIVITY_ID, subject: 'Mismatched cookie' }),
      }),
    )
    const deleteRes = await DELETE(
      new Request('http://localhost/api/customers/activities', {
        method: 'DELETE',
        headers: staleHeaders,
        body: JSON.stringify({ id: ACTIVITY_ID }),
      }),
    )

    expect(postRes.status).toBe(422)
    expect(putRes.status).toBe(422)
    expect(deleteRes.status).toBe(422)
    expect(postRes.headers.get('set-cookie')).toBeNull()
    expect(putRes.headers.get('set-cookie')).toBeNull()
    expect(deleteRes.headers.get('set-cookie')).toBeNull()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('denies POST, PUT, and DELETE with 403 when selectedOrganizationId is outside allowedIds', async () => {
    mockContext = buildContext({
      organizationIds: [ORG_2],
      selectedOrganizationId: ORG_1,
      authOrgId: ORG_1,
      allowedIds: [ORG_2],
    })

    const postRes = await POST(
      new Request('http://localhost/api/customers/activities', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entityId: ENTITY_ID, activityType: 'call', subject: 'Out of scope' }),
      }),
    )
    const putRes = await PUT(
      new Request('http://localhost/api/customers/activities', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: ACTIVITY_ID, subject: 'Out of scope' }),
      }),
    )
    const deleteRes = await DELETE(
      new Request('http://localhost/api/customers/activities', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: ACTIVITY_ID }),
      }),
    )

    expect(postRes.status).toBe(403)
    expect(putRes.status).toBe(403)
    expect(deleteRes.status).toBe(403)
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('scopes PUT and DELETE legacy activity lookups to authorized organizationIds', async () => {
    mockContext = buildContext({
      organizationIds: [ORG_2],
      selectedOrganizationId: ORG_2,
      authOrgId: ORG_1,
      allowedIds: [ORG_2],
    })
    mockEm.findOne.mockResolvedValue(null)

    await PUT(
      new Request('http://localhost/api/customers/activities', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: ACTIVITY_ID, subject: 'Scoped update' }),
      }),
    )
    await DELETE(
      new Request('http://localhost/api/customers/activities', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: ACTIVITY_ID }),
      }),
    )

    const interactionCalls = mockEm.findOne.mock.calls.filter(([ctor]) => ctor === CustomerInteraction)
    const legacyCalls = mockEm.findOne.mock.calls.filter(([ctor]) => ctor === CustomerActivity)
    expect(interactionCalls.length).toBeGreaterThan(0)
    expect(legacyCalls.length).toBeGreaterThan(0)
    for (const [, where] of [...interactionCalls, ...legacyCalls]) {
      expect((where as Record<string, unknown>).organizationId).toEqual({ $in: [ORG_2] })
    }
  })

  it('scopes PUT and DELETE legacy lookups to selected organizationIds even for superadmin callers', async () => {
    mockContext = buildContext({
      organizationIds: [ORG_1],
      selectedOrganizationId: ORG_1,
      authOrgId: ORG_1,
      isSuperAdmin: true,
      allowedIds: null,
    })
    mockEm.findOne.mockResolvedValue(null)

    await PUT(
      new Request('http://localhost/api/customers/activities', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: ACTIVITY_ID, subject: 'Superadmin scoped update' }),
      }),
    )
    await DELETE(
      new Request('http://localhost/api/customers/activities', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: ACTIVITY_ID }),
      }),
    )

    const interactionCalls = mockEm.findOne.mock.calls.filter(([ctor]) => ctor === CustomerInteraction)
    const legacyCalls = mockEm.findOne.mock.calls.filter(([ctor]) => ctor === CustomerActivity)
    expect(interactionCalls.length).toBeGreaterThan(0)
    expect(legacyCalls.length).toBeGreaterThan(0)
    for (const [, where] of [...interactionCalls, ...legacyCalls]) {
      expect((where as Record<string, unknown>).organizationId).toEqual({ $in: [ORG_1] })
    }
  })

  it('requests preserveScopeSelection from resolveCustomersRequestContext on POST, PUT, and DELETE', async () => {
    mockContext = buildContext({ organizationIds: [ORG_1], selectedOrganizationId: ORG_1, allowedIds: [ORG_1] })
    const { resolveCustomersRequestContext } = jest.requireMock('../../../lib/interactionRequestContext')

    await POST(
      new Request('http://localhost/api/customers/activities', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entityId: ENTITY_ID, activityType: 'call' }),
      }),
    )
    await PUT(
      new Request('http://localhost/api/customers/activities', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: ACTIVITY_ID, subject: 'Update' }),
      }),
    )
    await DELETE(
      new Request('http://localhost/api/customers/activities', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: ACTIVITY_ID }),
      }),
    )

    expect(resolveCustomersRequestContext).toHaveBeenCalledTimes(3)
    for (const call of resolveCustomersRequestContext.mock.calls) {
      expect(call[1]).toEqual({ preserveScopeSelection: true })
    }
  })
})
