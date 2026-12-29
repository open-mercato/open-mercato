/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { QueryClient } from '@tanstack/react-query'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import WmsLocationDetailPage from '../WmsLocationDetailPage'
import WmsLotDetailPage from '../WmsLotDetailPage'
import WmsSkuDetailPage from '../WmsSkuDetailPage'

type ApiCallResult = { ok: boolean; status: number; response: Response; result: unknown }

const apiCallMock = jest.fn<Promise<ApiCallResult>, [string]>()
const downloadInventoryCsvMock = jest.fn<void, [string, Array<Array<string | number>>]>()
const flashMock = jest.fn<void, [string, string]>()

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}))

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn(), replace: jest.fn() }) }))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageHeader: ({ actions }: { actions?: React.ReactNode }) => <div>{actions}</div>,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ data, pagination }: {
    data: Array<{ id: string }>
    pagination?: { total: number; totalPages: number; onPageChange: (page: number) => void }
  }) => pagination ? (
    <div>
      <button type="button" onClick={() => pagination.onPageChange(pagination.totalPages)}>Last page</button>
      <span data-testid="row-count">{pagination.total}</span>
      {data.map((row) => <span key={row.id}>{row.id}</span>)}
    </div>
  ) : null,
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: (url: string) => apiCallMock(url) }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: (message: string, kind: string) => flashMock(message, kind) }))

jest.mock('../../../lib/inventoryCsvExport', () => ({
  downloadInventoryCsv: (filename: string, rows: Array<Array<string | number>>) =>
    downloadInventoryCsvMock(filename, rows),
}))

jest.mock('@open-mercato/ui/primitives/select', () => {
  const ReactModule = jest.requireActual<typeof React>('react')
  const SelectContext = ReactModule.createContext<(value: string) => void>(() => undefined)
  const SelectItem = ({ value, children }: { value: string; children: React.ReactNode }) => {
    const select = ReactModule.useContext(SelectContext)
    return <button type="button" onClick={() => select(value)}>{children}</button>
  }
  return {
    Select: ({ onValueChange, children }: { onValueChange: (value: string) => void; children: React.ReactNode }) => (
      <SelectContext.Provider value={onValueChange}>{children}</SelectContext.Provider>
    ),
    SelectTrigger: () => null,
    SelectValue: () => null,
    SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    SelectItem,
  }
})

jest.mock('../useWmsInventoryMutationAccess', () => ({ useWmsInventoryMutationAccess: () => ({}) }))
jest.mock('../AdjustInventoryDialog', () => ({ AdjustInventoryDialog: () => null }))
jest.mock('../CycleCountWizardDialog', () => ({ CycleCountWizardDialog: () => null }))
jest.mock('../LocationEditDialog', () => ({ LocationEditDialog: () => null }))
jest.mock('../ReceiveInventoryDialog', () => ({ ReceiveInventoryDialog: () => null }))
jest.mock('../ChangeLotStatusDialog', () => ({ ChangeLotStatusDialog: () => null }))

const LOCATION_ID = '11111111-1111-4111-8111-111111111111'
const VARIANT_ID = '22222222-2222-4222-8222-222222222222'
const LOT_ID = '33333333-3333-4333-8333-333333333333'
const WAREHOUSE_ID = '44444444-4444-4444-8444-444444444444'

function paged(items: unknown[], total = items.length): ApiCallResult {
  return { ok: true, status: 200, response: new Response(null, { status: 200 }), result: { items, total, totalPages: 1 } }
}

function buildBalances(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `balance-${index}`,
    warehouse_id: WAREHOUSE_ID,
    location_id: `location-${index}`,
    location_type: index % 2 === 0 ? 'bin' : 'dock',
    catalog_variant_id: VARIANT_ID,
    quantity_on_hand: 1,
    quantity_available: 1,
    quantity_reserved: index % 2 === 0 ? 1 : 0,
  }))
}

function routeApi(balances: ReturnType<typeof buildBalances>, failBalancePage?: number) {
  apiCallMock.mockImplementation(async (url: string) => {
    const parsed = new URL(url, 'http://localhost')
    const params = parsed.searchParams
    if (parsed.pathname === '/api/wms/inventory/balances') {
      const page = Number(params.get('page') ?? '1')
      const pageSize = Number(params.get('pageSize') ?? '25')
      if (failBalancePage === page) {
        return { ok: false, status: 500, response: new Response(null, { status: 500 }), result: null }
      }
      return paged(balances.slice((page - 1) * pageSize, page * pageSize), balances.length)
    }
    if (parsed.pathname === '/api/wms/locations') {
      return paged([{ id: LOCATION_ID, code: 'BIN-A', type: 'bin', capacity_units: 200, warehouse_id: WAREHOUSE_ID, is_active: true }])
    }
    if (parsed.pathname === '/api/wms/lots' && params.get('ids') === LOT_ID) {
      return paged([{ id: LOT_ID, lot_number: 'LOT-1', catalog_variant_id: VARIANT_ID, status: 'available' }])
    }
    if (parsed.pathname === '/api/wms/warehouses') {
      return paged([{ id: WAREHOUSE_ID, code: 'MAIN', name: 'Main warehouse' }])
    }
    if (parsed.pathname === '/api/wms/catalog-variant-labels') {
      return paged([{ id: VARIANT_ID, sku: 'SKU-1', name: 'Widget' }])
    }
    return paged([])
  })
}

type DetailPage = { name: string; scopeParam: string; scopeValue: string; warehouseFilter: boolean; render: () => React.ReactElement }

