jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: async (_tenantId: string | null, fn: () => Promise<unknown>) => fn(),
}), { virtual: true })

import { z } from 'zod'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { registerApiInterceptors } from '@open-mercato/shared/lib/crud/interceptor-registry'
import { createRecordAccessFixture, type RecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'
import { bindRouteFeatureContext } from '@open-mercato/shared/lib/access/routeContext'
import type { RowAccessDecision, RowAccessTerm } from '@open-mercato/shared/lib/access/types'
import type { QueryOptions } from '@open-mercato/shared/lib/query/types'
import { createCaptureDb, type CaptureDb } from '@open-mercato/shared/lib/testing/captureKysely'

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OTHER_ORG = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const TENANT = '123e4567-e89b-12d3-a456-426614174000'
const ENTITY = 'example:todo'

type TodoRow = { id: string; title: string; ownerId: string; organizationId: string; tenantId: string }

const rows: TodoRow[] = [
  { id: 'todo-1', title: 'Mine', ownerId: 'user-a', organizationId: ORG, tenantId: TENANT },
  { id: 'todo-2', title: 'Theirs', ownerId: 'user-b', organizationId: ORG, tenantId: TENANT },
]

const ownerTerms: RowAccessDecision = {
  kind: 'terms',
  terms: [{ op: 'eq', column: 'owner_id', value: 'user-a' }],
  fingerprint: 'owner:user-a',
}

const membershipTerms: RowAccessDecision = {
  kind: 'terms',
  terms: [{ op: 'exists', table: 'todo_members', joinColumn: 'todo_id', where: [{ op: 'eq', column: 'user_id', value: 'user-a' }] }],
  fingerprint: 'member:user-a',
}

let fixture: RecordAccessFixture | null = null
let capture: CaptureDb
const queryCalls: QueryOptions[] = []
const findCalls: Array<Record<string, unknown>> = []

function matchesOwnerFilter(where: Record<string, unknown>, row: TodoRow): boolean {
  const conjuncts = Array.isArray(where.$and) ? where.$and as Array<Record<string, unknown>> : []
  return conjuncts.every((part) => !('ownerId' in part) || part.ownerId === row.ownerId)
}

const queryEngine = {
  query: jest.fn(async (_entity: string, opts: QueryOptions) => {
    queryCalls.push(opts)
    const pageSize = opts.page?.pageSize ?? 50
    const page = opts.page?.page ?? 1
    const visible = rows
      .filter((row) => !opts.accessSubject || row.ownerId === 'user-a')
      .map((row) => ({ id: row.id, title: row.title, organization_id: row.organizationId, tenant_id: row.tenantId }))
    return { items: visible.slice((page - 1) * pageSize, page * pageSize), total: visible.length, page, pageSize }
  }),
}

const todoProperties = {
  id: { name: 'id', fieldNames: ['id'] },
  title: { name: 'title', fieldNames: ['title'] },
  ownerId: { name: 'ownerId', fieldNames: ['owner_id'] },
  organizationId: { name: 'organizationId', fieldNames: ['organization_id'] },
  tenantId: { name: 'tenantId', fieldNames: ['tenant_id'] },
  deletedAt: { name: 'deletedAt', fieldNames: ['deleted_at'] },
}

const em = {
  getRepository: () => ({
    find: jest.fn(async (where: Record<string, unknown>) => {
      findCalls.push(where)
      return rows.filter((row) => matchesOwnerFilter(where, row)).map((row) => ({ ...row }))
    }),
  }),
  getMetadata: () => ({
    find: (name: string) => (name === 'Todo' ? { tableName: 'todos', properties: todoProperties } : undefined),
  }),
  getKysely: () => capture.db,
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => ({
      em,
      queryEngine,
      accessScopeQueryHook: fixture?.queryHook,
      accessLogService: { log: async () => {} },
      tenantEncryptionService: { getEncryptedFieldNames: async () => [], requireWriteDek: async () => null },
      cache: cacheDouble,
    } as Record<string, unknown>)[name],
  }),
}))

const cacheStore = new Map<string, unknown>()
const cacheDouble = {
  get: async (key: string) => (cacheStore.has(key) ? cacheStore.get(key) : null),
  set: async (key: string, value: unknown) => { cacheStore.set(key, value) },
  delete: async (key: string) => { cacheStore.delete(key) },
  deleteByTags: async () => 0,
}

