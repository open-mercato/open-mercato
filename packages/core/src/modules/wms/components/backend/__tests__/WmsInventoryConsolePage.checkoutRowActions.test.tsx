/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { InventoryReservationsSection } from '../WmsInventoryConsolePage'

const apiCallMock = jest.fn()

type MockColumn = {
  id?: string
  accessorKey?: string
  header?: React.ReactNode
  cell?: (context: { row: { original: Record<string, unknown> } }) => React.ReactNode
}

type MockRowActionItem = { id?: string; label: string }

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: jest.fn() }),
  usePathname: () => '/backend/wms/inventory',
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: (props: {
    title: string
    columns: MockColumn[]
    data: Array<Record<string, unknown> & { id: string }>
    rowActions?: (row: Record<string, unknown>) => React.ReactNode
  }) => (
    <table aria-label={props.title}>
      <tbody>
        {props.data.map((row) => (
          <tr key={row.id} data-testid={`row-${row.id}`}>
            {props.columns.map((column) => (
              <td key={column.id ?? column.accessorKey} data-column={column.id ?? column.accessorKey}>
                {column.cell ? column.cell({ row: { original: row } }) : null}
              </td>
            ))}
            <td data-column="actions">{props.rowActions ? props.rowActions(row) : null}</td>
          </tr>
        ))}
      </tbody>
    </table>
  ),
}))

jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ items }: { items: MockRowActionItem[] }) => (
    <ul>
      {items.map((item) => (
        <li key={item.id ?? item.label} data-action-id={item.id}>
          {item.label}
        </li>
      ))}
    </ul>
  ),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('../ReleaseReservationDialog', () => ({ ReleaseReservationDialog: () => null }))

const access: Parameters<typeof InventoryReservationsSection>[0]['access'] = {
  loading: false,
  organizationId: 'org-1',
  tenantId: 'tenant-1',
  userId: 'user-1',
  scopeReady: true,
  canAdjust: false,
  canManage: true,
  canReceive: false,
  canManageAsn: false,
  canManagePutaway: false,
  canCycleCount: false,
  canImport: false,
  canMove: false,
  canRelease: true,
  canReserve: true,
  canAllocate: true,
  canManageLocations: false,
  canManageWarehouses: false,
  canManageZones: false,
  canManageLots: false,
}

function page<T>(items: T[]) {
  return { ok: true, result: { items, total: items.length, totalPages: 1 } }
}

function actionIds(rowId: string): string[] {
  const cell = screen.getByTestId(`row-${rowId}`).querySelector<HTMLElement>('[data-column="actions"]')
  if (!cell) throw new Error('[internal] row actions cell not rendered')
  return Array.from(cell.querySelectorAll<HTMLElement>('[data-action-id]')).map((item) => item.dataset.actionId ?? '')
}

describe('WMS inventory console row actions on checkout reservations', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
    apiCallMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/wms/inventory/reservations')) {
        return page([
          { id: 'res-checkout', catalog_variant_id: 'var-1', quantity: 2, source_type: 'checkout', source_id: 'session-1', status: 'active', allocation_state: 'reserved' },
          { id: 'res-manual', catalog_variant_id: 'var-1', quantity: 3, source_type: 'manual', source_id: 'manual-1', status: 'active', allocation_state: 'reserved' },
        ])
      }
      return page([])
    })
  })

  it('offers no allocate or release action on a checkout row, and both on an active manual row', async () => {
    renderWithProviders(<InventoryReservationsSection access={access} />)

    await waitFor(() => expect(screen.getByTestId('row-res-checkout')).toBeTruthy())
    expect(actionIds('res-checkout')).toEqual([])
    expect(actionIds('res-manual')).toEqual(['allocate', 'release'])
  })

  it('shows the translated checkout label in the source type column', async () => {
    renderWithProviders(<InventoryReservationsSection access={access} />)

    await waitFor(() => expect(screen.getByTestId('row-res-checkout')).toBeTruthy())
    const sourceTypeCell = screen
      .getByTestId('row-res-checkout')
      .querySelector<HTMLElement>('[data-column="source_type"]')
    if (!sourceTypeCell) throw new Error('[internal] source type cell not rendered')
    expect(within(sourceTypeCell).getByText('Checkout')).toBeTruthy()
    expect(sourceTypeCell.textContent).not.toBe('checkout')
  })
})
