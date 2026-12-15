import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerDictionaryEntry } from '../../../data/entities'
import {
  COMPANY_RELATIONSHIP_TYPE_DEFAULTS,
  COMPANY_RELATIONSHIP_TYPE_KIND,
  COMPANY_RELATIONSHIP_TYPE_ROUTE_KIND,
} from '../../../lib/companyRelationshipTypeConstants'
import { isReservedTagCategoryKind } from '../../../lib/reservedTagCategoryKinds'
import { CUSTOMER_DICTIONARY_DEFAULTS } from '../../../lib/dictionaryDefaults'
import { BUILTIN_DICTIONARY_ROUTE_KINDS, mapDictionaryKind } from '../context'
import { GET } from '../[kind]/route'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const parentId = '33333333-3333-4333-8333-333333333333'
const rootId = '44444444-4444-4444-8444-444444444444'
const siblingId = '55555555-5555-4555-8555-555555555555'
const actorId = '66666666-6666-4666-8666-666666666666'
const resolveAncestorIds = jest.fn<Promise<string[] | null>, [{ tenantId: string; organizationId: string }]>()
const userHasAllFeatures = jest.fn(async (_userId: string, features: string[]) => features.includes('customers.companies.view'))

jest.mock('../context', () => ({
  ...jest.requireActual('../context'),
  resolveDictionaryRouteContext: jest.fn(async () => ({
    em: {}, auth: { sub: actorId }, tenantId, organizationId,
    readableOrganizationIds: [organizationId, siblingId, rootId, parentId],
    translate: (key: string) => key,
    container: {
      resolve: (name: string) => name === 'organizationHierarchyService' ? { resolveAncestorIds } : { userHasAllFeatures },
    },
  })),
}))
jest.mock('../../../commands/settings', () => ({ loadCustomerSettings: jest.fn(async () => null) }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))

const findEntries = jest.mocked(findWithDecryption)

function entry(orgId: string, value: string, label: string) {
  return Object.assign(new CustomerDictionaryEntry(), {
    id: `${orgId}:${value}`, organizationId: orgId, tenantId, value, normalizedValue: value.toLowerCase(), label,
  })
}

function getOptions() {
  return GET(
    new Request(`https://example.test/api/customers/dictionaries/${COMPANY_RELATIONSHIP_TYPE_ROUTE_KIND}?organizationId=${organizationId}&labels=base`),
    { params: { kind: COMPANY_RELATIONSHIP_TYPE_ROUTE_KIND } },
  )
}

describe('company relationship type options', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    resolveAncestorIds.mockResolvedValue([rootId, parentId])
  })

  it('registers the built-in route and six defaults independently of a custom relationship-types dictionary', () => {
    expect(BUILTIN_DICTIONARY_ROUTE_KINDS).toContain(COMPANY_RELATIONSHIP_TYPE_ROUTE_KIND)
    expect(mapDictionaryKind(COMPANY_RELATIONSHIP_TYPE_ROUTE_KIND).mappedKind).toBe(COMPANY_RELATIONSHIP_TYPE_KIND)
    expect(mapDictionaryKind('relationship-types').mappedKind).toBe('relationship-types')
    expect(CUSTOMER_DICTIONARY_DEFAULTS[COMPANY_RELATIONSHIP_TYPE_KIND]).toEqual(COMPANY_RELATIONSHIP_TYPE_DEFAULTS)
    expect(COMPANY_RELATIONSHIP_TYPE_DEFAULTS.map(({ value }) => value)).toEqual([
      'customer_account', 'partner', 'reseller', 'supplier', 'competitor', 'investor',
    ])
  })

  it('keeps the legacy company-relationship-types slug a custom dictionary that reads its own rows', async () => {
    const legacy = mapDictionaryKind('company-relationship-types')
    expect(legacy).toEqual({ kind: 'company-relationship-types', mappedKind: 'company-relationship-types' })
    expect(BUILTIN_DICTIONARY_ROUTE_KINDS).not.toContain('company-relationship-types')
    expect(isReservedTagCategoryKind('company-relationship-types')).toBe(false)
    expect(COMPANY_RELATIONSHIP_TYPE_ROUTE_KIND).not.toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    findEntries.mockResolvedValueOnce([entry(organizationId, 'legacy-partner', 'Legacy partner')])
    const response = await GET(
      new Request(`https://example.test/api/customers/dictionaries/company-relationship-types?organizationId=${organizationId}&labels=base`),
      { params: { kind: 'company-relationship-types' } },
    )
    expect(response.status).toBe(200)
    expect(findEntries).toHaveBeenCalledTimes(1)
    expect(findEntries.mock.calls[0]?.[2]).toMatchObject({ tenantId, kind: 'company-relationship-types' })
    await expect(response.json()).resolves.toMatchObject({ items: [{ value: 'legacy-partner', label: 'Legacy partner' }] })
  })

  it('gives a company viewer self and nearest-first ancestors even when a sibling is readable', async () => {
    findEntries.mockResolvedValueOnce([
      entry(rootId, 'Supplier', 'Root supplier'),
      entry(parentId, 'Supplier', 'Parent supplier'),
      entry(parentId, 'partner', 'Parent partner'),
      entry(organizationId, 'Partner', 'Local partner'),
    ])
    const response = await getOptions()
    expect(response.status).toBe(200)
    expect(userHasAllFeatures).toHaveBeenCalledWith(actorId, ['customers.companies.view'], { tenantId, organizationId })
    expect(resolveAncestorIds).toHaveBeenCalledWith({ tenantId, organizationId })
    expect(findEntries).toHaveBeenCalledWith(
      expect.anything(), CustomerDictionaryEntry,
      { tenantId, kind: COMPANY_RELATIONSHIP_TYPE_KIND, organizationId: { $in: [organizationId, parentId, rootId] } },
      expect.anything(), { tenantId, organizationId },
    )
    await expect(response.json()).resolves.toMatchObject({ items: [
      { label: 'Local partner', isInherited: false },
      { label: 'Parent supplier', isInherited: true },
    ] })
  })

  it('denies access before querying entries when the selected organization cannot be resolved', async () => {
    resolveAncestorIds.mockResolvedValueOnce(null)
    const response = await getOptions()
    expect(response.status).toBe(403)
    expect(findEntries).not.toHaveBeenCalled()
  })
})
