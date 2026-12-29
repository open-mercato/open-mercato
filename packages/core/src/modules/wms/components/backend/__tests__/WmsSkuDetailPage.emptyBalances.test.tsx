/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { QueryClient } from '@tanstack/react-query'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import WmsSkuDetailPage from '../WmsSkuDetailPage'

const apiCallMock = jest.fn()

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageHeader: ({ actions }: { actions?: React.ReactNode }) => <div>{actions}</div>,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: (props: { data: Array<{ id: string }>; perspective?: { tableId?: string } }) => (
    <ul data-testid={props.perspective?.tableId === 'wms.sku.distribution' ? 'distribution-table' : 'other-table'}>
      {props.data.map((row) => (
        <li key={row.id}>{row.id}</li>
      ))}
    </ul>
  ),
}))

jest.mock('@open-mercato/ui/primitives/select', () => ({
  Select: ({
    value,
    onValueChange,
    children,
  }: {
    value: string
    onValueChange: (value: string) => void
    children: React.ReactNode
  }) => (
    <select data-testid="warehouse-select" value={value} onChange={(event) => onValueChange(event.target.value)}>
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => (
    <option value={value}>{children}</option>
  ),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('../useWmsInventoryMutationAccess', () => ({
  useWmsInventoryMutationAccess: () => ({}),
}))

jest.mock('../AdjustInventoryDialog', () => ({ AdjustInventoryDialog: () => null }))
jest.mock('../CycleCountWizardDialog', () => ({ CycleCountWizardDialog: () => null }))
jest.mock('../ReceiveInventoryDialog', () => ({ ReceiveInventoryDialog: () => null }))

const variantId = '6f1c2a52-4c8b-4c55-9b1e-3d2f0a9b7c11'

type BalanceRow = {
  id: string
  warehouse_id: string
  quantity_on_hand: number
  quantity_reserved: number
  quantity_allocated: number
  quantity_available: number
}

function balance(id: string, onHand: number, reserved: number, warehouseId = 'wh-1'): BalanceRow {
  return {
    id,
    warehouse_id: warehouseId,
    quantity_on_hand: onHand,
    quantity_reserved: reserved,
    quantity_allocated: 0,
    quantity_available: onHand - reserved,
  }
}

function page<T>(items: T[], total = items.length) {
  return { ok: true, result: { items, total, totalPages: 1 } }
}

type BalanceResolver = (params: URLSearchParams) => unknown

function mockApi(resolveBalances: BalanceResolver, lots: Array<{ id: string; status: string; expires_at?: string }> = []) {
  apiCallMock.mockImplementation(async (url: string) => {
    const [path, query = ''] = url.split('?')
    const params = new URLSearchParams(query)
    if (path === '/api/wms/catalog-variant-labels') return page([{ id: variantId, sku: 'SKU-1', name: 'Widget' }])
    if (path === '/api/wms/warehouses') {
      return page([
        { id: 'wh-1', name: 'Main' },
        { id: 'wh-2', name: 'Overflow' },
        { id: 'wh-inactive', name: 'Closed', is_active: false },
      ])
    }
    if (path === '/api/wms/inventory-profiles') return page([{ reorder_point: 5 }])
    if (path === '/api/wms/lots') {
      const ids = params.get('ids')?.split(',') ?? []
      return page(lots.filter((lot) => ids.includes(lot.id)))
    }
    if (path === '/api/wms/inventory/balances') return resolveBalances(params)
    return page([])
  })
}

function kpiValue(title: string): string | null | undefined {
  const card = screen.getByText(title).closest('section')
  return card?.querySelector('.text-3xl')?.textContent
}

function tableRowIds(): string[] {
  return within(screen.getByTestId('distribution-table'))
    .queryAllByRole('listitem')
    .map((item) => item.textContent ?? '')
}

function createQueryClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } })
}

