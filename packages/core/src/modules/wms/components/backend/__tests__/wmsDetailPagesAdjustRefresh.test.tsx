/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { QueryClient } from '@tanstack/react-query'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import WmsLocationDetailPage from '../WmsLocationDetailPage'
import WmsLotDetailPage from '../WmsLotDetailPage'

type ApiCallResult = { ok: boolean; status: number; response: Response; result: unknown }

const apiCallMock = jest.fn<Promise<ApiCallResult>, [string, RequestInit?]>()
const downloadInventoryCsvMock = jest.fn<void, [string, Array<Array<string | number>>]>()
const flashMock = jest.fn<void, [string, string]>()

const LOCATION_ID = '11111111-1111-4111-8111-111111111111'
const WAREHOUSE_ID = '22222222-2222-4222-8222-222222222222'
const VARIANT_A_ID = '33333333-3333-4333-8333-333333333333'
const VARIANT_B_ID = '44444444-4444-4444-8444-444444444444'
const LOT_ID = '55555555-5555-4555-8555-555555555555'
const USER_ID = '66666666-6666-4666-8666-666666666666'

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}))

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn(), replace: jest.fn() }) }))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageHeader: ({ title, actions }: { title?: React.ReactNode; actions?: React.ReactNode }) => (
    <div>
      <h1>{title}</h1>
      <div>{actions}</div>
    </div>
  ),
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({
    title,
    data,
    columns,
  }: {
    title?: string
    data: Array<Record<string, unknown>>
    columns: Array<{ id?: string; accessorKey?: string; header?: React.ReactNode; cell?: (ctx: { row: { original: Record<string, unknown> } }) => React.ReactNode }>
  }) => (
    <div data-testid={title ? `table-${title}` : 'table-embedded'}>
      {title ? <h2>{title}</h2> : null}
      <table>
        <tbody>
          {data.map((row, rowIndex) => (
            <tr key={String(row.id ?? rowIndex)}>
              {columns.map((col, colIndex) => (
                <td key={String(col.id ?? col.accessorKey ?? colIndex)}>
                  {col.cell ? col.cell({ row: { original: row } }) : String(row[col.accessorKey ?? ''] ?? '')}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  ),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (url: string, init?: RequestInit) => apiCallMock(url, init),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (message: string, kind: string) => flashMock(message, kind),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/primitives/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
}))

jest.mock('@open-mercato/ui/primitives/select', () => {
  const ReactModule = jest.requireActual<typeof React>('react')
  const SelectContext = ReactModule.createContext<(value: string) => void>(() => undefined)
  return {
    Select: ({ value, onValueChange, children }: { value?: string; onValueChange?: (nextValue: string) => void; children: React.ReactNode }) => (
      <SelectContext.Provider value={onValueChange ?? (() => undefined)}>
        <div data-select-value={value ?? ''}>{children}</div>
      </SelectContext.Provider>
    ),
    SelectTrigger: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
    SelectValue: ({ placeholder }: { placeholder?: string }) => <span>{placeholder}</span>,
    SelectContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => {
      const select = ReactModule.useContext(SelectContext)
      return (
        <button type="button" onClick={() => select(value)}>
          {children}
        </button>
      )
    },
  }
})

jest.mock('@open-mercato/ui/backend/inputs/ComboboxInput', () => ({
  ComboboxInput: ({
    placeholder,
    value,
    onChange,
  }: {
    placeholder: string
    value: string
    onChange: (next: string) => void
  }) => (
    <input
      placeholder={placeholder}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}))

jest.mock('../../../lib/inventoryCsvExport', () => ({
  downloadInventoryCsv: (filename: string, rows: Array<Array<string | number>>) =>
    downloadInventoryCsvMock(filename, rows),
}))

jest.mock('../useWmsInventoryMutationAccess', () => ({
  useWmsInventoryMutationAccess: () => ({
    loading: false,
    organizationId: 'org-1',
    tenantId: 'tenant-1',
    userId: USER_ID,
    scopeReady: true,
    canAdjust: true,
    canManage: true,
    canReceive: true,
    canCycleCount: true,
    canImport: true,
    canMove: true,
    canRelease: true,
    canReserve: true,
    canAllocate: true,
    canManageLocations: true,
    canManageWarehouses: true,
    canManageZones: true,
    canManageLots: true,
  }),
}))

jest.mock('../CycleCountWizardDialog', () => ({ CycleCountWizardDialog: () => null }))
jest.mock('../LocationEditDialog', () => ({ LocationEditDialog: () => null }))
jest.mock('../ChangeLotStatusDialog', () => ({ ChangeLotStatusDialog: () => null }))

jest.mock('../inventoryMutationLoaders', () => ({
  BalanceLookupError: class BalanceLookupError extends Error {},
  InventoryLotMutationError: class InventoryLotMutationError extends Error {},
  ensureLotIdForInventoryMutation: jest.fn(async () => LOT_ID),
  fetchBalanceOnHand: jest.fn(async () => 5),
  fetchVariantReorderPoint: jest.fn(async () => 0),
  findLotIdByNumber: jest.fn(async () => LOT_ID),
  loadCatalogVariantOptions: jest.fn(async () => []),
  loadLocationOptions: jest.fn(async () => []),
  loadLotNumberOptions: jest.fn(async () => []),
  loadWarehouseOptions: jest.fn(async () => []),
  resolveCatalogVariantLabel: jest.fn(async () => null),
  resolveLocationLabel: jest.fn(async () => null),
  resolveLotNumberFromId: jest.fn(async () => 'LOT-7958'),
  resolveWarehouseLabel: jest.fn(async () => null),
}))

function paged(items: unknown[]): ApiCallResult {
  return {
    ok: true,
    status: 200,
    response: new Response(null, { status: 200 }),
    result: { items, total: items.length, totalPages: 1 },
  }
}

describe('WMS location and lot detail pages refresh immediately after Adjust inventory (#7958)', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
    downloadInventoryCsvMock.mockReset()
    flashMock.mockReset()
  })

  it('refreshes location KPIs, items table, recent activity, and CSV export after Adjust inventory', async () => {
    const balances: Array<Record<string, unknown>> = [
      {
        id: 'bal-a',
        warehouse_id: WAREHOUSE_ID,
        warehouse_code: 'MAIN',
        warehouse_name: 'Main Warehouse',
        location_id: LOCATION_ID,
        location_code: 'A-01',
        catalog_variant_id: VARIANT_A_ID,
        variant_sku: 'SKU-A',
        variant_name: 'Variant A',
        lot_id: null,
        quantity_on_hand: 2.5,
        quantity_reserved: 0,
        quantity_allocated: 0,
        quantity_available: 2.5,
      },
    ]
    const movements: Array<Record<string, unknown>> = []

    apiCallMock.mockImplementation(async (url, init) => {
      const parsed = new URL(url, 'http://localhost')
      if (parsed.pathname === '/api/wms/inventory/adjust' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { catalogVariantId: string; delta: number }
        balances.push({
          id: 'bal-b',
          warehouse_id: WAREHOUSE_ID,
          warehouse_code: 'MAIN',
          warehouse_name: 'Main Warehouse',
          location_id: LOCATION_ID,
          location_code: 'A-01',
          catalog_variant_id: body.catalogVariantId,
          variant_sku: 'SKU-B',
          variant_name: 'Variant B',
          lot_id: null,
          quantity_on_hand: body.delta,
          quantity_reserved: 0,
          quantity_allocated: 0,
          quantity_available: body.delta,
        })
        movements.unshift({
          id: 'mov-1',
          warehouse_id: WAREHOUSE_ID,
          location_to_id: LOCATION_ID,
          location_to_code: 'A-01',
          catalog_variant_id: body.catalogVariantId,
          variant_sku: 'SKU-B',
          variant_name: 'Variant B',
          quantity: body.delta,
          type: 'adjust',
          reason_code: 'found',
          performed_at: '2026-12-26T12:00:00Z',
        })
        return { ok: true, status: 200, response: new Response(null, { status: 200 }), result: { ok: true, movementId: 'mov-1' } }
      }
      if (parsed.pathname === '/api/wms/locations') {
        return paged([{ id: LOCATION_ID, code: 'A-01', type: 'bin', warehouse_id: WAREHOUSE_ID, warehouse_code: 'MAIN', warehouse_name: 'Main Warehouse', is_active: true }])
      }
      if (parsed.pathname === '/api/wms/inventory/balances') {
        return paged([...balances])
      }
      if (parsed.pathname === '/api/wms/inventory/movements') {
        return paged([...movements])
      }
      return paged([])
    })

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    renderWithProviders(<WmsLocationDetailPage locationId={LOCATION_ID} />, { queryClient })

    expect(await screen.findByText('SKU-A')).toBeTruthy()
    expect(screen.getByText('1 active')).toBeTruthy()
    expect(screen.queryByText('SKU-B')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Adjust stock' }))
    fireEvent.change(await screen.findByPlaceholderText('Search variant or SKU'), { target: { value: VARIANT_B_ID } })
    fireEvent.click(screen.getByRole('button', { name: 'Found stock' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save adjustment' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(await screen.findByText('2 active')).toBeTruthy()
    expect(screen.getByText('SKU-B')).toBeTruthy()
    expect(screen.getByText('Adjusted +1× SKU-B')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }))
    await waitFor(() => expect(downloadInventoryCsvMock).toHaveBeenCalledTimes(1))
    const exportedRows = downloadInventoryCsvMock.mock.calls[0][1]
    expect(exportedRows).toHaveLength(3)
    expect(exportedRows.some((row) => row[0] === 'SKU-A' && row[3] === 2.5)).toBe(true)
    expect(exportedRows.some((row) => row[0] === 'SKU-B' && row[3] === 1)).toBe(true)
  })

  it('refreshes lot KPIs, distribution table, recent activity, and CSV export after Adjust inventory', async () => {
    let onHand = 5
    let postedAdjustBody: Record<string, unknown> | null = null
    const movements: Array<Record<string, unknown>> = []

    apiCallMock.mockImplementation(async (url, init) => {
      const parsed = new URL(url, 'http://localhost')
      if (parsed.pathname === '/api/wms/inventory/adjust' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { delta: number; lotId?: string }
        postedAdjustBody = body
        onHand += body.delta
        movements.unshift({
          id: 'mov-lot-1',
          warehouse_id: WAREHOUSE_ID,
          warehouse_code: 'MAIN',
          warehouse_name: 'Main Warehouse',
          location_to_id: LOCATION_ID,
          location_to_code: 'A-01-03',
          catalog_variant_id: VARIANT_A_ID,
          lot_id: LOT_ID,
          quantity: body.delta,
          type: 'adjust',
          reason_code: 'correction',
          performed_at: '2026-12-26T12:05:00Z',
        })
        return { ok: true, status: 200, response: new Response(null, { status: 200 }), result: { ok: true, movementId: 'mov-lot-1' } }
      }
      if (parsed.pathname === '/api/wms/lots') {
        return paged([{ id: LOT_ID, lot_number: 'LOT-7958', catalog_variant_id: VARIANT_A_ID, sku: 'SKU-A', status: 'available' }])
      }
      if (parsed.pathname === '/api/wms/warehouses') {
        return paged([{ id: WAREHOUSE_ID, code: 'MAIN', name: 'Main Warehouse' }])
      }
      if (parsed.pathname === '/api/wms/catalog-variant-labels') {
        return paged([{ id: VARIANT_A_ID, sku: 'SKU-A', name: 'Variant A' }])
      }
      if (parsed.pathname === '/api/wms/inventory/balances') {
        return paged([
          {
            id: 'bal-lot',
            warehouse_id: WAREHOUSE_ID,
            warehouse_code: 'MAIN',
            warehouse_name: 'Main Warehouse',
            location_id: LOCATION_ID,
            location_code: 'A-01-03',
            location_type: 'bin',
            catalog_variant_id: VARIANT_A_ID,
            lot_id: LOT_ID,
            quantity_on_hand: onHand,
            quantity_reserved: 0,
            quantity_allocated: 0,
            quantity_available: onHand,
          },
        ])
      }
      if (parsed.pathname === '/api/wms/inventory/movements') {
        return paged([...movements])
      }
      return paged([])
    })

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    renderWithProviders(<WmsLotDetailPage lotId={LOT_ID} />, { queryClient })

    expect(await screen.findByText('5 units')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Adjust stock' }))
    expect(await screen.findByDisplayValue('LOT-7958')).toBeTruthy()
    fireEvent.change(screen.getByPlaceholderText('Select warehouse'), { target: { value: WAREHOUSE_ID } })
    fireEvent.change(screen.getByPlaceholderText('Select location'), { target: { value: LOCATION_ID } })
    fireEvent.click(screen.getByRole('button', { name: 'Correction' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save adjustment' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(postedAdjustBody).toMatchObject({ lotId: LOT_ID, delta: 1 })
    expect(await screen.findByText('6 units')).toBeTruthy()
    expect(screen.getByText('Adjusted +1× LOT-7958')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }))
    await waitFor(() => expect(downloadInventoryCsvMock).toHaveBeenCalledTimes(1))
    const exportedRows = downloadInventoryCsvMock.mock.calls[0][1]
    expect(exportedRows).toHaveLength(2)
    expect(exportedRows[1][1]).toBe('A-01-03')
    expect(exportedRows[1][2]).not.toBe('—')
    expect(exportedRows[1][3]).toBe(6)
  })
})
