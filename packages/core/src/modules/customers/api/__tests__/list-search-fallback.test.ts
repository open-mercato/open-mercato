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
  auth: { tenantId: 'tenant-1' },
  selectedOrganizationId: 'org-1',
  organizationIds: ['org-1'],
  container: { resolve: () => undefined },
}

async function buildSearchFilters(routePath: '../people/route' | '../companies/route') {
  capturedCrudOptions.length = 0
  await jest.isolateModulesAsync(async () => {
    await import(routePath)
  })
  const options = capturedCrudOptions[0]
  if (!options) throw new Error(`[internal] makeCrudRoute was not called for ${routePath}`)
  return options.list.buildFilters({ search: 'ada' }, ctx) as Promise<Record<string, unknown>>
}

describe.each([
  ['people', '../people/route'],
  ['companies', '../companies/route'],
] as const)('customers %s list search fallback (#11369)', (_label, routePath) => {
  beforeEach(() => {
    mockResolveListSearchEntityIds.mockReset()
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
