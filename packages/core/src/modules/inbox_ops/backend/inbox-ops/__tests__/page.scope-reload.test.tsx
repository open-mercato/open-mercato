/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { emitOrganizationScopeChanged } from '@open-mercato/shared/lib/frontend/organizationEvents'
import InboxOpsProposalsPage from '../page'

type ApiResult<T> = { ok: boolean; result: T }

const apiCallMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
  }),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: jest.fn(async () => true),
    ConfirmDialogElement: null,
  }),
}))

jest.mock('next/navigation', () => ({
  usePathname: () => '/backend',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ data, actions, emptyState, searchPlaceholder, onSearchChange }: {
    data: { id: string; summary: string }[]
    actions: React.ReactNode
    emptyState?: React.ReactNode
    searchPlaceholder: string
    onSearchChange: (value: string) => void
  }) => (
    <div>
      {actions}
      {emptyState}
      <input placeholder={searchPlaceholder} onChange={(event) => onSearchChange(event.target.value)} />
      {data.map(({ id, summary }) => <span key={id}>{summary}</span>)}
    </div>
  ),
}))

function okResult<T>(result: T): ApiResult<T> {
  return { ok: true, result }
}

function configureApi(scope: { inboxAddress: string; pending: number }) {
  apiCallMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/inbox_ops/proposals/counts')) {
      return okResult({ pending: scope.pending, partial: 0, accepted: 0, rejected: 0 })
    }
    if (url.startsWith('/api/inbox_ops/settings')) {
      return okResult({ settings: { inboxAddress: scope.inboxAddress } })
    }
    if (url.startsWith('/api/inbox_ops/proposals')) {
      return okResult({ items: [], total: 0, page: 1, totalPages: 1 })
    }
    return okResult({})
  })
}

beforeEach(() => {
  apiCallMock.mockReset()
})

describe('InboxOpsProposalsPage scope reload', () => {
  it('keeps new search results when settings are pending and the old list completes last', async () => {
    let resolveInitial!: (result: ApiResult<unknown>) => void
    const initial = new Promise<ApiResult<unknown>>((resolve) => { resolveInitial = resolve })
    let oldSignal: AbortSignal | undefined
    apiCallMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/settings')) return new Promise(() => {})
      if (url.endsWith('/counts')) throw new Error('Counts unavailable')
      if (url.includes('search=next')) {
        return okResult({ items: [{ id: '2', summary: 'Latest proposal', status: 'pending', confidence: '1' }], total: 1 })
      }
      if (url.startsWith('/api/inbox_ops/proposals?')) {
        oldSignal = init?.signal ?? undefined
        return initial
      }
      return okResult({})
    })
    renderWithProviders(<InboxOpsProposalsPage />)
    const input = await screen.findByPlaceholderText('Search proposals...')
    fireEvent.change(input, { target: { value: 'next' } })
    await screen.findByText('Latest proposal')
    expect(oldSignal?.aborted).toBe(true)
    await act(async () => {
      resolveInitial(okResult({ items: [{ id: '1', summary: 'Old proposal' }], total: 1 }))
      await initial
    })
    expect(screen.queryByText('Old proposal')).toBeNull()
    expect(screen.getByText('Latest proposal')).toBeTruthy()
  })

  it('reloads counts and settings when the organization scope changes', async () => {
    configureApi({ inboxAddress: 'org-a@inbox.example.com', pending: 0 })

    renderWithProviders(<InboxOpsProposalsPage />)

    await waitFor(() => {
      expect(screen.getByText('org-a@inbox.example.com')).toBeTruthy()
    })

    const countsCallsBefore = apiCallMock.mock.calls.filter(([url]) =>
      typeof url === 'string' && url.startsWith('/api/inbox_ops/proposals/counts'),
    ).length
    const settingsCallsBefore = apiCallMock.mock.calls.filter(([url]) =>
      typeof url === 'string' && url.startsWith('/api/inbox_ops/settings'),
    ).length

    configureApi({ inboxAddress: 'org-b@inbox.example.com', pending: 0 })

    act(() => {
      emitOrganizationScopeChanged({
        organizationId: 'org-b',
        tenantId: 'tenant-b',
      })
    })

    await waitFor(() => {
      expect(screen.getByText('org-b@inbox.example.com')).toBeTruthy()
    })
    expect(screen.queryByText('org-a@inbox.example.com')).toBeNull()

    const countsCallsAfter = apiCallMock.mock.calls.filter(([url]) =>
      typeof url === 'string' && url.startsWith('/api/inbox_ops/proposals/counts'),
    ).length
    const settingsCallsAfter = apiCallMock.mock.calls.filter(([url]) =>
      typeof url === 'string' && url.startsWith('/api/inbox_ops/settings'),
    ).length

    expect(countsCallsAfter).toBeGreaterThan(countsCallsBefore)
    expect(settingsCallsAfter).toBeGreaterThan(settingsCallsBefore)
  })
})