jest.mock('@open-mercato/shared/lib/auth/server', () => {
  const buildAuth = () => ({
    sub: 'user-a',
    orgId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    tenantId: '123e4567-e89b-12d3-a456-426614174000',
    roles: ['admin'],
  })
  return {
    getAuthFromCookies: async () => buildAuth(),
    getAuthFromRequest: async () => buildAuth(),
  }
})

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    filterIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    allowedIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    tenantId: '123e4567-e89b-12d3-a456-426614174000',
  })),
}))

jest.mock('@open-mercato/core/modules/entities/lib/helpers', () => ({
  setRecordCustomFields: jest.fn(async () => {}),
}))

class Todo {}

const querySchema = z.object({
  page: z.coerce.number().default(1),
  pageSize: z.coerce.number().default(50),
  sortField: z.string().default('id'),
  sortDir: z.enum(['asc', 'desc']).default('asc'),
})

const engineRoute = makeCrudRoute({
  metadata: { GET: { requireAuth: true, requireFeatures: ['example.todos.view'] } },
  orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
  indexer: { entityType: ENTITY },
  list: {
    schema: querySchema,
    entityId: ENTITY,
    fields: ['id', 'title', 'organization_id', 'tenant_id'],
    sortFieldMap: { id: 'id' },
    transformItem: (item: Record<string, unknown>) => ({ id: item.id, title: item.title }),
  },
})

const fallbackRoute = makeCrudRoute({
  metadata: { GET: { requireAuth: true, requireFeatures: ['example.todos.view'] } },
  orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
  indexer: { entityType: ENTITY },
  list: {
    schema: querySchema,
    entityId: ENTITY,
  },
})

async function listIds(response: Response): Promise<string[]> {
  const body = await response.json() as { items: Array<{ id: string }> }
  return body.items.map((item) => item.id)
}

