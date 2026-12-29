import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

const mockLogger = jest.requireMock('@open-mercato/shared/lib/logger').createLogger('wms') as {
  warn: jest.Mock
}

import {
  buildInventoryListSearchOrFilters,
  buildReservationSearchOrFilters,
  resolveVariantIdsMatchingSearch,
} from '../listSearch'

function createCtx(queryImpl: jest.Mock) {
  return {
    auth: { tenantId: 'tenant-1', orgId: 'org-1' },
    selectedOrganizationId: 'org-1',
    organizationIds: ['org-1'],
    container: {
      resolve: (name: string) => {
        if (name === 'queryEngine') return { query: queryImpl }
        throw new Error(`[internal] unexpected resolve: ${name}`)
      },
    },
  } as never
}

beforeEach(() => {
  mockLogger.warn.mockClear()
})

describe('buildReservationSearchOrFilters', () => {
  it('matches serial number plus warehouse and variant ids from label search', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce({ items: [{ id: 'wh-1' }] })
      .mockResolvedValueOnce({ items: [{ id: 'var-1' }, { id: 'var-2' }] })

    const orFilters = await buildReservationSearchOrFilters(
      createCtx(query),
      'Midnight',
      escapeLikePattern,
    )

    expect(orFilters).toEqual([
      { serial_number: { $ilike: '%Midnight%' } },
      { warehouse_id: { $in: ['wh-1'] } },
      { catalog_variant_id: { $in: ['var-1', 'var-2'] } },
    ])
    expect(query).toHaveBeenCalledTimes(2)
  })

  it('falls back to serial-only search when label lookups return nothing', async () => {
    const query = jest.fn().mockResolvedValue({ items: [] })

    const orFilters = await buildReservationSearchOrFilters(
      createCtx(query),
      'SN-9',
      (value) => value,
    )

    expect(orFilters).toEqual([{ serial_number: { $ilike: '%SN-9%' } }])
  })
})

describe('buildInventoryListSearchOrFilters', () => {
  it('includes extra field filters for movement ledger search', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce({ items: [{ id: 'wh-1' }] })
      .mockResolvedValueOnce({ items: [{ id: 'var-1' }] })

    const orFilters = await buildInventoryListSearchOrFilters(
      createCtx(query),
      'Glacier',
      (value) => value,
      {
        extraFieldFilters: (like) => [
          { reason: { $ilike: like } },
          { reason_code: { $ilike: like } },
        ],
      },
    )

    expect(orFilters).toEqual([
      { serial_number: { $ilike: '%Glacier%' } },
      { reason: { $ilike: '%Glacier%' } },
      { reason_code: { $ilike: '%Glacier%' } },
      { warehouse_id: { $in: ['wh-1'] } },
      { catalog_variant_id: { $in: ['var-1'] } },
    ])
  })
})

describe('label search id resolution beyond one page', () => {
  function pagedQuery(allIds: string[]) {
    return jest.fn(async (_entityId: string, opts: Parameters<QueryEngine['query']>[1]) => {
      const page = opts?.page?.page ?? 1
      const pageSize = opts?.page?.pageSize ?? 20
      const start = (page - 1) * pageSize
      return { items: allIds.slice(start, start + pageSize).map((id) => ({ id })), total: allIds.length }
    })
  }

  function idRange(prefix: string, count: number) {
    return Array.from({ length: count }, (_, index) => `${prefix}-${index + 1}`)
  }

  it('returns every matching variant id across pages with a stable id sort and full scope', async () => {
    const allIds = idRange('var', 250)
    const query = pagedQuery(allIds)

    const ids = await resolveVariantIdsMatchingSearch(createCtx(query), '%shared%')

    expect(ids).toEqual(allIds)
    expect(query).toHaveBeenCalledTimes(3)
    query.mock.calls.forEach(([entityId, opts], index) => {
      expect(entityId).toBe('catalog:catalog_product_variant')
      expect(opts).toMatchObject({
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        organizationIds: ['org-1'],
        fields: ['id'],
        sort: [{ field: 'id', dir: 'asc' }],
        page: { page: index + 1, pageSize: 100 },
      })
    })
    expect(mockLogger.warn).not.toHaveBeenCalled()
  })

  it('stops after an empty page when the matches fill whole pages exactly', async () => {
    const allIds = idRange('var', 100)
    const query = pagedQuery(allIds)

    const ids = await resolveVariantIdsMatchingSearch(createCtx(query), '%shared%')

    expect(ids).toEqual(allIds)
    expect(query).toHaveBeenCalledTimes(2)
    expect(mockLogger.warn).not.toHaveBeenCalled()
  })

  it('returns the collected ids once the page cap is reached, without a false truncation warning at the exact boundary', async () => {
    const allIds = idRange('var', 5000)
    const query = pagedQuery(allIds)

    const ids = await resolveVariantIdsMatchingSearch(createCtx(query), '%shared%')

    expect(ids).toEqual(allIds)
    expect(query).toHaveBeenCalledTimes(51)
    expect(query).toHaveBeenNthCalledWith(
      51,
      'catalog:catalog_product_variant',
      expect.objectContaining({ page: { page: 5001, pageSize: 1 } }),
    )
    expect(mockLogger.warn).not.toHaveBeenCalled()
  })

  it('warns and truncates once a match beyond the page cap is confirmed to exist', async () => {
    const allIds = idRange('var', 5001)
    const query = pagedQuery(allIds)

    const ids = await resolveVariantIdsMatchingSearch(createCtx(query), '%shared%')

    expect(ids).toEqual(allIds.slice(0, 5000))
    expect(query).toHaveBeenCalledTimes(51)
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'lookup truncated',
      expect.objectContaining({ maxIds: 5000 }),
    )
  })

  it('keeps warehouses past the first 100 matches in the list search filter', async () => {
    const warehouseIds = idRange('wh', 120)
    const warehouseQuery = pagedQuery(warehouseIds)
    const query = jest.fn(async (entityId: string, opts: Parameters<QueryEngine['query']>[1]) =>
      entityId === 'wms:warehouse' ? warehouseQuery(entityId, opts) : { items: [] },
    )

    const orFilters = await buildInventoryListSearchOrFilters(createCtx(query), 'Branch', (value) => value)

    expect(orFilters).toEqual([
      { serial_number: { $ilike: '%Branch%' } },
      { warehouse_id: { $in: warehouseIds } },
    ])
  })
})
