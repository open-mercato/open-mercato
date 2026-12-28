/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { SortingState } from '@tanstack/react-table'
import PaymentGatewaysPage from '../page'

const mockApiCall = jest.fn()
const mockFlash = jest.fn()
const mockCapture = jest.fn()
const mockTranslate = jest.fn((key: string, fallback?: string, params?: Record<string, unknown>) => {
  const template = fallback ?? key
  return params
    ? template.replace(/\{(\w+)\}/g, (_match, name: string) => String(params[name] ?? ''))
    : template
})

const LOAD_ERROR = 'Failed to load payment transactions'
type TableProps = {
  data?: Array<Record<string, unknown>>
  error?: React.ReactNode
  isLoading?: boolean
  columns: Array<{ accessorKey?: string; enableSorting?: boolean }>
  sortable?: boolean
  manualSorting?: boolean
  sorting?: SortingState
  onSortingChange?: (sorting: SortingState) => void
  onRowClick?: (row: Record<string, unknown>) => void
  pagination: { onPageChange: (page: number) => void }
  onFiltersApply: (filters: Record<string, string>) => void
  onRowClick?: (row: Record<string, unknown>) => void
}
let mockTableProps: TableProps

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  usePathname: () => '/backend',
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useLocale: () => 'en',
  useT: () => mockTranslate,
  useOptionalT: () => mockTranslate,
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 0,
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures: ['payment_gateways.capture', 'payment_gateways.manage'] } }),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageHeader: () => null,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: (props: TableProps) => {
    mockTableProps = props
    return (
    <div data-testid="transactions-table" data-loading={String(Boolean(props.isLoading))}>
      {props.error ? <div data-testid="table-error">{props.error}</div> : null}
      <div data-testid="row-count">{(props.data ?? []).length}</div>
      <button onClick={() => props.data?.[0] && props.onRowClick?.(props.data[0])}>Select transaction</button>
      <button onClick={() => props.onSortingChange?.([{ id: 'amount', desc: false }])}>Sort amount</button>
      <button onClick={() => props.onSortingChange?.([{ id: 'amount', desc: true }])}>Reverse amount</button>
      <button onClick={() => props.onSortingChange?.([])}>Clear sort</button>
      <button onClick={() => props.pagination.onPageChange(2)}>Next page</button>
      <button onClick={() => props.onFiltersApply({ providerKey: 'mock', status: 'captured' })}>Filter</button>
      {(props.data ?? []).map((row) => (
        <button key={String(row.id)} onClick={() => props.onRowClick?.(row)}>
          Select {String(row.id)}
        </button>
      ))}
    </div>
    )
  },
}))

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: () => null,
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: async () => false,
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => mockFlash(...args),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  apiCallOrThrow: (...args: unknown[]) => mockCapture(...args),
}))

async function waitForLoaded() {
  await waitFor(() => expect(screen.getByTestId('transactions-table').getAttribute('data-loading')).toBe('false'))
}