describe('CRUD factory row access', () => {
  const previousCacheFlag = process.env.ENABLE_CRUD_API_CACHE

  beforeAll(() => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
  })

  afterAll(() => {
    if (previousCacheFlag === undefined) delete process.env.ENABLE_CRUD_API_CACHE
    else process.env.ENABLE_CRUD_API_CACHE = previousCacheFlag
  })

  beforeEach(() => {
    fixture = null
    queryCalls.length = 0
    findCalls.length = 0
    cacheStore.clear()
    capture = createCaptureDb({
      columns: {},
      rows: (query) => (query.sql.includes('"todo_members"') ? [{ id: 'todo-2' }] : undefined),
    })
    registerApiInterceptors([])
    queryEngine.query.mockClear()
  })

  test('without a hook the engine receives no access subject', async () => {
    const response = await engineRoute.GET(new Request('http://x/api/example/todos'))
    expect(response.status).toBe(200)
    expect(queryCalls[0]).not.toHaveProperty('accessSubject')
  })

  test('engine branch passes the subject built from auth, method features and the effective organization', async () => {
    fixture = createRecordAccessFixture({ decisions: { [ENTITY]: ownerTerms } })
    const request = new Request('http://x/api/example/todos')
    bindRouteFeatureContext(request, { requireFeatures: ['example.todos.view'], effectiveOrganizationId: OTHER_ORG })
    const response = await engineRoute.GET(request)
    expect(response.status).toBe(200)
    expect(queryCalls[0].accessSubject).toEqual({
      kind: 'principal',
      userId: 'user-a',
      tenantId: TENANT,
      apiKeyId: null,
      requiredFeatures: ['example.todos.view'],
      effectiveOrganizationId: OTHER_ORG,
    })
  })

  test('a null pre-bound effective organization falls back to the selected organization', async () => {
    fixture = createRecordAccessFixture({ decisions: { [ENTITY]: ownerTerms } })
    const request = new Request('http://x/api/example/todos')
    bindRouteFeatureContext(request, { requireFeatures: ['example.todos.view'], effectiveOrganizationId: null })
    const response = await engineRoute.GET(request)
    expect(response.status).toBe(200)
    expect(queryCalls[0].accessSubject).toMatchObject({ effectiveOrganizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })
  })

  test('full export passes the subject on every page and returns the same ids as the list', async () => {
    fixture = createRecordAccessFixture({ decisions: { [ENTITY]: ownerTerms } })
    const listResponse = await engineRoute.GET(new Request('http://x/api/example/todos'))
    const listed = await listIds(listResponse)
    queryCalls.length = 0
    const exportResponse = await engineRoute.GET(new Request('http://x/api/example/todos?format=json&exportScope=full&pageSize=1'))
    expect(exportResponse.status).toBe(200)
    const exported = JSON.parse(await exportResponse.text()) as Array<Record<string, unknown>>
    expect(exported.map((row) => row.Id).sort()).toEqual([...listed].sort())
    expect(queryCalls.length).toBeGreaterThan(0)
    queryCalls.forEach((call) => expect(call.accessSubject).toEqual(expect.objectContaining({ userId: 'user-a' })))
  })

  test('ORM fallback narrows the where with the compiled term', async () => {
    fixture = createRecordAccessFixture({ decisions: { [ENTITY]: ownerTerms } })
    const response = await fallbackRoute.GET(new Request('http://x/api/example/todos'))
    expect(response.status).toBe(200)
    expect(await listIds(response)).toEqual(['todo-1'])
    expect(findCalls[0].$and).toEqual([{}, { ownerId: 'user-a' }])
    expect(findCalls[0].tenantId).toBe(TENANT)
  })

  test('ORM fallback with an exists term filters through the shared SQL compiler', async () => {
    fixture = createRecordAccessFixture({ decisions: { [ENTITY]: membershipTerms } })
    const response = await fallbackRoute.GET(new Request('http://x/api/example/todos'))
    expect(response.status).toBe(200)
    expect(await listIds(response)).toEqual(['todo-2'])
    const statement = capture.statements().find((sql) => sql.includes('"todo_members"'))
    expect(statement).toContain('from "todos" as "__ra_root"')
    expect(statement).toContain('exists (select 1 from "todo_members"')
  })

  test('ORM fallback deny returns an empty list without querying', async () => {
    fixture = createRecordAccessFixture({ decisions: { [ENTITY]: { kind: 'deny', reason: 'test' } } })
    const response = await fallbackRoute.GET(new Request('http://x/api/example/todos'))
    expect(await listIds(response)).toEqual([])
    expect(findCalls).toHaveLength(0)
  })

  test('cache key carries the fingerprint only when access is restricted', async () => {
    await engineRoute.GET(new Request('http://x/api/example/todos'))
    const plainKey = Array.from(cacheStore.keys())[0]
    expect(plainKey).toBeDefined()
    expect(plainKey).not.toContain('|access:')

    cacheStore.clear()
    fixture = createRecordAccessFixture({ decisions: { [ENTITY]: { kind: 'unrestricted' } } })
    await engineRoute.GET(new Request('http://x/api/example/todos'))
    expect(Array.from(cacheStore.keys())[0]).toBe(plainKey)

    cacheStore.clear()
    fixture = createRecordAccessFixture({ decisions: { [ENTITY]: ownerTerms } })
    await engineRoute.GET(new Request('http://x/api/example/todos'))
    const restrictedKey = Array.from(cacheStore.keys())[0]
    expect(restrictedKey).toContain('|access:')
    expect(restrictedKey.startsWith(plainKey)).toBe(true)

    cacheStore.clear()
    fixture = createRecordAccessFixture({ decisions: { [ENTITY]: { ...ownerTerms, fingerprint: 'owner:other' } } })
    await engineRoute.GET(new Request('http://x/api/example/todos'))
    expect(Array.from(cacheStore.keys())[0]).not.toBe(restrictedKey)
  })
})

