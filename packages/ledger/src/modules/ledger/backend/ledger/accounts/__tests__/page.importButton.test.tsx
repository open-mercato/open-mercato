/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { flash } from '@open-mercato/ui/backend/FlashMessages'

// When the "Import default chart of accounts" action is offered (spec,
// Backend Pages; R3): only after both the accounts total and the
// account-types total answered zero, never for a chart with account types
// but no accounts, and never for a viewer without `ledger.accounts.manage`.

const apiCallMock = jest.fn()
let grantedFeatures: string[] = ['ledger.accounts.view', 'ledger.accounts.manage']

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  withScopedApiRequestHeaders: (_headers: unknown, run: () => unknown) => run(),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/utils/useCurrentUserId', () => ({ useCurrentUserId: () => 'user' }))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeDetail: () => ({ tenantId: 'tenant', organizationId: 'org' }),
  useOrganizationScopeVersion: () => 1,
}))
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: async () => true, ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures } }),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageHeader: ({ actions }: { actions?: React.ReactNode }) => <div data-testid="accounts-header">{actions}</div>,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ isLoading }: { isLoading?: boolean }) => (
    <div data-testid="accounts-table" data-loading={isLoading ? 'true' : 'false'} />
  ),
}))

import LedgerAccountsPage from '../page'

const IMPORT_LABEL = 'Import default chart of accounts'

type Deferred = { promise: Promise<unknown>; resolve: (value: unknown) => void }
function deferred(): Deferred {
  let resolve!: (value: unknown) => void
  const promise = new Promise<unknown>((r) => { resolve = r })
  return { promise, resolve }
}

function totalsResponse(total: number) {
  const items = Array.from({ length: total }, (_, index) => ({
    id: `row-${index}`, number: `${100 + index}`, name: `Row ${index}`, accountTypeId: 'row-0',
    normalBalance: 'DEBIT', accountGroupId: null, description: null, organizationId: 'o', tenantId: 't', updatedAt: null,
  }))
  return { ok: true, status: 200, result: { items, total, page: 1, totalPages: 1 } }
}

function mockTotals(accounts: number | Deferred, accountTypes: number | Deferred) {
  apiCallMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/ledger/account-types')) {
      return typeof accountTypes === 'number' ? totalsResponse(accountTypes) : accountTypes.promise
    }
    if (url.startsWith('/api/ledger/account-groups')) return totalsResponse(0)
    if (url.startsWith('/api/ledger/accounts?')) {
      return typeof accounts === 'number' ? totalsResponse(accounts) : accounts.promise
    }
    return { ok: false, status: 404, result: null }
  })
}

async function waitForAccountsLoaded() {
  await waitFor(() => expect(screen.getByTestId('accounts-table').getAttribute('data-loading')).toBe('false'))
}

