/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
// Distinct from auth.orgId so assertions prove the route honors the RESOLVED scope, not the
// auth.orgId fallback (regression guard for the previously-vacuous scope assertion).
const scopedOrgId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const userId = '33333333-3333-4333-8333-333333333333'
const pipelineId = '44444444-4444-4444-8444-444444444444'
const stageId = '99999999-9999-4999-8999-999999999999'
const ownerUserId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const locatedDealId = '55555555-5555-4555-8555-555555555555'
const companyEntityId = '77777777-7777-4777-8777-777777777777'
const personEntityId = '88888888-8888-4888-8888-888888888888'
const companyAddressId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const personAddressId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

const getAuthMock = jest.fn()
const queryMock = jest.fn()
const findWithDecryptionMock = jest.fn()
const resolveScopeMock = jest.fn()
const resolveFeatureOrganizationAccessMock = jest.fn()
// Raw-SQL seam shared by the route's located-deal resolver and buildDealListFilters' People/Companies
// association resolver (fetchDealIdsMatchingAssociations). Default: no rows.
const executeMock = jest.fn()

const isLocatedDealsSql = (sql: unknown) => String(sql).includes('INNER JOIN customer_addresses')
const isLocatedContactsSql = (sql: unknown) => String(sql).includes('SELECT DISTINCT address.entity_id')
const locatedSqlCalls = () => executeMock.mock.calls.filter(([sql]) => isLocatedDealsSql(sql)) as Array<[string, string[]]>

const em = { fork: jest.fn(), getConnection: jest.fn(() => ({ execute: executeMock })) }

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'moduleConfigService') return undefined
    if (name === 'em') return em
    if (name === 'queryEngine') return { query: queryMock }
    if (name === 'rbacService') return { resolveFeatureOrganizationAccess: resolveFeatureOrganizationAccessMock }
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthMock(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveScopeMock(...args),
}))

// Mock ONLY the token-search resolver in api/utils (preserving applyEntityIdRestriction etc.), so
// both the deal-field search (via buildDealListFilters) and the map route's company/person-name
// search can be driven deterministically without a real search index.
jest.mock('../../../utils', () => {
  const actual = jest.requireActual('../../../utils')
  return { ...actual, findMatchingEntityIdsBySearchTokensAcrossSources: jest.fn() }
})

jest.mock('@open-mercato/shared/lib/access/route', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/access/route')
  return { ...actual, resolveRouteRecordReadGuard: jest.fn(actual.resolveRouteRecordReadGuard) }
})

import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { GET } from '../route'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { findMatchingEntityIdsBySearchTokensAcrossSources } from '../../../utils'
import {
  CustomerAddress,
  CustomerDealCompanyLink,
  CustomerDealPersonLink,
  CustomerEntity,
} from '../../../../data/entities'

const findMatchingMock = findMatchingEntityIdsBySearchTokensAcrossSources as jest.Mock

type ContactFilter = {
  id?: { $in: string[] }
  kind?: string
  organizationId?: { $in: string[] }
}