describe('CRUD factory interceptor-contributed row access terms', () => {
  const previousCacheFlag = process.env.ENABLE_CRUD_API_CACHE
  const mineTerm: RowAccessTerm = { op: 'eq', column: 'owner_id', value: 'user-a' }
  const titleTerm: RowAccessTerm = { op: 'eq', column: 'title', value: 'Mine' }

  function contributeTerms(terms: RowAccessTerm[]) {
    registerApiInterceptors([{
      moduleId: 'example',
      interceptors: [{
        id: 'example.mine-filter',
        targetRoute: 'example/todos',
        methods: ['GET'],
        before: async () => ({ ok: true, accessTerms: terms }),
      }],
    }])
  }

  beforeAll(() => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
  })

  afterAll(() => {
    if (previousCacheFlag === undefined) delete process.env.ENABLE_CRUD_API_CACHE
    else process.env.ENABLE_CRUD_API_CACHE = previousCacheFlag
    registerApiInterceptors([])
  })

  beforeEach(() => {
    fixture = null
    queryCalls.length = 0
    findCalls.length = 0
    cacheStore.clear()
    capture = createCaptureDb({ columns: {} })
    registerApiInterceptors([])
    queryEngine.query.mockClear()
  })

  test('engine branch receives contributed terms without a registered hook', async () => {
    contributeTerms([mineTerm])
    const response = await engineRoute.GET(new Request('http://x/api/example/todos'))
    expect(response.status).toBe(200)
    expect(queryCalls[0].accessTerms).toEqual([mineTerm])
    expect(queryCalls[0]).not.toHaveProperty('accessSubject')
  })

  test('engine branch receives both the subject and the contributed terms under a hook', async () => {
    fixture = createRecordAccessFixture({ decisions: { [ENTITY]: ownerTerms } })
    contributeTerms([titleTerm])
    await engineRoute.GET(new Request('http://x/api/example/todos'))
    expect(queryCalls[0].accessSubject).toMatchObject({ userId: 'user-a' })
    expect(queryCalls[0].accessTerms).toEqual([titleTerm])
  })

  test('ORM fallback compiles contributed terms without a hook', async () => {
    contributeTerms([mineTerm])
    const response = await fallbackRoute.GET(new Request('http://x/api/example/todos'))
    expect(await listIds(response)).toEqual(['todo-1'])
    expect(findCalls[0].$and).toEqual([{}, { ownerId: 'user-a' }])
  })

  test('ORM fallback ANDs contributed terms with the hook decision', async () => {
    fixture = createRecordAccessFixture({ decisions: { [ENTITY]: ownerTerms } })
    contributeTerms([titleTerm])
    await fallbackRoute.GET(new Request('http://x/api/example/todos'))
    expect(findCalls[0].$and).toEqual([{}, { $and: [{ ownerId: 'user-a' }, { title: 'Mine' }] }])
  })

  test('contributed terms never widen a deny decision', async () => {
    fixture = createRecordAccessFixture({ decisions: { [ENTITY]: { kind: 'deny', reason: 'test' } } })
    contributeTerms([mineTerm])
    const response = await fallbackRoute.GET(new Request('http://x/api/example/todos'))
    expect(await listIds(response)).toEqual([])
    expect(findCalls).toHaveLength(0)
  })

  test('an empty contributed array changes nothing', async () => {
    await engineRoute.GET(new Request('http://x/api/example/todos'))
    const plainKey = Array.from(cacheStore.keys())[0]
    cacheStore.clear()
    queryCalls.length = 0
    contributeTerms([])
    await engineRoute.GET(new Request('http://x/api/example/todos'))
    expect(queryCalls[0]).not.toHaveProperty('accessTerms')
    expect(Array.from(cacheStore.keys())[0]).toBe(plainKey)
    findCalls.length = 0
    cacheStore.clear()
    await fallbackRoute.GET(new Request('http://x/api/example/todos'))
    expect(findCalls[0]).not.toHaveProperty('$and')
  })

  test('the list cache key varies with the contributed terms', async () => {
    await engineRoute.GET(new Request('http://x/api/example/todos'))
    const plainKey = Array.from(cacheStore.keys())[0]
    cacheStore.clear()
    contributeTerms([mineTerm])
    await engineRoute.GET(new Request('http://x/api/example/todos'))
    const mineKey = Array.from(cacheStore.keys())[0]
    expect(mineKey).toContain('|access:')
    expect(mineKey).not.toBe(plainKey)
    cacheStore.clear()
    contributeTerms([titleTerm])
    await engineRoute.GET(new Request('http://x/api/example/todos'))
    expect(Array.from(cacheStore.keys())[0]).not.toBe(mineKey)
  })

  test('full export applies the contributed terms on every page', async () => {
    contributeTerms([mineTerm])
    const response = await engineRoute.GET(new Request('http://x/api/example/todos?format=json&exportScope=full&pageSize=1'))
    expect(response.status).toBe(200)
    expect(queryCalls.length).toBeGreaterThan(0)
    queryCalls.forEach((call) => expect(call.accessTerms).toEqual([mineTerm]))
  })
})