describe('payment gateways transactions page load errors', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockTranslate.mockImplementation((key: string, fallback?: string, params?: Record<string, unknown>) => {
      const template = fallback ?? key
      return params
        ? template.replace(/\{(\w+)\}/g, (_match, name: string) => String(params[name] ?? ''))
        : template
    })
  })

  it('passes the load error to the table instead of showing an empty list', async () => {
    mockApiCall.mockResolvedValue({ ok: false, status: 500, result: null })

    render(<PaymentGatewaysPage />)
    await waitForLoaded()

    expect(screen.getByTestId('table-error').textContent).toBe(LOAD_ERROR)
    expect(screen.getByTestId('row-count').textContent).toBe('0')
    expect(mockFlash).toHaveBeenCalledWith(LOAD_ERROR, 'error')
  })

  it('renders no table error when the list loads', async () => {
    mockApiCall.mockResolvedValue({
      ok: true,
      status: 200,
      result: { items: [], total: 0, page: 1, pageSize: 20, totalPages: 1 },
    })

    render(<PaymentGatewaysPage />)
    await waitForLoaded()

    expect(screen.queryByTestId('table-error')).toBeNull()
    expect(mockFlash).not.toHaveBeenCalled()
  })

  it('sorts on the server, retains sort through pages and filters, and resets to page one on a new order', async () => {
    mockApiCall.mockResolvedValue({ ok: true, result: { items: [], total: 40, page: 1, pageSize: 20, totalPages: 2 } })
    render(<PaymentGatewaysPage />)
    await waitForLoaded()
    const expectQuery = async (expected: Record<string, string>) => {
      await waitFor(() => {
        const url = new URL(mockApiCall.mock.calls.at(-1)?.[0] as string, 'http://localhost')
        for (const [key, value] of Object.entries(expected)) expect(url.searchParams.get(key)).toBe(value)
      })
    }

    fireEvent.click(screen.getByText('Sort amount'))
    await expectQuery({ sortField: 'amount', sortDir: 'asc', page: '1' })
    fireEvent.click(screen.getByText('Next page'))
    await expectQuery({ sortField: 'amount', sortDir: 'asc', page: '2' })
    fireEvent.click(screen.getByText('Filter'))
    await expectQuery({ sortField: 'amount', sortDir: 'asc', page: '1', providerKey: 'mock', status: 'captured' })
    fireEvent.click(screen.getByText('Next page'))
    await expectQuery({ page: '2' })
    fireEvent.click(screen.getByText('Reverse amount'))
    await expectQuery({ sortField: 'amount', sortDir: 'desc', page: '1', providerKey: 'mock', status: 'captured' })
    fireEvent.click(screen.getByText('Clear sort'))
    await waitFor(() => {
      const url = new URL(mockApiCall.mock.calls.at(-1)?.[0] as string, 'http://localhost')
      expect(url.searchParams.has('sortField')).toBe(false)
      expect(url.searchParams.has('sortDir')).toBe(false)
    })
  })

  it('enables server sorting only for the supported displayed fields', async () => {
    mockApiCall.mockResolvedValue({ ok: true, result: { items: [], total: 0, page: 1, pageSize: 20, totalPages: 1 } })
    render(<PaymentGatewaysPage />)
    await waitForLoaded()

    expect(mockTableProps.sortable).toBe(true)
    expect(mockTableProps.manualSorting).toBe(true)
    expect(mockTableProps.columns.filter((column) => column.enableSorting).map((column) => column.accessorKey))
      .toEqual(['providerKey', 'unifiedStatus', 'amount', 'updatedAt'])
  })

  it('surfaces durable reconciliation operations when logs are absent and localizes the reconciliation log code', async () => {
    mockTranslate.mockImplementation((key: string, fallback?: string, params?: Record<string, unknown>) => {
      const overrides: Record<string, string> = {
        'payment_gateways.transactions.detail.reconciliation.title': 'Wymagane uzgodnienie',
        'payment_gateways.transactions.log.manualResultNotApplied': 'Operacja płatności u dostawcy została zakończona. Wymagane uzgodnienie.',
        'payment_gateways.transactions.operationAction.capture': 'Przechwycenie',
        'payment_gateways.status.captured': 'Przechwycona',
        'payment_gateways.status.cancelled': 'Anulowana',
      }
      const template = overrides[key] ?? fallback ?? key
      return params
        ? template.replace(/\{(\w+)\}/g, (_match, name: string) => String(params[name] ?? ''))
        : template
    })
    const row = {
      id: 'txn-reconcile',
      paymentId: 'pay-1',
      providerKey: 'mock',
      unifiedStatus: 'cancelled',
      amount: '100',
      currencyCode: 'EUR',
      createdAt: '2026-12-17T12:00:00.000Z',
      updatedAt: '2026-12-17T12:00:00.000Z',
    }
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/payment_gateways/transactions/txn-reconcile')) {
        return {
          ok: true,
          status: 200,
          result: {
            transaction: { ...row, gatewayMetadata: null, webhookLog: [] },
            logs: [
              {
                id: 'log-reconcile',
                integrationId: 'gateway_mock',
                level: 'warn',
                code: 'payment_gateways.manual_result_not_applied',
                message: 'Provider payment operation completed. Reconciliation required.',
                payload: { operationId: 'op-1' },
                createdAt: '2026-12-17T12:00:00.000Z',
              },
              {
                id: 'log-other',
                integrationId: 'gateway_mock',
                level: 'info',
                code: null,
                message: 'Stored provider notice',
                payload: null,
                createdAt: '2026-12-17T11:59:00.000Z',
              },
            ],
            reconciliationOperations: [
              {
                operationId: 'op-1',
                action: 'capture',
                settledStatus: 'cancelled',
                resultStatus: 'captured',
                updatedAt: '2026-12-17T12:00:00.000Z',
              },
            ],
          },
        }
      }
      return { ok: true, status: 200, result: { items: [row], total: 1, page: 1, pageSize: 20, totalPages: 1 } }
    })

    render(<PaymentGatewaysPage />)
    await waitForLoaded()
    fireEvent.click(screen.getByText('Select txn-reconcile'))

    const alert = await screen.findByTestId('reconciliation-alert')
    expect(alert.textContent).toContain('Wymagane uzgodnienie')
    expect(alert.textContent).toContain('op-1')
    expect(alert.textContent).toContain('Przechwycenie')
    expect(alert.textContent).toContain('Przechwycona')
    expect(alert.textContent).toContain('Anulowana')
    expect(screen.getByText('Operacja płatności u dostawcy została zakończona. Wymagane uzgodnienie.')).toBeTruthy()
    expect(screen.getByText('Stored provider notice')).toBeTruthy()
  })

  it('still surfaces the durable reconciliation alert when gateway logs are empty', async () => {
    const row = {
      id: 'txn-no-logs',
      paymentId: 'pay-2',
      providerKey: 'mock',
      unifiedStatus: 'failed',
      amount: '50',
      currencyCode: 'EUR',
      createdAt: '2026-12-17T12:00:00.000Z',
      updatedAt: '2026-12-17T12:00:00.000Z',
    }
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/payment_gateways/transactions/txn-no-logs')) {
        return {
          ok: true,
          status: 200,
          result: {
            transaction: { ...row, gatewayMetadata: null, webhookLog: [] },
            logs: [],
            reconciliationOperations: [
              {
                operationId: 'op-crash-safe',
                action: 'refund',
                settledStatus: 'failed',
                resultStatus: 'refunded',
                updatedAt: '2026-12-17T12:00:00.000Z',
              },
            ],
          },
        }
      }
      return { ok: true, status: 200, result: { items: [row], total: 1, page: 1, pageSize: 20, totalPages: 1 } }
    })

    render(<PaymentGatewaysPage />)
    await waitForLoaded()
    fireEvent.click(screen.getByText('Select txn-no-logs'))

    const alert = await screen.findByTestId('reconciliation-alert')
    expect(alert.textContent).toContain('Reconciliation required')
    expect(alert.textContent).toContain('op-crash-safe')
    expect(screen.getByText('No transaction-scoped logs are available yet.')).toBeTruthy()
  })
})

describe('capture reconciliation feedback', () => {
  it('shows an action-required outcome instead of ordinary capture success', async () => {
    jest.clearAllMocks()
    const transaction = { id: 'fixture', providerKey: 'mock', unifiedStatus: 'authorized', amount: '100', currencyCode: 'USD' }
    mockApiCall.mockImplementation(async (url: string) => ({
      ok: true,
      result: url.includes('/transactions/fixture')
        ? { transaction, logs: [] }
        : { items: [transaction], total: 1, totalPages: 1 },
    }))
    mockCapture.mockResolvedValue({
      ok: true,
      result: { status: 'captured', capturedAmount: 100, reconciliation: { id: 'operation-fixture', requiredAtCompletion: true } },
    })
    render(<PaymentGatewaysPage />)
    await waitForLoaded()
    fireEvent.click(screen.getByText('Select transaction'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Capture payment' })).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Capture payment' }))
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith('payment_gateways.reconciliation.actionRequired', 'warning'))
    expect(mockFlash).not.toHaveBeenCalledWith('Payment captured', 'success')
  })
})