function mockLinksAndAddresses(personOrganizationId = scopedOrgId) {
  executeMock.mockImplementation(async (sql: string, values: string[]) => {
    if (isLocatedDealsSql(sql)) return [{ deal_id: locatedDealId }]
    if (!isLocatedContactsSql(sql)) return []
    return [companyEntityId, personEntityId].filter((id) => values.includes(id)).map((id) => ({ entity_id: id }))
  })
  const company = { id: companyEntityId, kind: 'company', organizationId: scopedOrgId, displayName: 'Volt Energia SA' }
  const person = { id: personEntityId, kind: 'person', organizationId: personOrganizationId, displayName: 'Anna Nowak' }
  const matches = (contact: typeof company, filter: ContactFilter) =>
    (!filter.id || filter.id.$in.includes(contact.id))
    && (!filter.kind || filter.kind === contact.kind)
    && (!filter.organizationId || filter.organizationId.$in.includes(contact.organizationId))
  findWithDecryptionMock.mockImplementation(async (
    _em: unknown, entity: unknown,
    filter: { id?: ContactFilter['id']; $or?: ContactFilter[] },
  ) => {
    if (entity === Organization) {
      return [...new Set([scopedOrgId, personOrganizationId])]
        .filter((id) => !filter.id || filter.id.$in.includes(id))
        .map((id) => ({ id, ancestorIds: [] }))
    }
    if (entity === CustomerEntity) {
      return [company, person].filter((contact) =>
        filter.id?.$in.includes(contact.id) && filter.$or?.some((scope) => matches(contact, scope)),
      )
    }
    if (entity === CustomerAddress) {
      return [
        {
          id: companyAddressId,
          entity: { id: companyEntityId },
          isPrimary: true,
          latitude: 52.19,
          longitude: 21.0,
          city: 'Warszawa',
          region: 'Mazowieckie',
          country: 'PL',
          createdAt: new Date('2026-01-03T00:00:00Z'),
        },
        {
          id: personAddressId,
          entity: { id: personEntityId },
          isPrimary: true,
          latitude: 50.0625,
          longitude: 19.9375,
          city: 'Kraków',
          region: 'Małopolskie',
          country: 'PL',
          createdAt: new Date('2026-01-04T00:00:00Z'),
        },
      ]
    }
    if (entity === CustomerDealCompanyLink) {
      return [
        {
          deal: { id: locatedDealId },
          company: { id: companyEntityId },
          createdAt: new Date('2026-01-01T00:00:00Z'),
        },
      ]
    }
    if (entity === CustomerDealPersonLink) {
      return [
        {
          deal: { id: locatedDealId },
          person: { id: personEntityId },
          createdAt: new Date('2026-01-02T00:00:00Z'),
        },
      ]
    }
    return []
  })
}