const pages: DetailPage[] = [
  { name: 'location', scopeParam: 'locationId', scopeValue: LOCATION_ID, warehouseFilter: false, render: () => <WmsLocationDetailPage locationId={LOCATION_ID} /> },
  { name: 'SKU', scopeParam: 'catalogVariantId', scopeValue: VARIANT_ID, warehouseFilter: true, render: () => <WmsSkuDetailPage variantId={VARIANT_ID} /> },
  { name: 'lot', scopeParam: 'lotId', scopeValue: LOT_ID, warehouseFilter: true, render: () => <WmsLotDetailPage lotId={LOT_ID} /> },
]

async function renderPage(render: () => React.ReactElement) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  renderWithProviders(render(), { queryClient })
  return screen.findByRole('button', { name: /Export CSV/ })
}

function exportBalanceUrls() {
  return apiCallMock.mock.calls
    .map(([url]) => new URL(url, 'http://localhost'))
    .filter((url) => url.pathname.endsWith('/balances') && url.searchParams.get('sortField') === 'createdAt')
}

describe('WMS detail page CSV export', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
    downloadInventoryCsvMock.mockReset()
    flashMock.mockReset()
  })

  describe.each(pages)('$name balance totals', ({ name, render, scopeParam, scopeValue }) => {
    it.each([99, 100, 101, 150])('shows and exports every row for a count of %i', async (count) => {
      const balances = buildBalances(count)
      routeApi(balances)
      const exportButton = await renderPage(render)
      const title = name === 'location' ? 'Capacity used' : name === 'lot' ? 'Total on hand' : 'On hand'
      const value = screen.getByText(title).closest('section')?.querySelector('.text-3xl')?.textContent
      expect(value).toBe(name === 'location' ? Math.round(count / 2) + '%' : String(count))
      expect(screen.getByTestId('row-count').textContent).toBe(String(count))
      const reads = exportBalanceUrls()
      expect(reads).toHaveLength(Math.floor(count / 100) + 1)
      for (const url of reads) {
        expect(url.searchParams.get(scopeParam)).toBe(scopeValue)
        expect(url.searchParams.get('pageSize')).toBe('100')
      }
      fireEvent.click(screen.getByRole('button', { name: 'Last page' }))
      const last = balances.map((row) => row.id).sort((left, right) => left.localeCompare(right)).at(-1)!
      expect(screen.getByText(last)).toBeTruthy()
      fireEvent.click(exportButton)
      await waitFor(() => expect(downloadInventoryCsvMock).toHaveBeenCalledTimes(1))
      expect(downloadInventoryCsvMock.mock.calls[0][1]).toHaveLength(count + 1)
    })

    it('never displays partial totals after a failed second balance page', async () => {
      routeApi(buildBalances(101), 2)
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      renderWithProviders(render(), { queryClient })
      await screen.findByText('Failed to load ' + name + ' view.')
      expect(screen.queryByTestId('row-count')).toBeNull()
      expect(screen.queryByRole('button', { name: /Export CSV/ })).toBeNull()
    })

    it('uses the same sellable stock on screen and in the CSV', async () => {
      const rows = buildBalances(101)
      rows[0].quantity_available = 0
      routeApi(rows)
      await renderPage(render)
      fireEvent.click(screen.getByRole('button', { name: 'Sellable' }))
      expect(screen.getByTestId('row-count').textContent).toBe('50')
      fireEvent.click(screen.getByRole('button', { name: /Export CSV/ }))
      await waitFor(() => expect(downloadInventoryCsvMock).toHaveBeenCalledTimes(1))
      expect(downloadInventoryCsvMock.mock.calls[0][1]).toHaveLength(51)
    })
  })

  it.each(pages)('$name export contains every balance row, not only the first 100', async ({ render, scopeParam, scopeValue }) => {
    routeApi(buildBalances(250))

    const exportButton = await renderPage(render)
    apiCallMock.mockClear()
    fireEvent.click(exportButton)

    await waitFor(() => expect(downloadInventoryCsvMock).toHaveBeenCalledTimes(1))
    expect(downloadInventoryCsvMock.mock.calls[0][1]).toHaveLength(251)
    expect(exportBalanceUrls().map((url) => url.searchParams.get(scopeParam))).toEqual([scopeValue, scopeValue, scopeValue])
  })

  it.each(pages)('$name export applies the selected filter pill and warehouse to every balance row', async ({ render, warehouseFilter }) => {
    routeApi(buildBalances(250))

    await renderPage(render)
    if (warehouseFilter) fireEvent.click(await screen.findByRole('button', { name: 'Main warehouse' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Picking' }))
    apiCallMock.mockClear()
    fireEvent.click(await screen.findByRole('button', { name: /Export CSV/ }))

    await waitFor(() => expect(downloadInventoryCsvMock).toHaveBeenCalledTimes(1))
    expect(downloadInventoryCsvMock.mock.calls[0][1]).toHaveLength(126)
    expect(exportBalanceUrls().map((url) => url.searchParams.get('warehouseId'))).toEqual(Array(3).fill(warehouseFilter ? WAREHOUSE_ID : null))
  })

  it.each(pages)('$name export flashes an error instead of downloading a partial file when a page fails', async ({ render }) => {
    routeApi(buildBalances(250))
    const exportButton = await renderPage(render)
    routeApi(buildBalances(250), 2)
    fireEvent.click(exportButton)

    await waitFor(() => expect(flashMock).toHaveBeenCalledWith(expect.any(String), 'error'))
    expect(downloadInventoryCsvMock).not.toHaveBeenCalled()
  })
})
