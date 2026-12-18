import { asValue, createContainer } from 'awilix'
import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import '../route'

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({ makeCrudRoute: jest.fn(() => ({})) }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  buildCustomFieldFiltersFromQuery: jest.fn(async () => ({})),
}))

const list = jest.mocked(makeCrudRoute).mock.calls[0][0].list!
const organizationId = 'c3333333-3333-4333-8333-333333333333'
const ctx: CrudCtx = {
  container: createContainer().register({ queryEngine: asValue({ query: jest.fn() }), em: asValue({}) }),
  auth: { sub: 'viewer', tenantId: 'tenant', orgId: 'org' },
  selectedOrganizationId: null,
  organizationScope: null,
  organizationIds: ['org', organizationId],
}

describe('company list organization filter', () => {
  it('accepts only an organization UUID', () => {
    expect(list.schema.parse({ exactOrganizationId: organizationId.toUpperCase() })).toMatchObject({ exactOrganizationId: organizationId.toUpperCase() })
    expect(list.schema.safeParse({ exactOrganizationId: 'invalid' }).success).toBe(false)
  })

  it('narrows the list to one organization inside the caller scope', async () => {
    const filters = await list.buildFilters!(list.schema.parse({ exactOrganizationId: organizationId }), ctx)
    expect(filters).toEqual({ kind: { $eq: 'company' }, organization_id: { $eq: organizationId } })
  })

  it('adds no organization filter when none is given', async () => {
    const filters = await list.buildFilters!(list.schema.parse({}), ctx)
    expect(filters).toEqual({ kind: { $eq: 'company' } })
  })
})