describe('customers deals map route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    getAuthMock.mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })
    resolveScopeMock.mockResolvedValue({ tenantId, filterIds: [scopedOrgId] })
    resolveFeatureOrganizationAccessMock.mockResolvedValue({ unrestricted: true })
    queryMock.mockResolvedValue({
      items: [
        {
          id: locatedDealId,
          title: 'Volt rollout',
          status: 'open',
          pipeline_id: pipelineId,
          pipeline_stage_id: stageId,
          pipeline_stage: 'Contract',
          value_amount: '540000.00',
          value_currency: 'PLN',
          probability: 85,
          expected_close_at: '2026-05-12',
          owner_user_id: ownerUserId,
          updated_at: '2026-06-01T10:00:00.000Z',
        },
      ],
      total: 1,
      page: 1,
      pageSize: 100,
    })
    findWithDecryptionMock.mockResolvedValue([])
    findMatchingMock.mockResolvedValue(null)
    executeMock.mockResolvedValue([])
  })

  it('returns camelCase located deals with a company-sourced location resolved from decrypted addresses', async () => {
    mockLinksAndAddresses()

    const response = await GET(new Request('http://localhost/api/customers/deals/map?status=open'))

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.total).toBe(1)
    expect(body.page).toBe(1)
    expect(body.pageSize).toBe(100)
    expect(body.totalPages).toBe(1)

    const located = body.items.find((item: { id: string }) => item.id === locatedDealId)
    expect(located).toEqual({
      id: locatedDealId,
      title: 'Volt rollout',
      status: 'open',
      pipelineId,
      pipelineStageId: stageId,
      pipelineStage: 'Contract',
      valueAmount: 540000,
      valueCurrency: 'PLN',
      probability: 85,
      expectedCloseAt: '2026-05-12',
      closedAt: null,
      ownerUserId,
      updatedAt: '2026-06-01T10:00:00.000Z',
      companies: [{ id: companyEntityId, label: 'Volt Energia SA' }],
      people: [{ id: personEntityId, label: 'Anna Nowak' }],
      location: {
        latitude: 52.19,
        longitude: 21,
        city: 'Warszawa',
        region: 'Mazowieckie',
        country: 'PL',
        source: 'company',
        entityId: companyEntityId,
        addressId: companyAddressId,
      },
    })
  })

  it('filters both kinds together and starts address reads before labels finish, using only approved ids', async () => {
    mockLinksAndAddresses()
    const filterRows = jest.fn()
    const guard = jest.requireActual<typeof import('@open-mercato/shared/lib/access/route')>('@open-mercato/shared/lib/access/route')
    jest.mocked(resolveRouteRecordReadGuard).mockImplementationOnce((...args) => ({
      ...guard.resolveRouteRecordReadGuard(...args),
      async filterRows(_entity, links, getId) {
        filterRows(links.map(getId))
        return links.filter((link) => getId(link) === personEntityId)
      },
    }))
    const read = findWithDecryptionMock.getMockImplementation()!
    findWithDecryptionMock.mockImplementation(async (...args: unknown[]) => {
      if (args[1] === CustomerEntity) {
        await Promise.resolve()
        expect(findWithDecryptionMock.mock.calls.some(([, entity]) => entity === CustomerAddress)).toBe(true)
      }
      return read(...args)
    })

    const response = await GET(new Request('http://localhost/api/customers/deals/map'))
    const body = await response.json()
    expect(filterRows).toHaveBeenCalledTimes(1)
    expect(filterRows).toHaveBeenCalledWith([companyEntityId, personEntityId])
    const filters = findWithDecryptionMock.mock.calls.filter(([, entity]) => entity === CustomerEntity || entity === CustomerAddress)
    expect(filters.map(([, , filter]) => filter)).toEqual([
      expect.objectContaining({ id: { $in: [personEntityId] }, $or: expect.any(Array) }),
      expect.objectContaining({ entity: { $in: [personEntityId] }, tenantId }),
    ])
    expect(body.total).toBe(1)
    expect(body.items[0].companies).toEqual([])
    expect(body.items[0].people).toEqual([{ id: personEntityId, label: 'Anna Nowak' }])
    expect(body.items[0].location).toMatchObject({ entityId: personEntityId, source: 'person' })
  })

  it('skips labels and addresses for a page without associations', async () => {
    executeMock.mockResolvedValue([{ deal_id: locatedDealId }])
    const response = await GET(new Request('http://localhost/api/customers/deals/map'))
    const body = await response.json()
    expect(body.items[0]).toMatchObject({ companies: [], people: [], location: null })
    expect(findWithDecryptionMock.mock.calls.map(([, entity]) => entity)).toEqual([CustomerDealCompanyLink, CustomerDealPersonLink])
  })

  it('restricts the deal query to deals that have a coordinate-bearing address', async () => {
    mockLinksAndAddresses()

    const response = await GET(new Request('http://localhost/api/customers/deals/map'))

    expect(response.status).toBe(200)
    const [, options] = queryMock.mock.calls[0] as [string, { filters: Record<string, unknown> }]
    expect(options.filters.id).toEqual({ $in: [locatedDealId] })
  })

  it('returns an empty page (without querying deals) when no deal has a coordinate-bearing address', async () => {
    const response = await GET(new Request('http://localhost/api/customers/deals/map'))

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toEqual({ items: [], total: 0, page: 1, pageSize: 100, totalPages: 0 })
    expect(locatedSqlCalls()).toHaveLength(1)
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('resolves located deals without hydrating addresses or links before the deal page query', async () => {
    mockLinksAndAddresses()

    await GET(new Request('http://localhost/api/customers/deals/map'))

    const pageQueryOrder = queryMock.mock.invocationCallOrder[0]
    const entitiesReadBeforePageQuery = findWithDecryptionMock.mock.calls.filter(
      (_call, index) => findWithDecryptionMock.mock.invocationCallOrder[index] < pageQueryOrder,
    )
    expect(entitiesReadBeforePageQuery).toEqual([])
    expect(executeMock.mock.invocationCallOrder[0]).toBeLessThan(pageQueryOrder)
  })

  it('honors the resolved organization scope rather than the auth.orgId fallback', async () => {
    mockLinksAndAddresses()

    const response = await GET(
      new Request('http://localhost/api/customers/deals/map?status=open&sortField=value&sortDir=desc'),
    )

    expect(response.status).toBe(200)
    expect(resolveScopeMock).toHaveBeenCalledWith(
      expect.objectContaining({ container, auth: expect.objectContaining({ tenantId }) }),
    )
    expect(queryMock).toHaveBeenCalledWith(
      'customers:customer_deal',
      expect.objectContaining({
        tenantId,
        organizationId: scopedOrgId,
        organizationIds: [scopedOrgId],
        filters: expect.objectContaining({ status: { $eq: 'open' } }),
        // Stable id tiebreaker is appended after the requested sort column.
        sort: [
          { field: 'value_amount', dir: 'desc' },
          { field: 'id', dir: 'asc' },
        ],
        page: { page: 1, pageSize: 100 },
      }),
    )

    // Stage 1: one id-only statement, tenant- and organization-scoped on both link branches.
    expect(locatedSqlCalls()).toHaveLength(1)
    const [locatedSql, locatedValues] = locatedSqlCalls()[0]
    expect(locatedSql).toContain('FROM customer_deal_companies AS link')
    expect(locatedSql).toContain('FROM customer_deal_people AS link')
    expect(locatedSql).toContain(' UNION ')
    expect(locatedSql.match(/address\.latitude IS NOT NULL AND address\.longitude IS NOT NULL/g)).toHaveLength(2)
    expect(locatedSql.match(/address\.tenant_id = \?/g)).toHaveLength(2)
    expect(locatedSql.match(/address\.organization_id IN \(\?\)/g)).toHaveLength(2)
    expect(locatedValues).toEqual([tenantId, scopedOrgId, tenantId, scopedOrgId])

    // Stage 2: associations, labels, and addresses for this page.
    const heavyCompanyCall = findWithDecryptionMock.mock.calls.find(
      (call) => call[1] === CustomerDealCompanyLink && call[2]?.deal,
    )
    expect(heavyCompanyCall?.[2]).toEqual({ deal: { $in: [locatedDealId] } })
    expect(heavyCompanyCall?.[3]).toEqual({ fields: ['deal', 'company', 'createdAt'] })
    expect(heavyCompanyCall?.[4]).toEqual({ tenantId, organizationId: scopedOrgId })

    const heavyAddressCall = findWithDecryptionMock.mock.calls.find(
      (call) => call[1] === CustomerAddress,
    )
    expect(heavyAddressCall?.[2]).toEqual({
      entity: { $in: [companyEntityId, personEntityId] },
      latitude: { $ne: null },
      longitude: { $ne: null },
      tenantId,
      organizationId: { $in: [scopedOrgId] },
    })
    expect(heavyAddressCall?.[4]).toEqual({ tenantId, organizationId: scopedOrgId })
  })

  it('defaults the sort to id when no sortField is supplied', async () => {
    mockLinksAndAddresses()

    await GET(new Request('http://localhost/api/customers/deals/map'))

    expect(queryMock).toHaveBeenCalledWith(
      'customers:customer_deal',
      expect.objectContaining({ sort: [{ field: 'id', dir: 'asc' }] }),
    )
  })

  it('preserves every value of repeated multi-select filter params', async () => {
    mockLinksAndAddresses()

    const response = await GET(
      new Request(
        `http://localhost/api/customers/deals/map?status=open&status=win&ownerUserId=${ownerUserId}&ownerUserId=${userId}`,
      ),
    )

    expect(response.status).toBe(200)
    expect(queryMock).toHaveBeenCalledWith(
      'customers:customer_deal',
      expect.objectContaining({
        filters: expect.objectContaining({
          status: { $in: ['open', 'win', 'won'] },
          owner_user_id: { $in: [ownerUserId, userId] },
        }),
      }),
    )
  })

  it('treats a comma-separated multi-select filter param the same as repeated params', async () => {
    mockLinksAndAddresses()

    const response = await GET(
      new Request('http://localhost/api/customers/deals/map?status=open,win'),
    )

    expect(response.status).toBe(200)
    expect(queryMock).toHaveBeenCalledWith(
      'customers:customer_deal',
      expect.objectContaining({
        filters: expect.objectContaining({ status: { $in: ['open', 'win', 'won'] } }),
      }),
    )
  })

  it('rejects pageSize above 100 with 400', async () => {
    const response = await GET(new Request('http://localhost/api/customers/deals/map?pageSize=101'))

    expect(response.status).toBe(400)
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('rejects unknown sortField values with 400', async () => {
    const response = await GET(new Request('http://localhost/api/customers/deals/map?sortField=bogus'))

    expect(response.status).toBe(400)
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('returns 401 when the request is unauthenticated', async () => {
    getAuthMock.mockResolvedValueOnce(null)

    const response = await GET(new Request('http://localhost/api/customers/deals/map'))

    expect(response.status).toBe(401)
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('serves the map under an "All organizations" scope where auth.orgId is empty (BUG-001 / #3481)', async () => {
    // Regression: the early guard previously hard-required `auth.orgId`, so the "All organizations"
    // header scope (no concrete org → empty auth.orgId) returned 401 and the map hung on an infinite
    // spinner, while the List/Kanban views aggregated fine. The route must instead fall through to the
    // resolved multi-org scope (resolveOrganizationScopeForRequest → filterIds) — the same contract the
    // deals List route relies on.
    getAuthMock.mockResolvedValueOnce({ sub: userId, tenantId, orgId: undefined })
    resolveScopeMock.mockResolvedValueOnce({ tenantId, filterIds: [scopedOrgId] })
    mockLinksAndAddresses()

    const response = await GET(new Request('http://localhost/api/customers/deals/map?pageSize=100'))

    expect(response.status).toBe(200)
    // Proves the request reached scope resolution + the query engine instead of bailing at the guard.
    expect(queryMock).toHaveBeenCalledWith(
      'customers:customer_deal',
      expect.objectContaining({ organizationId: scopedOrgId, organizationIds: [scopedOrgId] }),
    )
  })

  it('returns an empty page for an explicit empty scope even when auth has a home organization', async () => {
    resolveScopeMock.mockResolvedValueOnce({ tenantId, selectedId: null, filterIds: [], allowedIds: [] })

    const response = await GET(new Request('http://localhost/api/customers/deals/map'))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      items: [],
      total: 0,
      page: 1,
      pageSize: 100,
      totalPages: 0,
    })
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('aggregates tenant-wide under unrestricted access where scope.filterIds is null (superadmin "All organizations", #3481)', async () => {
    // True superadmin / "all organizations" grant: resolveOrganizationScopeForRequest returns
    // filterIds: null (unrestricted). The map must aggregate across the whole tenant WITHOUT an
    // organizationId restriction — the same `organizationIds: null` contract the List route relies on —
    // rather than collapsing the null scope to an empty org list and 401'ing.
    getAuthMock.mockResolvedValueOnce({ sub: userId, tenantId, orgId: undefined, isSuperAdmin: true })
    resolveScopeMock.mockResolvedValueOnce({ tenantId, filterIds: null, allowedIds: null })
    mockLinksAndAddresses()

    const response = await GET(new Request('http://localhost/api/customers/deals/map?pageSize=100'))
    expect(response.status).toBe(200)

    // The deal query carries NO organizationId restriction (tenant-only) under unrestricted access.
    const dealQueryCall = queryMock.mock.calls.find((call) => call[0] === 'customers:customer_deal')
    expect(dealQueryCall?.[1]?.tenantId).toBe(tenantId)
    expect(dealQueryCall?.[1]?.organizationIds).toBeUndefined()
    expect(dealQueryCall?.[1]?.organizationId).toBeUndefined()
    // `organization_id` MUST be projected so the query engine decrypts each row's encrypted `title`
    // with the row's own org — without it, titles return as ciphertext under the unrestricted scope
    // (no single fallback org to decrypt with). Regression guard for the #3481 decryption fix.
    expect(dealQueryCall?.[1]?.fields).toContain('organization_id')

    // Both address reads are tenant-scoped with NO organization restriction, and the decryption
    // fallback carries no concrete org (per-row decryption resolves each row's own organization).
    const [locatedSql, locatedValues] = locatedSqlCalls()[0]
    expect(locatedSql).not.toContain('organization_id')
    expect(locatedValues).toEqual([tenantId, tenantId])

    // The page-bounded address fetch must also omit the org $in clause under unrestricted access.
    const pageAddressCall = findWithDecryptionMock.mock.calls.find((call) => call[1] === CustomerAddress)
    expect(pageAddressCall?.[2]?.tenantId).toBe(tenantId)
    expect(pageAddressCall?.[2]?.organizationId).toBeUndefined()
    expect(pageAddressCall?.[4]).toEqual({ tenantId })
  })

  it('queries every organization in a multi-org scope and passes orgFilterIds[0] as the decryption fallback', async () => {
    // "All organizations" scope: the resolved scope carries more than one org. This asserts the
    // ROUTE's multi-org contract — deal + address fetches span the whole org set (`$in`) and the
    // decryption fallback scope is orgFilterIds[0]. The route relies on `findWithDecryption`
    // decrypting each row with the row's OWN org (fallback only when a row lacks scope columns);
    // that per-row property is proven separately in
    // `packages/shared/src/lib/encryption/__tests__/subscriber.test.ts` (findWithDecryption is mocked
    // here, so this suite cannot — and does not claim to — exercise real decryption).
    const secondOrgId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    resolveScopeMock.mockResolvedValueOnce({ tenantId, filterIds: [scopedOrgId, secondOrgId] })
    mockLinksAndAddresses()

    const response = await GET(new Request('http://localhost/api/customers/deals/map?pageSize=100'))
    expect(response.status).toBe(200)

    // The deal page query targets the first org but carries the full org set for query-engine scoping.
    expect(queryMock).toHaveBeenCalledWith(
      'customers:customer_deal',
      expect.objectContaining({
        organizationId: scopedOrgId,
        organizationIds: [scopedOrgId, secondOrgId],
      }),
    )

    // Both the id-only statement and the page address fetch filter across BOTH orgs, and the
    // decrypted fetch passes orgFilterIds[0] as the decryption fallback scope.
    const [locatedSql, locatedValues] = locatedSqlCalls()[0]
    expect(locatedSql.match(/address\.organization_id IN \(\?, \?\)/g)).toHaveLength(2)
    expect(locatedValues).toEqual([tenantId, scopedOrgId, secondOrgId, tenantId, scopedOrgId, secondOrgId])

    const pageAddressCall = findWithDecryptionMock.mock.calls.find((call) => call[1] === CustomerAddress)
    expect(pageAddressCall?.[2]).toEqual(
      expect.objectContaining({ organizationId: { $in: [scopedOrgId, secondOrgId] } }),
    )
    expect(pageAddressCall?.[4]).toEqual({ tenantId, organizationId: scopedOrgId })

    // The route projects the resolved location (as returned by findWithDecryption) into the response.
    const body = await response.json()
    const located = body.items.find((item: { id: string }) => item.id === locatedDealId)
    expect(located?.location?.city).toBe('Warszawa')
  })

  it('surfaces a located deal whose linked company/person NAME matches the search, even when no deal field matches', async () => {
    mockLinksAndAddresses()
    // Deal-field token search (entityType customers:customer_deal, via buildDealListFilters) finds
    // nothing; the company/person ENTITY name search (entityType customers:customer_entity, the map
    // card headline) matches the located company. The map must still return its located deal.
    findMatchingMock.mockImplementation(async ({ sources }: { sources?: Array<{ entityType?: unknown }> }) => {
      const entityType = String(sources?.[0]?.entityType ?? '')
      if (entityType === 'customers:customer_entity') return [companyEntityId]
      return []
    })

    const response = await GET(new Request('http://localhost/api/customers/deals/map?search=Volt'))
    expect(response.status).toBe(200)

    // The deal query is restricted to the name-matched located deal — not collapsed to the
    // deal-field "no match" sentinel.
    const dealQueryCall = queryMock.mock.calls.find((call) => call[0] === 'customers:customer_deal')
    expect(dealQueryCall?.[1]?.filters?.id).toEqual({ $in: [locatedDealId] })

    const body = await response.json()
    const located = body.items.find((item: { id: string }) => item.id === locatedDealId)
    expect(located).toBeTruthy()
    expect(located?.companies).toEqual([{ id: companyEntityId, label: 'Volt Energia SA' }])
  })

  it.each([
    ['Companies', 'companyId=12121212-1212-4121-8121-121212121212', 'customer_deal_companies'],
    ['stuck', 'isStuck=true', 'customer_deal_stage_transitions'],
  ])('applies the co-active %s filter to company/person-name matches', async (_label, filter, timingOrAssociationTable) => {
    mockLinksAndAddresses()
    const differentDealId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    executeMock.mockImplementation(async (sql: string) => {
      if (isLocatedDealsSql(sql)) return [{ deal_id: locatedDealId }]
      if (isLocatedContactsSql(sql)) return [{ entity_id: companyEntityId }]
      return sql.includes(timingOrAssociationTable) ? [{ id: differentDealId }] : []
    })
    findMatchingMock.mockImplementation(async ({ sources }) => (
      sources[0]?.entityType === 'customers:customer_entity' ? [companyEntityId] : []
    ))

    const response = await GET(new Request(
      `http://localhost/api/customers/deals/map?${filter}&search=Copperleaf`,
    ))

    expect(response.status).toBe(200)
    expect(executeMock).toHaveBeenCalledWith(expect.stringContaining(timingOrAssociationTable), expect.any(Array))
    const dealQueryCall = queryMock.mock.calls.find((call) => call[0] === 'customers:customer_deal')
    expect(dealQueryCall?.[1]?.filters?.id).toEqual({ $eq: '00000000-0000-0000-0000-000000000000' })
  })

  it('does not run the company/person-name search when there is no search term', async () => {
    mockLinksAndAddresses()
    await GET(new Request('http://localhost/api/customers/deals/map?status=open'))
    expect(findMatchingMock).not.toHaveBeenCalled()
  })

  it('skips the customer permission lookup when no customer name matches the search', async () => {
    mockLinksAndAddresses()
    findMatchingMock.mockResolvedValue([])

    const response = await GET(new Request('http://localhost/api/customers/deals/map?search=nothing'))

    expect(response.status).toBe(200)
    const lookupsBeforePageQuery = findWithDecryptionMock.mock.calls.filter(
      (_call, index) => findWithDecryptionMock.mock.invocationCallOrder[index] < queryMock.mock.invocationCallOrder[0],
    )
    expect(lookupsBeforePageQuery).toEqual([])
    expect(locatedSqlCalls()).toHaveLength(1)
  })

  it('runs the customer permission lookup only over name matches that have a location', async () => {
    mockLinksAndAddresses()
    const unlocatedEntityId = '13131313-1313-4131-8131-131313131313'
    findMatchingMock.mockImplementation(async ({ sources }) =>
      sources[0].entityType === 'customers:customer_entity' ? [companyEntityId, unlocatedEntityId] : [],
    )

    await GET(new Request('http://localhost/api/customers/deals/map?search=Volt'))

    const lookup = findWithDecryptionMock.mock.calls.find((call) => call[1] === CustomerEntity && call[3]?.fields?.length === 2)
    expect(lookup?.[2]?.id).toEqual({ $in: [companyEntityId] })
  })

  it('unions permitted customer matches with plaintext deal search', async () => {
    const environment = jest.replaceProperty(process, 'env', { ...process.env, TENANT_DATA_ENCRYPTION: 'false' })
    try {
      mockLinksAndAddresses()
      findMatchingMock.mockImplementation(async ({ sources }) =>
        sources[0].entityType === 'customers:customer_entity' ? [companyEntityId] : [],
      )

      const response = await GET(new Request('http://localhost/api/customers/deals/map?search=Volt'))

      expect(response.status).toBe(200)
      expect(queryMock.mock.calls[0][1].filters.$or).toEqual([
        { title: { $ilike: '%Volt%' } },
        { description: { $ilike: '%Volt%' } },
        { id: { $in: [locatedDealId] } },
      ])
    } finally {
      environment.restore()
    }
  })

  it.each([
    { feature: 'customers.companies.view', companyLabel: 'Volt Energia SA', personLabel: null },
    { feature: 'customers.people.view', companyLabel: null, personLabel: 'Anna Nowak' },
    { feature: null, companyLabel: null, personLabel: null },
  ])('uses $feature for association labels and keeps deal locations', async ({ feature, companyLabel, personLabel }) => {
    mockLinksAndAddresses()
    resolveFeatureOrganizationAccessMock.mockImplementation(async (_actor, [required]) => ({
      unrestricted: false,
      filterOrganizationIds: () => required === feature ? [scopedOrgId] : [],
    }))

    const response = await GET(new Request('http://localhost/api/customers/deals/map'))
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.items).toEqual([expect.objectContaining({
      id: locatedDealId,
      companies: [{ id: companyEntityId, label: companyLabel }],
      people: [{ id: personEntityId, label: personLabel }],
      location: expect.objectContaining({ addressId: companyAddressId }),
    })])
  })

  it.each([
    { feature: 'customers.companies.view', personOrg: organizationId, searchedIds: [companyEntityId] },
    { feature: 'customers.people.view', personOrg: scopedOrgId, searchedIds: [personEntityId] },
    { feature: 'customers.people.view', personOrg: organizationId, searchedIds: [] },
    { feature: null, personOrg: organizationId, searchedIds: [] },
  ])('scopes linked search for $feature with the person in $personOrg', async ({ feature, personOrg, searchedIds }) => {
    mockLinksAndAddresses(personOrg)
    resolveScopeMock.mockResolvedValue({ tenantId, filterIds: [scopedOrgId, organizationId] })
    resolveFeatureOrganizationAccessMock.mockImplementation(async (_actor, [required]) => ({
      unrestricted: false,
      filterOrganizationIds: () => required === feature ? [scopedOrgId] : [],
    }))
    findMatchingMock.mockImplementation(async ({ sources }) =>
      sources[0].entityType === 'customers:customer_entity' ? [companyEntityId, personEntityId] : [],
    )

    const response = await GET(new Request('http://localhost/api/customers/deals/map?search=fixture'))

    expect(response.status).toBe(200)
    expect(queryMock.mock.calls[0][1].filters.id).toEqual(
      searchedIds.length ? { $in: [locatedDealId] } : { $eq: '00000000-0000-0000-0000-000000000000' },
    )
    const nameMatchCalls = locatedSqlCalls().slice(1)
    expect(nameMatchCalls).toHaveLength(searchedIds.length ? 1 : 0)
    for (const [sql, values] of nameMatchCalls) {
      expect(sql).toContain(
        searchedIds[0] === companyEntityId ? 'FROM customer_deal_companies AS link' : 'FROM customer_deal_people AS link',
      )
      expect(sql).not.toContain(' UNION ')
      expect(values).toEqual([tenantId, scopedOrgId, organizationId, ...searchedIds])
    }
    expect(resolveFeatureOrganizationAccessMock).toHaveBeenCalledWith(userId, ['customers.people.view'], { tenantId })
    expect(resolveFeatureOrganizationAccessMock).toHaveBeenCalledWith(userId, ['customers.companies.view'], { tenantId })
    if (!feature) {
      expect(findMatchingMock).toHaveBeenCalledTimes(1)
    }
  })
})
