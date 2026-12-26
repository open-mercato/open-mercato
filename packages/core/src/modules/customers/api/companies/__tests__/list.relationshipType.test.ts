import { asValue, createContainer } from 'awilix'
import { badRequest } from '@open-mercato/shared/lib/crud/errors'
import { lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { zodToJsonSchema } from '@open-mercato/shared/lib/openapi'
import { serializeTree } from '@open-mercato/shared/lib/query/advanced-filter'
import { makeRuleTree } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import { CustomerEntity } from '../../../data/entities'
import { rewriteCompanyRelationshipTypeFilterRules } from '../../../lib/companyRelationshipTypes'
import { GET, openApi } from '../route'

const tenantId = 'c7700000-0000-4000-8000-000000000001'
const parentOrgId = 'c7700000-0000-4000-8000-000000000002'
const childOrgId = 'c7700000-0000-4000-8000-000000000003'
const companyId = 'c7700000-0000-4000-8000-000000000004'
const organizations = [parentOrgId, childOrgId]
const mockEm = {}
const mockQuery = jest.fn()
const mockContainer = createContainer().register({
  em: asValue(mockEm),
  queryEngine: asValue({ query: mockQuery }),
  rbacService: asValue({
    userHasAllFeatures: async () => false,
    loadOrganizationAcls: async () => new Map(),
    loadAcl: async () => ({ isSuperAdmin: false, features: [], organizations: null }),
  }),
})
let mockOrganizationIds: string[] | null

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: 'viewer', tenantId, orgId: parentOrgId }),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: async () => mockContainer }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({
    tenantId, selectedId: mockOrganizationIds ? parentOrgId : null, allowedIds: mockOrganizationIds, filterIds: mockOrganizationIds,
  }),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/custom-fields'),
  buildCustomFieldFiltersFromQuery: async () => ({}),
}))
jest.mock('../../../lib/companyRelationshipTypes', () => ({
  ...jest.requireActual('../../../lib/companyRelationshipTypes'),
  rewriteCompanyRelationshipTypeFilterRules: jest.fn(),
}))

const filter = { field: 'relationship_type', operator: 'has_any_of', value: ['partner'] } as const
const filterParams = serializeTree(makeRuleTree(filter))
const row = { id: companyId, organization_id: childOrgId, tenant_id: tenantId }
const find = jest.mocked(findWithDecryption)
const rewrite = jest.mocked(rewriteCompanyRelationshipTypeFilterRules)

function assignments(...tokens: string[]) {
  return { getItems: () => tokens.map((relationshipType) => ({ organizationId: childOrgId, relationshipType })) }
}

function getCompanies(params: Record<string, string>) {
  return GET(new Request(`http://localhost/api/customers/companies?${new URLSearchParams(params)}`))
}