describe('ledger accounts page: import default chart of accounts action', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    localStorage.clear()
    grantedFeatures = ['ledger.accounts.view', 'ledger.accounts.manage']
  })

  it('is offered when the chart has no accounts and no account types', async () => {
    mockTotals(0, 0)
    renderWithProviders(<LedgerAccountsPage />)
    expect(await screen.findByRole('button', { name: IMPORT_LABEL })).toBeInTheDocument()
    expect(apiCallMock).toHaveBeenCalledWith('/api/ledger/account-types?page=1&pageSize=100')
  })

  it('does not offer a retry when the key lookup failed before submission', async () => {
    apiCallMock.mockImplementation(async (url: string) => {
      if (url === '/api/ledger/idempotency') throw new TypeError('Failed to fetch')
      return totalsResponse(0)
    })
    renderWithProviders(<LedgerAccountsPage />)
    fireEvent.click(await screen.findByRole('button', { name: IMPORT_LABEL }))
    await waitFor(() => expect(flash).toHaveBeenCalledWith('Could not import the default chart of accounts', 'error'))
    expect(apiCallMock.mock.calls.some(([url]) => url.endsWith('import-default-chart-of-accounts'))).toBe(false)
    expect(await screen.findByRole('button', { name: IMPORT_LABEL })).toBeVisible()
  })

  it.each(['replayed', 'expired', 'truncated'])('retries a lost import after throttling and reconciles the %s receipt', async (outcome) => {
    const keys: string[] = []
    apiCallMock.mockImplementation(async (url: string, options?: { headers: Record<string, string> }) => {
      if (url === '/api/ledger/idempotency') {
        return { ok: true, result: { keyRequired: true, issueDate: '2026-03-01', epoch: '7' } }
      }
      if (url === '/api/ledger/accounts/import-default-chart-of-accounts') {
        keys.push(options!.headers['Idempotency-Key'])
        if (keys.length === 1 && outcome === 'truncated') return { ok: true, status: 200, result: null }
        if (keys.length === 1) throw new TypeError('Failed to fetch')
        if (keys.length === 2) return { ok: false, status: 429, result: { error: 'Too many requests' } }
        if (outcome === 'expired') {
          return { ok: false, status: 409, result: { error: 'idempotency_key_expired', outcome: { status: 200, reference: 'org' } } }
        }
        return { ok: true, result: { ok: true, createdAccountTypeCount: 1, createdAccountCount: 1 } }
      }
      return totalsResponse(keys.length ? 1 : 0)
    })
    const first = renderWithProviders(<LedgerAccountsPage />)
    fireEvent.click(await screen.findByRole('button', { name: IMPORT_LABEL }))
    await waitFor(() => expect(flash).toHaveBeenCalledWith(
      'The outcome of the original request is not known yet. Retry later with the same Idempotency-Key.',
      'error',
    ))
    expect(keys).toHaveLength(1)
    first.unmount()

    const second = renderWithProviders(<LedgerAccountsPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Retry chart import' }))
    await waitFor(() => expect(keys).toHaveLength(2))
    second.unmount()

    renderWithProviders(<LedgerAccountsPage />)
    await waitForAccountsLoaded()
    const retry = await screen.findByRole('button', { name: 'Retry chart import' })
    fireEvent.click(retry)
    await waitFor(() => expect(retry).not.toBeInTheDocument())
    expect(keys[0]).toMatch(/^7\.2026-03-01\.[a-f0-9]{32}$/)
    expect(keys).toEqual([keys[0], keys[0], keys[0]])
    expect(apiCallMock.mock.calls.filter(([url]) => url === '/api/ledger/idempotency')).toHaveLength(1)
  })

  it('requires a new confirmation after a lost rejection is verified outside the replay window', async () => {
    const keys: string[] = []
    apiCallMock.mockImplementation(async (url: string, options?: { headers: Record<string, string> }) => {
      if (url === '/api/ledger/idempotency') {
        return { ok: true, result: { keyRequired: true, issueDate: '2026-03-01', epoch: '7' } }
      }
      if (url === '/api/ledger/accounts/import-default-chart-of-accounts') {
        keys.push(options!.headers['Idempotency-Key'])
        if (keys.length === 1) throw new Error('lost response')
        return { ok: false, status: 409, result: {
          error: 'idempotency_key_expired', outcome: { status: 409, reference: 'http_409' }, message: 'Previous request rejected',
        } }
      }
      return totalsResponse(0)
    })
    renderWithProviders(<LedgerAccountsPage />)
    fireEvent.click(await screen.findByRole('button', { name: IMPORT_LABEL }))
    fireEvent.click(await screen.findByRole('button', { name: 'Retry chart import' }))
    expect(await screen.findByRole('button', { name: IMPORT_LABEL })).toBeVisible()
    expect(keys).toEqual([keys[0], keys[0]])
    expect(localStorage.length).toBe(0)
  })

  it('shows progress and blocks another import until the request finishes', async () => {
    const response = deferred()
    const post = jest.fn(() => response.promise)
    apiCallMock.mockImplementation(async (url: string) => {
      if (url === '/api/ledger/idempotency') {
        return { ok: true, result: { keyRequired: true, issueDate: '2026-03-01', epoch: '7' } }
      }
      if (url === '/api/ledger/accounts/import-default-chart-of-accounts') return post()
      return totalsResponse(0)
    })
    renderWithProviders(<LedgerAccountsPage />)
    const button = await screen.findByRole('button', { name: IMPORT_LABEL })
    fireEvent.click(button)
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1))
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('aria-busy', 'true')
    expect(screen.getByRole('status')).toBeVisible()
    fireEvent.click(button)
    response.resolve({ ok: false, status: 429, result: { error: 'Try again later' } })
    expect(await screen.findByRole('button', { name: 'Retry chart import' })).toBeEnabled()
    expect(post).toHaveBeenCalledTimes(1)
  })

  it('is not offered when account types exist but there are no accounts (R3)', async () => {
    mockTotals(0, 1)
    renderWithProviders(<LedgerAccountsPage />)
    await waitForAccountsLoaded()
    await waitFor(() => expect(apiCallMock).toHaveBeenCalledWith('/api/ledger/account-types?page=1&pageSize=100'))
    expect(screen.queryByRole('button', { name: IMPORT_LABEL })).not.toBeInTheDocument()
  })

  it('is not offered when the chart has accounts', async () => {
    mockTotals(3, 0)
    renderWithProviders(<LedgerAccountsPage />)
    await waitForAccountsLoaded()
    expect(screen.queryByRole('button', { name: IMPORT_LABEL })).not.toBeInTheDocument()
  })

  it('stays hidden until the account-types total has answered', async () => {
    const accountTypes = deferred()
    mockTotals(0, accountTypes)
    renderWithProviders(<LedgerAccountsPage />)
    await waitFor(() => expect(apiCallMock).toHaveBeenCalledWith('/api/ledger/accounts?page=1&pageSize=100'))
    expect(screen.queryByRole('button', { name: IMPORT_LABEL })).not.toBeInTheDocument()

    accountTypes.resolve(totalsResponse(0))
    expect(await screen.findByRole('button', { name: IMPORT_LABEL })).toBeInTheDocument()
  })

  it('stays hidden when the account-types total cannot be read', async () => {
    apiCallMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/ledger/account-types')) return { ok: false, status: 500, result: null }
      if (url.startsWith('/api/ledger/')) return totalsResponse(0)
      return { ok: false, status: 404, result: null }
    })
    renderWithProviders(<LedgerAccountsPage />)
    await waitForAccountsLoaded()
    await waitFor(() => expect(apiCallMock).toHaveBeenCalledWith('/api/ledger/account-types?page=1&pageSize=100'))
    expect(screen.queryByRole('button', { name: IMPORT_LABEL })).not.toBeInTheDocument()
  })

  it('is never offered without ledger.accounts.manage', async () => {
    grantedFeatures = ['ledger.accounts.view']
    mockTotals(0, 0)
    renderWithProviders(<LedgerAccountsPage />)
    await waitForAccountsLoaded()
    expect(screen.queryByRole('button', { name: IMPORT_LABEL })).not.toBeInTheDocument()
  })
})
