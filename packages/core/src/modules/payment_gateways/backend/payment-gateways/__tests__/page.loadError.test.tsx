/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import PaymentGatewaysPage from '../page'

const mockApiCall = jest.fn()
const mockFlash = jest.fn()
<<<<<<< HEAD
const mockTranslate = (_key: string, fallback?: string) => fallback ?? _key

const LOAD_ERROR = 'Failed to load payment transactions'
=======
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
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))

jest.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockTranslate,
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 0,
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageHeader: () => null,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: (props: { data?: Array<Record<string, unknown>>; error?: React.ReactNode; isLoading?: boolean }) => (
    <div data-testid="transactions-table" data-loading={String(Boolean(props.isLoading))}>
      {props.error ? <div data-testid="table-error">{props.error}</div> : null}
      <div data-testid="row-count">{(props.data ?? []).length}</div>
<<<<<<< HEAD
=======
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
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))
    </div>
  ),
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
