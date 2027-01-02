/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'

const apiCallMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  withScopedApiRequestHeaders: (_headers: unknown, run: () => unknown) => run(),
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: jest.fn(() => false),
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
  useBackendChrome: () => ({
    payload: { grantedFeatures: ['ledger.accounts.view', 'ledger.accounts.manage'], currentOrganization: { id: 'org' } },
  }),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageHeader: () => null,
}))

jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ items }: { items: Array<{ id: string; label: string; onSelect?: () => void }> }) => (
    <div>
      {items.map((item) =>
        item.onSelect ? (
          <button key={item.id} type="button" onClick={item.onSelect}>
            {item.label}
          </button>
        ) : null,
      )}
    </div>
  ),
}))

type MockRow = { id: string; number?: string; subRows?: MockRow[] }

// The chart renders accounts as sub-rows of their account type, so the mock
// flattens the tree and renders row actions for every row it gets.
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({
    data,
    rowActions,
    isLoading,
  }: {
    data: MockRow[]
    rowActions?: (row: MockRow) => React.ReactNode
    isLoading?: boolean
  }) => (
    <div data-testid="accounts-table" data-loading={isLoading ? 'true' : 'false'}>
      {data.flatMap((row) => [row, ...(row.subRows ?? [])]).map((row) => (
        <div key={row.id} data-testid={`account-row-${row.id}`}>
          <span>{row.number}</span>
          {rowActions?.(row)}
        </div>
      ))}
    </div>
  ),
}))

import LedgerAccountsPage from '../page'

const ACCOUNT_ROW = {
  id: '00000000-0000-4000-8000-000000000200',
  number: '200-1',
  accountTypeId: '00000000-0000-4000-8000-000000000001',
  description: 'Receivables',
  organizationId: 'org',
  tenantId: 'tenant',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}

const ACCOUNT_TYPE = {
  id: ACCOUNT_ROW.accountTypeId,
  number: '200',
  name: 'Receivables',
  normalBalance: 'DEBIT',
  accountGroupId: null,
  organizationId: 'org',
}

function setupAccountsList(deleteHandler: () => Promise<unknown>) {
  apiCallMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/api/ledger/accounts' && init?.method === 'DELETE') {
      return deleteHandler()
    }
    if (url.startsWith('/api/ledger/account-types')) {
      return { ok: true, status: 200, result: { items: [ACCOUNT_TYPE], total: 1, page: 1, totalPages: 1 } }
    }
    if (url.startsWith('/api/ledger/account-groups')) {
      return { ok: true, status: 200, result: { items: [], total: 0, page: 1, totalPages: 1 } }
    }
    if (url.startsWith('/api/ledger/accounts')) {
      return { ok: true, status: 200, result: { items: [ACCOUNT_ROW], total: 1, page: 1, totalPages: 1 } }
    }
    return { ok: false, status: 404, result: null }
  })
}

async function triggerDelete() {
  renderWithProviders(<LedgerAccountsPage />)
  const deleteButton = await screen.findByRole('button', { name: /delete/i })
  fireEvent.click(deleteButton)
}

