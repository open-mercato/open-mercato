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
    runMutation: ({ operation }: { operation: () => Promise<void> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))
jest.mock('@open-mercato/ui/backend/inputs/ComboboxInput', () => ({
  ComboboxInput: ({ onChange }: { onChange: (value: string) => void }) => (
    <>
      <button onClick={() => onChange('warehouse-1')}>Assign warehouse</button>
      <button onClick={() => onChange('')}>Clear warehouse</button>
    </>
  ),
}))
jest.mock('../../../../components/backend/useWmsInventoryMutationAccess', () => ({
  useWmsInventoryMutationAccess: () => ({ canRelease: true, canAdjust: true }),
}))
jest.mock('../../../../components/backend/wmsLookupLoaders', () => ({ loadWarehouseOptions: jest.fn(async () => []) }))
jest.mock('../../../../components/backend/inventoryMutationLoaders', () => ({
  resolveCatalogVariantLabel: jest.fn(async () => null),
  resolveWarehouseLabel: jest.fn(async () => null),
}))
jest.mock('../../../../components/backend/ReleaseReservationDialog', () => ({ ReleaseReservationDialog: () => null }))

function renderWidget(status: string | null, scope: Partial<SalesOrderRecord> = {
  organizationId: 'child-org',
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
})

describe('SalesOrderStockContextWidget mutation scope', () => {
  const mockApiCall = jest.mocked(apiCall)

  beforeEach(() => {
    mockApiCall.mockClear()
    mockApiCall.mockImplementation(async () => ({
      ok: true,
      result: null,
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
    fireEvent.click(screen.getByRole('button', { name }))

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
    fireEvent.click(screen.getByRole('button', { name: 'Re-run reservation' }))

    await waitFor(() => expect(mockApiCall).toHaveBeenCalledWith(
      '/api/wms/sales-orders/order-1/re-run-reservation',
      expect.objectContaining({
        body: JSON.stringify({ organizationId: 'child-org', tenantId: 'tenant-1' }),
      }),
    ))
  })

  it('keeps mutation controls unavailable without an order organization', () => {
    renderWidget('confirmed', { tenantId: 'tenant-1' })

    expect(screen.queryByRole('button', { name: 'Assign warehouse' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Re-run reservation' })).not.toBeInTheDocument()
    expect(mockApiCall).not.toHaveBeenCalled()
  })
})
