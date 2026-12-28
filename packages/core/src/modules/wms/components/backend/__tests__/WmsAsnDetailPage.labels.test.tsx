/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, screen, waitFor } from '@testing-library/react'
import { QueryClient } from '@tanstack/react-query'
import { ForbiddenError } from '@open-mercato/ui/backend/utils/api'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import WmsAsnDetailPage from '../WmsAsnDetailPage'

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

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: jest.fn(), retryLastMutation: jest.fn() }),
}))

jest.mock('../useWmsInventoryMutationAccess', () => ({
  useWmsInventoryMutationAccess: () => ({
    loading: false,
    organizationId: 'org-1',
    tenantId: 'tenant-1',
    userId: 'user-1',
    scopeReady: true,
    canAdjust: false,
    canManageAsn: false,
    canManagePutaway: false,
    canMove: false,
    canReceive: false,
  }),
}))

jest.mock('../ReceiveAsnLineDialog', () => ({ ReceiveAsnLineDialog: () => null }))

const ASN_ID = '1f0c2d3e-0000-4000-8000-000000000010'
const WAREHOUSE_ID = '7b1e4c55-0000-4000-8000-000000000011'
const VARIANT_ID = '5acafbd2-0000-4000-8000-000000000001'
const VARIANT_ID_2 = '5acafbd2-0000-4000-8000-000000000004'
const STAGING_ID = '885fd76f-0000-4000-8000-000000000002'
const STAGING_ID_2 = '885fd76f-0000-4000-8000-000000000005'

const LOCATION_CODES: Record<string, string> = {
  [STAGING_ID]: 'DOCK-01',
  [STAGING_ID_2]: 'STG-02',
}
const VARIANT_SKUS: Record<string, string> = {
  [VARIANT_ID]: 'LO-SENS-IND-5M',
  [VARIANT_ID_2]: 'LO-VALVE-24V',
}
const WAREHOUSE_NAMES: Record<string, string> = { [WAREHOUSE_ID]: 'Main Warehouse' }

function pagedResult<T>(items: T[]) {
  return { ok: true, status: 200, result: { items, total: items.length, totalPages: 1 } }
}

function idsParam(url: string): string[] {
  const params = new URLSearchParams(url.split('?')[1])
  const ids = params.get('ids')
  if (ids) return ids.split(',').filter(Boolean)
  const id = params.get('id')
  return id ? [id] : []
}

type ApiOverrides = {
  variant?: (ids: string[]) => unknown
  location?: (url: string) => unknown
  lines?: Array<Record<string, unknown>>
}

function mockApi(overrides: ApiOverrides = {}) {
  let headerVersion = 0
  const lines = overrides.lines ?? [
    {
      id: 'line-1',
      asn_id: ASN_ID,
      catalog_variant_id: VARIANT_ID,
      expected_qty: 3,
      received_qty: 0,
      target_staging_location_id: STAGING_ID,
      updated_at: '2026-12-14T10:00:01.000Z',
    },
  ]
  apiCallMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/wms/asns')) {
      headerVersion += 1
      return pagedResult([
        {
          id: ASN_ID,
          warehouse_id: WAREHOUSE_ID,
          status: 'in_transit',
          reference_number: 'ASN-LBL-1',
          updated_at: `2026-12-14T10:00:0${headerVersion}.000Z`,
        },
      ])
    }
    if (url.startsWith('/api/wms/receiving-lines')) {
      return pagedResult(lines)
    }
    if (url.startsWith('/api/wms/catalog-variant-labels')) {
      const requested = idsParam(url)
      if (overrides.variant) return overrides.variant(requested)
      return pagedResult(
        requested
          .filter((id) => VARIANT_SKUS[id])
          .map((id) => ({ id, sku: VARIANT_SKUS[id] })),
      )
    }
    if (url.startsWith('/api/wms/warehouses')) {
      return pagedResult(
        idsParam(url)
          .filter((id) => WAREHOUSE_NAMES[id])
          .map((id) => ({ id, name: WAREHOUSE_NAMES[id] })),
      )
    }
    if (url.startsWith('/api/wms/locations')) {
      if (overrides.location) {
        const overridden = overrides.location(url)
        if (overridden) return overridden
      }
      return pagedResult(
        idsParam(url)
          .filter((id) => LOCATION_CODES[id])
          .map((id) => ({ id, code: LOCATION_CODES[id] })),
      )
    }
    return pagedResult([])
  })
}

function calledUrls(prefix: string): string[] {
  return apiCallMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith(prefix))
}

function cell(rowId: string, columnId: string): HTMLElement {
  const element = screen.getByTestId(`row-${rowId}`).querySelector<HTMLElement>(`[data-column="${columnId}"]`)
  if (!element) throw new Error(`cell ${columnId} not rendered`)
  return element
}

function createQueryClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } })
}

