import { asValue, createContainer } from 'awilix'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerCompanyRelationshipType } from '../../../data/entities'
import { GET, openApi } from '../[id]/route'

const companyId = 'c7700000-0000-4000-8000-000000000001'
const tenantId = 'c7700000-0000-4000-8000-000000000002'
const selectedId = 'c7700000-0000-4000-8000-000000000003'
const organizationId = 'c7700000-0000-4000-8000-000000000004'
const mockCache = new Map<string, unknown>()
const mockEm = {}
const mockContainer = createContainer().register({
  em: asValue(mockEm),
  rbacService: asValue({ getGrantedFeatures: async () => ['customers.companies.view'], userHasAllFeatures: async () => false }),
})

jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: async () => mockContainer }))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: 'api_key:test', isApiKey: true, tenantId, orgId: selectedId }),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({
    tenantId, selectedId, allowedIds: [selectedId, organizationId], filterIds: [selectedId, organizationId],
  }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(), findWithDecryption: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/cache'),
  isCrudCacheEnabled: () => true,
  resolveCrudCache: () => mockCache,
}))
jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({ loadCustomFieldValues: async () => ({}) }))
jest.mock('../../../lib/customFieldRouting', () => ({
  resolveCompanyCustomFieldRouting: async () => new Map(),
  mergeCompanyCustomFieldValues: () => ({}),
}))
jest.mock('../../../lib/interactionFeatureFlags', () => ({
  resolveCustomerInteractionFeatureFlags: async () => ({ unified: false }),
}))

describe('company detail relationshipType', () => {
  it.each([
    { stored: ['supplier', 'partner'], expected: ['partner', 'supplier'] },
    { stored: [], expected: [] },
  ])('returns $expected from the company scope on fresh and cached reads', async ({ stored, expected }) => {
    mockCache.clear()
    const company = { id: companyId, tenantId, organizationId, createdAt: new Date(), updatedAt: new Date() }
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(company).mockResolvedValueOnce(null).mockResolvedValueOnce(company)
    const find = jest.mocked(findWithDecryption)
    find.mockClear().mockImplementation(async (_em, entity) => entity === CustomerCompanyRelationshipType
      ? stored.map((relationshipType) => ({ id: relationshipType, relationshipType, createdAt: company.createdAt }))
      : [])

    for (let request = 0; request < 2; request++) {
      const response = await GET(new Request(`http://localhost/api/customers/companies/${companyId}`), { params: { id: companyId } })
      expect(response.status).toBe(200)
      const detail = await response.json()
      expect(detail.company.relationshipType).toEqual(expected)
      expect(openApi.methods.GET?.responses?.[0].schema?.parse(detail)).toMatchObject({ company: { relationshipType: expected } })
    }
    expect(find.mock.calls.filter(([, entity]) => entity === CustomerCompanyRelationshipType)).toEqual([[
      mockEm, CustomerCompanyRelationshipType, { company: companyId, tenantId, organizationId }, undefined, { tenantId, organizationId },
    ]])
  })
})
