/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, screen, waitFor } from '@testing-library/react'
import { QueryClient } from '@tanstack/react-query'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import WmsAsnsListPage from '../WmsAsnsListPage'

const apiCallMock = jest.fn()

type MockColumn = {
  id?: string
  accessorKey?: string
  cell?: (context: { row: { original: Record<string, unknown> } }) => React.ReactNode
}

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}))

jest.mock('next/navigation', () => ({
  usePathname: () => '/backend/wms/asns',
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: (props: {
    columns: MockColumn[]
    data: Array<Record<string, unknown> & { id: string }>
  }) => (
    <table>
      <tbody>
        {props.data.map((row) => (
          <tr key={row.id} data-testid={`row-${row.id}`}>
            {props.columns.map((column) => (
              <td key={column.id ?? column.accessorKey} data-column={column.id ?? column.accessorKey}>
                {column.cell ? column.cell({ row: { original: row } }) : null}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  ),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('../useWmsInventoryMutationAccess', () => ({
  useWmsInventoryMutationAccess: () => ({
    loading: false,
    organizationId: 'org-1',
    tenantId: 'tenant-1',
    userId: 'user-1',
    scopeReady: true,
    canManageAsn: false,
    canManagePutaway: false,
  }),
}))

jest.mock('../CreateAsnDialog', () => ({ CreateAsnDialog: () => null }))

const WAREHOUSE_ID_1 = '7b1e4c55-0000-4000-8000-000000000011'
const WAREHOUSE_ID_2 = '7b1e4c55-0000-4000-8000-000000000012'
const WAREHOUSE_ID_3 = '7b1e4c55-0000-4000-8000-000000000013'

const WAREHOUSE_NAMES: Record<string, string> = {
  [WAREHOUSE_ID_1]: 'Main Warehouse',
  [WAREHOUSE_ID_2]: 'East Hub',
  [WAREHOUSE_ID_3]: 'West Dock',
}

function pagedResult<T>(items: T[]) {
  return { ok: true, status: 200, result: { items, total: items.length, totalPages: 1 } }
}

function idsParam(url: string): string[] {
  const params = new URLSearchParams(url.split('?')[1])
  return (params.get('ids') ?? '').split(',').filter(Boolean)
}

function warehouseLookupUrls(): string[] {
  return apiCallMock.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.startsWith('/api/wms/warehouses') && new URLSearchParams(url.split('?')[1]).has('ids'))
}

function cell(rowId: string, columnId: string): HTMLElement {
  const element = screen.getByTestId(`row-${rowId}`).querySelector<HTMLElement>(`[data-column="${columnId}"]`)
  if (!element) throw new Error(`cell ${columnId} not rendered`)
  return element
}

describe('WMS ASNs list warehouse labels', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
  })

  it('batches distinct warehouse IDs into a single /api/wms/warehouses?ids= request and skips already resolved IDs on refetch', async () => {
    apiCallMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/wms/asns')) {
        return pagedResult([
          { id: 'asn-1', reference_number: 'ASN-001', status: 'in_transit', warehouse_id: WAREHOUSE_ID_1 },
          { id: 'asn-2', reference_number: 'ASN-002', status: 'draft', warehouse_id: WAREHOUSE_ID_2 },
          { id: 'asn-3', reference_number: 'ASN-003', status: 'received', warehouse_id: WAREHOUSE_ID_1 },
          { id: 'asn-4', reference_number: 'ASN-004', status: 'closed', warehouse_id: WAREHOUSE_ID_3 },
        ])
      }
      if (url.startsWith('/api/wms/warehouses')) {
        const ids = idsParam(url)
        if (ids.length === 0) return pagedResult([])
        return pagedResult(
          ids
            .filter((id) => WAREHOUSE_NAMES[id])
            .map((id) => ({ id, name: WAREHOUSE_NAMES[id] })),
        )
      }
      return pagedResult([])
    })

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    renderWithProviders(<WmsAsnsListPage />, { queryClient })

    await waitFor(() => expect(cell('asn-1', 'warehouse').textContent).toBe('Main Warehouse'))
    expect(cell('asn-2', 'warehouse').textContent).toBe('East Hub')
    expect(cell('asn-3', 'warehouse').textContent).toBe('Main Warehouse')
    expect(cell('asn-4', 'warehouse').textContent).toBe('West Dock')

    const lookupUrls = warehouseLookupUrls()
    expect(lookupUrls).toHaveLength(1)
    expect(idsParam(lookupUrls[0])).toEqual([WAREHOUSE_ID_1, WAREHOUSE_ID_2, WAREHOUSE_ID_3])

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['wms-asns-list'] })
    })
    await waitFor(() =>
      expect(
        apiCallMock.mock.calls.filter(([url]) => String(url).startsWith('/api/wms/asns')).length,
      ).toBeGreaterThan(1),
    )
    expect(warehouseLookupUrls()).toHaveLength(1)
  })

  it('retries transiently failed warehouse label lookups on refetch', async () => {
    let lookupAttempts = 0
    apiCallMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/wms/asns')) {
        return pagedResult([
          { id: 'asn-1', reference_number: 'ASN-001', status: 'in_transit', warehouse_id: WAREHOUSE_ID_1 },
        ])
      }
      if (url.startsWith('/api/wms/warehouses')) {
        const ids = idsParam(url)
        if (ids.length === 0) return pagedResult([])
        lookupAttempts += 1
        if (lookupAttempts === 1) return { ok: false, status: 500, result: null }
        return pagedResult(
          ids
            .filter((id) => WAREHOUSE_NAMES[id])
            .map((id) => ({ id, name: WAREHOUSE_NAMES[id] })),
        )
      }
      return pagedResult([])
    })

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    renderWithProviders(<WmsAsnsListPage />, { queryClient })

    await waitFor(() => expect(lookupAttempts).toBe(1))
    expect(cell('asn-1', 'warehouse').textContent).toBe(WAREHOUSE_ID_1.slice(0, 8))

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['wms-asns-list'] })
    })
    await waitFor(() => expect(cell('asn-1', 'warehouse').textContent).toBe('Main Warehouse'))
    expect(warehouseLookupUrls()).toHaveLength(2)
  })
})
