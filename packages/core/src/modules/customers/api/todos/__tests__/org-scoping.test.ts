/** @jest-environment node */

import { CustomerEntity, CustomerInteraction, CustomerTodoLink } from '../../../data/entities'
import { DELETE, GET, POST, PUT } from '../route'

const TENANT_ID = '123e4567-e89b-41d3-a456-426614174010'
const ORG_1 = '123e4567-e89b-41d3-a456-426614174001'
const ORG_2 = '123e4567-e89b-41d3-a456-426614174002'
const ENTITY_ID = '123e4567-e89b-41d3-a456-426614174011'
const LINK_ID = '123e4567-e89b-41d3-a456-426614174012'
const TODO_ID = '123e4567-e89b-41d3-a456-426614174013'

const mockCommandBus = { execute: jest.fn() }
const mockRbacService = { userHasAllFeatures: jest.fn() }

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
  isSuperAdmin?: boolean
  allowedIds?: string[] | null
  selectionRejected?: boolean
  omitScope?: boolean
}) {
  const isSuperAdmin = input.isSuperAdmin === true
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
  const scope = input.omitScope
    ? undefined
    : {
        selectedId: selectedOrganizationId,
        filterIds: input.organizationIds,
        allowedIds,
        tenantId: TENANT_ID,
        ...(input.selectionRejected ? { selectionRejected: true } : {}),
      }
  return {
    auth: {
      sub: isSuperAdmin ? 'superadmin-1' : 'user-1',
      tenantId: TENANT_ID,
      orgId: authOrgId,
      isSuperAdmin,
    },
    em: mockEm,
    organizationIds: input.organizationIds,
    selectedOrganizationId,
    scope,
    container: mockContainer,
    commandContext: {
      container: mockContainer,
      auth: {
        sub: isSuperAdmin ? 'superadmin-1' : 'user-1',
        tenantId: TENANT_ID,
        orgId: authOrgId,
        isSuperAdmin,
      },
      organizationScope: scope,
      selectedOrganizationId,
      organizationIds: input.organizationIds,
      request: undefined,
    },
  }
}

function expectNoQueries() {
  expect(mockEm.find).not.toHaveBeenCalled()
  expect(mockEm.findAndCount).not.toHaveBeenCalled()
  expect(mockEm.count).not.toHaveBeenCalled()
}

function expectTenantWideQueries() {
  const calls = [...mockEm.find.mock.calls, ...mockEm.findAndCount.mock.calls]
  expect(calls.length).toBeGreaterThan(0)
  for (const call of calls) {
    const where = call[1] as Record<string, unknown>
    expect(where.tenantId).toBe(TENANT_ID)
    expect(where.organizationId).toBeUndefined()
  }
}

