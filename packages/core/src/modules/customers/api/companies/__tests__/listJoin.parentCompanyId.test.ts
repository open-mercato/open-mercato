import { asValue, createContainer } from 'awilix'
import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { serializeTree } from '@open-mercato/shared/lib/query/advanced-filter'
import { zodToJsonSchema } from '@open-mercato/shared/lib/openapi'
import { makeRuleTree } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import { openApi } from '../route'

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({ makeCrudRoute: jest.fn(() => ({})) }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn(), findWithDecryption: jest.fn() }))
jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  buildCustomFieldFiltersFromQuery: jest.fn(async () => ({})),
}))

const options = jest.mocked(makeCrudRoute).mock.calls[0][0]
const list = options.list!
const parentId = 'a1111111-1111-4111-8111-111111111111'
const childId = 'b2222222-2222-4222-8222-222222222222'
const hierarchyJoin = {
  alias: 'company_hierarchy',
  table: 'customer_companies',
  from: { field: 'id' },
  to: { field: 'entity_id' },
  type: 'left',
}
const childFilters = {
  kind: { $eq: 'company' },
  'company_hierarchy.parent_company_id': { $eq: parentId },
}
const queryEngine = { query: jest.fn() }
const ctx: CrudCtx = {
  container: createContainer().register({ queryEngine: asValue(queryEngine), em: asValue({}) }),
  auth: { sub: 'viewer', tenantId: 'tenant', orgId: 'org' },
  selectedOrganizationId: 'org',
  organizationScope: null,
  organizationIds: ['org'],
}

describe('company list hierarchy', () => {
  it('validates the optional parent UUID', () => {
    expect(list.schema.safeParse({}).success).toBe(true)
    expect(list.schema.parse({ parentCompanyId: parentId.toUpperCase() })).toMatchObject({ parentCompanyId: parentId })
    expect(list.schema.safeParse({ parentCompanyId: 'invalid' }).success).toBe(false)
  })

  it.each([{ page: 2, pageSize: 2 }, { format: 'csv' }])('filters by the joined parent for %j', async (query) => {
    const filters = await list.buildFilters!(list.schema.parse({ ...query, parentCompanyId: parentId }), ctx)
    expect(list.joins).toContainEqual(hierarchyJoin)
    expect(filters).toEqual(childFilters)
  })

  it('combines the parent and advanced filters for the paginated list', async () => {
    const advancedQuery = serializeTree(makeRuleTree({ field: 'status', operator: 'equals', value: 'active' }))
    const filters = await list.buildFilters!(list.schema.parse({ parentCompanyId: parentId, ...advancedQuery }), ctx)
    expect(list.joins).toContainEqual(hierarchyJoin)
    expect(filters).toEqual({ $and: [childFilters, { status: { $eq: 'active' } }] })
    expect(queryEngine.query).not.toHaveBeenCalled()
  })

  it.each([['accessible organizations', ['org', 'other']], ['all organizations', null]] as const)(
    'matches the child and profile to the parent organization across %s', async (_label, ids) => {
      const organizationIds = ids ? [...ids] : null
      jest.mocked(findOneWithDecryption).mockResolvedValueOnce({ id: parentId, organizationId: 'other' })
      const filters = await list.buildFilters!(list.schema.parse({ parentCompanyId: parentId }), { ...ctx, organizationIds })
      expect(findOneWithDecryption).toHaveBeenLastCalledWith(
        expect.anything(), expect.anything(), {
          id: parentId, kind: 'company', deletedAt: null, tenantId: 'tenant',
          ...(organizationIds ? { organizationId: { $in: organizationIds } } : {}),
        }, expect.anything(), { tenantId: 'tenant' },
      )
      expect(filters).toEqual({
        ...childFilters,
        organization_id: { $eq: 'other' },
        'company_hierarchy.organization_id': { $eq: 'other' },
      })
    },
  )

  it('keeps a missing parent or a different exact organization from broadening the result', async () => {
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(null).mockResolvedValueOnce({ id: parentId, organizationId: 'other' })
    for (const exactOrganizationId of [undefined, childId]) {
      const query = list.schema.parse({ parentCompanyId: parentId, exactOrganizationId })
      const filters = await list.buildFilters!(query, { ...ctx, organizationIds: null })
      expect(filters).toMatchObject({ id: { $eq: '00000000-0000-0000-0000-000000000000' } })
    }
  })

  it('decorates rows with the parent entity ID, null for roots', async () => {
    const missingId = 'e5555555-5555-4555-8555-555555555555'
    jest.mocked(findWithDecryption).mockResolvedValueOnce([
      { id: childId, organizationId: 'org', companyProfile: { organizationId: 'org', parentCompanyId: parentId }, companyRelationshipTypes: { getItems: () => [] } },
      { id: parentId, organizationId: 'org', companyProfile: { organizationId: 'org', parentCompanyId: null }, companyRelationshipTypes: { getItems: () => [] } },
    ]).mockResolvedValue([])
    const payload = { items: [{ id: childId }, { id: parentId }, { id: missingId }] }
    await options.hooks!.afterList!(payload, { ...ctx, query: {} })
    expect(payload.items).toEqual([
      expect.objectContaining({ id: childId, parent_company_id: parentId }),
      expect.objectContaining({ id: parentId, parent_company_id: null }),
      { id: missingId, created_by_user_id: null, parent_company_id: null, relationship_type: [] },
    ])
  })

  it('documents the parent on list items and write requests, and child companies as a delete blocker', () => {
    const schema = openApi.methods.GET!.responses![0].schema!
    const response = { items: [{ id: childId, parent_company_id: parentId }, { id: parentId, parent_company_id: null }], total: 2, totalPages: 1 }
    expect(schema.parse(response)).toEqual(response)
    expect(schema.safeParse({ ...response, items: [{ id: childId, parent_company_id: 'invalid' }] }).success).toBe(false)
    const nullableUuid = { anyOf: expect.arrayContaining([{ type: 'null' }, { type: 'string', format: 'uuid' }]) }
    for (const method of [openApi.methods.POST, openApi.methods.PUT]) {
      expect(zodToJsonSchema(method?.requestBody?.schema)).toMatchObject({ properties: { parentCompanyId: nullableUuid } })
    }
    expect(openApi.methods.DELETE?.errors?.find(({ status }) => status === 422)?.description).toContain('child companies')
  })
})
