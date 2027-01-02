/** @jest-environment node */

import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { RawQueryFragment } from '@mikro-orm/postgresql'
import { DELETE, GET, POST, PUT } from '@open-mercato/core/modules/auth/api/users/route'
import { Role, RoleAcl, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { ARRAY_BOUND_LIST_THRESHOLD } from '@open-mercato/shared/lib/query/array-bound-list'
import { setSearchTokenStorageModeForTests } from '@open-mercato/shared/lib/search/storageMode'
import { buildQueryParams } from '@open-mercato/shared/lib/crud/query-params'

beforeEach(() => {
  setSearchTokenStorageModeForTests('legacy_v1')
})

afterAll(() => {
  setSearchTokenStorageModeForTests(null)
})

const mockGetAuthFromRequest = jest.fn()
const mockLoadAcl = jest.fn()
const mockFindAndCountWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockLoadCustomFieldValues = jest.fn()
const mockLogCrudAccess = jest.fn()
const mockLogDataExport = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn(() => false)

const mockSearchTokenExecute = jest.fn()
const mockSearchTokenWhere = jest.fn().mockImplementation(() => searchTokenQueryBuilder)
const mockSearchTokenHaving = jest.fn().mockImplementation(() => searchTokenQueryBuilder)
const mockSearchTokenGroupBy = jest.fn().mockImplementation(() => searchTokenQueryBuilder)
const mockSearchTokenSelect = jest.fn().mockImplementation(() => searchTokenQueryBuilder)
const searchTokenQueryBuilder: any = {
  select: mockSearchTokenSelect,
  where: mockSearchTokenWhere,
  groupBy: mockSearchTokenGroupBy,
  having: mockSearchTokenHaving,
  execute: mockSearchTokenExecute,
}
const mockSelectFrom = jest.fn((table: string) => {
  if (table === 'search_tokens') return searchTokenQueryBuilder
  throw new Error(`Unexpected selectFrom ${table}`)
})
const mockKysely = { selectFrom: mockSelectFrom }

const mockEm = {
  find: jest.fn(),
  findOne: jest.fn(),
  findAndCount: jest.fn(),
  getKysely: jest.fn(() => mockKysely),
}

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'rbacService') return { loadAcl: mockLoadAcl }
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((request: Request) => mockGetAuthFromRequest(request)),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

type MockCrudAction = {
  schema?: { parse: (input: unknown) => Record<string, unknown> }
  mapInput?: (args: {
    parsed: Record<string, unknown>
    raw: Record<string, unknown>
    ctx: CrudCtx
  }) => Promise<unknown> | unknown
  status?: number
}

async function mockRunCrudAction(action: MockCrudAction | undefined, request: Request): Promise<Response> {
  try {
    const body = await request.json().catch(() => ({})) as Record<string, unknown>
    const raw = request.method === 'DELETE'
      ? { body, query: buildQueryParams(new URL(request.url).searchParams) }
      : body
    const parsed = action?.schema ? action.schema.parse(raw) : raw
    if (action?.mapInput) {
      const auth = await mockGetAuthFromRequest(request)
      await action.mapInput({ parsed, raw, ctx: {
        request,
        auth,
        container: mockContainer as unknown as CrudCtx['container'],
        selectedOrganizationId: auth?.orgId ?? null,
        organizationIds: auth?.orgId ? [auth.orgId] : null,
        organizationScope: request.method === 'DELETE'
          ? await mockResolveOrganizationScopeForRequest({ container: mockContainer, auth, request })
          : null,
      } })
    }
    return new Response(JSON.stringify({ id: 'created-id' }), {
      status: action?.status ?? 200,
      headers: { 'content-type': 'application/json' },
    })
  } catch (err) {
    const httpError = err as { status?: unknown; body?: unknown; message?: string }
    if (typeof httpError.status === 'number') {
      return new Response(JSON.stringify(httpError.body ?? { error: httpError.message ?? 'Request failed' }), {
        status: httpError.status,
        headers: { 'content-type': 'application/json' },
      })
    }
    throw err
  }
}

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn((opts: { metadata: unknown; actions?: Partial<Record<'create' | 'update' | 'delete', MockCrudAction>> }) => ({
    metadata: opts.metadata,
    POST: jest.fn((request: Request) => mockRunCrudAction(opts.actions?.create, request)),
    PUT: jest.fn((request: Request) => mockRunCrudAction(opts.actions?.update, request)),
    DELETE: jest.fn((request: Request) => mockRunCrudAction(opts.actions?.delete, request)),
  })),
  logCrudAccess: jest.fn((args: unknown) => mockLogCrudAccess(args)),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findAndCountWithDecryption: (...args: unknown[]) => mockFindAndCountWithDecryption(...args),
  findWithDecryption: jest.fn((...args: unknown[]) => mockFindWithDecryption(...args)),
  findOneWithDecryption: jest.fn((...args: unknown[]) => mockFindOneWithDecryption(...args)),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn((args: unknown) => mockLoadCustomFieldValues(args)),
}))

jest.mock('@open-mercato/shared/lib/crud/export-audit', () => ({
  logDataExport: (options: unknown) => mockLogDataExport(options),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  getSelectedTenantFromRequest: jest.fn((request: Request) => {
    const header = request.headers.get('cookie') || ''
    const match = header.match(/(?:^|;\s*)om_selected_tenant=([^;]+)/)
    return match ? decodeURIComponent(match[1]) : null
  }),
  isSelectionRejectedByFeatureScope: jest.fn((scope: unknown) => mockIsSelectionRejectedByFeatureScope(scope)),
  resolveOrganizationScopeForRequest: jest.fn((args: unknown) => mockResolveOrganizationScopeForRequest(args)),
}))

const tenantId = '123e4567-e89b-12d3-a456-426614174001'
const organizationId = '223e4567-e89b-12d3-a456-426614174001'
const secondaryOrganizationId = '223e4567-e89b-12d3-a456-426614174002'
const descendantOrganizationId = '223e4567-e89b-12d3-a456-426614174003'
const roleId = '323e4567-e89b-12d3-a456-426614174001'

function makeRequest(path = '/api/auth/users', headers?: HeadersInit) {
  return new Request(`http://localhost${path}`, { method: 'GET', headers })
}

function findRoleLinkFilter(expectedRoleId: string): Record<string, unknown> {
  const call = mockEm.find.mock.calls.find((args: unknown[]) => {
    const roleClause = (args[1] as { role?: { $in?: string[] } })?.role
    return Array.isArray(roleClause?.$in) && roleClause.$in.includes(expectedRoleId)
  })
  return (call?.[1] ?? {}) as Record<string, unknown>
}

function findRoleLinkFilters(expectedRoleId: string): Array<Record<string, unknown>> {
  return mockEm.find.mock.calls
    .filter((args: unknown[]) => {
      const roleClause = (args[1] as { role?: { $in?: string[] } })?.role
      return Array.isArray(roleClause?.$in) && roleClause.$in.includes(expectedRoleId)
    })
    .map((args: unknown[]) => args[1] as Record<string, unknown>)
}

function readUserScopeClauses(filter: Record<string, unknown>): Array<Record<string, unknown>> {
  const userScope = filter.user as Record<string, unknown> | undefined
  if (!userScope) return []
  const conjunction = (userScope as { $and?: Array<Record<string, unknown>> }).$and
  return Array.isArray(conjunction) ? conjunction : [userScope]
}

function readScopedTenantId(filter: Record<string, unknown>): string | null {
  for (const clause of readUserScopeClauses(filter)) {
    const value = (clause as { tenantId?: unknown }).tenantId
    if (typeof value === 'string' && value.length > 0) return value
  }
  return null
}

