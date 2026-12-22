import { asValue, createContainer } from 'awilix'
import { lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { zodToJsonSchema } from '@open-mercato/shared/lib/openapi'
import { serializeTree } from '@open-mercato/shared/lib/query/advanced-filter'
import { makeRuleTree } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import { GET as getCompanies, openApi as companies } from '../companies/route'
import { openApi as companyDetail } from '../companies/[id]/route'
import { GET as getPeople, openApi as people } from '../people/route'
import { openApi as personDetail } from '../people/[id]/route'

const tenantId = 'c7700000-0000-4000-8000-000000000001'
const organizationId = 'c7700000-0000-4000-8000-000000000002'
const id = 'c7700000-0000-4000-8000-000000000003'
const mockQuery = jest.fn()
const mockContainer = createContainer().register({
  em: asValue({}),
  queryEngine: asValue({ query: mockQuery }),
  rbacService: asValue({ userHasAllFeatures: async () => false }),
})

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: 'viewer', tenantId, orgId: organizationId }),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: async () => mockContainer }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({
    tenantId, selectedId: organizationId, allowedIds: [organizationId], filterIds: [organizationId],
  }),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('../utils', () => ({ ...jest.requireActual('../utils'), resolveListSearchEntityIds: async () => null }))

describe.each([
  { resource: 'people', kind: 'person', get: getPeople, list: people, detail: personDetail },
  { resource: 'companies', kind: 'company', get: getCompanies, list: companies, detail: companyDetail },
])('$resource relationship health', ({ resource, kind, get, list, detail }) => {
  function request(params: Record<string, string>) {
    return get(new Request(`http://localhost/api/customers/${resource}?${new URLSearchParams(params)}`))
  }

  beforeEach(() => {
    jest.replaceProperty(process, 'env', { ...process.env, TENANT_DATA_ENCRYPTION: 'no' })
    mockQuery.mockReset().mockResolvedValue({ items: [], total: 0 })
    jest.mocked(findWithDecryption).mockReset().mockResolvedValue([])
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('combines a trimmed health lookup with the search alternatives and projects only the public fields', async () => {
    const row = {
      id, tenant_id: tenantId, organization_id: organizationId,
      relationship_health: kind === 'person' ? 'encrypted' : 'Healthy',
      relationship_health_hash: 'hidden', relationshipHealthHash: 'hidden',
      'cf:relationship_health': 'monitor',
    }
    mockQuery.mockResolvedValueOnce({ items: [row], total: 1 })
    if (kind === 'person') {
      jest.mocked(findWithDecryption).mockResolvedValueOnce([{ id, relationshipHealth: 'Healthy', relationshipHealthHash: 'hidden' }])
    }
    const response = await request({ relationshipHealth: '  healthy  ', search: 'Ada' })
    expect(response.status).toBe(200)
    const { fields, filters } = mockQuery.mock.calls[0][1]
    expect(fields).toContain('relationship_health')
    expect(fields).not.toContain('relationship_health_hash')
    expect(filters).toEqual({
      kind: { $eq: kind },
      $and: [{ relationship_health_hash: { $in: lookupHashCandidates('healthy') } }],
      $or: expect.arrayContaining([{ display_name: { $ilike: '%Ada%' } }]),
    })
    const body = await response.json()
    expect(body.items).toMatchObject([{ relationship_health: 'Healthy', cf_relationship_health: 'monitor' }])
    expect(body.items[0]).not.toHaveProperty('relationship_health_hash')
    expect(body.items[0]).not.toHaveProperty('relationshipHealthHash')
  })

  it('ignores a blank query and rejects a token over 150 characters', async () => {
    expect((await request({ relationshipHealth: '   ' })).status).toBe(200)
    expect(mockQuery.mock.calls[0][1].filters).toEqual({ kind: { $eq: kind } })
    expect((await request({ relationshipHealth: 'x'.repeat(151) })).status).toBe(400)
    expect(mockQuery).toHaveBeenCalledTimes(1)
  })

  it('rewrites an authorized value rule for exports and refuses direct filters on the hash', async () => {
    const params = serializeTree(makeRuleTree({ field: 'relationship_health', operator: 'is_not', value: 'monitor' }))
    const response = await request({ ...params, format: 'json' })
    expect(response.status).toBe(200)
    expect(mockQuery.mock.calls[0][1].filters).toEqual({
      $and: [{ kind: { $eq: kind } }, { relationship_health_hash: { $nin: lookupHashCandidates('monitor') } }],
    })
    const direct = serializeTree(makeRuleTree({ field: 'relationship_health_hash', operator: 'is', value: 'hidden' }))
    expect((await request(direct)).status).toBe(400)
    expect(mockQuery).toHaveBeenCalledTimes(1)
  })

  it('returns translated 400 errors before querying for unsupported operators or unavailable lookups', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    delete process.env.LOOKUP_HASH_PEPPER
    delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    delete process.env.TENANT_DATA_ENCRYPTION_KEY
    const invalid = await request(serializeTree(makeRuleTree({ field: 'relationship_health', operator: 'contains', value: 'health' })))
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toMatchObject({ error: 'customers.errors.relationship_health_filter_operator' })
    const unavailable = await request({ relationshipHealth: 'healthy' })
    expect(unavailable.status).toBe(400)
    expect(await unavailable.json()).toMatchObject({ error: 'customers.errors.relationship_health_filter_unavailable' })
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it.each(['page', 'full'])('exports native and custom health separately without lookup metadata for scope %s', async (exportScope) => {
    mockQuery.mockResolvedValueOnce({
      items: [{
        id, relationship_health: 'at_risk', cf_relationship_health: 'healthy',
        relationship_health_hash: 'hidden', relationshipHealthHash: 'hidden',
      }],
      total: 1,
    })
    const response = await request({ format: 'json', exportScope })
    expect(response.status).toBe(200)
    const rows = await response.json()
    expect(rows).toMatchObject([{ 'Relationship Health': 'at_risk', 'Relationship Health (cf_relationship_health)': 'healthy' }])
    expect(Object.values(rows[0])).not.toContain('hidden')
  })

  it('documents the query, list, detail and write fields', () => {
    expect(zodToJsonSchema(list.methods.GET?.query)).toMatchObject({
      properties: { relationshipHealth: { type: 'string', minLength: 1, maxLength: 150 } },
    })
    expect(list.methods.GET?.description).toContain('is, is_not, is_any_of, is_none_of, is_empty and is_not_empty')
    const optionalValue = { anyOf: [{ type: 'null' }, { type: 'string' }] }
    expect(zodToJsonSchema(list.methods.GET?.responses?.[0].schema)).toMatchObject({
      properties: { items: { items: { properties: { relationship_health: optionalValue } } } },
    })
    expect(zodToJsonSchema(detail.methods.GET?.responses?.[0].schema)).toMatchObject({
      properties: { [kind]: { properties: { relationshipHealth: optionalValue } } },
    })
    for (const method of [list.methods.POST, list.methods.PUT]) {
      expect(zodToJsonSchema(method?.requestBody?.schema)).toMatchObject({
        properties: { relationshipHealth: { anyOf: [{ type: 'null' }, { type: 'string', maxLength: 150 }] } },
      })
    }
  })
})
