import { toJSONSchema } from 'zod'
import { buildOpenApiDocument, type OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { GET as getPeople, openApi as peopleList } from '../route'
import { GET as getCompanies, openApi as companiesList } from '../../companies/route'
import { GET as getDeals, openApi as dealsList } from '../../deals/route'
import { openApi as personDetail } from '../[id]/route'
import { openApi as companyDetail } from '../../companies/[id]/route'
import { openApi as dealDetail } from '../../deals/[id]/route'
import { lastContactedAtSchema } from '../../openapi'
import { loadLastContactedAt } from '../../../lib/interactionRecency'

const tenantId = '11111111-1111-4111-8111-111111111111'
const deniedOrg = '22222222-2222-4222-8222-222222222222'
const allowedOrg = '33333333-3333-4333-8333-333333333333'
const deniedId = '44444444-4444-4444-8444-444444444444'
const allowedId = '55555555-5555-4555-8555-555555555555'
const first = '2026-04-10T09:00:00.000Z'
const second = '2026-04-12T10:00:00.000Z'

const mockQuery = jest.fn(async () => ({
  items: [
    { id: deniedId, organization_id: deniedOrg, tenant_id: tenantId },
    { id: allowedId, organization_id: allowedOrg, tenant_id: tenantId },
  ],
  total: 2,
}))
const mockStore = new Map<string, unknown>()
const mockCache = {
  get: jest.fn(async (key: string) => mockStore.get(key) ?? null),
  set: jest.fn(async (key: string, value: unknown) => { mockStore.set(key, structuredClone(value)) }),
}
const mockUserHasAllFeatures = jest.fn(async (_userId: string, [feature]: string[], scope: { organizationId: string }) =>
  feature === 'customers.interactions.view' && scope.organizationId === allowedOrg,
)

jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: async (_tenantId: string, run: () => Promise<unknown>) => run(),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: 'viewer', tenantId: '66666666-6666-4666-8666-666666666666', orgId: null, isSuperAdmin: true }),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({
    tenantId, selectedId: null, filterIds: [deniedOrg, allowedOrg], allowedIds: [deniedOrg, allowedOrg],
  }),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (token: string) => {
      const services: Record<string, unknown> = {
        em: { getMetadata: () => ({ getByClassName: () => undefined }) },
        rbacService: {
          userHasAllFeatures: mockUserHasAllFeatures,
          loadOrganizationAcls: async () => new Map([
            [allowedOrg, { features: ['customers.interactions.view'], isSuperAdmin: false }],
            [deniedOrg, { features: [], isSuperAdmin: false }],
          ]),
        },
        queryEngine: { query: mockQuery },
        cache: mockCache,
      }
      return services[token]
    },
  }),
}))
jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/custom-fields'),
  loadCustomFieldDefinitionIndex: async () => new Map(),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/find'),
  findWithDecryption: async () => [],
}))
jest.mock('../../../lib/interactionRecency', () => ({
  ...jest.requireActual('../../../lib/interactionRecency'),
  loadLastContactedAt: jest.fn(),
}))

const loadRecency = jest.mocked(loadLastContactedAt)
const previousCacheFlag = process.env.ENABLE_CRUD_API_CACHE
beforeAll(() => { process.env.ENABLE_CRUD_API_CACHE = 'true' })
afterAll(() => {
  if (previousCacheFlag === undefined) delete process.env.ENABLE_CRUD_API_CACHE
  else process.env.ENABLE_CRUD_API_CACHE = previousCacheFlag
})
beforeEach(() => {
  jest.clearAllMocks()
  mockStore.clear()
  loadRecency.mockReset().mockResolvedValue(new Map([[allowedId, first]]))
})

