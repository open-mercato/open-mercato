/**
 * @jest-environment jsdom
 *
 * Regression test for issue #4521: a cancelled sales order must not offer "Re-run reservation",
 * because a cancelled order cannot hold a live stock reservation.
 */
import * as React from 'react'
import '@testing-library/jest-dom'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { loadWarehouseOptions } from '@open-mercato/core/modules/wms/components/backend/wmsLookupLoaders'
import { emitSalesDocumentDataRefresh } from '@open-mercato/core/modules/sales/lib/frontend/documentDataEvents'
import SalesOrderStockContextWidget, { type SalesOrderRecord } from '../widget.client'

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}))
jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh: jest.fn() }) }))
jest.mock('lucide-react', () => {
  const IconStub = () => null
  return new Proxy(
    { __esModule: true },
    { get: (target, prop) => (prop in target ? (target as Record<string | symbol, unknown>)[prop] : IconStub) },
  )
})
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
}))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeDetail: () => ({ organizationId: 'parent-org', tenantId: 'tenant-1' }),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))
jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({ raiseCrudError: jest.fn() }))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: jest.fn(async ({ operation, onSuccess }: {
      operation: () => Promise<void>
      onSuccess?: () => void
    }) => {
      await operation()
      onSuccess?.()
    }),
    retryLastMutation: jest.fn(),
  }),
}))
jest.mock('@open-mercato/ui/backend/inputs/ComboboxInput', () => ({
  ComboboxInput: ({ onChange, loadSuggestions, disabled, value }: {
    onChange: (value: string) => void
    loadSuggestions: (query: string) => Promise<unknown>
    disabled: boolean
    value: string
  }) => (
    <>
      <input aria-label="Selected warehouse" readOnly value={value} />
      <button type="button" disabled={disabled} onClick={() => onChange('warehouse-2')}>Select warehouse</button>
      <button type="button" disabled={disabled} onClick={() => onChange('warehouse-1')}>Assign warehouse</button>
      <button type="button" disabled={disabled} onClick={() => onChange('')}>Clear warehouse</button>
      <button type="button" disabled={disabled} onClick={() => void loadSuggestions('fixture')}>Search warehouses</button>
    </>
  ),
}))
jest.mock('@open-mercato/core/modules/wms/components/backend/useWmsInventoryMutationAccess', () => ({
  useWmsInventoryMutationAccess: () => ({ canRelease: true, canAdjust: true }),
}))
jest.mock('@open-mercato/core/modules/wms/components/backend/wmsLookupLoaders', () => ({ loadWarehouseOptions: jest.fn(async () => []) }))
jest.mock('@open-mercato/core/modules/wms/components/backend/inventoryMutationLoaders', () => ({
  resolveCatalogVariantLabel: jest.fn(async () => null),
  resolveWarehouseLabel: jest.fn(async () => null),
}))
jest.mock('@open-mercato/core/modules/wms/components/backend/ReleaseReservationDialog', () => ({
  ReleaseReservationDialog: ({ open, onSuccess }: { open: boolean; onSuccess?: () => void }) =>
    open ? <button type="button" onClick={() => onSuccess?.()}>Confirm release</button> : null,
}))
jest.mock('@open-mercato/core/modules/sales/lib/frontend/documentDataEvents', () => ({
  emitSalesDocumentDataRefresh: jest.fn(),
}))

function renderWidget(status: string | null, scope: Partial<SalesOrderRecord> = {
  organizationId: 'parent-org',
  tenantId: 'tenant-1',
}) {
  const data: SalesOrderRecord = {
    id: 'order-1',
    status,
    _wms: { reservationSummary: { status: 'unreserved', reservationIds: [] }, stockSummary: [] },
    ...scope,
  }
  return render(<SalesOrderStockContextWidget {...({ data } as never)} />)
}

