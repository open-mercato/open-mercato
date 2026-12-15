/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import { SalesReturnsSection } from '../ReturnsSection'

const mockApiCall = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  withScopedApiRequestHeaders: (_headers: unknown, run: () => unknown) => run(),
}))

jest.mock('@open-mercato/ui/backend/utils/optimisticLock', () => ({
  buildOptimisticLockHeader: () => ({}),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  deleteCrud: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn(), ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeDetail: () => ({ organizationId: 'org-1', tenantId: 'tenant-1' }),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
  useLocale: () => 'en',
}))

jest.mock('@open-mercato/core/modules/sales/lib/frontend/documentTotalsEvents', () => ({
  emitSalesDocumentTotalsRefresh: jest.fn(),
  subscribeSalesDocumentTotalsRefresh: () => () => undefined,
}))

jest.mock('../ReturnDialog', () => ({
  ReturnDialog: () => null,
}))

jest.mock('../ReturnEditDialog', () => ({
  ReturnEditDialog: () => null,
}))

describe('SalesReturnsSection recurrence lock', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('shows the credit-memo refusal and hides Create return on an invoiced recurring order with no returns', async () => {
    mockApiCall.mockResolvedValue({ ok: true, status: 200, result: { items: [] } })

    render(<SalesReturnsSection orderId="order-1" currencyCode="USD" recurrenceLocked />)

    await waitFor(() => {
      expect(screen.getByTestId('sales-returns-recurrence-locked')).toHaveTextContent(
        'Returns cannot change an invoiced recurring order. Issue a credit memo to refund the customer.',
      )
    })
    expect(screen.queryByRole('button', { name: /create return/i })).not.toBeInTheDocument()
  })

  it('shows the credit-memo refusal and hides create/edit/delete actions when existing returns are present', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/sales/returns')) {
        return {
          ok: true,
          status: 200,
          result: {
            items: [
              {
                id: 'ret-1',
                return_number: 'RET-001',
                status: 'approved',
                returned_at: '2026-12-01T00:00:00.000Z',
                total_gross_amount: 50,
              },
            ],
          },
        }
      }
      return { ok: true, status: 200, result: { items: [] } }
    })

    render(<SalesReturnsSection orderId="order-1" currencyCode="USD" recurrenceLocked />)

    await waitFor(() => {
      expect(screen.getByTestId('sales-returns-recurrence-locked')).toHaveTextContent(
        'Returns cannot change an invoiced recurring order. Issue a credit memo to refund the customer.',
      )
    })
    expect(screen.getByText('RET-001')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /create return/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /open actions/i })).not.toBeInTheDocument()
  })

  it('keeps Create return and row actions available when recurrenceLocked is false', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/sales/returns')) {
        return {
          ok: true,
          status: 200,
          result: {
            items: [
              {
                id: 'ret-1',
                return_number: 'RET-001',
                status: 'approved',
                returned_at: '2026-12-01T00:00:00.000Z',
                total_gross_amount: 50,
              },
            ],
          },
        }
      }
      return { ok: true, status: 200, result: { items: [] } }
    })

    render(<SalesReturnsSection orderId="order-1" currencyCode="USD" recurrenceLocked={false} />)

    await waitFor(() => {
      expect(screen.getByText('RET-001')).toBeInTheDocument()
    })
    expect(screen.queryByTestId('sales-returns-recurrence-locked')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /create return/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /open actions/i })).toBeInTheDocument()
  })
})