describe('todos GET organization scoping', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    setFlags()
    mockEm.find.mockImplementation(async () => [])
    mockEm.findAndCount.mockImplementation(async () => [[], 0])
    mockEm.count.mockImplementation(async () => 0)
  })

  it.each([
    { label: 'organizationIds = null', organizationIds: null as string[] | null },
    { label: 'organizationIds = []', organizationIds: [] as string[] },
  ])('returns empty and does not query when restricted has $label', async ({ organizationIds }) => {
    mockContext = buildContext({ organizationIds })

    const res = await GET(new Request('http://localhost/api/customers/todos?page=1&pageSize=50'))
    expect(res.status).toBe(200)
    expect(res.headers.get('Deprecation')).toBe('true')
    const body = await res.json()
    expect(body).toEqual({ items: [], total: 0, page: 1, pageSize: 50, totalPages: 1 })
    expectNoQueries()
  })

  it('returns empty in unified mode when restricted has organizationIds = null', async () => {
    setFlags({ unified: true })
    mockContext = buildContext({ organizationIds: null })

    const res = await GET(new Request('http://localhost/api/customers/todos?page=1&pageSize=50'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items).toEqual([])
    expect(body.total).toBe(0)
    expectNoQueries()
  })

  it('returns empty when scope is omitted and organizationIds is null', async () => {
    mockContext = buildContext({ organizationIds: null, omitScope: true })

    const res = await GET(new Request('http://localhost/api/customers/todos?page=1&pageSize=50'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items).toEqual([])
    expectNoQueries()
  })

  it('returns export-shaped empty page for all=true when restricted has organizationIds = null', async () => {
    mockContext = buildContext({ organizationIds: null })

    const res = await GET(new Request('http://localhost/api/customers/todos?page=3&pageSize=50&all=true'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({ items: [], total: 0, page: 1, pageSize: 0, totalPages: 1 })
    expectNoQueries()
  })

  it('allows tenant-wide query when superadmin has organizationIds = null', async () => {
    mockContext = buildContext({ organizationIds: null, isSuperAdmin: true, allowedIds: null })

    const res = await GET(new Request('http://localhost/api/customers/todos?page=1&pageSize=50'))
    expect(res.status).toBe(200)
    expectTenantWideQueries()
  })

  it('allows tenant-wide query when unrestricted non-superadmin has organizationIds = null', async () => {
    mockContext = buildContext({
      organizationIds: null,
      isSuperAdmin: false,
      allowedIds: null,
    })

    const res = await GET(new Request('http://localhost/api/customers/todos?page=1&pageSize=50'))
    expect(res.status).toBe(200)
    expectTenantWideQueries()
  })

  it(
    'allows tenant-wide query in unified mode when unrestricted non-superadmin has organizationIds = null',
    async () => {
      setFlags({ unified: true })
      mockContext = buildContext({
        organizationIds: null,
        isSuperAdmin: false,
        allowedIds: null,
      })

      const res = await GET(new Request('http://localhost/api/customers/todos?page=1&pageSize=50'))
      expect(res.status).toBe(200)
      expectTenantWideQueries()
    },
  )

  it('allows tenant-wide query when superadmin has organizationIds = []', async () => {
    mockContext = buildContext({ organizationIds: [], isSuperAdmin: true, allowedIds: null })

    const res = await GET(new Request('http://localhost/api/customers/todos?page=1&pageSize=50'))
    expect(res.status).toBe(200)
    expectTenantWideQueries()
  })

  it('applies organizationId filter when organizationIds is provided', async () => {
    mockContext = buildContext({ organizationIds: [ORG_1] })

    const res = await GET(new Request('http://localhost/api/customers/todos?page=1&pageSize=50'))
    expect(res.status).toBe(200)

    const calls = [...mockEm.find.mock.calls, ...mockEm.findAndCount.mock.calls]
    expect(calls.length).toBeGreaterThan(0)
    for (const call of calls) {
      expect((call[1] as Record<string, unknown>).organizationId).toEqual({ $in: [ORG_1] })
    }
  })
})

describe('todos POST/PUT/DELETE organization scoping', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    setFlags()
    mockEm.find.mockResolvedValue([])
    mockEm.findOne.mockResolvedValue(null)
    mockCommandBus.execute.mockResolvedValue({ result: { interactionId: TODO_ID } })
    mockRbacService.userHasAllFeatures.mockResolvedValue(true)
  })

  it('never falls back to unauthorized home auth.orgId when selectedOrganizationId is null under All organizations', async () => {
    // Home org is ORG_1, but customers.interactions.manage is restricted to ORG_2.
    mockContext = buildContext({
      organizationIds: [ORG_2],
      selectedOrganizationId: null,
      authOrgId: ORG_1,
      allowedIds: [ORG_2],
    })
    mockEm.findOne.mockResolvedValueOnce(null)

    const res = await POST(
      new Request('http://localhost/api/customers/todos', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entityId: ENTITY_ID, title: 'Attempt home org fallback' }),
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
      new Request('http://localhost/api/customers/todos', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entityId: ENTITY_ID, title: 'Authorized Org B task' }),
      }),
    )

    expect(res.status).toBe(201)
    expect(mockRbacService.userHasAllFeatures).toHaveBeenCalledWith(
      'user-1',
      ['customers.interactions.manage'],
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
        ctx: expect.objectContaining({ selectedOrganizationId: ORG_2 }),
      }),
    )
  })

  it('denies POST with 403 when inferred entity organization lacks customers.interactions.manage', async () => {
    mockContext = buildContext({
      organizationIds: null,
      selectedOrganizationId: null,
      authOrgId: ORG_1,
      allowedIds: null,
    })
    mockEm.findOne.mockResolvedValueOnce({ id: ENTITY_ID, organizationId: ORG_1 })
    mockRbacService.userHasAllFeatures.mockResolvedValueOnce(false)

    const res = await POST(
      new Request('http://localhost/api/customers/todos', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entityId: ENTITY_ID, title: 'Forbidden Org A task' }),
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
      new Request('http://localhost/api/customers/todos', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entityId: ENTITY_ID, title: 'Blocked' }),
      }),
    )
    const putRes = await PUT(
      new Request('http://localhost/api/customers/todos', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: TODO_ID, title: 'Blocked' }),
      }),
    )
    const deleteRes = await DELETE(
      new Request('http://localhost/api/customers/todos', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: LINK_ID }),
      }),
    )

    expect(postRes.status).toBe(403)
    expect(putRes.status).toBe(403)
    expect(deleteRes.status).toBe(403)
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('rejects POST, PUT, and DELETE with 422 when organization selection was rejected', async () => {
    mockContext = buildContext({
      organizationIds: [ORG_2],
      selectedOrganizationId: null,
      authOrgId: ORG_1,
      allowedIds: [ORG_2],
      selectionRejected: true,
    })

    const postRes = await POST(
      new Request('http://localhost/api/customers/todos', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entityId: ENTITY_ID, title: 'Rejected selection' }),
      }),
    )
    const putRes = await PUT(
      new Request('http://localhost/api/customers/todos', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: TODO_ID, title: 'Rejected selection' }),
      }),
    )
    const deleteRes = await DELETE(
      new Request('http://localhost/api/customers/todos', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: LINK_ID }),
      }),
    )

    expect(postRes.status).toBe(422)
    expect(putRes.status).toBe(422)
    expect(deleteRes.status).toBe(422)
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('rejects POST, PUT, and DELETE with 422 when concrete om_selected_org cookie mismatches resolved scope.selectedId', async () => {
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
      new Request('http://localhost/api/customers/todos', {
        method: 'POST',
        headers: staleHeaders,
        body: JSON.stringify({ entityId: ENTITY_ID, title: 'Mismatched cookie' }),
      }),
    )
    const putRes = await PUT(
      new Request('http://localhost/api/customers/todos', {
        method: 'PUT',
        headers: staleHeaders,
        body: JSON.stringify({ id: TODO_ID, title: 'Mismatched cookie' }),
      }),
    )
    const deleteRes = await DELETE(
      new Request('http://localhost/api/customers/todos', {
        method: 'DELETE',
        headers: staleHeaders,
        body: JSON.stringify({ id: LINK_ID }),
      }),
    )

    expect(postRes.status).toBe(422)
    expect(putRes.status).toBe(422)
    expect(deleteRes.status).toBe(422)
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
      new Request('http://localhost/api/customers/todos', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entityId: ENTITY_ID, title: 'Out of scope' }),
      }),
    )
    const putRes = await PUT(
      new Request('http://localhost/api/customers/todos', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: TODO_ID, title: 'Out of scope' }),
      }),
    )
    const deleteRes = await DELETE(
      new Request('http://localhost/api/customers/todos', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: LINK_ID }),
      }),
    )

    expect(postRes.status).toBe(403)
    expect(putRes.status).toBe(403)
    expect(deleteRes.status).toBe(403)
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('scopes PUT and DELETE legacy todo lookups to authorized organizationIds', async () => {
    mockContext = buildContext({
      organizationIds: [ORG_2],
      selectedOrganizationId: ORG_2,
      authOrgId: ORG_1,
      allowedIds: [ORG_2],
    })
    mockEm.findOne.mockResolvedValue(null)

    await PUT(
      new Request('http://localhost/api/customers/todos', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: TODO_ID, linkId: LINK_ID, title: 'Scoped update' }),
      }),
    )
    await DELETE(
      new Request('http://localhost/api/customers/todos', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: LINK_ID }),
      }),
    )

    const interactionCalls = mockEm.findOne.mock.calls.filter(([ctor]) => ctor === CustomerInteraction)
    const linkCalls = mockEm.findOne.mock.calls.filter(([ctor]) => ctor === CustomerTodoLink)
    expect(interactionCalls.length).toBeGreaterThan(0)
    expect(linkCalls.length).toBeGreaterThan(0)
    for (const [, where] of [...interactionCalls, ...linkCalls]) {
      expect((where as Record<string, unknown>).organizationId).toEqual({ $in: [ORG_2] })
    }
  })
})
