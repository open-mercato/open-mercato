/**
 * @jest-environment jsdom
 */
import type React from 'react'
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react'
import ExchangeRatesPage from '../page'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { ForbiddenError } from '@open-mercato/ui/backend/utils/api'
import { flash } from '@open-mercato/ui/backend/FlashMessages'

let mockPolicyState: 'pending' | 'failed' | 'ready' = 'ready'
let mockFeatures: string[] | undefined = ['currencies.rates.manage']

const mockTranslate = (key: string, fallbackOrParams?: string | Record<string, unknown>, maybeParams?: Record<string, unknown>) => {
  const fallback = typeof fallbackOrParams === 'string' ? fallbackOrParams : undefined
  const params = typeof fallbackOrParams === 'object' ? fallbackOrParams : maybeParams
  const base = fallback ?? key
  if (!params) return base
  return Object.entries(params).reduce(
    (acc, [paramKey, value]) => acc.replaceAll(`{${paramKey}}`, String(value)),
    base,
  )
}
const mockRunMutation = jest.fn(({ operation }: { operation: () => unknown; isCurrent?: () => boolean }) => operation())
const mockRetryLastMutation = jest.fn()
const mockConfirm = jest.fn(() => new Promise<boolean>((resolve) => {
  setTimeout(() => resolve(true), 0)
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChromePolicy: () => ({ state: mockPolicyState, features: mockFeatures }),
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  usePathname: () => '/backend',
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useLocale: () => 'en',
  useT: () => mockTranslate,
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: mockRunMutation, retryLastMutation: mockRetryLastMutation }),
}))

jest.mock('next/link', () => ({ children, href }: any) => <a href={href}>{children}</a>)

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: any) => <div>{children}</div>,
  PageBody: ({ children }: any) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: (props: any) => (
    <div data-testid="data-table-mock" data-has-row-actions={String(Boolean(props.rowActions))}>
      <div data-testid="data-table-title">{props.title}</div>
      <div data-testid="data-table-actions">{props.actions}</div>
      <div data-testid="data-table-empty-state">{props.emptyState}</div>
      {props.columns.map((column: any) => (
        <div key={column.accessorKey} data-testid={`column-${column.accessorKey}`}>
          {column.cell?.({
            row: { original: props.data?.[0] ?? { fromCurrencyCode: 'EUR', toCurrencyCode: 'USD' } },
            getValue: () => props.data?.[0]?.[column.accessorKey],
          })}
        </div>
      ))}
      <div data-testid="row-actions-wrapper">
        {props.rowActions?.({
          id: 'rate-1',
          fromCurrencyCode: 'EUR',
          toCurrencyCode: 'USD',
          rate: '1.10',
          organizationId: 'org-1',
          tenantId: 'ten-1',
        })}
      </div>
    </div>
  ),
}))

jest.mock('@open-mercato/ui/backend/filters/ListEmptyState', () => ({
  ListEmptyState: ({ entityName, createHref, createLabel }: { entityName?: string; createHref?: string; createLabel?: string }) => (
    <div data-testid="list-empty-state" data-entity={entityName}>
      {createHref ? <a data-testid="empty-create-link" href={createHref}>{createLabel}</a> : null}
    </div>
  ),
}))

jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ items }: any) => (
    <div>
      {items.map((item: any) => (
        <button key={item.id} data-testid={`row-action-${item.id}`} onClick={() => item.onSelect?.()}>
          {item.label}
        </button>
      ))}
    </div>
  ),
}))

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children, asChild, ...rest }: any) =>
    asChild ? <span {...rest}>{children}</span> : <button {...rest}>{children}</button>,
}))

jest.mock('@open-mercato/ui/backend/ValueIcons', () => ({
  BooleanIcon: ({ value }: { value: boolean }) => <span>{String(value)}</span>,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  withScopedApiRequestHeaders: (_headers: unknown, run: () => unknown) => run(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: jest.fn().mockReturnValue(1),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: (...args: unknown[]) => mockConfirm(...args),
    ConfirmDialogElement: null,
  }),
}))

jest.mock('lucide-react', () => ({
  Plus: () => null,
}))

HTMLDialogElement.prototype.showModal = jest.fn(function (this: HTMLDialogElement) {
  this.open = true
  this.setAttribute('open', '')
})
HTMLDialogElement.prototype.close = jest.fn(function (this: HTMLDialogElement) {
  this.open = false
  this.removeAttribute('open')
})

