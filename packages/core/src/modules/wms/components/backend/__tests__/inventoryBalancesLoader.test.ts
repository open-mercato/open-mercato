import {
  INVENTORY_BALANCES_MAX_PAGES,
  INVENTORY_BALANCES_PAGE_SIZE,
  loadAllInventoryBalances,
} from '../inventoryBalancesLoader'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'

type BalanceRow = { id: string; updated_at: string }
type ApiCallResult = { ok: boolean; status: number; response: Response; result: unknown }

const apiCallMock = jest.fn<Promise<ApiCallResult>, [string]>()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (url: string) => apiCallMock(url),
}))

function ok(items: BalanceRow[]): ApiCallResult {
  return { ok: true, status: 200, response: new Response(null, { status: 200 }), result: { items, total: 0, totalPages: 1 } }
}

function rows(from: number, count: number): BalanceRow[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `balance-${String(from + index).padStart(4, '0')}`,
    updated_at: '2026-01-01T00:00:00.000Z',
  }))
}

describe('loadAllInventoryBalances', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
  })

  it('walks pages by createdAt until a short page, keeps one row per id and returns newest-updated first', async () => {
    const firstPage = rows(0, INVENTORY_BALANCES_PAGE_SIZE)
    const updatedMidWalk = { id: firstPage[99].id, updated_at: '2026-03-01T00:00:00.000Z' }
    apiCallMock
      .mockResolvedValueOnce(ok(firstPage))
      .mockResolvedValueOnce(ok([updatedMidWalk, { id: 'balance-9999', updated_at: '2026-02-01T00:00:00.000Z' }]))

    const loaded = await loadAllInventoryBalances<BalanceRow>({ locationId: 'loc-1' })

    if (!loaded.ok) throw new Error('[internal] expected ok')
    expect(loaded.items.map((row) => row.id).slice(0, 3)).toEqual([updatedMidWalk.id, 'balance-9999', 'balance-0000'])
    expect(loaded.items).toHaveLength(101)
    const requested = apiCallMock.mock.calls.map(([url]) => Object.fromEntries(new URL(url, 'http://localhost').searchParams))
    expect(requested).toEqual([1, 2].map((page) => ({
      locationId: 'loc-1',
      page: String(page),
      pageSize: String(INVENTORY_BALANCES_PAGE_SIZE),
      sortField: 'createdAt',
      sortDir: 'asc',
    })))
  })

  it('fails instead of returning a partial list when a page request fails or throws', async () => {
    apiCallMock
      .mockResolvedValueOnce(ok(rows(0, INVENTORY_BALANCES_PAGE_SIZE)))
      .mockResolvedValueOnce({ ok: false, status: 500, response: new Response(null, { status: 500 }), result: null })

    await expect(loadAllInventoryBalances<BalanceRow>({ locationId: 'loc-1' })).resolves.toEqual({ ok: false })
    const reporter = jest.fn()
    const unregister = registerTelemetryErrorReporter(reporter)
    const networkError = new Error('network down')
    apiCallMock.mockRejectedValueOnce(networkError)
    try {
      await expect(loadAllInventoryBalances<BalanceRow>({ locationId: 'loc-1' })).resolves.toEqual({ ok: false })
    } finally {
      unregister()
    }
    expect(reporter).toHaveBeenCalledWith(networkError, expect.objectContaining({ module: 'wms' }))
  })

  it('fails instead of truncating when the page cap is reached', async () => {
    apiCallMock.mockImplementation(async () => ok(rows(0, INVENTORY_BALANCES_PAGE_SIZE)))

    await expect(loadAllInventoryBalances<BalanceRow>({ locationId: 'loc-1' })).resolves.toEqual({ ok: false })
    expect(apiCallMock).toHaveBeenCalledTimes(INVENTORY_BALANCES_MAX_PAGES)
  })
})
