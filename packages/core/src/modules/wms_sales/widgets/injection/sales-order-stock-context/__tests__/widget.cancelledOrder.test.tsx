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
  useOrganizationScopeDetail: () => ({ organizationId: 'org-1', tenantId: 'tenant-1' }),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))
jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({ raiseCrudError: jest.fn() }))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: jest.fn(async ({ operation }: { operation: () => Promise<void> }) => {
      await operation()
    }),
    retryLastMutation: jest.fn(),
  }),
}))
jest.mock('@open-mercato/ui/backend/inputs/ComboboxInput', () => ({
  ComboboxInput: ({ onChange }: { onChange: (value: string) => void }) => (
    <button type="button" onClick={() => onChange('warehouse-2')}>Select warehouse</button>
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

function renderWidget(status: string | null) {
  const data: SalesOrderRecord = {
    id: 'order-1',
    status,
    _wms: { reservationSummary: { status: 'unreserved', reservationIds: [] }, stockSummary: [] },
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