describe('ExchangeRatesPage', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockPolicyState = 'ready'
    mockFeatures = ['currencies.rates.manage']
    mockConfirm.mockImplementation(() => new Promise<boolean>((resolve) => {
      setTimeout(() => resolve(true), 0)
    }))
    ;(apiCall as jest.Mock).mockResolvedValue({
      ok: true,
      result: {
        items: [
          { id: 'rate-1', fromCurrencyCode: 'EUR', toCurrencyCode: 'USD', rate: '1.10', date: '2024-01-01', source: 'nbp_average', type: 'average', externalReference: '163/A/NBP/2026', isActive: true, organizationId: 'org-1', tenantId: 'ten-1', createdAt: '2024-01-01', updatedAt: '2024-01-01' },
        ],
        total: 1,
        page: 1,
        totalPages: 1,
      },
    })
  })

  it('loads exchange rates from the correct API endpoint', async () => {
    render(<ExchangeRatesPage />)

    await waitFor(() => expect(apiCall).toHaveBeenCalled())
    expect((apiCall as jest.Mock).mock.calls[0][0]).toContain('/api/currencies/exchange-rates?page=1&pageSize=50')
  })

  it('renders average type and publication reference', async () => {
    render(<ExchangeRatesPage />)

    expect(await screen.findByText('exchangeRates.list.type.average')).toBeInTheDocument()
    expect(screen.getByText('163/A/NBP/2026')).toBeInTheDocument()
  })

  it('handleDelete calls DELETE /api/currencies/exchange-rates after confirmation', async () => {
    render(<ExchangeRatesPage />)
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(1))

    const deleteButton = screen.getByTestId('row-action-delete')
    fireEvent.click(deleteButton)

    await waitFor(() => {
      const deleteCall = (apiCall as jest.Mock).mock.calls.find(
        (call: unknown[]) => typeof call[1] === 'object' && (call[1] as Record<string, unknown>).method === 'DELETE',
      )
      expect(deleteCall).toBeDefined()
      expect(deleteCall[0]).toBe('/api/currencies/exchange-rates')
    })
  })

  // Regression for #3191: the delete write must route through the guarded mutation.
  it('routes delete through the guarded mutation', async () => {
    render(<ExchangeRatesPage />)
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByTestId('row-action-delete'))

    await waitFor(() => expect(mockRunMutation).toHaveBeenCalled())
    const ctx = mockRunMutation.mock.calls.at(-1)?.[0]?.context
    expect(ctx?.resourceKind).toBe('currencies.exchange_rate')
    expect(typeof ctx?.retryLastMutation).toBe('function')
  })

  it('hides add, edit, delete, and empty-state create actions for view-only users (#15025)', async () => {
    mockFeatures = ['currencies.view', 'currencies.rates.view', 'currencies.fetch.view']
    render(<ExchangeRatesPage />)
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(1))

    expect(screen.getByTestId('data-table-mock')).toHaveAttribute('data-has-row-actions', 'false')
    expect(screen.getByTestId('data-table-actions')).toBeEmptyDOMElement()
    expect(screen.queryByTestId('row-action-edit')).not.toBeInTheDocument()
    expect(screen.queryByTestId('row-action-delete')).not.toBeInTheDocument()
    expect(screen.queryByTestId('empty-create-link')).not.toBeInTheDocument()
  })

  it.each(['pending', 'failed'] as const)('fails closed and hides manage actions when policy state is %s (#15025)', async (policyState) => {
    mockPolicyState = policyState
    mockFeatures = ['currencies.rates.manage']
    render(<ExchangeRatesPage />)
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(1))

    expect(screen.getByTestId('data-table-mock')).toHaveAttribute('data-has-row-actions', 'false')
    expect(screen.getByTestId('data-table-actions')).toBeEmptyDOMElement()
    expect(screen.queryByTestId('row-action-edit')).not.toBeInTheDocument()
    expect(screen.queryByTestId('row-action-delete')).not.toBeInTheDocument()
    expect(screen.queryByTestId('empty-create-link')).not.toBeInTheDocument()
  })

  it.each([['currencies.*'], ['*']])('shows manage actions for wildcard %s grants (#15025)', async (grant) => {
    mockFeatures = [grant]
    render(<ExchangeRatesPage />)
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(1))

    expect(screen.getByTestId('data-table-mock')).toHaveAttribute('data-has-row-actions', 'true')
    expect(screen.getByTestId('data-table-actions').querySelector('a[href="/backend/exchange-rates/create"]')).not.toBeNull()
    expect(screen.getByTestId('row-action-edit')).toBeInTheDocument()
    expect(screen.getByTestId('row-action-delete')).toBeInTheDocument()
    expect(screen.getByTestId('empty-create-link')).toHaveAttribute('href', '/backend/exchange-rates/create')
  })

  it('does not overwrite apiFetch permission banner when delete rejects with ForbiddenError (#15025)', async () => {
    render(<ExchangeRatesPage />)
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(1))

    ;(apiCall as jest.Mock).mockImplementation((url: string, init?: Record<string, unknown>) => {
      if (init?.method === 'DELETE') {
        return Promise.reject(new ForbiddenError('Access denied', { requiredFeatures: ['currencies.rates.manage'] }))
      }
      return Promise.resolve({
        ok: true,
        result: { items: [], total: 0, page: 1, totalPages: 1 },
      })
    })

    fireEvent.click(screen.getByTestId('row-action-delete'))

    await waitFor(() => expect(mockRunMutation).toHaveBeenCalled())
    await act(async () => {
      await Promise.allSettled(mockRunMutation.mock.results.map((entry) => entry.value))
      await Promise.resolve()
    })
    expect(flash).not.toHaveBeenCalled()
  })

  it('surfaces a missing-permission message when delete returns a plain 403 response (#15025)', async () => {
    render(<ExchangeRatesPage />)
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(1))

    ;(apiCall as jest.Mock).mockImplementation((url: string, init?: Record<string, unknown>) => {
      if (init?.method === 'DELETE') {
        return Promise.resolve({
          ok: false,
          status: 403,
          result: { error: 'Forbidden', requiredFeatures: ['currencies.rates.manage'] },
        })
      }
      return Promise.resolve({
        ok: true,
        result: { items: [], total: 0, page: 1, totalPages: 1 },
      })
    })

    fireEvent.click(screen.getByTestId('row-action-delete'))

    await waitFor(() =>
      expect(flash).toHaveBeenCalledWith(
        'Access denied: you are missing the required permission "currencies.rates.manage". Contact your administrator.',
        'error',
      ),
    )
    expect(flash).not.toHaveBeenCalledWith('exchangeRates.flash.deleteError', 'error')
  })

  it('aborts delete before mutating if manage permission is revoked while confirmation is pending (#15025)', async () => {
    let resolveConfirm!: (value: boolean) => void
    mockConfirm.mockImplementationOnce(() => new Promise<boolean>((resolve) => { resolveConfirm = resolve }))

    const { rerender } = render(<ExchangeRatesPage />)
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByTestId('row-action-delete'))
    await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1))

    mockFeatures = ['currencies.view', 'currencies.rates.view']
    rerender(<ExchangeRatesPage />)

    await act(async () => {
      resolveConfirm(true)
      await Promise.resolve()
    })

    expect(mockRunMutation).not.toHaveBeenCalled()
    expect(apiCall).toHaveBeenCalledTimes(1)
  })

  it('invalidates isCurrent and suppresses stale flash when unmounted mid-delete (#15025)', async () => {
    let resolveDelete!: (value: unknown) => void
    ;(apiCall as jest.Mock).mockImplementation((url: string, init?: Record<string, unknown>) => {
      if (init?.method === 'DELETE') {
        return new Promise((resolve) => { resolveDelete = resolve })
      }
      return Promise.resolve({
        ok: true,
        result: {
          items: [
            { id: 'rate-1', fromCurrencyCode: 'EUR', toCurrencyCode: 'USD', rate: '1.10', date: '2024-01-01', source: 'nbp_average', type: 'average', externalReference: '163/A/NBP/2026', isActive: true, organizationId: 'org-1', tenantId: 'ten-1', createdAt: '2024-01-01', updatedAt: '2024-01-01' },
          ],
          total: 1,
          page: 1,
          totalPages: 1,
        },
      })
    })

    const { unmount } = render(<ExchangeRatesPage />)
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByTestId('row-action-delete'))
    await waitFor(() => expect(mockRunMutation).toHaveBeenCalledTimes(1))

    const isCurrent = mockRunMutation.mock.calls[0]?.[0]?.isCurrent as (() => boolean) | undefined
    expect(isCurrent?.()).toBe(true)

    unmount()
    expect(isCurrent?.()).toBe(false)

    await act(async () => {
      resolveDelete({ ok: false, status: 500, result: null })
      await Promise.allSettled(mockRunMutation.mock.results.map((entry) => entry.value))
      await Promise.resolve()
    })

    expect(flash).not.toHaveBeenCalled()
  })
})