describe('WmsSkuDetailPage empty balances', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
  })

  it('keeps the KPIs on stocked buckets when empty buckets fill the 100-row page', async () => {
    const stocked = [balance('stocked-a', 10, 2), balance('stocked-b', 5, 0)]
    const empties = Array.from({ length: 99 }, (_, index) => balance(`empty-${index}`, 0, 0))
    mockApi((params) => {
      if (params.get('hideEmpty') === 'true') return page(stocked)
      return params.get('page') === '2' ? page([stocked[1]], 101) : page([...empties, stocked[0]], 101)
    })

    renderWithProviders(<WmsSkuDetailPage variantId={variantId} />, { queryClient: createQueryClient() })

    await waitFor(() => expect(tableRowIds()).toEqual(['stocked-a', 'stocked-b']))
    expect(kpiValue('On hand')).toBe('15')
    expect(kpiValue('Reserved')).toBe('2')
    expect(kpiValue('Available')).toBe('13')

    fireEvent.click(screen.getByRole('button', { name: 'Show empty' }))

    await waitFor(() => expect(tableRowIds()).toContain('empty-0'))
    expect(tableRowIds()).not.toContain('stocked-b')
    expect(kpiValue('On hand')).toBe('15')
    expect(kpiValue('Reserved')).toBe('2')
    expect(kpiValue('Available')).toBe('13')
  })

  it('separates physical stock from eligible stock for the low-stock signal and sellable filter', async () => {
    const rows = [
      { ...balance('ready', 3, 2), location_type: 'bin' },
      { ...balance('staged', 8, 0), location_type: 'staging' },
      { ...balance('dock', 1, 0), location_type: 'dock' },
      { ...balance('quarantined', 20, 0), lot_id: 'quarantined' },
      { ...balance('held', 1, 0), lot_id: 'held' },
      { ...balance('expired', 1, 0), lot_id: 'expired' },
      { ...balance('past', 1, 0), lot_id: 'past' },
      { ...balance('deleted-lot', 1, 0), lot_id: 'missing' },
      { ...balance('deleted-location', 1, 0), location_id: 'missing' },
      balance('inactive-warehouse', 1, 0, 'wh-inactive'),
      balance('deleted-warehouse', 1, 0, 'wh-missing'),
      balance('reserved', 1, 1),
      { ...balance('allocated', 1, 0), quantity_allocated: 1, quantity_available: 0 },
    ]
    mockApi(() => page(rows), [
      { id: 'quarantined', status: 'quarantine' },
      { id: 'held', status: 'hold' },
      { id: 'expired', status: 'expired' },
      { id: 'past', status: 'available', expires_at: '2000-01-01T00:00:00Z' },
    ])
    renderWithProviders(<WmsSkuDetailPage variantId={variantId} />, { queryClient: createQueryClient() })

    await screen.findByText('Ready to allocate')
    expect(kpiValue('On hand')).toBe('41')
    expect(kpiValue('Reserved')).toBe('3')
    expect(kpiValue('Available')).toBe('1')
    expect(screen.getByText('Below reorder')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Sellable' }))
    expect(tableRowIds()).toEqual(['ready'])
  })

  it('does not offer inbound-only stock for allocation', async () => {
    mockApi(() => page([{ ...balance('staged', 8, 0), location_type: 'staging' }]))
    renderWithProviders(<WmsSkuDetailPage variantId={variantId} />, { queryClient: createQueryClient() })
    await screen.findByText('Ready to allocate')
    expect(kpiValue('On hand')).toBe('8')
    expect(kpiValue('Available')).toBe('0')
    fireEvent.click(screen.getByRole('button', { name: 'Sellable' }))
    expect(tableRowIds()).toEqual([])
  })

  it('loads lot status beyond the first 100 and keeps all requests bounded', async () => {
    const lots = Array.from({ length: 101 }, (_, index) => ({
      id: 'lot-' + String(index).padStart(3, '0'),
      status: index === 100 ? 'available' : 'quarantine',
    }))
    const rows = lots.map((lot) => ({ ...balance(lot.id, 1, 0), lot_id: lot.id }))
    mockApi((params) => page(params.get('page') === '1' ? rows.slice(0, 100) : rows.slice(100)), lots)
    renderWithProviders(<WmsSkuDetailPage variantId={variantId} />, { queryClient: createQueryClient() })
    await screen.findByText('Ready to allocate')
    expect(kpiValue('Available')).toBe('1')
    fireEvent.click(screen.getByRole('button', { name: 'Sellable' }))
    expect(tableRowIds()).toEqual(['lot-100'])
    const lotUrls = apiCallMock.mock.calls.map(([url]) => new URL(url, 'http://localhost')).filter((url) => url.pathname === '/api/wms/lots')
    expect(lotUrls.map((url) => url.searchParams.get('pageSize'))).toEqual(['100', '1'])
  })

  it('does not keep the previous warehouse rows on screen while the new warehouse loads', async () => {
    let releaseOverflow: (value: unknown) => void = () => undefined
    const overflowResponse = new Promise((resolve) => {
      releaseOverflow = resolve
    })
    mockApi((params) =>
      params.get('warehouseId') === 'wh-2'
        ? overflowResponse
        : page([balance('main-row', 4, 0, 'wh-1')]),
    )

    renderWithProviders(<WmsSkuDetailPage variantId={variantId} />, { queryClient: createQueryClient() })

    await waitFor(() => expect(tableRowIds()).toEqual(['main-row']))
    await waitFor(() => expect(screen.getByRole('option', { name: 'Overflow' })).toBeInTheDocument())

    fireEvent.change(screen.getByTestId('warehouse-select'), { target: { value: 'wh-2' } })

    await waitFor(() =>
      expect(apiCallMock).toHaveBeenCalledWith(expect.stringMatching(/^\/api\/wms\/inventory\/movements\?.*warehouseId=wh-2/)),
    )
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(screen.queryByText('main-row')).not.toBeInTheDocument()

    await act(async () => {
      releaseOverflow(page([balance('overflow-row', 3, 0, 'wh-2')]))
      await overflowResponse
    })

    await waitFor(() => expect(tableRowIds()).toEqual(['overflow-row']))
  })

  it('keeps the same warehouse rows on screen while the empty toggle reloads, and disables export until it settles', async () => {
    let releaseWithEmpties: (value: unknown) => void = () => undefined
    const withEmptiesResponse = new Promise((resolve) => {
      releaseWithEmpties = resolve
    })
    mockApi((params) =>
      params.get('hideEmpty') === 'true' ? page([balance('stocked-a', 4, 0)]) : withEmptiesResponse,
    )

    renderWithProviders(<WmsSkuDetailPage variantId={variantId} />, { queryClient: createQueryClient() })

    await waitFor(() => expect(tableRowIds()).toEqual(['stocked-a']))
    expect(screen.getByRole('button', { name: 'Export CSV' })).not.toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Show empty' }))

    await screen.findByRole('button', { name: 'Hide empty' })
    expect(tableRowIds()).toEqual(['stocked-a'])
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeDisabled()

    await act(async () => {
      releaseWithEmpties(page([balance('empty-1', 0, 0), balance('stocked-a', 4, 0)]))
      await withEmptiesResponse
    })

    await waitFor(() => expect(tableRowIds()).toEqual(['empty-1', 'stocked-a']))
    expect(screen.getByRole('button', { name: 'Export CSV' })).not.toBeDisabled()
  })

  it('keeps the KPIs, distribution toggle and activity visible when the unfiltered balances request fails', async () => {
    mockApi((params) =>
      params.get('hideEmpty') === 'true'
        ? page([balance('stocked-a', 4, 0)])
        : { ok: false, response: { status: 500 } },
    )

    renderWithProviders(<WmsSkuDetailPage variantId={variantId} />, { queryClient: createQueryClient() })

    await waitFor(() => expect(tableRowIds()).toEqual(['stocked-a']))
    expect(kpiValue('On hand')).toBe('4')

    fireEvent.click(screen.getByRole('button', { name: 'Show empty' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load stock distribution.')
    expect(screen.getByRole('button', { name: 'Hide empty' })).toBeInTheDocument()
    expect(kpiValue('On hand')).toBe('4')
    expect(screen.getByTestId('other-table')).toBeInTheDocument()

    mockApi((params) =>
      params.get('hideEmpty') === 'true'
        ? page([balance('stocked-a', 4, 0)])
        : page([balance('empty-1', 0, 0), balance('stocked-a', 4, 0)]),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    await waitFor(() => expect(tableRowIds()).toEqual(['empty-1', 'stocked-a']))
  })
})