describe.each([
  { name: 'people', get: getPeople, target: 'entity' },
  { name: 'deals', get: getDeals, target: 'deal' },
  { name: 'companies', get: getCompanies, target: 'entity' },
])('customers/$name recency', ({ name, get, target }) => {
  const url = `https://example.test/api/customers/${name}`

  it('uses the scoped tenant and recomputes recency after each list read', async () => {
    loadRecency.mockResolvedValueOnce(new Map([[allowedId, first]])).mockResolvedValueOnce(new Map([[allowedId, second]]))
    for (const [status, value] of [['miss', first], ['hit', second]]) {
      const response = await get(new Request(url))
      expect(response.status).toBe(200)
      if (name !== 'companies') expect(response.headers.get('x-om-cache')).toBe(status)
      const body = await response.json()
      expect(body.items[0]).not.toHaveProperty('last_contacted_at')
      expect(body.items[1]).toMatchObject({ id: allowedId, last_contacted_at: value })
      expect(JSON.stringify([...mockStore.values()])).not.toContain('last_contacted_at')
    }
    expect(loadRecency).toHaveBeenCalledTimes(2)
    expect(loadRecency).toHaveBeenCalledWith(expect.objectContaining({ tenantId, target }))
    expect(mockQuery).toHaveBeenCalledTimes(name === 'companies' ? 2 : 1)
    if (name === 'companies') {
      expect(mockQuery).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ inlineListCount: true }))
    }
    expect(mockCache.set).toHaveBeenCalledTimes(name === 'companies' ? 0 : 1)
  })

  it.each(['format=csv&format=json', 'format=json&format=json'])(
    'serves %s as the JSON list with the date, as the list route does',
    async (query) => {
      const response = await get(new Request(`${url}?${query}`))
      expect(response.status).toBe(200)
      expect(response.headers.get('content-disposition')).toBeNull()
      expect(response.headers.get('cache-control')).toBe('private, no-store')
      const body = await response.json()
      expect(body.items[0]).not.toHaveProperty('last_contacted_at')
      expect(body.items[1]).toMatchObject({ id: allowedId, last_contacted_at: first })
      expect(loadRecency).toHaveBeenCalledTimes(1)
    },
  )

  it('returns a private error without rows when the export aggregate fails', async () => {
    loadRecency.mockRejectedValueOnce(new Error('[internal] export aggregate failed'))
    const response = await get(new Request(`${url}?format=json`))
    expect(response.status).toBe(500)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(await response.json()).toEqual({ error: 'Could not load the last contact date.' })
    expect(loadRecency).toHaveBeenCalledTimes(1)
    expect(mockCache.set).not.toHaveBeenCalled()
  })

  it.each(['csv', 'json'])('computes %s exports once without reading or populating the list cache', async (format) => {
    const response = await get(new Request(`${url}?format=${format}`))
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(mockCache.get).not.toHaveBeenCalled()
    expect(mockCache.set).not.toHaveBeenCalled()
    expect(loadRecency).toHaveBeenCalledTimes(1)
    expect(loadRecency).toHaveBeenCalledWith(expect.objectContaining({ tenantId, target }))
    if (format === 'json') {
      const rows = await response.json()
      expect(rows[0]).not.toHaveProperty('Last Contacted At')
      expect(rows[1]).toMatchObject({ Id: allowedId, 'Last Contacted At': first })
    } else {
      const [header, denied, allowed] = (await response.text()).split('\n')
      expect(header).toContain('Last Contacted At')
      expect(denied).not.toContain(first)
      expect(allowed).toContain(first)
    }
  })
})

describe('customer recency response schemas', () => {
  it('describes a read-only date-time and accepts only timestamps, null or omission', () => {
    expect(toJSONSchema(lastContactedAtSchema)).toMatchObject({
      readOnly: true, format: 'date-time', description: expect.stringContaining('customers.interactions.view'),
    })
    for (const value of [first, null, undefined]) expect(lastContactedAtSchema.parse(value)).toBe(value)
    expect(lastContactedAtSchema.safeParse('2026-04-10').success).toBe(false)
  })

  function generatedResponses(path: string, docs: OpenApiRouteDoc) {
    const doc = buildOpenApiDocument([{
      id: 'customers',
      apis: [{ path, metadata: { GET: { requireAuth: true } }, handlers: { GET: async () => new Response(null) }, docs }],
    }])
    return doc.paths[path]?.get?.responses
  }

  function generatedResponseSchema(path: string, docs: OpenApiRouteDoc) {
    return generatedResponses(path, docs)?.['200']?.content?.['application/json']?.schema
  }

  it.each([
    { key: 'person', path: '/customers/people', list: peopleList, detail: personDetail },
    { key: 'company', path: '/customers/companies', list: companiesList, detail: companyDetail },
    { key: 'deal', path: '/customers/deals', list: dealsList, detail: dealDetail },
  ])('documents the recency failure and unsupported list parameters in the generated $key GET responses', ({ path, list, detail }) => {
    const errorBody = {
      content: { 'application/json': { schema: { properties: { error: { type: 'string' } }, required: ['error'] } } },
    }
    const listResponses = generatedResponses(path, list)
    const detailResponses = generatedResponses(`${path}/{id}`, detail)
    expect(listResponses?.['400']).toMatchObject({ description: expect.stringContaining('last_contacted_at') })
    expect(listResponses?.['500']).toMatchObject({ description: expect.stringContaining('last contacted'), ...errorBody })
    expect(detailResponses?.['500']).toMatchObject({ description: expect.stringContaining('last contacted'), ...errorBody })
    expect(listResponses?.['200']).toBeDefined()
    expect(detailResponses?.['404']).toBeDefined()
  })

  it.each([
    { key: 'person', path: '/customers/people', list: peopleList, detail: personDetail },
    { key: 'company', path: '/customers/companies', list: companiesList, detail: companyDetail },
    { key: 'deal', path: '/customers/deals', list: dealsList, detail: dealDetail },
  ])('publishes the read-only, nullable, optional date-time in both generated $key GET responses', ({ key, path, list, detail }) => {
    const field = {
      anyOf: [{ type: 'null' }, { type: 'string', format: 'date-time' }],
      readOnly: true,
      description: expect.stringContaining("absent when the caller lacks `customers.interactions.view` in the record's organization"),
    }
    const listSchema = generatedResponseSchema(path, list)
    const detailSchema = generatedResponseSchema(`${path}/{id}`, detail)
    expect(listSchema).toMatchObject({ properties: { items: { items: { properties: { last_contacted_at: field } } } } })
    expect(listSchema.properties.items.items.required ?? []).not.toContain('last_contacted_at')
    expect(detailSchema).toMatchObject({ properties: { [key]: { properties: { lastContactedAt: field } } } })
    expect(detailSchema.properties[key].required ?? []).not.toContain('lastContactedAt')
  })
})
