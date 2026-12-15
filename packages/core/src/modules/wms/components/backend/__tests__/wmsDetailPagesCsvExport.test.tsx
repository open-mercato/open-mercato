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

jest.mock('next/navigation', () => ({
  usePathname: () => '/backend',
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageHeader: ({ actions }: { actions?: React.ReactNode }) => <div>{actions}</div>,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ data }: { data: unknown[] }) => <div data-testid="data-table">{data.length}</div>,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (url: string) => apiCallMock(url),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (message: string, kind: string) => flashMock(message, kind),
}))

jest.mock('../../../lib/inventoryCsvExport', () => ({
  downloadInventoryCsv: (filename: string, rows: Array<Array<string | number>>) =>
    downloadInventoryCsvMock(filename, rows),
}))

jest.mock('../useWmsInventoryMutationAccess', () => ({
  useWmsInventoryMutationAccess: () => ({}),
}))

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
    catalog_variant_id: VARIANT_ID,
    quantity_on_hand: 1,
    quantity_available: 1,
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
      return paged([{ id: LOCATION_ID, code: 'BIN-A', type: 'bin', warehouse_id: WAREHOUSE_ID, is_active: true }])
    }
    if (parsed.pathname === '/api/wms/lots' && params.get('ids') === LOT_ID) {
      return paged([{ id: LOT_ID, lot_number: 'LOT-1', catalog_variant_id: VARIANT_ID, status: 'available' }])
    }
    if (parsed.pathname === '/api/catalog/variants') {
      return paged([{ id: VARIANT_ID, sku: 'SKU-1', name: 'Widget' }])
    }
    return paged([])
  })
}

function balanceRequests() {
  return apiCallMock.mock.calls
    .map(([url]) => new URL(url, 'http://localhost'))
    .filter((url) => url.pathname === '/api/wms/inventory/balances')
}

const pages: Array<{ name: string; scopeParam: string; scopeValue: string; render: () => React.ReactElement }> = [
  { name: 'location', scopeParam: 'locationId', scopeValue: LOCATION_ID, render: () => <WmsLocationDetailPage locationId={LOCATION_ID} /> },
  { name: 'SKU', scopeParam: 'catalogVariantId', scopeValue: VARIANT_ID, render: () => <WmsSkuDetailPage variantId={VARIANT_ID} /> },
  { name: 'lot', scopeParam: 'lotId', scopeValue: LOT_ID, render: () => <WmsLotDetailPage lotId={LOT_ID} /> },
]

async function clickExport(render: () => React.ReactElement) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  renderWithProviders(render(), { queryClient })
  const exportButton = await screen.findByRole('button', { name: /Export CSV/ })
  fireEvent.click(exportButton)
}

describe('WMS detail page CSV export', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
    downloadInventoryCsvMock.mockReset()
    flashMock.mockReset()
  })

  it.each(pages)('$name export contains every balance row, not only the first 100', async ({ render, scopeParam, scopeValue }) => {
    routeApi(buildBalances(250))

    await clickExport(render)

    await waitFor(() => expect(downloadInventoryCsvMock).toHaveBeenCalledTimes(1))
    const [, rows] = downloadInventoryCsvMock.mock.calls[0]
    expect(rows).toHaveLength(251)
    expect(balanceRequests().every((url) => url.searchParams.get(scopeParam) === scopeValue)).toBe(true)
  })

  it.each(pages)('$name export flashes an error instead of downloading a partial file when a page fails', async ({ render }) => {
    routeApi(buildBalances(250), 2)

    await clickExport(render)

    await waitFor(() => expect(flashMock).toHaveBeenCalledWith(expect.any(String), 'error'))
    expect(downloadInventoryCsvMock).not.toHaveBeenCalled()
  })
})
