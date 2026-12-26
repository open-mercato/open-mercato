/** @jest-environment node */

const capturedCrudOptions: Array<Record<string, any>> = []
const mockResolveListSearchEntityIds = jest.fn()

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn((opts: Record<string, any>) => {
    capturedCrudOptions.push(opts)
    return { GET: jest.fn(), POST: jest.fn(), PUT: jest.fn(), DELETE: jest.fn() }
  }),
}))

jest.mock('../utils', () => ({
  ...jest.requireActual('../utils'),
  resolveListSearchEntityIds: (input: unknown) => mockResolveListSearchEntityIds(input),
}))

const NO_MATCH_ID = '00000000-0000-0000-0000-000000000000'

const ctx = {
  auth: { sub: 'viewer', tenantId: 'tenant-1' },
  selectedOrganizationId: 'org-1',
  organizationIds: ['org-1'],
  container: {
    resolve: (key: string) => {
      if (key === 'queryEngine') return { query: async () => ({ items: [], total: 0 }) }
      if (key === 'rbacService') return { userHasAllFeatures: async () => true }
      return undefined
    },
  },
}

async function buildSearchFilters(
  routePath: '../people/route' | '../companies/route',
  extraQuery: Record<string, unknown> = {},
) {
  capturedCrudOptions.length = 0
  await jest.isolateModulesAsync(async () => {
    await import(routePath)
  })
  const options = capturedCrudOptions[0]
  if (!options) throw new Error(`[internal] makeCrudRoute was not called for ${routePath}`)
  return options.list.buildFilters({ search: 'ada', ...extraQuery }, ctx) as Promise<Record<string, unknown>>
}

describe.each([
  ['people', '../people/route', 'customer_person_profile'],
  ['companies', '../companies/route', 'customer_company_profile'],
] as const)('customers %s list search fallback (#11369)', (_label, routePath, profileEntity) => {
  beforeEach(() => {
    mockResolveListSearchEntityIds.mockReset()
  })

  it('hands the helper the request so it can judge whether the text filter is redundant', async () => {
    mockResolveListSearchEntityIds.mockResolvedValue([])

    await buildSearchFilters(routePath, {
      sortField: 'cf_priority',
      'filter[v]': '2',
      'filter[root][combinator]': 'and',
      'filter[root][children][0][type]': 'rule',
      'filter[root][children][0][field]': 'status',
      'filter[root][children][0][op]': 'is',
      'filter[root][children][0][value]': 'active',
    })

    const input = mockResolveListSearchEntityIds.mock.calls[0][0]
    expect(input.ctx).toBe(ctx)
    expect(input.query).toBe('ada')
    expect(input.listEntityType).toMatch(/:customer_entity$/)
    expect(input.sources.map((source: { entityType: string }) => source.entityType.split(':')[1])).toEqual([
      'customer_entity',
      profileEntity,
    ])
    expect(input.listQuery).toMatchObject({ search: 'ada', sortField: 'cf_priority' })
    expect(input.advancedFilterTree?.root.children).toHaveLength(1)
  })

  it('returns nothing without the text filter when the index proves there is no match', async () => {
    mockResolveListSearchEntityIds.mockResolvedValue([])

    const filters = await buildSearchFilters(routePath)

    expect(filters.id).toEqual({ $eq: NO_MATCH_ID })
    expect(filters.$or).toBeUndefined()
  })

  it('restricts the list to the matched ids', async () => {
    mockResolveListSearchEntityIds.mockResolvedValue(['match-1'])

    const filters = await buildSearchFilters(routePath)

    expect(filters.id).toEqual({ $in: ['match-1'] })
    expect(filters.$or).toBeUndefined()
  })

  it('applies the text filter when the index cannot answer', async () => {
    mockResolveListSearchEntityIds.mockResolvedValue(null)

    const filters = await buildSearchFilters(routePath)

    expect(filters.id).toBeUndefined()
    expect(filters.$or).toEqual(
      ['display_name', 'primary_email', 'primary_phone', 'description', 'next_interaction_name'].map((field) => ({
        [field]: { $ilike: '%ada%' },
      })),
    )
  })
})

it('searches company tax ID through the scoped token source without adding a plaintext fallback', async () => {
  mockResolveListSearchEntityIds.mockReset().mockResolvedValue(null)

  const filters = await buildSearchFilters('../companies/route', { search: 'QA1234567890' })

  expect(mockResolveListSearchEntityIds).toHaveBeenCalledWith(expect.objectContaining({
    ctx,
    sources: expect.arrayContaining([
      expect.objectContaining({
        entityType: expect.stringMatching(/:customer_company_profile$/),
        fields: expect.arrayContaining(['tax_id']),
      }),
    ]),
  }))
  expect(filters.$or).not.toContainEqual({ tax_id: expect.anything() })
})
