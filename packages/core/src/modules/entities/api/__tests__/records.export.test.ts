/** @jest-environment node */
import { GET } from '@open-mercato/core/modules/entities/api/records'
import { registerExportContinuation } from '@open-mercato/shared/lib/query/export-continuation'
import type { QueryOptions } from '@open-mercato/shared/lib/query/types'

const EXPORT_PAGE_SIZE = 1000

const makeItems = (count: number, offset = 0) =>
  Array.from({ length: count }, (_, index) => ({
    id: `rec-${offset + index}`,
    cf_title: `Title ${offset + index}`,
  }))

let mockQE = {
  query: jest.fn(),
}

const mockEm = {
  findOne: jest.fn(async () => ({ id: 'ce-1', entityId: 'example:custom' })),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: (k: string) => (k === 'queryEngine' ? mockQE : mockEm) }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: () => ({ orgId: 'org', tenantId: 't1', roles: ['admin'] }) }))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({
    selectedId: 'org', allowedIds: ['org'], filterIds: ['org'], tenantId: 't1',
  }),
}))

function queueQueryPages(pages: Array<Array<Record<string, unknown>>>, total: number) {
  mockQE.query.mockImplementation(async (_entityId: string, opts: { page?: { page?: number } }) => {
    const page = opts.page?.page ?? 1
    return { items: pages[page - 1] ?? [], total, page, pageSize: EXPORT_PAGE_SIZE }
  })
}

async function csvRowCount(res: Response): Promise<number> {
  const body = await res.text()
  return body.trim().split('\n').length - 1
}

describe('GET /api/entities/records export loop', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockQE = { query: jest.fn() }
  })

  it('exports every row even when total under-reports the result set', async () => {
    queueQueryPages(
      [makeItems(EXPORT_PAGE_SIZE), makeItems(EXPORT_PAGE_SIZE, EXPORT_PAGE_SIZE), makeItems(7, EXPORT_PAGE_SIZE * 2)],
      5,
    )
    const res = await GET(new Request('http://x/api/entities/records?entityId=example:custom&format=csv'))
    expect(res.status).toBe(200)
    expect(await csvRowCount(res)).toBe(EXPORT_PAGE_SIZE * 2 + 7)
    expect(mockQE.query).toHaveBeenCalledTimes(3)
  })

  it('terminates on a short final page instead of trusting an inflated total', async () => {
    queueQueryPages([makeItems(3)], 10_000)
    const res = await GET(new Request('http://x/api/entities/records?entityId=example:custom&format=csv'))
    expect(res.status).toBe(200)
    expect(await csvRowCount(res)).toBe(3)
    expect(mockQE.query).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['view', 0, 0],
    ['view', 3, 0],
    ['view', EXPORT_PAGE_SIZE, 1],
    ['view', EXPORT_PAGE_SIZE + 2, 1],
    ['full', EXPORT_PAGE_SIZE + 2, 1],
  ])('preserves %s CSV bytes for %i rows with %i continuation queries', async (scope, count, continuations) => {
    const pages = [
      makeItems(Math.min(count, EXPORT_PAGE_SIZE)),
      makeItems(Math.max(0, count - EXPORT_PAGE_SIZE), EXPORT_PAGE_SIZE),
    ]
    queueQueryPages(pages, 1)
    const request = () => new Request(`http://x/api/entities/records?entityId=example:custom&format=csv&exportScope=${scope}&cf_title=Title`)
    const baseline = await GET(request())
    expect(baseline.status).toBe(200)
    const expected = await baseline.text()
    expect(mockQE.query).toHaveBeenCalledTimes(1 + continuations)
    mockQE.query.mockClear()

    const read = jest.fn().mockImplementation(async (_entity: string, options: QueryOptions) => ({
      items: pages[(options.page?.page ?? 1) - 1],
    }))
    registerExportContinuation(mockQE, mockQE.query, read)
    const result = await GET(request())
    expect(result.status).toBe(200)
    expect([...result.headers]).toEqual([...baseline.headers])
    expect(await result.text()).toBe(expected)
    expect(mockQE.query).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledTimes(continuations)
    if (continuations) {
      expect(read).toHaveBeenCalledWith('example:custom', expect.objectContaining({
        tenantId: 't1',
        organizationIds: ['org'],
        forceCustomEntityStorage: true,
        filters: { organization_id: { $in: ['org'] }, cf_title: 'Title' },
        page: { page: 2, pageSize: EXPORT_PAGE_SIZE },
        sort: [{ field: 'id', dir: 'asc' }],
      }))
    }
  })

  it('fails closed when row-only continuations fill the page ceiling', async () => {
    const fullPage = makeItems(EXPORT_PAGE_SIZE)
    mockQE.query.mockImplementation(async () => ({
      items: fullPage,
      total: EXPORT_PAGE_SIZE,
      page: 1,
      pageSize: EXPORT_PAGE_SIZE,
    }))
    const read = jest.fn().mockResolvedValue({ items: fullPage })
    registerExportContinuation(mockQE, mockQE.query, read)
    const res = await GET(new Request('http://x/api/entities/records?entityId=example:custom&format=csv'))
    expect(res.status).toBe(500)
    expect(mockQE.query).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledTimes(999)
    expect(read).toHaveBeenLastCalledWith('example:custom', expect.objectContaining({
      page: { page: 1000, pageSize: EXPORT_PAGE_SIZE },
    }))
  })
})