describe('ledger accounts page: delete error handling', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(surfaceRecordConflict).mockReturnValue(false)
  })

  it('surfaces the 409 server explanation when an account is used in invoice posting settings', async () => {
    const refusal = 'Change the sales invoice posting settings or disable posting before deleting this account.'
    setupAccountsList(async () => ({ ok: false, status: 409, result: { error: refusal } }))

    await triggerDelete()

    await waitFor(() => expect(flash).toHaveBeenCalledWith(refusal, 'error'))
    expect(flash).not.toHaveBeenCalledWith('Could not delete this account', 'error')
  })

  it('surfaces a localized 409 refusal explanation verbatim', async () => {
    const refusalPl = 'Przed usunięciem konta zmień ustawienia księgowania faktur sprzedaży lub wyłącz księgowanie.'
    setupAccountsList(async () => ({ ok: false, status: 409, result: { error: refusalPl } }))

    await triggerDelete()

    await waitFor(() => expect(flash).toHaveBeenCalledWith(refusalPl, 'error'))
  })

  it('surfaces the 409 refusal explanation when an account has posted journal entries', async () => {
    const refusal = 'This account cannot be deleted because it has posted journal entries.'
    setupAccountsList(async () => ({ ok: false, status: 409, result: { error: refusal } }))

    await triggerDelete()

    await waitFor(() => expect(flash).toHaveBeenCalledWith(refusal, 'error'))
  })

  it('preserves surfaceRecordConflict for optimistic-lock 409 conflicts without flashing a toast', async () => {
    jest.mocked(surfaceRecordConflict).mockReturnValue(true)
    const conflictBody = {
      error: 'record_modified',
      code: 'optimistic_lock_conflict',
      currentUpdatedAt: '2026-01-02T00:00:00.000Z',
      expectedUpdatedAt: '2026-01-01T00:00:00.000Z',
    }
    setupAccountsList(async () => ({ ok: false, status: 409, result: conflictBody }))

    await triggerDelete()

    await waitFor(() =>
      expect(surfaceRecordConflict).toHaveBeenCalledWith(
        expect.objectContaining({ status: 409, code: 'optimistic_lock_conflict' }),
        expect.any(Function),
        expect.objectContaining({ onRefresh: expect.any(Function) }),
      ),
    )
    expect(flash).not.toHaveBeenCalled()
  })

  it('falls back to the generic delete error on 500 responses and never leaks raw server errors or stack traces', async () => {
    setupAccountsList(async () => ({
      ok: false,
      status: 500,
      result: { error: 'TypeError: Cannot read properties of undefined\n    at deleteAccount (db.ts:42)' },
    }))

    await triggerDelete()

    await waitFor(() => expect(flash).toHaveBeenCalledWith('Could not delete this account', 'error'))
  })

  it('falls back to the generic delete error when a 4xx payload contains an [internal] message', async () => {
    setupAccountsList(async () => ({
      ok: false,
      status: 400,
      result: { error: '[internal] Account id must be a UUID.' },
    }))

    await triggerDelete()

    await waitFor(() => expect(flash).toHaveBeenCalledWith('Could not delete this account', 'error'))
  })

  it('falls back to the generic delete error for raw snake_case machine codes without a human message', async () => {
    setupAccountsList(async () => ({
      ok: false,
      status: 409,
      result: { error: 'extension_policy_mismatch', code: 'extension_policy_mismatch' },
    }))

    await triggerDelete()

    await waitFor(() => expect(flash).toHaveBeenCalledWith('Could not delete this account', 'error'))
  })

  it('uses a user-facing message field when error is a snake_case machine code', async () => {
    setupAccountsList(async () => ({
      ok: false,
      status: 409,
      result: { error: 'extension_policy_mismatch', message: 'Deleting is disabled by organization policy.' },
    }))

    await triggerDelete()

    await waitFor(() => expect(flash).toHaveBeenCalledWith('Deleting is disabled by organization policy.', 'error'))
  })

  it('falls back to the generic delete error when a 4xx payload is empty, whitespace, or contains stack frames', async () => {
    setupAccountsList(async () => ({
      ok: false,
      status: 422,
      result: { error: 'Unexpected failure\n    at Object.handler (/app/route.ts:12:3)' },
    }))

    await triggerDelete()

    await waitFor(() => expect(flash).toHaveBeenCalledWith('Could not delete this account', 'error'))
  })

  it('does not let a response body status field overwrite the HTTP status code', async () => {
    setupAccountsList(async () => ({
      ok: false,
      status: 409,
      result: { status: 200, error: 'Account cannot be deleted while referenced.' },
    }))

    await triggerDelete()

    await waitFor(() => expect(flash).toHaveBeenCalledWith('Account cannot be deleted while referenced.', 'error'))
  })

  it('falls back to the generic delete error on network failure', async () => {
    setupAccountsList(async () => {
      throw new TypeError('Failed to fetch')
    })

    await triggerDelete()

    await waitFor(() => expect(flash).toHaveBeenCalledWith('Could not delete this account', 'error'))
  })

  it('flashes success when account deletion succeeds', async () => {
    setupAccountsList(async () => ({ ok: true, status: 200, result: { ok: true } }))

    await triggerDelete()

    await waitFor(() => expect(flash).toHaveBeenCalledWith('Account deleted', 'success'))
  })
})