describe('company relationship types on lists and exports', () => {
  beforeEach(() => {
    mockOrganizationIds = organizations
    mockQuery.mockReset()
    find.mockReset().mockResolvedValue([])
    rewrite.mockReset().mockResolvedValue(makeRuleTree({ field: 'id', operator: 'is_any_of', value: [companyId] }))
  })

  it.each(['list', 'csv', 'json', 'xml', 'markdown'])('rewrites the scoped filter before querying and hydrating the %s response', async (format) => {
    mockQuery.mockResolvedValueOnce({ items: [row], total: 1 })
    find.mockResolvedValueOnce([{ id: companyId, organizationId: childOrgId, companyRelationshipTypes: assignments('supplier', 'partner') }])
    const response = await getCompanies(format === 'list' ? filterParams : { ...filterParams, format })
    expect(response.status).toBe(200)
    expect(rewrite).toHaveBeenCalledWith(
      { root: expect.objectContaining({ children: [expect.objectContaining(filter)] }) },
      { em: mockEm, tenantId, organizationIds: organizations },
    )
    expect(mockQuery.mock.calls.map(([, options]) => options.filters)).toEqual([
      { $and: [{ kind: { $eq: 'company' } }, { id: { $in: [companyId] } }] },
    ])
    if (format === 'csv') {
      const csv = await response.text()
      expect(csv).toContain('Relationship Type')
      expect(csv).toContain('"partner, supplier"')
    } else if (format === 'json') {
      expect(await response.json()).toMatchObject([{ Id: companyId, 'Relationship Type': ['partner', 'supplier'] }])
    } else if (format === 'xml') {
      expect(await response.text()).toContain('<relationship_type>partner, supplier</relationship_type>')
    } else if (format === 'markdown') {
      expect(await response.text()).toContain('| partner, supplier |')
    } else {
      const body = await response.json()
      expect(body.items).toMatchObject([
        { id: companyId, parent_company_id: null, relationship_type: ['partner', 'supplier'] },
      ])
    }
  })

  it('combines relationship type and health rewrites inside the same group', async () => {
    const environment = jest.replaceProperty(process, 'env', { ...process.env, TENANT_DATA_ENCRYPTION: 'no' })
    try {
      const tree = makeRuleTree(filter)
      tree.root.combinator = 'or'
      tree.root.children.push(...makeRuleTree({ field: 'relationship_health', operator: 'is', value: 'healthy' }).root.children)
      rewrite.mockImplementationOnce(async (input) => {
        const result = makeRuleTree({ field: 'id', operator: 'is_any_of', value: [companyId] })
        result.root.combinator = input.root.combinator
        result.root.children.push(input.root.children[1])
        return result
      })
      mockQuery.mockResolvedValueOnce({ items: [], total: 0 })
      const response = await getCompanies(serializeTree(tree))
      expect(response.status).toBe(200)
      expect(mockQuery.mock.calls[0][1].filters).toEqual({
        $and: [
          { kind: { $eq: 'company' } },
          { $or: [{ id: { $in: [companyId] } }, { relationship_health_hash: { $in: lookupHashCandidates('healthy') } }] },
        ],
      })
    } finally {
      environment.restore()
    }
  })

  it.each(['list', 'csv'])('returns the rewrite error and skips the query for %s', async (format) => {
    const error = badRequest('customers.companies.relationshipTypes.errors.filterTooBroad')
    rewrite.mockRejectedValueOnce(error)
    const response = await getCompanies(format === 'list' ? filterParams : { ...filterParams, format })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual(error.body)
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it.each([['accessible organizations', organizations], ['unrestricted tenant', null]] as const)(
    'hydrates profiles and types in batches of 1000 for %s', async (_label, organizationIds) => {
      mockOrganizationIds = organizationIds
      const ids = Array.from({ length: 1001 }, (_, index) => String(index + 1))
      const items = ids.map((id) => ({ ...row, id }))
      mockQuery.mockResolvedValueOnce({ items: items.slice(0, 1000), total: items.length })
        .mockResolvedValueOnce({ items: items.slice(1000), total: items.length })
      const lastId = ids[1000]
      find.mockResolvedValueOnce([{ id: ids[0], organizationId: childOrgId, companyProfile: { organizationId: childOrgId, legalName: 'First company' }, companyRelationshipTypes: assignments() }])
        .mockResolvedValueOnce([{ id: lastId, organizationId: childOrgId, companyRelationshipTypes: assignments('reseller') }])

      const response = await getCompanies({ format: 'json', exportScope: 'full' })
      expect(response.status).toBe(200)
      const exported = await response.json()
      expect(exported).toHaveLength(1001)
      expect(exported[0]).toMatchObject({ 'Legal Name': 'First company', 'Relationship Type': [] })
      expect(exported[1]).toMatchObject({ 'Relationship Type': [] })
      expect(exported[1000]).toMatchObject({ Id: lastId, 'Relationship Type': ['reseller'] })
      const scope = { tenantId, ...(organizationIds ? { organizationId: { $in: organizationIds } } : {}) }
      const batches = [ids.slice(0, 1000), [lastId]]
      expect(find.mock.calls).toEqual(batches.map((batch) => [
        mockEm, CustomerEntity, { ...scope, id: { $in: batch }, kind: 'company', deletedAt: null }, {
          fields: [
            'id', 'tenantId', 'organizationId', 'companyProfile.*',
            'companyRelationshipTypes.organizationId', 'companyRelationshipTypes.relationshipType',
          ],
          populate: ['companyProfile', 'companyRelationshipTypes'],
          populateWhere: { companyProfile: scope, companyRelationshipTypes: scope },
          strategy: 'joined',
          disableIdentityMap: true,
        }, { tenantId },
      ]))
    },
  )

  it('documents the optional token array on list items and both write requests', () => {
    const arraySchema = { type: 'array', items: { type: 'string' } }
    expect(zodToJsonSchema(openApi.methods.GET?.responses?.[0].schema)).toMatchObject({
      properties: { items: { items: { properties: { relationship_type: arraySchema } } } },
    })
    for (const method of [openApi.methods.POST, openApi.methods.PUT]) {
      expect(zodToJsonSchema(method?.requestBody?.schema)).toMatchObject({ properties: { relationshipType: arraySchema } })
    }
  })
})
