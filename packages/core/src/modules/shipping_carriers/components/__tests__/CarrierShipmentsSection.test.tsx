/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { CarrierShipmentsSection } from '../CarrierShipmentsSection'
import OrderCarrierShipmentsWidget from '../../widgets/injection/order-carrier-shipments/widget.client'

const mockFetchCarrierShipments = jest.fn()
let mockScopeVersion = 0
let mockFeatureGrants: { grantedFeatures: string[]; hasAclSource: boolean; isReady: boolean } = {
  grantedFeatures: ['shipping_carriers.view'],
  hasAclSource: true,
  isReady: true,
}

jest.mock('../../lib/shipment-wizard/hooks/shipmentApi', () => ({
  fetchCarrierShipments: (...args: unknown[]) => mockFetchCarrierShipments(...args),
}))

const stableTranslate = (_key: string, fallback?: string, params?: Record<string, string | number>) => {
  let text = fallback ?? _key
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replace(`{${k}}`, String(v))
    }
  }
  return text
}

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => stableTranslate,
  useLocale: () => 'en',
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => mockScopeVersion,
}))

jest.mock('@open-mercato/ui/backend/injection/useWidgetFeatureGrants', () => ({
  useWidgetFeatureGrants: () => mockFeatureGrants,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ columns, data, emptyState, pagination }: any) => (
    <div data-testid="mock-data-table">
      {data.length === 0 ? (
        emptyState
      ) : (
        <table>
          <thead>
            <tr>
              {columns.map((col: any) => (
                <th key={col.accessorKey}>{col.header}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.map((row: any) => (
              <tr key={row.id}>
                {columns.map((col: any) => (
                  <td key={col.accessorKey}>
                    {col.cell ? col.cell({ row: { original: row } }) : row[col.accessorKey]}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {pagination ? (
        <button type="button" onClick={() => pagination.onPageChange(pagination.page + 1)}>
          Next page ({pagination.page}/{pagination.totalPages})
        </button>
      ) : null}
    </div>
  ),
}))

const ORDER_ID = '44444444-4444-4444-8444-444444444444'
const SECOND_ORDER_ID = '55555555-5555-4555-8555-555555555555'

describe('CarrierShipmentsSection', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockScopeVersion = 0
    mockFeatureGrants = {
      grantedFeatures: ['shipping_carriers.view'],
      hasAclSource: true,
      isReady: true,
    }
  })

  it('renders carrier shipment summaries including cancelled dispatches and paginates', async () => {
    mockFetchCarrierShipments
      .mockResolvedValueOnce({
        ok: true,
        items: [
          {
            id: 'ship-1',
            orderId: ORDER_ID,
            providerKey: 'mock_carrier',
            carrierShipmentId: 'ref-1',
            trackingNumber: 'TRACK-0001-LONG-REF',
            status: 'cancelled',
            createdAt: '2026-11-20T10:00:00.000Z',
            updatedAt: '2026-11-20T10:05:00.000Z',
          },
        ],
        total: 25,
        page: 1,
        pageSize: 20,
        totalPages: 2,
      })
      .mockResolvedValueOnce({
        ok: true,
        items: [
          {
            id: 'ship-2',
            orderId: ORDER_ID,
            providerKey: 'mock_carrier',
            carrierShipmentId: 'ref-2',
            trackingNumber: 'TRACK-0002',
            status: 'delivered',
            createdAt: '2026-11-19T10:00:00.000Z',
            updatedAt: '2026-11-19T10:05:00.000Z',
          },
        ],
        total: 25,
        page: 2,
        pageSize: 20,
        totalPages: 2,
      })

    render(<CarrierShipmentsSection orderId={ORDER_ID} />)

    expect(screen.getByText('Loading carrier shipments…')).toBeTruthy()
    await waitFor(() => expect(screen.getByText('TRACK-0001-LONG-REF')).toBeTruthy())
    expect(screen.getByText('mock carrier')).toBeTruthy()
    expect(screen.getByText('cancelled')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Next page (1/2)' }))
    await waitFor(() => expect(screen.getByText('TRACK-0002')).toBeTruthy())
    expect(mockFetchCarrierShipments).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ orderId: ORDER_ID, page: 2, pageSize: 20 }),
    )
  })

  it('shows empty state when an order has no carrier shipments', async () => {
    mockFetchCarrierShipments.mockResolvedValueOnce({
      ok: true,
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
      totalPages: 0,
    })

    render(<CarrierShipmentsSection orderId={ORDER_ID} />)

    await waitFor(() => expect(screen.getByText('No carrier shipments for this order.')).toBeTruthy())
  })

  it('shows a retryable error state and reloads on Retry', async () => {
    mockFetchCarrierShipments
      .mockResolvedValueOnce({ ok: false, error: 'Failed' })
      .mockResolvedValueOnce({
        ok: true,
        items: [
          {
            id: 'ship-retry',
            orderId: ORDER_ID,
            providerKey: 'mock_carrier',
            carrierShipmentId: 'ref-retry',
            trackingNumber: 'TRACK-RETRY',
            status: 'label_created',
            createdAt: '2026-11-20T10:00:00.000Z',
            updatedAt: '2026-11-20T10:00:00.000Z',
          },
        ],
        total: 1,
        page: 1,
        pageSize: 20,
        totalPages: 1,
      })

    render(<CarrierShipmentsSection orderId={ORDER_ID} />)

    await waitFor(() => expect(screen.getByText('Could not load carrier shipments.')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    await waitFor(() => expect(screen.getByText('TRACK-RETRY')).toBeTruthy())
    expect(mockFetchCarrierShipments).toHaveBeenCalledTimes(2)
  })

  it('ignores stale responses when orderId changes', async () => {
    let resolveFirst!: (value: unknown) => void
    mockFetchCarrierShipments
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve }))
      .mockResolvedValueOnce({
        ok: true,
        items: [
          {
            id: 'ship-second',
            orderId: SECOND_ORDER_ID,
            providerKey: 'mock_carrier',
            carrierShipmentId: 'ref-second',
            trackingNumber: 'TRACK-SECOND',
            status: 'in_transit',
            createdAt: '2026-11-20T12:00:00.000Z',
            updatedAt: '2026-11-20T12:00:00.000Z',
          },
        ],
        total: 1,
        page: 1,
        pageSize: 20,
        totalPages: 1,
      })

    const { rerender } = render(<CarrierShipmentsSection orderId={ORDER_ID} />)
    rerender(<CarrierShipmentsSection orderId={SECOND_ORDER_ID} />)

    await waitFor(() => expect(screen.getByText('TRACK-SECOND')).toBeTruthy())

    resolveFirst({
      ok: true,
      items: [
        {
          id: 'ship-first',
          orderId: ORDER_ID,
          providerKey: 'mock_carrier',
          carrierShipmentId: 'ref-first',
          trackingNumber: 'TRACK-STALE',
          status: 'label_created',
          createdAt: '2026-11-20T08:00:00.000Z',
          updatedAt: '2026-11-20T08:00:00.000Z',
        },
      ],
      total: 1,
      page: 1,
      pageSize: 20,
      totalPages: 1,
    })

    await waitFor(() => expect(screen.queryByText('TRACK-STALE')).toBeNull())
    expect(screen.getByText('TRACK-SECOND')).toBeTruthy()
  })
})

describe('OrderCarrierShipmentsWidget', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockFetchCarrierShipments.mockResolvedValue({
      ok: true,
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
      totalPages: 0,
    })
  })

  it('renders nothing and sends no read request when user lacks view and manage permissions', () => {
    mockFeatureGrants = {
      grantedFeatures: ['sales.orders.view'],
      hasAclSource: true,
      isReady: true,
    }

    const { container } = render(
      <OrderCarrierShipmentsWidget context={{ documentId: ORDER_ID }} data={{ id: ORDER_ID }} />,
    )
    expect(container.firstChild).toBeNull()
    expect(mockFetchCarrierShipments).not.toHaveBeenCalled()
  })

  it('renders and fetches when user holds shipping_carriers.manage without shipping_carriers.view', async () => {
    mockFeatureGrants = {
      grantedFeatures: ['shipping_carriers.manage'],
      hasAclSource: true,
      isReady: true,
    }

    render(
      <OrderCarrierShipmentsWidget context={{ documentId: ORDER_ID }} data={{ id: ORDER_ID }} />,
    )
    await waitFor(() => expect(mockFetchCarrierShipments).toHaveBeenCalledWith(
      expect.objectContaining({ orderId: ORDER_ID }),
    ))
  })
})
