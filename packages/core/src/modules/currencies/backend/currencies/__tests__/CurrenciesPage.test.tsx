/**
 * @jest-environment jsdom
 */
import type React from 'react'
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react'
import CurrenciesPage from '../page'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { ForbiddenError } from '@open-mercato/ui/backend/utils/api'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'

let mockPolicyState: 'pending' | 'failed' | 'ready' = 'ready'
let mockFeatures: string[] | undefined = ['currencies.manage']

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
      <button data-testid="search-trigger" onClick={() => props.onSearchChange?.('USD')}>
        trigger-search
      </button>
      <button data-testid="filter-base-false" onClick={() => props.onFiltersApply?.({ isBase: false })}>
        filter-base-false
      </button>
      <button data-testid="filter-base-true" onClick={() => props.onFiltersApply?.({ isBase: true })}>
        filter-base-true
      </button>
      <div data-testid="row-actions-non-base">
        {props.rowActions?.({
          id: 'cur-1',
          code: 'EUR',
          isBase: false,
          organizationId: 'org-1',
          tenantId: 'ten-1',
          updatedAt: '2024-01-01',
        })}
      </div>
      <div data-testid="row-actions-base">
        {props.rowActions?.({
          id: 'cur-2',
          code: 'USD',
          isBase: true,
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
      {items.map((item: any, idx: number) => (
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

jest.mock('@open-mercato/ui/primitives/badge', () => ({
  Badge: ({ children }: any) => <span>{children}</span>,
}))

jest.mock('@open-mercato/ui/backend/ValueIcons', () => ({
  BooleanIcon: ({ value }: { value: boolean }) => <span>{String(value)}</span>,
}))

let scopedHeaderStack: Record<string, string> = {}
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  withScopedApiRequestHeaders: (headers: Record<string, string>, run: () => unknown) => {
    const previous = scopedHeaderStack
    scopedHeaderStack = { ...previous, ...headers }
    try {
      return run()
    } finally {
      scopedHeaderStack = previous
    }
  },
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: jest.fn(() => false),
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
  Star: () => null,
}))

HTMLDialogElement.prototype.showModal = jest.fn(function (this: HTMLDialogElement) {
  this.open = true
  this.setAttribute('open', '')
})
HTMLDialogElement.prototype.close = jest.fn(function (this: HTMLDialogElement) {
  this.open = false
  this.removeAttribute('open')
})

type RecordedApiCall = { url: string; init?: Record<string, unknown>; scopedHeaders: Record<string, string> }
let recordedApiCalls: RecordedApiCall[] = []

const LIST_RESULT = {
  ok: true,
  status: 200,
  result: {
    items: [
      { id: 'cur-1', code: 'EUR', name: 'Euro', symbol: '€', decimalPlaces: 2, isBase: false, isActive: true, organizationId: 'org-1', tenantId: 'ten-1', createdAt: '2024-01-01', updatedAt: '2024-01-01' },
      { id: 'cur-2', code: 'USD', name: 'US Dollar', symbol: '$', decimalPlaces: 2, isBase: true, isActive: true, organizationId: 'org-1', tenantId: 'ten-1', createdAt: '2024-01-01', updatedAt: '2024-01-01' },
    ],
    total: 2,
    page: 1,
    totalPages: 1,
  },
}

describe('CurrenciesPage', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockPolicyState = 'ready'
    mockFeatures = ['currencies.manage']
    mockConfirm.mockImplementation(() => new Promise<boolean>((resolve) => {
      setTimeout(() => resolve(true), 0)
    }))
    recordedApiCalls = []
    scopedHeaderStack = {}
    ;(apiCall as jest.Mock).mockImplementation((url: string, init?: Record<string, unknown>) => {
      recordedApiCalls.push({ url, init, scopedHeaders: { ...scopedHeaderStack } })
      return Promise.resolve(LIST_RESULT)
    })
    ;(surfaceRecordConflict as jest.Mock).mockReturnValue(false)
  })

  it('loads currencies from the correct API endpoint', async () => {
    render(<CurrenciesPage />)

    await waitFor(() => expect(apiCall).toHaveBeenCalled())
    expect((apiCall as jest.Mock).mock.calls[0][0]).toContain('/api/currencies/currencies?page=1&pageSize=50')
  })

  it('passes search query to the correct API endpoint', async () => {
    render(<CurrenciesPage />)
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByTestId('search-trigger'))

    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(2))
    const secondCallUrl = (apiCall as jest.Mock).mock.calls[1][0] as string
    expect(secondCallUrl).toContain('/api/currencies/currencies')
    expect(secondCallUrl).toContain('search=USD')
  })

  it('handleSetBase calls PUT /api/currencies/currencies', async () => {
    render(<CurrenciesPage />)
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(1))

    const setBaseButton = screen.getByTestId('row-action-set-base')
    fireEvent.click(setBaseButton)

    await waitFor(() => {
      const putCall = (apiCall as jest.Mock).mock.calls.find(
        (call: unknown[]) => typeof call[1] === 'object' && (call[1] as Record<string, unknown>).method === 'PUT',
      )
      expect(putCall).toBeDefined()
      expect(putCall[0]).toBe('/api/currencies/currencies')
    })
  })

  it('handleDelete calls DELETE /api/currencies/currencies after confirmation', async () => {
    render(<CurrenciesPage />)
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(1))

    const deleteButton = screen.getByTestId('row-action-delete')
    fireEvent.click(deleteButton)

    await waitFor(() => {
      const deleteCall = (apiCall as jest.Mock).mock.calls.find(
        (call: unknown[]) => typeof call[1] === 'object' && (call[1] as Record<string, unknown>).method === 'DELETE',
      )
      expect(deleteCall).toBeDefined()
      expect(deleteCall[0]).toBe('/api/currencies/currencies')
    })
  })

  // Regression for #3191: every non-CrudForm write must route through the
  // guarded mutation so global injections, scoped headers, and the unified
  // optimistic-lock conflict handling run consistently.
  it('routes set-base through the guarded mutation', async () => {
    render(<CurrenciesPage />)
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByTestId('row-action-set-base'))

    await waitFor(() => expect(mockRunMutation).toHaveBeenCalled())
    const ctx = mockRunMutation.mock.calls.at(-1)?.[0]?.context
    expect(ctx?.resourceKind).toBe('currencies.currency')
    expect(typeof ctx?.retryLastMutation).toBe('function')
  })

  it('routes delete through the guarded mutation', async () => {
    render(<CurrenciesPage />)
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByTestId('row-action-delete'))

    await waitFor(() => expect(mockRunMutation).toHaveBeenCalled())
    const ctx = mockRunMutation.mock.calls.at(-1)?.[0]?.context
    expect(ctx?.resourceKind).toBe('currencies.currency')
    expect(typeof ctx?.retryLastMutation).toBe('function')
  })

  it('handleDelete routes a 409 conflict through surfaceRecordConflict instead of a generic flash', async () => {
    render(<CurrenciesPage />)
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(1))

    ;(apiCall as jest.Mock).mockImplementation((url: string, init?: Record<string, unknown>) => {
      recordedApiCalls.push({ url, init, scopedHeaders: { ...scopedHeaderStack } })
      if ((init as Record<string, unknown> | undefined)?.method === 'DELETE') {
        return Promise.resolve({ ok: false, status: 409, result: { code: 'optimistic_lock_conflict', currentUpdatedAt: '2024-02-02', expectedUpdatedAt: '2024-01-01' } })
      }
      return Promise.resolve(LIST_RESULT)
    })
    ;(surfaceRecordConflict as jest.Mock).mockReturnValue(true)

    fireEvent.click(screen.getByTestId('row-action-delete'))

    await waitFor(() => expect(surfaceRecordConflict as jest.Mock).toHaveBeenCalled())
    const conflictArg = (surfaceRecordConflict as jest.Mock).mock.calls[0][0] as Record<string, unknown>
    expect(conflictArg.status).toBe(409)
    expect(conflictArg.code).toBe('optimistic_lock_conflict')
    // When the conflict surface owns the resolution, the generic delete-error flash is suppressed.
    expect(flash).not.toHaveBeenCalledWith('currencies.flash.deleteError', 'error')
  })

  it('passes both isBase=false and isBase=true to the currencies API (#12622)', async () => {
    render(<CurrenciesPage />)
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByTestId('filter-base-false'))
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(2))
    expect((apiCall as jest.Mock).mock.calls[1][0]).toContain('isBase=false')

    fireEvent.click(screen.getByTestId('filter-base-true'))
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(3))
    expect((apiCall as jest.Mock).mock.calls[2][0]).toContain('isBase=true')
  })

  it('hides add, edit, set-base, delete, and empty-state create actions for view-only users (#15025)', async () => {
    mockFeatures = ['currencies.view', 'currencies.rates.view', 'currencies.fetch.view']
    render(<CurrenciesPage />)
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(1))

    expect(screen.getByTestId('data-table-mock')).toHaveAttribute('data-has-row-actions', 'false')
    expect(screen.getByTestId('data-table-actions')).toBeEmptyDOMElement()
    expect(screen.queryByTestId('row-action-edit')).not.toBeInTheDocument()
    expect(screen.queryByTestId('row-action-set-base')).not.toBeInTheDocument()
    expect(screen.queryByTestId('row-action-delete')).not.toBeInTheDocument()
    expect(screen.queryByTestId('empty-create-link')).not.toBeInTheDocument()
  })

  it.each(['pending', 'failed'] as const)('fails closed and hides manage actions when policy state is %s (#15025)', async (policyState) => {
    mockPolicyState = policyState
    mockFeatures = ['currencies.manage']
    render(<CurrenciesPage />)
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(1))

    expect(screen.getByTestId('data-table-mock')).toHaveAttribute('data-has-row-actions', 'false')
    expect(screen.getByTestId('data-table-actions')).toBeEmptyDOMElement()
    expect(screen.queryByTestId('row-action-edit')).not.toBeInTheDocument()
    expect(screen.queryByTestId('row-action-set-base')).not.toBeInTheDocument()
    expect(screen.queryByTestId('row-action-delete')).not.toBeInTheDocument()
    expect(screen.queryByTestId('empty-create-link')).not.toBeInTheDocument()
  })

  it.each([['currencies.*'], ['*']])('shows manage actions for wildcard %s grants (#15025)', async (grant) => {
    mockFeatures = [grant]
    render(<CurrenciesPage />)
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(1))

    expect(screen.getByTestId('data-table-mock')).toHaveAttribute('data-has-row-actions', 'true')
    expect(screen.getByTestId('data-table-actions').querySelector('a[href="/backend/currencies/create"]')).not.toBeNull()
    expect(screen.getAllByTestId('row-action-edit').length).toBeGreaterThan(0)
    expect(screen.getByTestId('row-action-set-base')).toBeInTheDocument()
    expect(screen.getByTestId('row-action-delete')).toBeInTheDocument()
    expect(screen.getByTestId('empty-create-link')).toHaveAttribute('href', '/backend/currencies/create')
  })

  it('does not overwrite apiFetch permission banner when delete rejects with ForbiddenError (#15025)', async () => {
    render(<CurrenciesPage />)
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(1))

    ;(apiCall as jest.Mock).mockImplementation((url: string, init?: Record<string, unknown>) => {
      if (init?.method === 'DELETE') {
        return Promise.reject(new ForbiddenError('Access denied', { requiredFeatures: ['currencies.manage'] }))
      }
      return Promise.resolve(LIST_RESULT)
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
    render(<CurrenciesPage />)
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(1))

    ;(apiCall as jest.Mock).mockImplementation((url: string, init?: Record<string, unknown>) => {
      if (init?.method === 'DELETE') {
        return Promise.resolve({
          ok: false,
          status: 403,
          result: { error: 'Forbidden', requiredFeatures: ['currencies.manage'] },
        })
      }
      return Promise.resolve(LIST_RESULT)
    })

    fireEvent.click(screen.getByTestId('row-action-delete'))

    await waitFor(() =>
      expect(flash).toHaveBeenCalledWith(
        'Access denied: you are missing the required permission "currencies.manage". Contact your administrator.',
        'error',
      ),
    )
    expect(flash).not.toHaveBeenCalledWith('currencies.flash.deleteError', 'error')
  })

  it('does not overwrite apiFetch permission banner when set-base rejects with ForbiddenError (#15025)', async () => {
    render(<CurrenciesPage />)
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(1))

    ;(apiCall as jest.Mock).mockImplementation((url: string, init?: Record<string, unknown>) => {
      if (init?.method === 'PUT') {
        return Promise.reject(new ForbiddenError('Access denied', { requiredFeatures: ['currencies.manage'] }))
      }
      return Promise.resolve(LIST_RESULT)
    })

    fireEvent.click(screen.getByTestId('row-action-set-base'))

    await waitFor(() => expect(mockRunMutation).toHaveBeenCalled())
    await act(async () => {
      await Promise.allSettled(mockRunMutation.mock.results.map((entry) => entry.value))
      await Promise.resolve()
    })
    expect(flash).not.toHaveBeenCalled()
  })

  it('aborts delete before mutating if manage permission is revoked while confirmation is pending (#15025)', async () => {
    let resolveConfirm!: (value: boolean) => void
    mockConfirm.mockImplementationOnce(() => new Promise<boolean>((resolve) => { resolveConfirm = resolve }))

    const { rerender } = render(<CurrenciesPage />)
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByTestId('row-action-delete'))
    await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1))

    mockFeatures = ['currencies.view']
    rerender(<CurrenciesPage />)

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
      return Promise.resolve(LIST_RESULT)
    })

    const { unmount } = render(<CurrenciesPage />)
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

    expect(surfaceRecordConflict).not.toHaveBeenCalled()
    expect(flash).not.toHaveBeenCalled()
  })
})