describe('SalesOrderStockContextWidget on a cancelled order (issue #4521)', () => {
  it('hides "Re-run reservation" when the order is cancelled', () => {
    renderWidget('canceled')
    expect(screen.queryByRole('button', { name: /Re-run reservation/ })).not.toBeInTheDocument()
  })

  it('keeps "Re-run reservation" for an active order', () => {
    renderWidget('confirmed')
    expect(screen.getByRole('button', { name: /Re-run reservation/ })).toBeInTheDocument()
  })

  it.each([{ fulfillmentStatus: 'fulfilled' }, { fulfillment_status: 'cancelled' }, { status: 'fulfilled' }])(
    'hides the retry for a terminal order %p',
    (status) => {
      renderWidget('confirmed', { organizationId: 'parent-org', tenantId: 'tenant-1', ...status })
      expect(screen.queryByRole('button', { name: /Re-run reservation/ })).not.toBeInTheDocument()
    },
  )

  it('distinguishes excess holds from missing conversions and reports the result of a manual retry', async () => {
    jest.mocked(apiCall).mockResolvedValueOnce({
      ok: true, status: 200, result: { ok: true, status: 'partially_reserved', unitMismatch: true },
    } as never)
    renderWidget('on_hold', {
      organizationId: 'parent-org',
      tenantId: 'tenant-1',
      _wms: {
        reservationSummary: { status: 'partially_reserved' },
        stockSummary: [
          { catalogVariantId: 'A', excess: '2' },
          { catalogVariantId: 'B', unitMismatch: true },
        ],
      },
    })
    expect(screen.getByText('Excess held for this order 2')).toBeInTheDocument()
    expect(screen.getByText('Check the conversion to the warehouse stock unit.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Re-run reservation/ }))
    await waitFor(() => expect(flash).toHaveBeenCalledWith('Check the conversion to the warehouse stock unit.', 'warning'))
  })

  it.each([
    ['fully_reserved', 'success'],
    ['partially_reserved', 'warning'],
    ['unreserved', 'warning'],
  ])('reports %s after the retry', async (status, kind) => {
    jest.mocked(apiCall).mockResolvedValueOnce({ ok: true, status: 200, result: { ok: true, status } } as never)
    renderWidget('confirmed')
    fireEvent.click(screen.getByRole('button', { name: /Re-run reservation/ }))
    await waitFor(() => expect(flash).toHaveBeenCalledWith(status, kind))
  })

  it('refreshes the open sales order document after re-running a reservation (#11526)', async () => {
    jest.mocked(apiCall).mockResolvedValueOnce({ ok: true, status: 200, result: { ok: true } } as never)
    jest.mocked(emitSalesDocumentDataRefresh).mockClear()

    renderWidget('confirmed')
    fireEvent.click(screen.getByRole('button', { name: /Re-run reservation/ }))

    await waitFor(() => {
      expect(emitSalesDocumentDataRefresh).toHaveBeenCalledWith({
        documentId: 'order-1',
        kind: 'order',
      })
    })
  })

  it('refreshes the open sales order document after releasing a reservation (#11526)', async () => {
    jest.mocked(emitSalesDocumentDataRefresh).mockClear()
    const data: SalesOrderRecord = {
      id: 'order-1',
      status: 'confirmed',
      _wms: {
        reservationSummary: {
          status: 'fully_reserved',
          reservationIds: ['res-1'],
          reservations: [{ id: 'res-1', reservationLabel: 'SKU-1 · Main · 3', quantity: '3' }],
        },
        stockSummary: [],
      },
    }
    render(<SalesOrderStockContextWidget {...({ data } as never)} />)

    fireEvent.click(screen.getByRole('button', { name: /Release/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm release' }))

    expect(emitSalesDocumentDataRefresh).toHaveBeenCalledWith({
      documentId: 'order-1',
      kind: 'order',
    })
  })

  it('refreshes the open sales order document after saving warehouse assignment', async () => {
    jest.mocked(apiCall).mockResolvedValueOnce({ ok: true, status: 200, result: { ok: true } } as never)
    jest.mocked(emitSalesDocumentDataRefresh).mockClear()

    renderWidget('confirmed')
    fireEvent.click(screen.getByRole('button', { name: 'Select warehouse' }))

    await waitFor(() => {
      expect(emitSalesDocumentDataRefresh).toHaveBeenCalledWith({
        documentId: 'order-1',
        kind: 'order',
      })
    })
  })
})

describe('SalesOrderStockContextWidget mutation scope', () => {
  const mockApiCall = jest.mocked(apiCall)

  beforeEach(() => {
    mockApiCall.mockClear()
    mockApiCall.mockImplementation(async () => ({
      ok: true,
      result: { assignment: null, canManageAssignment: true },
      status: 200,
      response: {} as Response,
      cacheStatus: null,
    }))
  })

  it.each([
    ['Assign warehouse', 'PUT', 'warehouse-assignment', { warehouseId: 'warehouse-1' }],
    ['Clear warehouse', 'DELETE', 'warehouse-assignment', {}],
    ['Re-run reservation', 'POST', 're-run-reservation', {}],
  ] as const)('uses the record scope for %s', async (name, method, endpoint, payload) => {
    renderWidget('confirmed', { organizationId: 'child-org', tenantId: 'tenant-1' })
    const action = await screen.findByRole('button', { name })
    await waitFor(() => expect(action).toBeEnabled())
    fireEvent.click(action)

    await waitFor(() => expect(mockApiCall).toHaveBeenCalledWith(
      `/api/wms/sales-orders/order-1/${endpoint}`,
      expect.objectContaining({
        method,
        body: JSON.stringify({ organizationId: 'child-org', tenantId: 'tenant-1', ...payload }),
      }),
    ))
  })

  it('accepts snake-case record scope', async () => {
    renderWidget('confirmed', { organization_id: 'child-org', tenant_id: 'tenant-1' })
    fireEvent.click(await screen.findByRole('button', { name: 'Re-run reservation' }))

    await waitFor(() => expect(mockApiCall).toHaveBeenCalledWith(
      '/api/wms/sales-orders/order-1/re-run-reservation',
      expect.objectContaining({
        body: JSON.stringify({ organizationId: 'child-org', tenantId: 'tenant-1' }),
      }),
    ))
  })

  it('loads the persisted child assignment and scopes warehouse suggestions to the order', async () => {
    mockApiCall.mockResolvedValueOnce({
      ok: true,
      result: {
        assignment: { warehouseId: 'child-warehouse', warehouseName: 'Child warehouse' },
        canManageAssignment: true,
      },
      status: 200,
      response: {} as Response,
      cacheStatus: null,
    })
    renderWidget('confirmed', { organizationId: 'child-org', tenantId: 'tenant-1' })

    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Selected warehouse' })).toHaveValue('child-warehouse'))
    expect(mockApiCall).toHaveBeenCalledWith(
      '/api/wms/sales-orders/order-1/warehouse-assignment?organizationId=child-org',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Search warehouses' }))
    expect(loadWarehouseOptions).toHaveBeenCalledWith('fixture', 'child-org')
  })

  it('displays the scoped assignment without editing controls when the order grants are read-only', async () => {
    mockApiCall.mockResolvedValueOnce({
      ok: true,
      result: {
        assignment: { warehouseId: 'child-warehouse', warehouseName: 'Child warehouse' },
        canManageAssignment: false,
      },
      status: 200,
      response: {} as Response,
      cacheStatus: null,
    })
    renderWidget('confirmed', { organizationId: 'child-org', tenantId: 'tenant-1' })

    expect(await screen.findByText('Child warehouse')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Assign warehouse' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Re-run reservation' })).not.toBeInTheDocument()
  })

  it('keeps the picker unavailable when the scoped assignment cannot be loaded', async () => {
    mockApiCall.mockResolvedValueOnce({
      ok: false,
      result: null,
      status: 500,
      response: {} as Response,
      cacheStatus: null,
    })
    renderWidget('confirmed', { organizationId: 'child-org', tenantId: 'tenant-1' })

    expect(await screen.findByRole('alert')).toHaveTextContent('Internal server error')
    expect(screen.queryByRole('button', { name: 'Assign warehouse' })).not.toBeInTheDocument()
  })

  it('keeps mutation controls unavailable without an order organization', () => {
    renderWidget('confirmed', { tenantId: 'tenant-1' })

    expect(screen.queryByRole('button', { name: 'Assign warehouse' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Re-run reservation' })).not.toBeInTheDocument()
    expect(mockApiCall).not.toHaveBeenCalled()
  })
})