describe('WMS ASN detail labels', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
  })

  it('keeps warehouse and location labels when the catalog variant lookup is forbidden', async () => {
    mockApi({
      variant: () => {
        throw new ForbiddenError('Forbidden', { requiredFeatures: ['catalog.products.view'] })
      },
    })
    const queryClient = createQueryClient()
    renderWithProviders(<WmsAsnDetailPage asnId={ASN_ID} />, { queryClient })

    await waitFor(() => expect(cell('line-1', 'staging').textContent).toBe('DOCK-01'))
    expect(screen.getByText('Main Warehouse')).toBeTruthy()
    expect(cell('line-1', 'variant').textContent).toBe(VARIANT_ID.slice(0, 8))
    expect(calledUrls('/api/wms/catalog-variant-labels')).toHaveLength(1)

    const headerCallsBefore = calledUrls('/api/wms/asns').length
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['wms-asn-detail', ASN_ID] })
    })
    await waitFor(() => expect(calledUrls('/api/wms/asns').length).toBeGreaterThan(headerCallsBefore))
    expect(calledUrls('/api/wms/catalog-variant-labels')).toHaveLength(1)
    expect(cell('line-1', 'staging').textContent).toBe('DOCK-01')
    expect(screen.getByText('Main Warehouse')).toBeTruthy()
  })

  it('sends each id only to its own lookup and does not repeat resolved lookups', async () => {
    mockApi()
    const queryClient = createQueryClient()
    renderWithProviders(<WmsAsnDetailPage asnId={ASN_ID} />, { queryClient })

    await waitFor(() => expect(cell('line-1', 'variant').textContent).toBe('LO-SENS-IND-5M'))
    await waitFor(() => expect(cell('line-1', 'staging').textContent).toBe('DOCK-01'))
    expect(screen.getByText('Main Warehouse')).toBeTruthy()

    const catalogUrls = calledUrls('/api/wms/catalog-variant-labels')
    const warehouseUrls = calledUrls('/api/wms/warehouses')
    const locationUrls = calledUrls('/api/wms/locations')
    expect(catalogUrls).toHaveLength(1)
    expect(catalogUrls[0]).toContain(VARIANT_ID)
    expect(warehouseUrls).toHaveLength(1)
    expect(warehouseUrls[0]).toContain(WAREHOUSE_ID)
    expect(locationUrls).toHaveLength(1)
    expect(locationUrls[0]).toContain(STAGING_ID)

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['wms-asn-detail', ASN_ID] })
    })
    await waitFor(() => expect(calledUrls('/api/wms/asns').length).toBeGreaterThan(1))
    expect(calledUrls('/api/wms/catalog-variant-labels')).toHaveLength(1)
    expect(calledUrls('/api/wms/warehouses')).toHaveLength(1)
    expect(calledUrls('/api/wms/locations')).toHaveLength(1)
  })

  it('retries a transiently failed location lookup after refetch with unchanged lines', async () => {
    let locationCallCount = 0
    mockApi({
      location: () => {
        locationCallCount += 1
        return locationCallCount === 1 ? { ok: false, status: 500, result: null } : null
      },
    })
    const queryClient = createQueryClient()
    renderWithProviders(<WmsAsnDetailPage asnId={ASN_ID} />, { queryClient })

    await waitFor(() => expect(cell('line-1', 'variant').textContent).toBe('LO-SENS-IND-5M'))
    await waitFor(() => expect(locationCallCount).toBe(1))
    expect(cell('line-1', 'staging').textContent).toBe(STAGING_ID.slice(0, 8))

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['wms-asn-detail', ASN_ID] })
    })
    await waitFor(() => expect(cell('line-1', 'staging').textContent).toBe('DOCK-01'))
    expect(calledUrls('/api/wms/locations').length).toBeGreaterThan(1)
  })

  it('batches variant and staging location labels across multiple receiving lines', async () => {
    mockApi({
      lines: [
        {
          id: 'line-1',
          asn_id: ASN_ID,
          catalog_variant_id: VARIANT_ID,
          expected_qty: 3,
          received_qty: 0,
          target_staging_location_id: STAGING_ID,
          updated_at: '2026-12-14T10:00:01.000Z',
        },
        {
          id: 'line-2',
          asn_id: ASN_ID,
          catalog_variant_id: VARIANT_ID_2,
          expected_qty: 5,
          received_qty: 0,
          target_staging_location_id: STAGING_ID_2,
          updated_at: '2026-12-14T10:00:02.000Z',
        },
      ],
    })
    const queryClient = createQueryClient()
    renderWithProviders(<WmsAsnDetailPage asnId={ASN_ID} />, { queryClient })

    await waitFor(() => expect(cell('line-1', 'variant').textContent).toBe('LO-SENS-IND-5M'))
    await waitFor(() => expect(cell('line-2', 'variant').textContent).toBe('LO-VALVE-24V'))
    await waitFor(() => expect(cell('line-1', 'staging').textContent).toBe('DOCK-01'))
    await waitFor(() => expect(cell('line-2', 'staging').textContent).toBe('STG-02'))

    const catalogUrls = calledUrls('/api/wms/catalog-variant-labels')
    const locationUrls = calledUrls('/api/wms/locations')
    expect(catalogUrls).toHaveLength(1)
    expect(idsParam(catalogUrls[0])).toEqual([VARIANT_ID, VARIANT_ID_2])
    expect(locationUrls).toHaveLength(1)
    expect(idsParam(locationUrls[0])).toEqual([STAGING_ID, STAGING_ID_2])
  })
})