describe('GET /api/auth/users', () => {
  beforeEach(() => {
    mockGetAuthFromRequest.mockReset()
    mockLoadAcl.mockReset()
    mockEm.find.mockReset()
    mockEm.findOne.mockReset()
    mockEm.findAndCount.mockReset()
    mockEm.getKysely.mockClear()
    mockFindAndCountWithDecryption.mockReset()
    mockFindAndCountWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: unknown, options: unknown) => mockEm.findAndCount(entity, where, options))
    mockFindWithDecryption.mockReset()
    mockFindOneWithDecryption.mockReset()
    mockLoadCustomFieldValues.mockReset()
    mockLogCrudAccess.mockReset()
    mockLogDataExport.mockReset()
    mockResolveOrganizationScopeForRequest.mockReset()
    mockIsSelectionRejectedByFeatureScope.mockReset()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockContainer.resolve.mockClear()
    mockSelectFrom.mockClear()
    mockSearchTokenSelect.mockClear()
    mockSearchTokenWhere.mockClear()
    mockSearchTokenGroupBy.mockClear()
    mockSearchTokenHaving.mockClear()
    mockSearchTokenExecute.mockReset()
    mockSearchTokenExecute.mockResolvedValue([])
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId,
      orgId: organizationId,
      isSuperAdmin: false,
      roles: ['admin'],
    })
    mockLoadAcl.mockResolvedValue({ isSuperAdmin: false })
    mockEm.find.mockResolvedValue([])
    mockEm.findOne.mockResolvedValue(null)
    mockEm.findAndCount.mockResolvedValue([[], 0])
    mockFindWithDecryption.mockResolvedValue([])
    mockFindOneWithDecryption.mockResolvedValue(null)
    mockLoadCustomFieldValues.mockResolvedValue({})
    mockLogCrudAccess.mockResolvedValue(undefined)
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId,
    })
  })

  test.each([
    { exportScope: 'view', offset: 50, rows: 23, filtered: false },
    { exportScope: 'view', offset: 50, rows: 23, filtered: true },
    { exportScope: 'full', offset: 0, rows: 73, filtered: false },
    { exportScope: 'full', offset: 0, rows: 73, filtered: true },
  ])('exports $rows users as CSV from page two (scope=$exportScope, filtered=$filtered)', async ({ exportScope, offset, rows, filtered }) => {
    const users = Array.from({ length: 73 }, (_, index) => ({
      id: `423e4567-e89b-12d3-a456-${String(index).padStart(12, '0')}`,
      email: `staff${index}@example.com`,
      passwordHash: 'excluded',
      tenantId,
    }))
    mockEm.find.mockImplementation(async (entity: unknown) => entity === UserRole ? users.map((user) => ({ user })) : [])
    mockEm.findAndCount.mockImplementation(async (_entity, _where, options) => [
      users.slice(options.offset, options.offset + options.limit), users.length,
    ])
    const params = new URLSearchParams({ page: '2', pageSize: '50', format: 'csv', exportScope })
    if (filtered) params.set('roleId', roleId)
    if (exportScope === 'full') params.set('all', 'true')
    const response = await GET(makeRequest(`/api/auth/users?${params}`))
    expect(response.headers.get('content-type')).toMatch(/^text\/csv/)
    expect(response.headers.get('content-disposition')).toMatch(/^attachment; filename="users(_full)?\.csv"$/)
    const [header, ...data] = (await response.text()).split('\n')
    expect(header).toMatch(/^Id,Email,Name,/)
    expect(header).not.toMatch(/password/i)
    expect(data).toHaveLength(rows)
    expect(data.map((line) => line.split(',')[1])).toEqual(users.slice(offset).map((user) => user.email))
    if (filtered) expect(findRoleLinkFilter(roleId)).toHaveProperty('role.$in', [roleId])
    expect(mockLogCrudAccess).toHaveBeenCalledWith(expect.objectContaining({ items: expect.any(Array), tenantId }))
    expect(mockLogCrudAccess.mock.calls[0][0].items).toHaveLength(rows)
    expect(mockLogDataExport).toHaveBeenCalledWith(expect.objectContaining({ format: 'csv', filtered, rowCount: rows }))
  })

  test('refuses an oversized full export before loading related fields or returning partial rows', async () => {
    mockEm.findAndCount.mockResolvedValueOnce([[{ id: '423e4567-e89b-12d3-a456-000000000001', tenantId }], 100_001])
    await expect(GET(makeRequest('/api/auth/users?all=true&format=json'))).rejects.toThrow('export exceeded 1000 pages')
    expect(mockLogDataExport).not.toHaveBeenCalled()
    expect(mockLogCrudAccess).not.toHaveBeenCalled()
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  test('continues a full export past the first batch with the same scope and a stable cursor', async () => {
    const users = Array.from({ length: 101 }, (_, index) => ({
      id: `423e4567-e89b-12d3-a456-${String(index).padStart(12, '0')}`,
      email: `staff${index}@example.com`, tenantId,
    }))
    mockEm.findAndCount.mockResolvedValueOnce([users.slice(0, 100), 101])
    mockFindWithDecryption.mockImplementation(async (_em, entity) => entity === User ? users.slice(100) : [])
    const response = await GET(makeRequest('/api/auth/users?all=true&format=json'))
    const initial = mockFindAndCountWithDecryption.mock.calls[0]
    expect(mockFindWithDecryption).toHaveBeenCalledWith(mockEm, User,
      { $and: [initial[2], { id: { $gt: users[99].id } }] },
      { limit: 1, orderBy: { id: 'ASC' } }, initial[4])
    const data = await response.json()
    expect(data).toHaveLength(101)
    expect(data[100].Email).toBe(users[100].email)
  })

  test('returns a header-only CSV for an empty role filter result', async () => {
    const response = await GET(makeRequest(`/api/auth/users?roleId=${roleId}&format=csv&exportScope=full`))
    const csv = await response.text()
    expect(csv).toMatch(/^Id,Email,Name,/)
    expect(csv).not.toContain('\n')
    expect(mockEm.findAndCount).not.toHaveBeenCalled()
  })

  test('intersects the view snapshot with the authorized page in display order and audits only exported rows', async () => {
    const users = ['Alpha', 'Beta', 'Gamma'].map((name, index) => ({
      id: `423e4567-e89b-12d3-a456-${String(index).padStart(12, '0')}`,
      name, email: `${name}@example.com`, tenantId,
    }))
    mockEm.findAndCount.mockResolvedValue([users, 6])
    mockLoadCustomFieldValues.mockResolvedValue({ [users[0].id]: { cf_private: 'hidden' } })
    const params = new URLSearchParams({
      page: '2', pageSize: '3', format: 'csv', exportScope: 'view', viewFields: 'name,email',
      viewIds: [users[2].id, roleId, users[0].id, users[0].id].join(','),
    })
    const response = await GET(makeRequest(`/api/auth/users?${params}`))
    expect(await response.text()).toEqual('Name,Email\nGamma,Gamma@example.com\nAlpha,Alpha@example.com')
    expect(mockEm.findAndCount).toHaveBeenCalledWith(User, expect.anything(), expect.objectContaining({ limit: 3, offset: 3 }))
    expect(mockLogCrudAccess).toHaveBeenCalledWith(expect.objectContaining({
      fields: ['name', 'email'],
      items: [expect.objectContaining({ id: users[2].id }), expect.objectContaining({ id: users[0].id })],
    }))
    expect(mockLogDataExport).toHaveBeenCalledWith(expect.objectContaining({ scope: 'page', rowCount: 2 }))
  })

  test.each([
    'viewFields=name',
    `viewIds=${roleId}`,
    'viewIds=invalid&viewFields=email',
    `viewIds=${roleId}&viewFields=email,passwordHash`,
    `viewIds=${roleId}&viewFields=tenantName`,
    `viewIds=${Array(101).fill(roleId).join(',')}&viewFields=name`,
  ])('rejects invalid snapshots before loading users (case %#)', async (snapshot) => {
    const response = await GET(makeRequest(`/api/auth/users?format=csv&exportScope=view&${snapshot}`))
    expect(response.status).toBe(400)
    expect(mockEm.findAndCount).not.toHaveBeenCalled()
    expect(mockLogDataExport).not.toHaveBeenCalled()
  })

  test.each(['view', 'full'])('keeps explicit IDs within the selected organization for %s exports', async (exportScope) => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: secondaryOrganizationId, filterIds: [secondaryOrganizationId], tenantId,
    })
    await GET(makeRequest(`/api/auth/users?format=csv&exportScope=${exportScope}&ids=${roleId}`))
    expect(mockEm.findAndCount.mock.calls[0][1].$and).toEqual(expect.arrayContaining([
      { tenantId },
      { organizationId: { $in: [secondaryOrganizationId] } },
      { id: { $in: [roleId] } },
    ]))
  })

  test('returns decrypted user fields after a cached row is rehydrated with ciphertext', async () => {
    const storedUser = {
      id: '423e4567-e89b-12d3-a456-426614174900',
      email: 'encrypted-email:v1',
      name: 'encrypted-name:v1',
      tenantId,
      organizationId: descendantOrganizationId,
    }
    mockEm.findAndCount.mockResolvedValue([[storedUser], 73])
    mockFindAndCountWithDecryption.mockImplementationOnce(async () => [
      [{ ...storedUser, email: 'decrypted@example.com', name: 'Decrypted User' }],
      73,
    ])

    const response = await GET(makeRequest('/api/auth/users?page=2&pageSize=20'))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.items[0]).toMatchObject({ email: 'decrypted@example.com', name: 'Decrypted User' })
    expect(body.total).toBe(73)
    expect(body.totalPages).toBe(4)
    expect(mockFindAndCountWithDecryption).toHaveBeenCalledWith(
      mockEm,
      User,
      expect.any(Object),
      { limit: 20, offset: 20, orderBy: { id: 'ASC' } },
      { tenantId, organizationId: null },
    )
    expect(storedUser.email).toBe('encrypted-email:v1')
  })

  test('returns an empty collection when unauthenticated', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce(null)

    const response = await GET(makeRequest())
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toEqual({ items: [], total: 0, totalPages: 1 })
    expect(mockContainer.resolve).not.toHaveBeenCalled()
  })

  test('omits hasPassword from the bulk list response to avoid invite-state enumeration', async () => {
    const listedUserId = '423e4567-e89b-12d3-a456-426614174900'
    mockEm.findAndCount.mockResolvedValueOnce([
      [
        {
          id: listedUserId,
          email: 'listed@example.com',
          name: 'Listed User',
          tenantId,
          organizationId,
          passwordHash: '$2a$10$hashedsecretvalue',
        },
      ],
      1,
    ])

    const response = await GET(makeRequest('/api/auth/users?page=1&pageSize=50'))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.items).toHaveLength(1)
    expect(body.items[0]).not.toHaveProperty('hasPassword')
  })

  test('exposes hasPassword only on the id-scoped per-user GET used by the edit view', async () => {
    const targetUserId = '423e4567-e89b-12d3-a456-426614174901'
    mockEm.findAndCount.mockResolvedValueOnce([
      [
        {
          id: targetUserId,
          email: 'edit-target@example.com',
          name: 'Edit Target',
          tenantId,
          organizationId,
          passwordHash: '$2a$10$hashedsecretvalue',
        },
      ],
      1,
    ])

    const response = await GET(makeRequest(`/api/auth/users?id=${targetUserId}&page=1&pageSize=1`))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.items).toHaveLength(1)
    expect(body.items[0]).toMatchObject({ id: targetUserId, hasPassword: true })
  })

  test('returns an empty collection for non-superadmin users without tenant context', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'user-1',
      tenantId: null,
      orgId: organizationId,
      roles: ['admin'],
    })
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: false })

    const response = await GET(makeRequest())
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toEqual({ items: [], total: 0, totalPages: 1, isSuperAdmin: false })
    expect(mockEm.findAndCount).not.toHaveBeenCalled()
  })

  test('resolves search terms via search_tokens (email column is encrypted) and scopes tokens by tenant', async () => {
    const matchedUserId = '423e4567-e89b-12d3-a456-426614174001'
    mockSearchTokenExecute.mockResolvedValueOnce([{ entity_id: matchedUserId }])
    mockEm.findAndCount.mockResolvedValueOnce([
      [
        {
          id: matchedUserId,
          email: 'admin@acme.com',
          name: 'Admin User',
          tenantId,
          organizationId,
        },
      ],
      1,
    ])

    const response = await GET(makeRequest('/api/auth/users?search=admin%40acme.com&page=1&pageSize=50'))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(mockSelectFrom).toHaveBeenCalledWith('search_tokens')
    const entityTypeCall = mockSearchTokenWhere.mock.calls.find(
      (call: unknown[]) => call[0] === 'entity_type' && call[1] === '=' && call[2] === 'auth:user',
    )
    expect(entityTypeCall).toBeDefined()
    const tenantScopeCall = mockSearchTokenWhere.mock.calls.find(
      (call: unknown[]) => call[0] === 'tenant_id' && call[1] === '=' && call[2] === tenantId,
    )
    expect(tenantScopeCall).toBeDefined()
    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(where.$and).toEqual(expect.arrayContaining([
      { deletedAt: null },
      { tenantId },
      { id: { $in: [matchedUserId] } },
    ]))
    expect(body.total).toBe(1)
    expect(body.items).toHaveLength(1)
    expect(body.items[0]).toMatchObject({
      email: 'admin@acme.com',
      name: 'Admin User',
      tenantId,
      organizationId,
    })
    expect(body.isSuperAdmin).toBe(false)
  })

  test('falls back to plaintext $ilike on email and name when OM_SEARCH_ENABLED=false and TENANT_DATA_ENCRYPTION=false', async () => {
    const prevSearchEnabled = process.env.OM_SEARCH_ENABLED
    const prevEncryption = process.env.TENANT_DATA_ENCRYPTION
    process.env.OM_SEARCH_ENABLED = 'false'
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    try {
      const matchedUserId = '423e4567-e89b-12d3-a456-426614174011'
      mockEm.findAndCount.mockResolvedValueOnce([
        [
          {
            id: matchedUserId,
            email: 'alice@acme.com',
            name: 'Alice Example',
            tenantId,
            organizationId,
          },
        ],
        1,
      ])

      const response = await GET(makeRequest('/api/auth/users?search=alice&page=1&pageSize=50'))
      const body = await response.json()

      expect(response.status).toBe(200)
      expect(mockSelectFrom).not.toHaveBeenCalled()
      expect(body.total).toBe(1)
      expect(body.items[0]).toMatchObject({ id: matchedUserId, email: 'alice@acme.com', name: 'Alice Example' })
      const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
      expect(where.$and).toEqual(expect.arrayContaining([
        {
          $or: [
            { email: { $ilike: '%alice%' } },
            { name: { $ilike: '%alice%' } },
          ],
        },
      ]))
    } finally {
      if (prevSearchEnabled === undefined) delete process.env.OM_SEARCH_ENABLED
      else process.env.OM_SEARCH_ENABLED = prevSearchEnabled
      if (prevEncryption === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = prevEncryption
    }
  })

  test('remains fail-closed without $ilike when OM_SEARCH_ENABLED=false and TENANT_DATA_ENCRYPTION=true', async () => {
    const prevSearchEnabled = process.env.OM_SEARCH_ENABLED
    const prevEncryption = process.env.TENANT_DATA_ENCRYPTION
    process.env.OM_SEARCH_ENABLED = 'false'
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    try {
      const response = await GET(makeRequest('/api/auth/users?search=alice&page=1&pageSize=50'))
      const body = await response.json()

      expect(response.status).toBe(200)
      expect(mockSelectFrom).not.toHaveBeenCalled()
      expect(mockEm.findAndCount).not.toHaveBeenCalled()
      expect(body).toEqual({ items: [], total: 0, totalPages: 1, isSuperAdmin: false })
    } finally {
      if (prevSearchEnabled === undefined) delete process.env.OM_SEARCH_ENABLED
      else process.env.OM_SEARCH_ENABLED = prevSearchEnabled
      if (prevEncryption === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = prevEncryption
    }
  })

  test('guards large search_tokens user ID matches against PostgreSQL 65,535 bind-parameter limit using ANY(?::uuid[])', async () => {
    const totalMatched = ARRAY_BOUND_LIST_THRESHOLD + 5
    const matchedIds = Array.from({ length: totalMatched }, (_, idx) => {
      const hex = idx.toString(16).padStart(12, '0')
      return `423e4567-e89b-12d3-a456-${hex}`
    })
    mockSearchTokenExecute.mockResolvedValueOnce(matchedIds.map((id) => ({ entity_id: id })))
    mockEm.findAndCount.mockResolvedValueOnce([
      [
        {
          id: matchedIds[0],
          email: 'user0@acme.com',
          name: 'User 0',
          tenantId,
          organizationId,
        },
      ],
      totalMatched,
    ])

    const response = await GET(makeRequest('/api/auth/users?search=acme&page=2&pageSize=25'))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.total).toBe(totalMatched)
    expect(body.totalPages).toBe(Math.ceil(totalMatched / 25))
    expect(mockFindAndCountWithDecryption).toHaveBeenCalledWith(
      mockEm,
      User,
      expect.any(Object),
      { limit: 25, offset: 25, orderBy: { id: 'ASC' } },
      { tenantId, organizationId: null },
    )
    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string | symbol, unknown>> }
    // No clause may carry a 5,005-element `$in` parameter array.
    expect(where.$and.some((clause) => Array.isArray((clause.id as { $in?: unknown[] } | undefined)?.$in))).toBe(false)
    // Instead, a raw fragment binds ONE PostgreSQL `uuid[]` array literal parameter.
    const rawClause = where.$and.find((clause) => Object.getOwnPropertySymbols(clause).length > 0)
    expect(rawClause).toBeDefined()
    const rawSymbol = Object.getOwnPropertySymbols(rawClause!)[0]!
    const fragment = RawQueryFragment.getKnownFragment(rawSymbol)
    expect(fragment).toBeDefined()
    expect(fragment!.sql).toContain('"id" = ANY(?::uuid[])')
    expect(fragment!.params).toHaveLength(1)
    expect(fragment!.params[0]).toBe(`{${matchedIds.join(',')}}`)
  })

  test('includes matching organization names in the unified search clause', async () => {
    mockEm.find
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: organizationId }])
      .mockResolvedValueOnce([])
    mockEm.findAndCount.mockResolvedValueOnce([[], 0])

    const response = await GET(makeRequest('/api/auth/users?search=Acme&page=1&pageSize=50'))
    const body = await response.json()

    expect(response.status).toBe(200)
    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(where.$and).toEqual(expect.arrayContaining([
      { deletedAt: null },
      { tenantId },
      { organizationId: { $in: [organizationId] } },
    ]))
    expect(body).toEqual({ items: [], total: 0, totalPages: 1, isSuperAdmin: false })
  })

  test('filters users by display name', async () => {
    const matchedUserId = '623e4567-e89b-12d3-a456-426614174001'
    mockSearchTokenExecute.mockResolvedValueOnce([{ entity_id: matchedUserId }])
    mockEm.findAndCount.mockResolvedValueOnce([
      [
        {
          id: matchedUserId,
          email: 'named@acme.com',
          name: 'Named User',
          tenantId,
          organizationId,
        },
      ],
      1,
    ])

    const response = await GET(makeRequest('/api/auth/users?name=Named&page=1&pageSize=50'))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(mockSelectFrom).toHaveBeenCalledWith('search_tokens')
    const displayNameFieldCall = mockSearchTokenWhere.mock.calls.find((call: unknown[]) => {
      return call[0] === 'field' && call[1] === '=' && call[2] === 'name'
    })
    expect(displayNameFieldCall).toBeDefined()
    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(where.$and).toEqual(expect.arrayContaining([
      { deletedAt: null },
      { tenantId },
      {
        $or: [
          { name: { $ilike: '%Named%' } },
          { id: { $in: [matchedUserId] } },
        ],
      },
    ]))
    expect(body.items).toHaveLength(1)
    expect(body.items[0]).toMatchObject({
      id: matchedUserId,
      name: 'Named User',
    })
  })

  test('scopes display-name token lookups to the current tenant for non-superadmins', async () => {
    const matchedUserId = '623e4567-e89b-12d3-a456-426614174002'
    mockSearchTokenExecute.mockResolvedValueOnce([{ entity_id: matchedUserId }])
    mockEm.findAndCount.mockResolvedValueOnce([
      [
        {
          id: matchedUserId,
          email: 'named@acme.com',
          name: 'Named User',
          tenantId,
          organizationId,
        },
      ],
      1,
    ])

    const response = await GET(makeRequest('/api/auth/users?name=Named&page=1&pageSize=50'))
    const body = await response.json()

    expect(response.status).toBe(200)
    const tenantScopeCall = mockSearchTokenWhere.mock.calls.find(
      (call: unknown[]) => call[0] === 'tenant_id' && call[1] === '=' && call[2] === tenantId,
    )
    expect(tenantScopeCall).toBeDefined()
    expect(body.items).toHaveLength(1)
    expect(body.items[0]).toMatchObject({
      id: matchedUserId,
      name: 'Named User',
    })
  })

  test('superadmin display-name token lookups do not apply tenant scope', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'user-1',
      tenantId: null,
      orgId: organizationId,
      roles: ['admin'],
    })
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: true })
    const matchedUserId = '623e4567-e89b-12d3-a456-426614174003'
    mockSearchTokenExecute.mockResolvedValueOnce([{ entity_id: matchedUserId }])
    mockEm.findAndCount.mockResolvedValueOnce([
      [
        {
          id: matchedUserId,
          email: 'named@cross-tenant.com',
          name: 'Named User',
          tenantId: null,
          organizationId: null,
        },
      ],
      1,
    ])

    const response = await GET(makeRequest('/api/auth/users?name=Named&page=1&pageSize=50'))
    const body = await response.json()

    expect(response.status).toBe(200)
    const tenantScopeCalled = mockSearchTokenWhere.mock.calls.some(
      (call: unknown[]) => call[0] === 'tenant_id',
    )
    expect(tenantScopeCalled).toBe(false)
    expect(body.isSuperAdmin).toBe(true)
    expect(body.items).toHaveLength(1)
    expect(body.items[0]).toMatchObject({
      id: matchedUserId,
      name: 'Named User',
    })
  })

  test('includes users whose role names match the unified search term', async () => {
    const matchedUserId = '523e4567-e89b-12d3-a456-426614174055'
    mockEm.find
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: roleId, name: 'admin', tenantId }])
      .mockResolvedValueOnce([{ user: { id: matchedUserId }, role: { id: roleId } }])
    mockEm.findAndCount.mockResolvedValueOnce([[], 0])

    const response = await GET(makeRequest('/api/auth/users?search=admin&page=1&pageSize=50'))
    const body = await response.json()

    expect(response.status).toBe(200)
    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(where.$and).toEqual(expect.arrayContaining([
      { deletedAt: null },
      { tenantId },
      { id: { $in: [matchedUserId] } },
    ]))
    expect(body).toEqual({ items: [], total: 0, totalPages: 1, isSuperAdmin: false })
  })

  test('returns empty result when search_tokens yield no matches', async () => {
    mockSearchTokenExecute.mockResolvedValueOnce([])

    const response = await GET(makeRequest('/api/auth/users?search=nobody%40example.com'))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toEqual({ items: [], total: 0, totalPages: 1, isSuperAdmin: false })
    expect(mockEm.findAndCount).not.toHaveBeenCalled()
  })

  test('superadmin search does not apply tenant scope on search_tokens', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'user-1',
      tenantId: null,
      orgId: organizationId,
      roles: ['admin'],
    })
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: true })
    const matchedUserId = '423e4567-e89b-12d3-a456-426614174002'
    mockSearchTokenExecute.mockResolvedValueOnce([{ entity_id: matchedUserId }])
    mockEm.findAndCount.mockResolvedValueOnce([
      [{ id: matchedUserId, email: 'cross-tenant@example.com', name: 'Cross Tenant', tenantId: null, organizationId: null }],
      1,
    ])

    const response = await GET(makeRequest('/api/auth/users?search=cross'))
    const body = await response.json()

    expect(response.status).toBe(200)
    const tenantScopeCalled = mockSearchTokenWhere.mock.calls.some(
      (call: unknown[]) => call[0] === 'tenant_id',
    )
    expect(tenantScopeCalled).toBe(false)
    expect(body.isSuperAdmin).toBe(true)
    expect(body.items).toHaveLength(1)
  })

  test('superadmin selected tenant scopes the users list by tenant', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'user-1',
      tenantId: null,
      orgId: null,
      roles: ['superadmin'],
      isSuperAdmin: true,
    })
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: true })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId,
    })
    mockEm.findAndCount.mockResolvedValueOnce([[], 0])

    const response = await GET(makeRequest('/api/auth/users?page=1&pageSize=10', {
      cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}`,
    }))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(mockResolveOrganizationScopeForRequest).toHaveBeenCalledWith(expect.objectContaining({
      tenantId,
    }))
    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(where.$and).toEqual(expect.arrayContaining([
      { deletedAt: null },
      { tenantId },
    ]))
    expect(where.$and).not.toEqual(expect.arrayContaining([
      { organizationId: expect.anything() },
    ]))
    expect(body.isSuperAdmin).toBe(true)
  })

  test('superadmin selected organization scopes the users list by organization descendants', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'user-1',
      tenantId: tenantId,
      orgId: secondaryOrganizationId,
      roles: ['superadmin'],
      isSuperAdmin: true,
    })
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: true })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: secondaryOrganizationId,
      filterIds: [secondaryOrganizationId, descendantOrganizationId],
      allowedIds: null,
      tenantId,
    })
    const selectedOrgUserId = '423e4567-e89b-12d3-a456-426614174004'
    mockEm.findAndCount.mockResolvedValueOnce([
      [{ id: selectedOrgUserId, email: 'selected-org@example.com', tenantId, organizationId: secondaryOrganizationId }],
      1,
    ])

    const response = await GET(makeRequest('/api/auth/users?page=1&pageSize=10', {
      cookie: [
        `om_selected_tenant=${encodeURIComponent(tenantId)}`,
        `om_selected_org=${encodeURIComponent(secondaryOrganizationId)}`,
      ].join('; '),
    }))
    const body = await response.json()

    expect(response.status).toBe(200)
    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(where.$and).toEqual(expect.arrayContaining([
      { tenantId },
      { organizationId: { $in: [secondaryOrganizationId, descendantOrganizationId] } },
    ]))
    expect(mockLogCrudAccess).toHaveBeenCalledWith(expect.objectContaining({
      tenantId,
      organizationId: secondaryOrganizationId,
    }))
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      mockEm,
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        tenantId,
        organizationId: secondaryOrganizationId,
      }),
    )
    expect(body.isSuperAdmin).toBe(true)
  })

  test('superadmin all-organizations selection scopes to the selected tenant only', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'user-1',
      tenantId: tenantId,
      orgId: organizationId,
      roles: ['superadmin'],
      isSuperAdmin: true,
    })
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: true })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId,
    })
    const allOrgUserId = '423e4567-e89b-12d3-a456-426614174005'
    mockEm.findAndCount.mockResolvedValueOnce([
      [{ id: allOrgUserId, email: 'all-orgs@example.com', tenantId, organizationId: secondaryOrganizationId }],
      1,
    ])

    const response = await GET(makeRequest('/api/auth/users?page=1&pageSize=10', {
      cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=__all__`,
    }))

    expect(response.status).toBe(200)
    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(where.$and).toEqual(expect.arrayContaining([
      { tenantId },
    ]))
    expect(where.$and).not.toEqual(expect.arrayContaining([
      { organizationId: { $in: expect.any(Array) } },
    ]))
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      mockEm,
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        tenantId,
        organizationId: null,
      }),
    )
    expect(mockLogCrudAccess).toHaveBeenCalledWith(expect.objectContaining({
      tenantId,
      organizationId: null,
    }))
  })

  test('explicit organization filter narrows inside selected superadmin tenant scope', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'user-1',
      tenantId: tenantId,
      orgId: null,
      roles: ['superadmin'],
      isSuperAdmin: true,
    })
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: true })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId,
    })
    mockEm.findAndCount.mockResolvedValueOnce([[], 0])

    const response = await GET(makeRequest(
      `/api/auth/users?organizationId=${secondaryOrganizationId}&page=1&pageSize=10`,
      { cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}` },
    ))

    expect(response.status).toBe(200)
    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(where.$and).toEqual(expect.arrayContaining([
      { tenantId },
      { organizationId: secondaryOrganizationId },
    ]))
  })

  test('superadmin selected tenant scopes search tokens by tenant', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'user-1',
      tenantId: tenantId,
      orgId: null,
      roles: ['superadmin'],
      isSuperAdmin: true,
    })
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: true })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId,
    })
    const matchedUserId = '423e4567-e89b-12d3-a456-426614174003'
    mockSearchTokenExecute.mockResolvedValueOnce([{ entity_id: matchedUserId }])
    mockEm.findAndCount.mockResolvedValueOnce([
      [{ id: matchedUserId, email: 'selected-tenant@example.com', name: 'Selected Tenant', tenantId, organizationId }],
      1,
    ])

    const response = await GET(makeRequest('/api/auth/users?search=selected', {
      cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}`,
    }))
    const body = await response.json()

    expect(response.status).toBe(200)
    const tenantScopeCall = mockSearchTokenWhere.mock.calls.find(
      (call: unknown[]) => call[0] === 'tenant_id' && call[1] === '=' && call[2] === tenantId,
    )
    expect(tenantScopeCall).toBeDefined()
    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(where.$and).toEqual(expect.arrayContaining([
      { tenantId },
      { id: { $in: [matchedUserId] } },
    ]))
    expect(body.items).toHaveLength(1)
  })

  test('passes authorized organization scope (organizationIds / organizationId) into search_tokens lookups', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: secondaryOrganizationId,
      filterIds: [secondaryOrganizationId, descendantOrganizationId],
      allowedIds: [secondaryOrganizationId, descendantOrganizationId],
      tenantId,
    })
    const matchedUserId = '423e4567-e89b-12d3-a456-426614174011'
    mockSearchTokenExecute.mockResolvedValueOnce([{ entity_id: matchedUserId }])
    mockEm.findAndCount.mockResolvedValueOnce([
      [{ id: matchedUserId, email: 'org-scoped@example.com', name: 'Org Scoped', tenantId, organizationId: secondaryOrganizationId }],
      1,
    ])

    const response = await GET(makeRequest('/api/auth/users?search=orgscoped'))
    expect(response.status).toBe(200)
    expect(mockSearchTokenWhere).toHaveBeenCalledWith(
      'organization_id',
      'in',
      [secondaryOrganizationId, descendantOrganizationId],
    )

    mockSearchTokenWhere.mockClear()
    mockSearchTokenExecute.mockReset()
    mockSearchTokenExecute.mockResolvedValueOnce([{ entity_id: matchedUserId }])
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: secondaryOrganizationId,
      filterIds: [secondaryOrganizationId, descendantOrganizationId],
      allowedIds: [secondaryOrganizationId, descendantOrganizationId],
      tenantId,
    })
    mockEm.findAndCount.mockResolvedValueOnce([
      [{ id: matchedUserId, email: 'org-scoped@example.com', name: 'Org Scoped', tenantId, organizationId: descendantOrganizationId }],
      1,
    ])

    const narrowedResponse = await GET(makeRequest(`/api/auth/users?search=orgscoped&organizationId=${descendantOrganizationId}`))
    expect(narrowedResponse.status).toBe(200)
    expect(mockSearchTokenWhere).toHaveBeenCalledWith('organization_id', '=', descendantOrganizationId)

    // Explicit organizationId outside effectiveOrganizationIds fails closed with zero search_tokens SQL
    mockSelectFrom.mockClear()
    mockSearchTokenWhere.mockClear()
    mockSearchTokenExecute.mockReset()
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: secondaryOrganizationId,
      filterIds: [secondaryOrganizationId, descendantOrganizationId],
      allowedIds: [secondaryOrganizationId, descendantOrganizationId],
      tenantId,
    })

    const disallowedResponse = await GET(makeRequest(`/api/auth/users?search=orgscoped&organizationId=${organizationId}`))
    expect(disallowedResponse.status).toBe(200)
    expect(await disallowedResponse.json()).toEqual({ items: [], total: 0, totalPages: 1, isSuperAdmin: false })
    expect(mockSelectFrom).not.toHaveBeenCalled()
  })

  test('intersects search matches with an existing role-based id filter', async () => {
    const firstUserId = '523e4567-e89b-12d3-a456-426614174101'
    const secondUserId = '523e4567-e89b-12d3-a456-426614174102'
    mockEm.find
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { user: { id: firstUserId }, role: { id: roleId } },
        { user: { id: secondUserId }, role: { id: roleId } },
      ])
    mockSearchTokenExecute.mockResolvedValueOnce([{ entity_id: secondUserId }])
    mockEm.findAndCount.mockResolvedValueOnce([
      [{ id: secondUserId, email: 'match@example.com', tenantId, organizationId }],
      1,
    ])

    const response = await GET(makeRequest(`/api/auth/users?roleId=${roleId}&search=match`))
    const body = await response.json()

    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(where.$and).toEqual(expect.arrayContaining([
      { id: { $in: [firstUserId, secondUserId] } },
      { id: { $in: [secondUserId] } },
    ]))
    expect(body.total).toBe(1)
    expect(body.items[0].id).toBe(secondUserId)
  })

  test('short-circuits with empty result when role filter has no matching users', async () => {
    mockEm.find.mockResolvedValueOnce([])

    const response = await GET(makeRequest(`/api/auth/users?roleId=${roleId}`))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toEqual({ items: [], total: 0, totalPages: 1, isSuperAdmin: false })
    expect(mockEm.findAndCount).not.toHaveBeenCalled()
  })

  test('applies roleId filter for a single role when users are found', async () => {
    const matchedUserId = '523e4567-e89b-12d3-a456-426614174001'
    mockEm.find
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ user: { id: matchedUserId }, role: { id: roleId } }])
    mockEm.findAndCount.mockResolvedValueOnce([
      [{ id: matchedUserId, email: 'role-filtered@example.com', tenantId, organizationId }],
      1,
    ])

    const response = await GET(makeRequest(`/api/auth/users?roleId=${roleId}`))
    const body = await response.json()

    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(where.$and).toEqual(expect.arrayContaining([
      { id: { $in: [matchedUserId] } },
    ]))
    expect(body.total).toBe(1)
    expect(body.items).toHaveLength(1)
    expect(body.items[0].email).toBe('role-filtered@example.com')
  })

  test('supports multiple roleId params and narrows query to union of matched user ids', async () => {
    const secondRoleId = '323e4567-e89b-12d3-a456-426614174002'
    const firstUserId = '523e4567-e89b-12d3-a456-426614174011'
    const secondUserId = '523e4567-e89b-12d3-a456-426614174012'
    mockEm.find
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { user: { id: firstUserId }, role: { id: roleId } },
        { user: secondUserId, role: { id: secondRoleId } },
        { user: { id: firstUserId }, role: { id: secondRoleId } },
      ])
    mockEm.findAndCount.mockResolvedValueOnce([
      [
        { id: firstUserId, email: 'first@example.com', tenantId, organizationId },
        { id: secondUserId, email: 'second@example.com', tenantId, organizationId },
      ],
      2,
    ])

    const response = await GET(
      makeRequest(`/api/auth/users?roleId=${roleId}&roleId=${secondRoleId}&roleId=${secondRoleId}`),
    )
    const body = await response.json()

    const roleFilter = mockEm.find.mock.calls[2][1] as { role?: { $in?: string[] } }
    expect(roleFilter.role?.$in).toEqual(expect.arrayContaining([roleId, secondRoleId]))
    expect(roleFilter.role?.$in).toHaveLength(2)

    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    const idClause = where.$and.find((clause) => {
      const value = (clause as { id?: { $in?: string[] } }).id
      return Array.isArray(value?.$in)
    }) as { id: { $in: string[] } }
    expect(idClause.id.$in).toEqual(expect.arrayContaining([firstUserId, secondUserId]))
    expect(idClause.id.$in).toHaveLength(2)
    expect(body.total).toBe(2)
    expect(body.items).toHaveLength(2)
  })

  test('scopes the role-link lookup by tenant so links from other tenants are never materialized', async () => {
    const matchedUserId = '523e4567-e89b-12d3-a456-426614174021'
    mockEm.find
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ user: { id: matchedUserId }, role: { id: roleId } }])
    mockEm.findAndCount.mockResolvedValueOnce([
      [{ id: matchedUserId, email: 'scoped@example.com', tenantId, organizationId }],
      1,
    ])

    const response = await GET(makeRequest(`/api/auth/users?roleId=${roleId}`))
    const body = await response.json()

    const roleLinkFilter = findRoleLinkFilter(roleId)
    expect(roleLinkFilter.role).toEqual({ $in: [roleId] })
    expect(roleLinkFilter.deletedAt).toBeNull()
    expect(readUserScopeClauses(roleLinkFilter)).toEqual(expect.arrayContaining([
      { deletedAt: null },
      { tenantId },
    ]))
    expect(body.items).toHaveLength(1)
    expect(body.items[0].id).toBe(matchedUserId)
  })

  test('does not let another tenant role link inflate the candidate set while same-scope users still match', async () => {
    const inScopeUserId = '523e4567-e89b-12d3-a456-426614174031'
    const foreignTenantUserId = '523e4567-e89b-12d3-a456-426614174032'
    const foreignTenantId = '123e4567-e89b-12d3-a456-426614174999'
    const linkRows = [
      { user: { id: inScopeUserId, tenantId }, role: { id: roleId } },
      { user: { id: foreignTenantUserId, tenantId: foreignTenantId }, role: { id: roleId } },
    ]
    mockEm.find.mockImplementation(async (_entity: unknown, filter: Record<string, unknown>) => {
      const roleClause = (filter as { role?: { $in?: string[] } }).role
      if (!Array.isArray(roleClause?.$in)) return []
      const scopedTenantId = readScopedTenantId(filter)
      if (!scopedTenantId) return linkRows
      return linkRows.filter((row) => row.user.tenantId === scopedTenantId)
    })
    mockEm.findAndCount.mockResolvedValueOnce([
      [{ id: inScopeUserId, email: 'in-scope@example.com', tenantId, organizationId }],
      1,
    ])

    const response = await GET(makeRequest(`/api/auth/users?roleId=${roleId}`))
    const body = await response.json()

    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    const idClause = where.$and.find((clause) => {
      const value = (clause as { id?: { $in?: string[] } }).id
      return Array.isArray(value?.$in)
    }) as { id: { $in: string[] } }
    expect(idClause.id.$in).toEqual([inScopeUserId])
    expect(idClause.id.$in).not.toContain(foreignTenantUserId)
    expect(body.items).toHaveLength(1)
    expect(body.items[0].id).toBe(inScopeUserId)
  })

  test('propagates the superadmin selected tenant and organization scope into the role-link lookup', async () => {
    const selectedTenantId = '123e4567-e89b-12d3-a456-426614174777'
    const matchedUserId = '523e4567-e89b-12d3-a456-426614174041'
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'user-1',
      tenantId: null,
      orgId: null,
      roles: ['superadmin'],
      isSuperAdmin: true,
    })
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: true })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: organizationId,
      filterIds: [organizationId, descendantOrganizationId],
      allowedIds: [organizationId, descendantOrganizationId],
      tenantId: selectedTenantId,
    })
    mockEm.find.mockResolvedValueOnce([{ user: { id: matchedUserId }, role: { id: roleId } }])
    mockEm.findAndCount.mockResolvedValueOnce([
      [{ id: matchedUserId, email: 'selected-scope@example.com', tenantId: selectedTenantId, organizationId }],
      1,
    ])

    const response = await GET(makeRequest(`/api/auth/users?roleId=${roleId}`, {
      cookie: `om_selected_tenant=${encodeURIComponent(selectedTenantId)}`,
    }))
    const body = await response.json()

    expect(readUserScopeClauses(findRoleLinkFilter(roleId))).toEqual(expect.arrayContaining([
      { tenantId: selectedTenantId },
      { organizationId: { $in: [organizationId, descendantOrganizationId] } },
    ]))
    expect(body.items).toHaveLength(1)
  })

  test('narrows the role-link lookup by an explicit user id so the intersection stays bounded', async () => {
    const requestedUserId = '523e4567-e89b-12d3-a456-426614174051'
    mockEm.find
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ user: { id: requestedUserId }, role: { id: roleId } }])
    mockEm.findAndCount.mockResolvedValueOnce([
      [{ id: requestedUserId, email: 'intersected@example.com', tenantId, organizationId }],
      1,
    ])

    const response = await GET(makeRequest(`/api/auth/users?id=${requestedUserId}&roleId=${roleId}`))
    const body = await response.json()

    expect(readUserScopeClauses(findRoleLinkFilter(roleId))).toEqual(expect.arrayContaining([
      { id: { $in: [requestedUserId] } },
    ]))
    expect(body.items).toHaveLength(1)
    expect(body.items[0].id).toBe(requestedUserId)
  })

  test('scopes the role-name search branch role-link lookup by tenant', async () => {
    const matchedUserId = '523e4567-e89b-12d3-a456-426614174061'
    mockEm.find
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: roleId, name: 'admin', tenantId }])
      .mockResolvedValueOnce([{ user: { id: matchedUserId }, role: { id: roleId } }])
    mockEm.findAndCount.mockResolvedValueOnce([[], 0])

    const response = await GET(makeRequest('/api/auth/users?search=admin&page=1&pageSize=50'))

    expect(response.status).toBe(200)
    const roleLinkFilter = findRoleLinkFilter(roleId)
    expect(roleLinkFilter.deletedAt).toBeNull()
    expect(readUserScopeClauses(roleLinkFilter)).toEqual(expect.arrayContaining([
      { deletedAt: null },
      { tenantId },
    ]))
  })

  test('does not let a foreign-tenant role-name match inflate the search candidate set', async () => {
    const inScopeUserId = '523e4567-e89b-12d3-a456-426614174071'
    const foreignTenantUserId = '523e4567-e89b-12d3-a456-426614174072'
    const foreignTenantId = '123e4567-e89b-12d3-a456-426614174998'
    const linkRows = [
      { user: { id: inScopeUserId, tenantId }, role: { id: roleId } },
      { user: { id: foreignTenantUserId, tenantId: foreignTenantId }, role: { id: roleId } },
    ]
    mockEm.find.mockImplementation(async (entity: unknown, filter: Record<string, unknown>) => {
      if (entity === Role) return [{ id: roleId, name: 'admin', tenantId }]
      const roleClause = (filter as { role?: { $in?: string[] } }).role
      if (!Array.isArray(roleClause?.$in)) return []
      const scopedTenantId = readScopedTenantId(filter)
      if (!scopedTenantId) return linkRows
      return linkRows.filter((row) => row.user.tenantId === scopedTenantId)
    })
    mockEm.findAndCount.mockResolvedValueOnce([[], 0])

    const response = await GET(makeRequest('/api/auth/users?search=admin&page=1&pageSize=50'))

    expect(response.status).toBe(200)
    const where = JSON.stringify(mockEm.findAndCount.mock.calls[0][1])
    expect(where).toContain(inScopeUserId)
    expect(where).not.toContain(foreignTenantUserId)
  })

  test('narrows the role-name search lookup with the id set the roleId branch already matched', async () => {
    const firstUserId = '523e4567-e89b-12d3-a456-426614174081'
    const secondUserId = '523e4567-e89b-12d3-a456-426614174082'
    mockEm.find
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { user: { id: firstUserId }, role: { id: roleId } },
        { user: { id: secondUserId }, role: { id: roleId } },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: roleId, name: 'admin', tenantId }])
      .mockResolvedValueOnce([{ user: { id: firstUserId }, role: { id: roleId } }])
    mockEm.findAndCount.mockResolvedValueOnce([[], 0])

    const response = await GET(makeRequest(`/api/auth/users?roleId=${roleId}&search=admin`))

    expect(response.status).toBe(200)
    const roleLinkFilters = findRoleLinkFilters(roleId)
    expect(roleLinkFilters).toHaveLength(2)
    expect(readUserScopeClauses(roleLinkFilters[1])).toEqual(expect.arrayContaining([
      { id: { $in: [firstUserId, secondUserId] } },
    ]))
  })

  test('keeps the id intersection when the role-link lookup returns a user outside the requested id', async () => {
    const requestedUserId = '523e4567-e89b-12d3-a456-426614174091'
    const otherUserId = '523e4567-e89b-12d3-a456-426614174092'
    mockEm.find
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ user: { id: otherUserId }, role: { id: roleId } }])

    const response = await GET(makeRequest(`/api/auth/users?id=${requestedUserId}&roleId=${roleId}`))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toEqual({ items: [], total: 0, totalPages: 1, isSuperAdmin: false })
    expect(mockEm.findAndCount).not.toHaveBeenCalled()
  })

  test('excludes soft-deleted role links from the role enrichment read', async () => {
    const listedUserId = '523e4567-e89b-12d3-a456-426614174095'
    mockEm.findAndCount.mockResolvedValueOnce([
      [{ id: listedUserId, email: 'enriched@example.com', tenantId, organizationId }],
      1,
    ])

    const response = await GET(makeRequest('/api/auth/users?page=1&pageSize=50'))

    expect(response.status).toBe(200)
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      mockEm,
      expect.anything(),
      expect.objectContaining({ deletedAt: null, user: { $in: [listedUserId] } }),
      expect.anything(),
      expect.anything(),
    )
  })

  test('reports isSuperAdmin on the empty role-filter short circuit', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'user-1',
      tenantId,
      orgId: organizationId,
      roles: ['superadmin'],
      isSuperAdmin: true,
    })
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: true })
    mockEm.find.mockResolvedValueOnce([])

    const response = await GET(makeRequest(`/api/auth/users?roleId=${roleId}`))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toEqual({ items: [], total: 0, totalPages: 1, isSuperAdmin: true })
  })

  test('allows superadmin to query by organization without forcing tenant filter', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'user-1',
      tenantId: null,
      orgId: organizationId,
      roles: ['admin'],
    })
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: true })
    mockEm.findAndCount.mockResolvedValueOnce([[], 0])

    const response = await GET(
      makeRequest(`/api/auth/users?organizationId=${secondaryOrganizationId}&page=1&pageSize=10`),
    )
    const body = await response.json()

    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(where.$and).toEqual(expect.arrayContaining([
      { organizationId: secondaryOrganizationId },
    ]))
    expect(where.$and).not.toEqual(expect.arrayContaining([
      { tenantId },
    ]))
    expect(body.isSuperAdmin).toBe(true)
  })

  test('scopeToActiveOrganization=1 narrows non-superadmin results to the caller active organization', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: organizationId,
      filterIds: [organizationId],
      allowedIds: [organizationId],
      tenantId,
    })
    mockEm.findAndCount.mockResolvedValueOnce([[], 0])

    const response = await GET(makeRequest(
      '/api/auth/users?page=1&pageSize=100&scopeToActiveOrganization=1',
    ))
    const body = await response.json()

    expect(response.status).toBe(200)
    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(where.$and).toEqual(expect.arrayContaining([
      { tenantId },
      { organizationId },
    ]))
    expect(body.isSuperAdmin).toBe(false)
  })

  test('non-superadmin selected organization scopes the users list by organization descendants (#6803)', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: secondaryOrganizationId,
      filterIds: [secondaryOrganizationId, descendantOrganizationId],
      allowedIds: null,
      tenantId,
    })
    mockEm.findAndCount.mockResolvedValueOnce([
      [{ id: '423e4567-e89b-12d3-a456-426614174010', email: 'org2@example.com', tenantId, organizationId: secondaryOrganizationId }],
      1,
    ])

    const response = await GET(makeRequest('/api/auth/users?page=1&pageSize=50', {
      cookie: `om_selected_org=${encodeURIComponent(secondaryOrganizationId)}`,
    }))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(mockResolveOrganizationScopeForRequest).toHaveBeenCalledWith(expect.objectContaining({ tenantId }))
    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(where.$and).toEqual(expect.arrayContaining([
      { tenantId },
      { organizationId: { $in: [secondaryOrganizationId, descendantOrganizationId] } },
    ]))
    expect(mockLogCrudAccess).toHaveBeenCalledWith(expect.objectContaining({
      tenantId,
      organizationId: secondaryOrganizationId,
    }))
    expect(body.isSuperAdmin).toBe(false)
  })

  test('non-superadmin role filter carries the selected organization scope into the role-link lookup', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: organizationId,
      filterIds: [organizationId],
      allowedIds: null,
      tenantId,
    })

    await GET(makeRequest(`/api/auth/users?roleId=${roleId}&page=1&pageSize=50`))

    const roleLinkFilter = findRoleLinkFilter(roleId)
    expect(readUserScopeClauses(roleLinkFilter)).toEqual(expect.arrayContaining([
      { tenantId },
      { organizationId: { $in: [organizationId] } },
    ]))
  })

  test('non-superadmin id lookups stay tenant-wide regardless of the selected organization', async () => {
    const lookedUpUserId = '423e4567-e89b-12d3-a456-426614174011'
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: secondaryOrganizationId,
      filterIds: [secondaryOrganizationId],
      allowedIds: null,
      tenantId,
    })

    await GET(makeRequest(`/api/auth/users?ids=${lookedUpUserId}`, {
      cookie: `om_selected_org=${encodeURIComponent(secondaryOrganizationId)}`,
    }))

    expect(mockResolveOrganizationScopeForRequest).toHaveBeenCalledWith(expect.objectContaining({ tenantId }))
    expect(mockLoadAcl).toHaveBeenCalledWith('user-1', {
      tenantId,
      organizationId: secondaryOrganizationId,
    })
    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(where.$and).toEqual(expect.arrayContaining([
      { tenantId },
      { id: { $in: [lookedUpUserId] } },
    ]))
    expect(where.$and).not.toEqual(expect.arrayContaining([
      { organizationId: expect.anything() },
    ]))
  })

  test('non-superadmin with no visible organizations gets an empty users list', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId,
    })

    const response = await GET(makeRequest('/api/auth/users?page=1&pageSize=50'))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toEqual({ items: [], total: 0, totalPages: 1, isSuperAdmin: false })
    expect(mockEm.findAndCount).not.toHaveBeenCalled()
  })

  test('omits the active-organization filter when scopeToActiveOrganization is not requested', async () => {
    mockEm.findAndCount.mockResolvedValueOnce([[], 0])

    await GET(makeRequest('/api/auth/users?page=1&pageSize=100'))

    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(where.$and).toEqual(expect.arrayContaining([
      { tenantId },
    ]))
    expect(where.$and).not.toEqual(expect.arrayContaining([
      { organizationId: expect.anything() },
    ]))
  })

  test('scopeToActiveOrganization=1 filters to organization-less users when the caller has no active organization', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'user-1',
      tenantId,
      orgId: null,
      isSuperAdmin: false,
      roles: ['admin'],
    })
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: false })
    mockEm.findAndCount.mockResolvedValueOnce([[], 0])

    await GET(makeRequest('/api/auth/users?page=1&pageSize=100&scopeToActiveOrganization=1'))

    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(where.$and).toEqual(expect.arrayContaining([
      { organizationId: null },
    ]))
  })

  test('isConfirmed query parameter filters users by active status when supplied (#14968)', async () => {
    mockEm.findAndCount.mockResolvedValueOnce([[], 0])
    await GET(makeRequest('/api/auth/users?page=1&pageSize=100&isConfirmed=true'))
    const activeWhere = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(activeWhere.$and).toEqual(expect.arrayContaining([{ isConfirmed: true }]))

    mockEm.findAndCount.mockResolvedValueOnce([[], 0])
    await GET(makeRequest('/api/auth/users?page=1&pageSize=100&isConfirmed=false'))
    const inactiveWhere = mockEm.findAndCount.mock.calls[1][1] as { $and: Array<Record<string, unknown>> }
    expect(inactiveWhere.$and).toEqual(expect.arrayContaining([{ isConfirmed: false }]))

    mockEm.findAndCount.mockResolvedValueOnce([[], 0])
    await GET(makeRequest('/api/auth/users?page=1&pageSize=100'))
    const unfilteredWhere = mockEm.findAndCount.mock.calls[2][1] as { $and: Array<Record<string, unknown>> }
    expect(unfilteredWhere.$and).not.toEqual(expect.arrayContaining([{ isConfirmed: expect.anything() }]))

    mockEm.findAndCount.mockResolvedValueOnce([[], 0])
    await GET(makeRequest('/api/auth/users?format=csv&exportScope=full&isConfirmed=false'))
    expect(mockLogDataExport).toHaveBeenCalledWith(expect.objectContaining({ format: 'csv', filtered: true, rowCount: 0 }))
  })

  test('allows assigning a role whose wildcard ACL is covered by actor wildcard ACL', async () => {
    const employeeRoleId = '323e4567-e89b-12d3-a456-426614174776'
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['auth.users.create', 'example.*'],
      organizations: null,
    })
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === Organization) return { id: organizationId, tenant: { id: tenantId } }
      if (entity === Role) return { id: employeeRoleId, name: 'employee', tenantId }
      if (entity === RoleAcl) {
        return {
          isSuperAdmin: false,
          featuresJson: ['example.widgets.*'],
          organizationsJson: null,
          tenantId,
        }
      }
      return null
    })

    const response = await POST(new Request('http://localhost/api/auth/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'employee-create@example.com',
        password: 'StrongSecret123!',
        organizationId,
        roles: [employeeRoleId],
      }),
    }))

    expect(response.status).toBe(201)
  })

  test('rejects limited users assigning a role whose ACL grants features outside the actor ACL', async () => {
    const privilegedRoleId = '323e4567-e89b-12d3-a456-426614174777'
    mockLoadAcl.mockResolvedValueOnce({
      isSuperAdmin: false,
      features: ['auth.users.create'],
      organizations: null,
    })
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === Organization) return { id: organizationId, tenant: { id: tenantId } }
      if (entity === Role) return { id: privilegedRoleId, name: 'Tenant Admin', tenantId }
      if (entity === RoleAcl) {
        return {
          isSuperAdmin: false,
          featuresJson: ['auth.*'],
          organizationsJson: null,
          tenantId,
        }
      }
      return null
    })

    const response = await POST(new Request('http://localhost/api/auth/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'limited-create@example.com',
        password: 'StrongSecret123!',
        organizationId,
        roles: [privilegedRoleId],
      }),
    }))
    const body = await response.json()

    expect(response.status).toBe(403)
    expect(body.error).toContain('Cannot grant feature')
  })

  test('rejects limited users reassigning an existing user to a privileged role on update', async () => {
    const userId = '523e4567-e89b-12d3-a456-426614174501'
    const privilegedRoleId = '323e4567-e89b-12d3-a456-426614174778'
    mockLoadAcl.mockResolvedValueOnce({
      isSuperAdmin: false,
      features: ['auth.users.edit'],
      organizations: null,
    })
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === User) return { id: userId, tenantId, organizationId }
      if (entity === Role) return { id: privilegedRoleId, name: 'Tenant Admin', tenantId }
      if (entity === RoleAcl) {
        return {
          isSuperAdmin: false,
          featuresJson: ['api_keys.create'],
          organizationsJson: null,
          tenantId,
        }
      }
      return null
    })

    const response = await PUT(new Request('http://localhost/api/auth/users', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: userId,
        roles: [privilegedRoleId],
      }),
    }))
    const body = await response.json()

    expect(response.status).toBe(403)
    expect(body.error).toContain('Cannot grant feature api_keys.create')
  })

  test('allows moving an existing user to an allowed destination organization when roles are omitted', async () => {
    const userId = '523e4567-e89b-12d3-a456-426614174502'
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['auth.users.edit'],
      organizations: [organizationId, secondaryOrganizationId],
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: organizationId,
      filterIds: [organizationId],
      allowedIds: [organizationId, secondaryOrganizationId],
      tenantId,
    })
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: unknown) => {
      if (entity === User) return { id: userId, tenantId, organizationId }
      if (entity === Organization && (where as { id?: unknown }).id === secondaryOrganizationId) {
        return { id: secondaryOrganizationId, tenant: { id: tenantId } }
      }
      return null
    })

    const response = await PUT(new Request('http://localhost/api/auth/users', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: userId,
        organizationId: secondaryOrganizationId,
      }),
    }))

    expect(response.status).toBe(200)
  })

  test('allows updating a user when the supplied organization is unchanged', async () => {
    const userId = '523e4567-e89b-12d3-a456-426614174505'
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === User) return { id: userId, tenantId, organizationId }
      if (entity === Organization) return { id: organizationId, tenant: { id: tenantId } }
      return null
    })

    const response = await PUT(new Request('http://localhost/api/auth/users', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: userId,
        organizationId,
      }),
    }))

    expect(response.status).toBe(200)
    expect(mockResolveOrganizationScopeForRequest).toHaveBeenCalledTimes(1)
  })

  test('allows moving a user to a descendant organization in the canonical actor scope', async () => {
    const userId = '523e4567-e89b-12d3-a456-426614174506'
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['auth.users.edit'],
      organizations: [organizationId],
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: organizationId,
      filterIds: [organizationId],
      allowedIds: [organizationId, descendantOrganizationId],
      tenantId,
    })
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: unknown) => {
      if (entity === User) return { id: userId, tenantId, organizationId }
      if (entity === Organization && (where as { id?: unknown }).id === descendantOrganizationId) {
        return { id: descendantOrganizationId, tenant: { id: tenantId } }
      }
      return null
    })

    const response = await PUT(new Request('http://localhost/api/auth/users', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: userId,
        organizationId: descendantOrganizationId,
      }),
    }))

    expect(response.status).toBe(200)
  })

  test('rejects moving a user with an omitted retained role the actor cannot grant', async () => {
    const userId = '523e4567-e89b-12d3-a456-426614174507'
    const privilegedRoleId = '323e4567-e89b-12d3-a456-426614174779'
    const retainedRole = { id: privilegedRoleId, tenantId } as Role
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['auth.users.edit'],
      organizations: [organizationId, secondaryOrganizationId],
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: organizationId,
      filterIds: [organizationId],
      allowedIds: [organizationId, secondaryOrganizationId],
      tenantId,
    })
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === UserRole) return [{ role: retainedRole }]
      return []
    })
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: unknown) => {
      if (entity === User) return { id: userId, tenantId, organizationId }
      if (entity === Organization && (where as { id?: unknown }).id === secondaryOrganizationId) {
        return { id: secondaryOrganizationId, tenant: { id: tenantId } }
      }
      if (entity === RoleAcl) {
        return { isSuperAdmin: false, featuresJson: ['api_keys.create'], organizationsJson: null }
      }
      return null
    })

    const response = await PUT(new Request('http://localhost/api/auth/users', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: userId,
        organizationId: secondaryOrganizationId,
      }),
    }))

    expect(response.status).toBe(403)
  })

  test('rejects moving an existing user to a forbidden same-tenant organization when roles are omitted', async () => {
    const userId = '523e4567-e89b-12d3-a456-426614174503'
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['auth.users.edit'],
      organizations: [organizationId],
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: organizationId,
      filterIds: [organizationId],
      allowedIds: [organizationId],
      tenantId,
    })
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: unknown) => {
      if (entity === User) return { id: userId, tenantId, organizationId }
      if (entity === Organization && (where as { id?: unknown }).id === secondaryOrganizationId) {
        return { id: secondaryOrganizationId, tenant: { id: tenantId } }
      }
      return null
    })

    const response = await PUT(new Request('http://localhost/api/auth/users', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: userId,
        organizationId: secondaryOrganizationId,
      }),
    }))
    const body = await response.json()

    expect(response.status).toBe(403)
    expect(body.error).toContain('destination organization')
  })

  test('rejects moving an existing user to a foreign-tenant organization when roles are omitted', async () => {
    const userId = '523e4567-e89b-12d3-a456-426614174504'
    const foreignTenantId = '123e4567-e89b-12d3-a456-426614174099'
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['auth.users.edit'],
      organizations: null,
    })
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: unknown) => {
      if (entity === User) return { id: userId, tenantId, organizationId }
      if (entity === Organization && (where as { id?: unknown }).id === secondaryOrganizationId) {
        return { id: secondaryOrganizationId, tenant: { id: foreignTenantId } }
      }
      return null
    })

    const response = await PUT(new Request('http://localhost/api/auth/users', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: userId,
        organizationId: secondaryOrganizationId,
      }),
    }))

    expect(response.status).toBe(404)
  })

  test('rejects non-super admin actors editing a super admin target user', async () => {
    const superAdminUserId = '523e4567-e89b-12d3-a456-426614174777'
    mockLoadAcl.mockResolvedValueOnce({
      isSuperAdmin: false,
      features: ['auth.users.edit'],
      organizations: null,
    })
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === User) return { id: superAdminUserId, tenantId }
      return null
    })
    mockEm.findOne.mockImplementation(async (entity: unknown) => {
      if (entity === UserAcl) return { isSuperAdmin: true }
      return null
    })

    const response = await PUT(new Request('http://localhost/api/auth/users', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: superAdminUserId,
        name: 'Renamed Super Admin',
      }),
    }))
    const body = await response.json()

    expect(response.status).toBe(403)
    expect(body.error).toContain('super administrator')
  })

  test('rejects a user deletion before target reads when the resolved organization scope is missing', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(null)

    const response = await DELETE(new Request(`http://localhost/api/auth/users?id=${roleId}`, {
      method: 'DELETE',
    }))

    expect(response.status).toBe(403)
    expect(mockLoadAcl).not.toHaveBeenCalled()
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    expect(mockEm.findOne).not.toHaveBeenCalled()
  })

  test('rejects non-super admin actors deleting a super admin target user', async () => {
    const superAdminUserId = '523e4567-e89b-12d3-a456-426614174888'
    mockLoadAcl.mockResolvedValueOnce({
      isSuperAdmin: false,
      features: ['auth.users.delete'],
      organizations: null,
    })
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === User) return { id: superAdminUserId, tenantId }
      return null
    })
    mockEm.findOne.mockImplementation(async (entity: unknown) => {
      if (entity === UserAcl) return { isSuperAdmin: true }
      return null
    })

    const response = await DELETE(new Request(`http://localhost/api/auth/users?id=${superAdminUserId}`, {
      method: 'DELETE',
    }))
    const body = await response.json()

    expect(response.status).toBe(403)
    expect(body.error).toContain('super administrator')
  })

  test('allows super admin actors to edit a super admin target user', async () => {
    const superAdminUserId = '523e4567-e89b-12d3-a456-426614174999'
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: true,
      features: ['*'],
      organizations: null,
    })

    const response = await PUT(new Request('http://localhost/api/auth/users', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: superAdminUserId,
        name: 'Renamed by super admin',
      }),
    }))

    expect(response.status).toBe(200)
  })

  test('GET uses authorized selected organization (not raw home auth.orgId) for loadAcl, decryption, scopeToActiveOrganization, and search_tokens', async () => {
    const matchedUserId = '423e4567-e89b-12d3-a456-426614174088'
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: secondaryOrganizationId,
      filterIds: [secondaryOrganizationId, descendantOrganizationId],
      allowedIds: [secondaryOrganizationId, descendantOrganizationId],
      tenantId,
    })
    mockSearchTokenExecute.mockResolvedValueOnce([{ entity_id: matchedUserId }])
    mockEm.findAndCount.mockResolvedValueOnce([
      [{ id: matchedUserId, email: 'orgb@example.com', name: 'Org B User', tenantId, organizationId: secondaryOrganizationId }],
      1,
    ])

    const response = await GET(makeRequest('/api/auth/users?search=orgb&scopeToActiveOrganization=1', {
      cookie: `om_selected_org=${encodeURIComponent(secondaryOrganizationId)}`,
    }))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.total).toBe(1)
    expect(mockLoadAcl).toHaveBeenCalledWith('user-1', {
      tenantId,
      organizationId: secondaryOrganizationId,
    })
    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(where.$and).toEqual(expect.arrayContaining([
      { tenantId },
      { organizationId: { $in: [secondaryOrganizationId, descendantOrganizationId] } },
      { organizationId: secondaryOrganizationId },
    ]))
    expect(where.$and).not.toEqual(expect.arrayContaining([
      { organizationId },
    ]))
    expect(mockSearchTokenWhere).toHaveBeenCalledWith('organization_id', '=', secondaryOrganizationId)
    expect(mockFindAndCountWithDecryption).toHaveBeenCalledWith(
      mockEm,
      User,
      expect.any(Object),
      expect.any(Object),
      { tenantId, organizationId: secondaryOrganizationId },
    )
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      mockEm,
      UserRole,
      expect.anything(),
      expect.anything(),
      { tenantId, organizationId: secondaryOrganizationId },
    )
  })

  test('GET confines browse reads to authorized organization scope when an unauthorized org cookie is rejected (TC-AUTH-10479)', async () => {
    const allowedOrgUserId = '423e4567-e89b-12d3-a456-426614174087'
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [secondaryOrganizationId],
      allowedIds: [secondaryOrganizationId],
      tenantId,
      selectionRejected: true,
    })
    mockEm.findAndCount.mockResolvedValueOnce([
      [{ id: allowedOrgUserId, email: 'orgb-only@example.com', name: 'Org B Only', tenantId, organizationId: secondaryOrganizationId }],
      1,
    ])

    const response = await GET(makeRequest('/api/auth/users?page=1&pageSize=20', {
      cookie: `om_selected_org=${encodeURIComponent(organizationId)}`,
    }))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.items.map((item: { id: string }) => item.id)).toEqual([allowedOrgUserId])
    expect(mockLoadAcl).toHaveBeenCalledWith('user-1', {
      tenantId,
      organizationId: secondaryOrganizationId,
    })
    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(where.$and).toEqual(expect.arrayContaining([
      { tenantId },
      { organizationId: { $in: [secondaryOrganizationId] } },
    ]))
    expect(where.$and).not.toEqual(expect.arrayContaining([
      { organizationId },
    ]))
    expect(mockFindAndCountWithDecryption).toHaveBeenCalledWith(
      mockEm,
      User,
      expect.any(Object),
      expect.any(Object),
      { tenantId, organizationId: secondaryOrganizationId },
    )
    expect(mockLogCrudAccess).toHaveBeenCalledWith(expect.objectContaining({
      auth: expect.objectContaining({ orgId: null }),
      organizationId: null,
    }))
  })

  test('GET confines browse reads to own tenant/org when a regular principal sends a foreign tenant and org cookie (TC-AUTH-10479)', async () => {
    const foreignTenantId = '123e4567-e89b-12d3-a456-426614174998'
    const foreignOrgId = '223e4567-e89b-12d3-a456-426614174998'
    const ownUserId = '423e4567-e89b-12d3-a456-426614174086'
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: organizationId,
      filterIds: [organizationId],
      allowedIds: null,
      tenantId,
      selectionRejected: true,
    })
    mockEm.findAndCount.mockResolvedValueOnce([
      [{ id: ownUserId, email: 'own@example.com', name: 'Own User', tenantId, organizationId }],
      1,
    ])

    const response = await GET(makeRequest('/api/auth/users?page=1&pageSize=20', {
      cookie: `om_selected_tenant=${encodeURIComponent(foreignTenantId)}; om_selected_org=${encodeURIComponent(foreignOrgId)}`,
    }))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.items.map((item: { id: string }) => item.id)).toEqual([ownUserId])
    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(where.$and).toEqual(expect.arrayContaining([
      { tenantId },
      { organizationId: { $in: [organizationId] } },
    ]))
    expect(where.$and).not.toEqual(expect.arrayContaining([
      { tenantId: foreignTenantId },
    ]))
  })

  test('GET scopeToActiveOrganization=1 fails closed with 422 and clears cookie when organization selection is rejected', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [secondaryOrganizationId],
      allowedIds: [secondaryOrganizationId],
      tenantId,
      selectionRejected: true,
    })

    const response = await GET(makeRequest('/api/auth/users?page=1&pageSize=20&scopeToActiveOrganization=1'))
    const body = await response.json()

    expect(response.status).toBe(422)
    expect(body.code).toBe('organization_selection_invalid')
    expect(response.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(mockLoadAcl).not.toHaveBeenCalled()
    expect(mockEm.findAndCount).not.toHaveBeenCalled()
  })

  test('GET scopeToActiveOrganization=1 does not pick filterIds[0] when multiple organizations are authorized without a selected org', async () => {
    const multiOrgScope = {
      selectedId: null,
      filterIds: [organizationId, secondaryOrganizationId],
      allowedIds: [organizationId, secondaryOrganizationId],
      tenantId,
    }
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(multiOrgScope)
    mockEm.findAndCount.mockResolvedValueOnce([[], 0])

    const listResponse = await GET(makeRequest('/api/auth/users?page=1&pageSize=20&scopeToActiveOrganization=1'))
    expect(listResponse.status).toBe(200)
    expect(mockEm.findAndCount).toHaveBeenCalledTimes(1)
    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(where.$and).toEqual(expect.arrayContaining([{ organizationId: null }]))
    expect(where.$and).not.toEqual(expect.arrayContaining([{ organizationId }]))

    mockEm.findAndCount.mockClear()
    mockSelectFrom.mockClear()
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(multiOrgScope)

    const searchResponse = await GET(makeRequest('/api/auth/users?page=1&pageSize=20&scopeToActiveOrganization=1&search=alice'))
    expect(searchResponse.status).toBe(200)
    expect(mockSelectFrom).not.toHaveBeenCalled()
    expect(mockEm.findAndCount).not.toHaveBeenCalled()
  })

  test('GET fails closed with 403 when organization selection is rejected with an empty allowed scope', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId,
      selectionRejected: true,
    })

    const response = await GET(makeRequest('/api/auth/users?page=1&pageSize=20'))
    expect(response.status).toBe(403)
    expect(mockLoadAcl).not.toHaveBeenCalled()
    expect(mockEm.findAndCount).not.toHaveBeenCalled()
  })

  test('GET fails closed with 403 when organization selection is rejected by feature scope', async () => {
    mockIsSelectionRejectedByFeatureScope.mockReturnValueOnce(true)
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [secondaryOrganizationId],
      tenantId,
      selectionRejected: true,
    })

    const response = await GET(makeRequest('/api/auth/users?page=1&pageSize=20'))
    expect(response.status).toBe(403)
    expect(mockLoadAcl).not.toHaveBeenCalled()
    expect(mockEm.findAndCount).not.toHaveBeenCalled()
  })

  test('GET ?ids= fails closed on explicitly empty organization scope', async () => {
    const lookedUpUserId = '423e4567-e89b-12d3-a456-426614174099'
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId,
    })

    const response = await GET(makeRequest(`/api/auth/users?ids=${lookedUpUserId}`))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toEqual({ items: [], total: 0, totalPages: 1, isSuperAdmin: false })
    expect(mockEm.findAndCount).not.toHaveBeenCalled()
  })

  test('POST evaluates role grant ceiling in authorized selected org rather than raw home auth.orgId', async () => {
    const privilegedRoleId = '323e4567-e89b-12d3-a456-426614174880'
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: secondaryOrganizationId,
      filterIds: [secondaryOrganizationId],
      allowedIds: [organizationId, secondaryOrganizationId],
      tenantId,
    })
    mockLoadAcl.mockImplementation(async (_sub: string, scope: { organizationId?: string | null }) => {
      if (scope.organizationId === organizationId) {
        return {
          isSuperAdmin: false,
          features: ['auth.users.create', 'api_keys.create'],
          organizations: [organizationId, secondaryOrganizationId],
        }
      }
      return {
        isSuperAdmin: false,
        features: ['auth.users.create'],
        organizations: [organizationId, secondaryOrganizationId],
      }
    })
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === Organization) return { id: secondaryOrganizationId, tenant: { id: tenantId } }
      if (entity === Role) return { id: privilegedRoleId, name: 'OrgA Privileged', tenantId }
      if (entity === RoleAcl) {
        return {
          isSuperAdmin: false,
          featuresJson: ['api_keys.create'],
          organizationsJson: [organizationId],
          tenantId,
        }
      }
      return null
    })

    const response = await POST(new Request('http://localhost/api/auth/users', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: `om_selected_org=${encodeURIComponent(secondaryOrganizationId)}`,
      },
      body: JSON.stringify({
        email: 'escalate@example.com',
        password: 'StrongSecret123!',
        organizationId: secondaryOrganizationId,
        roles: [privilegedRoleId],
      }),
    }))

    expect(response.status).toBe(403)
    expect(mockLoadAcl).toHaveBeenCalledWith('user-1', {
      tenantId,
      organizationId: secondaryOrganizationId,
    })
  })

  test('POST under __all__ (selectedId: null, allowedIds: null) evaluates role grant ceiling in destination organizationId instead of null', async () => {
    const privilegedRoleId = '323e4567-e89b-12d3-a456-426614174885'
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId,
    })
    mockLoadAcl.mockImplementation(async (_sub: string, scope: { organizationId?: string | null }) => {
      if (scope.organizationId === null || scope.organizationId === organizationId) {
        return {
          isSuperAdmin: false,
          features: ['auth.users.create', 'api_keys.create'],
          organizations: null,
        }
      }
      return {
        isSuperAdmin: false,
        features: ['auth.users.create'],
        organizations: null,
      }
    })
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === Organization) return { id: secondaryOrganizationId, tenant: { id: tenantId } }
      if (entity === Role) return { id: privilegedRoleId, name: 'OrgA Privileged', tenantId }
      if (entity === RoleAcl) {
        return {
          isSuperAdmin: false,
          featuresJson: ['api_keys.create'],
          organizationsJson: [organizationId],
          tenantId,
        }
      }
      return null
    })

    const response = await POST(new Request('http://localhost/api/auth/users', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'om_selected_org=__all__',
      },
      body: JSON.stringify({
        email: 'all-orgs-escalate@example.com',
        password: 'StrongSecret123!',
        organizationId: secondaryOrganizationId,
        roles: [privilegedRoleId],
      }),
    }))

    expect(response.status).toBe(403)
    expect(mockLoadAcl).toHaveBeenCalledWith('user-1', {
      tenantId,
      organizationId: secondaryOrganizationId,
    })
  })

  test('PUT evaluates target, role-grant, and destination checks in authorized selected org rather than raw home auth.orgId', async () => {
    const userId = '523e4567-e89b-12d3-a456-426614174881'
    const privilegedRoleId = '323e4567-e89b-12d3-a456-426614174881'
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: secondaryOrganizationId,
      filterIds: [secondaryOrganizationId, descendantOrganizationId],
      allowedIds: [organizationId, secondaryOrganizationId, descendantOrganizationId],
      tenantId,
    })
    mockLoadAcl.mockImplementation(async (_sub: string, scope: { organizationId?: string | null }) => {
      if (scope.organizationId === organizationId) {
        return {
          isSuperAdmin: false,
          features: ['auth.users.edit', 'api_keys.create'],
          organizations: [organizationId, secondaryOrganizationId, descendantOrganizationId],
        }
      }
      return {
        isSuperAdmin: false,
        features: ['auth.users.edit'],
        organizations: [organizationId, secondaryOrganizationId, descendantOrganizationId],
      }
    })
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: unknown) => {
      if (entity === User) return { id: userId, tenantId, organizationId: secondaryOrganizationId }
      if (entity === Organization && (where as { id?: unknown }).id === descendantOrganizationId) {
        return { id: descendantOrganizationId, tenant: { id: tenantId } }
      }
      if (entity === Role) return { id: privilegedRoleId, name: 'OrgA Privileged', tenantId }
      if (entity === RoleAcl) {
        return {
          isSuperAdmin: false,
          featuresJson: ['api_keys.create'],
          organizationsJson: [organizationId],
          tenantId,
        }
      }
      return null
    })

    const response = await PUT(new Request('http://localhost/api/auth/users', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        cookie: `om_selected_org=${encodeURIComponent(secondaryOrganizationId)}`,
      },
      body: JSON.stringify({
        id: userId,
        organizationId: descendantOrganizationId,
        roles: [privilegedRoleId],
      }),
    }))

    expect(response.status).toBe(403)
    expect(mockLoadAcl).toHaveBeenCalledWith('user-1', {
      tenantId,
      organizationId: secondaryOrganizationId,
    })
  })

  test('PUT in-place role edit with selectedId: null evaluates grant ceiling in target user organization rather than filterIds[0]', async () => {
    const userId = '523e4567-e89b-12d3-a456-426614174886'
    const privilegedRoleId = '323e4567-e89b-12d3-a456-426614174886'
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [organizationId, secondaryOrganizationId],
      allowedIds: [organizationId, secondaryOrganizationId],
      tenantId,
    })
    mockLoadAcl.mockImplementation(async (_sub: string, scope: { organizationId?: string | null }) => {
      if (scope.organizationId === organizationId) {
        return {
          isSuperAdmin: false,
          features: ['auth.users.edit', 'api_keys.create'],
          organizations: [organizationId, secondaryOrganizationId],
        }
      }
      return {
        isSuperAdmin: false,
        features: ['auth.users.edit'],
        organizations: [organizationId, secondaryOrganizationId],
      }
    })
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === User) return { id: userId, tenantId, organizationId: secondaryOrganizationId }
      if (entity === Role) return { id: privilegedRoleId, name: 'OrgA Privileged', tenantId }
      if (entity === RoleAcl) {
        return {
          isSuperAdmin: false,
          featuresJson: ['api_keys.create'],
          organizationsJson: [organizationId],
          tenantId,
        }
      }
      return null
    })

    const response = await PUT(new Request('http://localhost/api/auth/users', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: userId,
        roles: [privilegedRoleId],
      }),
    }))

    expect(response.status).toBe(403)
    expect(mockLoadAcl).toHaveBeenCalledWith('user-1', {
      tenantId,
      organizationId: secondaryOrganizationId,
    })
  })

  test('GET scopeToActiveOrganization=1 preserves superadmin active home org when no org cookie is set and respects __all__ and foreign tenant switches', async () => {
    // 1. Superadmin default session (no om_selected_org cookie): scopes to active auth.orgId
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'sa-1',
      tenantId,
      orgId: organizationId,
      isSuperAdmin: true,
      roles: ['superadmin'],
    })
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: true })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId,
    })
    mockEm.findAndCount.mockResolvedValueOnce([[], 0])

    const defaultRes = await GET(makeRequest('/api/auth/users?page=1&pageSize=100&scopeToActiveOrganization=1'))
    expect(defaultRes.status).toBe(200)
    const defaultWhere = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(defaultWhere.$and).toEqual(expect.arrayContaining([{ organizationId }]))

    // 2. Superadmin with om_selected_org=__all__ (auth.orgId is null): scopes to organizationId: null
    mockEm.findAndCount.mockClear()
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'sa-1',
      tenantId,
      orgId: null,
      isSuperAdmin: true,
      roles: ['superadmin'],
    })
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: true })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId,
    })
    mockEm.findAndCount.mockResolvedValueOnce([[], 0])

    const allOrgsRes = await GET(makeRequest('/api/auth/users?page=1&pageSize=100&scopeToActiveOrganization=1', {
      cookie: 'om_selected_org=__all__',
    }))
    expect(allOrgsRes.status).toBe(200)
    const allOrgsWhere = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(allOrgsWhere.$and).toEqual(expect.arrayContaining([{ organizationId: null }]))

    // 3. Superadmin switched to foreign tenant without org cookie: does NOT leak home orgId
    const foreignTenantId = '123e4567-e89b-12d3-a456-426614174999'
    mockEm.findAndCount.mockClear()
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'sa-1',
      tenantId: foreignTenantId,
      actorTenantId: tenantId,
      orgId: organizationId,
      isSuperAdmin: true,
      roles: ['superadmin'],
    })
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: true })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: foreignTenantId,
    })
    mockEm.findAndCount.mockResolvedValueOnce([[], 0])

    const foreignRes = await GET(makeRequest('/api/auth/users?page=1&pageSize=100&scopeToActiveOrganization=1', {
      cookie: `om_selected_tenant=${encodeURIComponent(foreignTenantId)}`,
    }))
    expect(foreignRes.status).toBe(200)
    const foreignWhere = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(foreignWhere.$and).toEqual(expect.arrayContaining([
      { tenantId: foreignTenantId },
      { organizationId: null },
    ]))
    expect(foreignWhere.$and).not.toEqual(expect.arrayContaining([{ organizationId }]))
  })

  test('GET logCrudAccess does not fall back to raw home auth.orgId on ?ids= lookup', async () => {
    const lookedUpUserId = '423e4567-e89b-12d3-a456-426614174089'
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: secondaryOrganizationId,
      filterIds: [secondaryOrganizationId],
      allowedIds: [secondaryOrganizationId],
      tenantId,
    })
    mockEm.findAndCount.mockResolvedValueOnce([[], 0])

    await GET(makeRequest(`/api/auth/users?ids=${lookedUpUserId}`))

    expect(mockLogCrudAccess).toHaveBeenCalledWith(expect.objectContaining({
      auth: expect.objectContaining({ orgId: null }),
      organizationId: null,
    }))
  })

  test('POST, PUT, and DELETE fail closed on empty (403) and rejected (422) organization scopes', async () => {
    const userId = '523e4567-e89b-12d3-a456-426614174882'

    // Empty scope -> 403
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId,
    })

    const postEmpty = await POST(new Request('http://localhost/api/auth/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'a@example.com', password: 'StrongSecret123!', organizationId }),
    }))
    const putEmpty = await PUT(new Request('http://localhost/api/auth/users', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: userId, name: 'Updated' }),
    }))
    const delEmpty = await DELETE(new Request(`http://localhost/api/auth/users?id=${userId}`, { method: 'DELETE' }))

    expect(postEmpty.status).toBe(403)
    expect(putEmpty.status).toBe(403)
    expect(delEmpty.status).toBe(403)

    // Rejected selection -> 422
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: [secondaryOrganizationId],
      allowedIds: [secondaryOrganizationId],
      tenantId,
      selectionRejected: true,
    })

    const postRejected = await POST(new Request('http://localhost/api/auth/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'a@example.com', password: 'StrongSecret123!', organizationId: secondaryOrganizationId }),
    }))
    const putRejected = await PUT(new Request('http://localhost/api/auth/users', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: userId, name: 'Updated' }),
    }))
    const delRejected = await DELETE(new Request(`http://localhost/api/auth/users?id=${userId}`, { method: 'DELETE' }))

    expect(postRejected.status).toBe(422)
    expect((await postRejected.json()).code).toBe('organization_selection_invalid')
    expect(putRejected.status).toBe(422)
    expect((await putRejected.json()).code).toBe('organization_selection_invalid')
    expect(delRejected.status).toBe(422)
    expect((await delRejected.json()).code).toBe('organization_selection_invalid')

    // Feature-scope rejected selection -> 403
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(true)
    const postFeatureRejected = await POST(new Request('http://localhost/api/auth/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'a@example.com', password: 'StrongSecret123!', organizationId: secondaryOrganizationId }),
    }))
    const putFeatureRejected = await PUT(new Request('http://localhost/api/auth/users', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: userId, name: 'Updated' }),
    }))
    const delFeatureRejected = await DELETE(new Request(`http://localhost/api/auth/users?id=${userId}`, { method: 'DELETE' }))

    expect(postFeatureRejected.status).toBe(403)
    expect(putFeatureRejected.status).toBe(403)
    expect(delFeatureRejected.status).toBe(403)
  })

  test('GET CSV export stamps logDataExport with authorized organization and never falls back to raw home auth.orgId', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [secondaryOrganizationId],
      allowedIds: [secondaryOrganizationId],
      tenantId,
    })
    mockEm.findAndCount.mockResolvedValueOnce([[], 0])

    const allOrgsExport = await GET(makeRequest(`/api/auth/users?format=csv&exportScope=full&ids=${roleId}`))
    expect(allOrgsExport.status).toBe(200)
    expect(mockResolveOrganizationScopeForRequest).toHaveBeenCalledTimes(1)
    expect(mockLogDataExport).toHaveBeenCalledWith(expect.objectContaining({
      auth: expect.objectContaining({ orgId: null }),
      organizationId: null,
      format: 'csv',
    }))
    expect(mockLogCrudAccess).toHaveBeenCalledWith(expect.objectContaining({
      auth: expect.objectContaining({ orgId: null }),
      organizationId: null,
    }))
    expect(mockEm.findAndCount.mock.calls[0][1].$and).toEqual(expect.arrayContaining([
      { tenantId },
      { organizationId: { $in: [secondaryOrganizationId] } },
      { id: { $in: [roleId] } },
    ]))
  })

  test('GET combines isConfirmed filter with authorized activeOrganizationId rather than raw home auth.orgId', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: secondaryOrganizationId,
      filterIds: [secondaryOrganizationId],
      allowedIds: [organizationId, secondaryOrganizationId],
      tenantId,
    })
    mockEm.findAndCount.mockResolvedValueOnce([[], 0])

    const response = await GET(makeRequest('/api/auth/users?page=1&pageSize=100&scopeToActiveOrganization=1&isConfirmed=true'))
    expect(response.status).toBe(200)
    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(where.$and).toEqual(expect.arrayContaining([
      { organizationId: secondaryOrganizationId },
      { isConfirmed: true },
    ]))
    expect(where.$and).not.toEqual(expect.arrayContaining([{ organizationId }]))
  })
})
