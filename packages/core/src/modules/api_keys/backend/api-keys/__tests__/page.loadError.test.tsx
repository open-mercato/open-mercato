/** @jest-environment jsdom */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import ApiKeysListPage from '../page'
import pl from '../../../i18n/pl.json'

const mockApiCall = jest.fn()
const mockFlash = jest.fn()
const mockDelete = jest.fn()
const mockConflict = jest.fn()
const mockHeaders = jest.fn()
const mockTranslate = (key: string) => (pl as Record<string, string>)[key] ?? key

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  usePathname: () => '/backend',
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockTranslate,
  useLocale: () => 'pl',
}))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 0,
}))
jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ data, isLoading, onSearchChange, pagination, rowActions, error }: {
    data: { id: string }[]
    isLoading: boolean
    onSearchChange: (value: string) => void
    pagination: { page: number; onPageChange: (page: number) => void }
    rowActions: (item: { id: string }) => React.ReactNode
    error: React.ReactNode
  }) => (
    <div data-testid="keys-table" data-loading={String(isLoading)} data-page={pagination.page}>
      <span data-testid="row-count">{data.length}</span>
      {data[0] && <span>{data[0].id}{rowActions(data[0])}</span>}
      {error}
      <button onClick={() => pagination.onPageChange(2)}>Next</button>
      <button onClick={() => onSearchChange('retry')}>Retry</button>
    </div>
  ),
}))
jest.mock('@open-mercato/ui/backend/filters/ListEmptyState', () => ({ ListEmptyState: () => null }))
jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ items }: { items: { onSelect: () => void }[] }) => <button onClick={items[0].onSelect}>Delete</button>,
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: ({ operation }: { operation: () => Promise<unknown> }) => operation(), retryLastMutation: jest.fn() }),
}))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: (...args: unknown[]) => mockConflict(...args),
}))
jest.mock('@open-mercato/ui/backend/detail', () => ({
  ErrorMessage: ({ label, action }: { label: string; action: React.ReactNode }) => <div role="alert">{label}{action}</div>,
}))
jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children, onClick }: { children: React.ReactNode; onClick?: () => void }) =>
    onClick ? <button onClick={onClick}>{children}</button> : <div>{children}</div>,
}))
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}))
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: async () => true, ConfirmDialogElement: null }),
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  apiCallOrThrow: (...args: unknown[]) => mockDelete(...args),
  withScopedApiRequestHeaders: (headers: unknown, run: () => Promise<unknown>) => { mockHeaders(headers); return run() },
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => mockFlash(...args),
}))

describe('API key list network failures', () => {
  beforeEach(() => jest.clearAllMocks())

  it.each(['rejection', '503'])('hides old actions and retries the failed page after %s', async (failure) => {
    mockApiCall.mockResolvedValueOnce({ ok: true, result: { items: [{ id: 'key-1' }], total: 21, totalPages: 2 } })
    if (failure === 'rejection') mockApiCall.mockRejectedValueOnce(new TypeError('Network failure'))
    else mockApiCall.mockResolvedValueOnce({ ok: false, status: 503 })
    mockApiCall.mockResolvedValueOnce({ ok: true, result: { items: [{ id: 'key-21' }], total: 21, totalPages: 2 } })
    render(<ApiKeysListPage />)
    await screen.findByText('key-1')
    fireEvent.click(screen.getByText('Next'))
    expect(screen.queryByText('Delete')).toBeNull()
    expect(await screen.findByRole('alert')).toHaveTextContent(pl['api_keys.list.error.loadFailed'])
    expect(screen.getByTestId('keys-table')).toHaveAttribute('data-page', '2')
    fireEvent.click(screen.getByText('ui.forms.actions.retry'))
    await screen.findByText('key-21')
    expect(mockApiCall).toHaveBeenLastCalledWith(expect.stringContaining('page=2'), undefined, expect.anything())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('ignores a superseded request that fails after the new search succeeds', async () => {
    let rejectOldRequest!: (error: Error) => void
    mockApiCall.mockReturnValueOnce(new Promise((_, reject) => { rejectOldRequest = reject }))
    mockApiCall.mockResolvedValueOnce({ ok: true, result: { items: [{ id: 'key-2' }] } })
    render(<ApiKeysListPage />)
    fireEvent.click(screen.getByText('Retry'))
    await screen.findByText('key-2')
    await act(async () => rejectOldRequest(new TypeError('Network failure')))
    expect(screen.getByText('key-2')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(mockFlash).not.toHaveBeenCalled()
  })

  it('submits the listed version and offers to refresh on a stale delete', async () => {
    const updatedAt = '2026-01-02T00:00:00.000Z'
    const conflict = { status: 409 }
    mockApiCall.mockResolvedValueOnce({ ok: true, result: { items: [{ id: 'key-1', updatedAt }] } })
    mockDelete.mockRejectedValueOnce(conflict)
    mockConflict.mockReturnValueOnce(true)
    render(<ApiKeysListPage />)
    fireEvent.click(await screen.findByText('Delete'))
    await waitFor(() => expect(mockConflict).toHaveBeenCalledWith(conflict, mockTranslate, { onRefresh: expect.any(Function) }))
    expect(mockHeaders).toHaveBeenCalledWith({ 'x-om-ext-optimistic-lock-expected-updated-at': updatedAt })
    expect(mockFlash).not.toHaveBeenCalled()
  })

  it('translates a rejected load and recovers when a later search succeeds', async () => {
    mockApiCall.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    mockApiCall.mockResolvedValueOnce({ ok: true, result: { items: [{ id: 'key-1' }], total: 1, totalPages: 1 } })
    render(<ApiKeysListPage />)

    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith(pl['api_keys.list.error.loadFailed'], 'error'))
    expect(mockFlash).not.toHaveBeenCalledWith('Failed to fetch', 'error')
    await waitFor(() => expect(screen.getByTestId('keys-table')).toHaveAttribute('data-loading', 'false'))

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByTestId('row-count')).toHaveTextContent('1'))
    expect(mockApiCall).toHaveBeenLastCalledWith(expect.stringContaining('search=retry'), undefined, expect.anything())
    expect(mockFlash).toHaveBeenCalledTimes(1)
  })
})
