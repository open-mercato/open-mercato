/**
 * @jest-environment jsdom
 */

import type React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall, apiCallOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { dismissRecordConflict, getRecordConflictForTest } from '@open-mercato/ui/backend/conflicts'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import SsoConfigListPage from '../backend/page'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
  usePathname: () => '/backend/sso/config',
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  apiCallOrThrow: jest.fn(),
  withScopedApiRequestHeaders: jest.fn((_headers: Record<string, string>, operation: () => Promise<unknown>) => operation()),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: jest.fn().mockResolvedValue(true),
    ConfirmDialogElement: null,
  }),
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ data, rowActions }: { data: Array<{ id: string; name?: string | null }>; rowActions?: (row: unknown) => React.ReactNode }) => (
    <div>
      {data.map((row) => (
        <div key={row.id}>
          <span>{row.name}</span>
          {rowActions?.(row)}
        </div>
      ))}
    </div>
  ),
}))

jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ items }: { items: Array<{ id: string; label: string; onSelect: () => void }> }) => (
    <div>
      {items.map((item) => (
        <button key={item.id} type="button" onClick={item.onSelect}>{item.label}</button>
      ))}
    </div>
  ),
}))

const apiCallMock = apiCall as jest.Mock
const apiCallOrThrowMock = apiCallOrThrow as jest.Mock
const flashMock = flash as jest.Mock

const ROW = {
  id: 'config-1',
  name: 'Corporate IdP',
  protocol: 'oidc',
  issuer: 'https://idp.example.com',
  allowedDomains: ['example.com'],
  isActive: false,
  hasClientSecret: true,
  organizationId: 'org-1',
  tenantId: 'tenant-1',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
}

function respond(result: unknown, status = 200) {
  return { ok: status < 400, status, result, response: {}, cacheStatus: null }
}

describe('SSO config list page optimistic locking', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    apiCallMock.mockResolvedValue(respond({ items: [ROW], total: 1, totalPages: 1 }))
  })

  afterEach(dismissRecordConflict)

  it.each(['unavailable', 'interrupted'])('offers retry instead of configuration on an %s initial request', async (failure) => {
    if (failure === 'unavailable') apiCallMock.mockResolvedValueOnce(respond(null, 503))
    else apiCallMock.mockRejectedValueOnce(new Error('interrupted'))
    apiCallMock.mockResolvedValueOnce(respond({ items: [], total: 0, totalPages: 1 }))

    renderWithProviders(<SsoConfigListPage />)
    const retry = await screen.findByRole('button', { name: 'Retry' })
    expect(screen.getByText('Failed to load SSO configuration')).toBeTruthy()
    expect(screen.queryByText('Configure SSO')).toBeNull()
    fireEvent.click(retry)
    expect(await screen.findByText('No SSO configured')).toBeTruthy()
    expect(screen.getByText('Configure SSO')).toBeTruthy()
  })

  it('removes stale rows when an activation succeeds but its refresh fails', async () => {
    apiCallOrThrowMock.mockResolvedValueOnce(respond({ ok: true }))
    renderWithProviders(<SsoConfigListPage />)
    const activate = await screen.findByRole('button', { name: 'Activate' })
    apiCallMock.mockResolvedValueOnce(respond(null, 503))
    fireEvent.click(activate)
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(screen.queryByText(ROW.name)).toBeNull()
    expect(screen.queryByText('Configure SSO')).toBeNull()
  })

  it('sends row.updatedAt on activation, prevents rapid double-click, and refreshes the list on conflict', async () => {
    const refreshedRow = { ...ROW, updatedAt: '2026-11-01T00:00:00.009Z' }
    apiCallMock
      .mockResolvedValueOnce(respond({ items: [ROW], total: 1, totalPages: 1 }))
      .mockResolvedValueOnce(respond({ items: [refreshedRow], total: 1, totalPages: 1 }))
    apiCallOrThrowMock.mockRejectedValueOnce(Object.assign(new Error('record_modified'), {
      status: 409,
      body: {
        code: 'optimistic_lock_conflict',
        currentUpdatedAt: refreshedRow.updatedAt,
        expectedUpdatedAt: ROW.updatedAt,
      },
    }))

    renderWithProviders(<SsoConfigListPage />)
    const activateBtn = await screen.findByRole('button', { name: 'Activate' })
    fireEvent.click(activateBtn)

    await waitFor(() => expect(getRecordConflictForTest()?.currentUpdatedAt).toBe(refreshedRow.updatedAt))
    expect(withScopedApiRequestHeaders).toHaveBeenLastCalledWith(
      { [OPTIMISTIC_LOCK_HEADER_NAME]: ROW.updatedAt },
      expect.any(Function),
    )

    await act(async () => getRecordConflictForTest()?.onRefresh?.())
    expect(apiCallMock).toHaveBeenCalledTimes(2)
  })

  it('sends row.updatedAt on delete and awaits refresh while blocking duplicate in-flight actions', async () => {
    let resolveDelete!: (value: unknown) => void
    apiCallOrThrowMock.mockImplementationOnce(() => new Promise((resolve) => { resolveDelete = resolve }))

    renderWithProviders(<SsoConfigListPage />)
    const deleteBtn = await screen.findByRole('button', { name: 'Delete' })
    fireEvent.click(deleteBtn)
    await waitFor(() => expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1))
    expect(withScopedApiRequestHeaders).toHaveBeenLastCalledWith(
      { [OPTIMISTIC_LOCK_HEADER_NAME]: ROW.updatedAt },
      expect.any(Function),
    )

    fireEvent.click(deleteBtn)
    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1)

    resolveDelete(respond({ ok: true }))
    await waitFor(() => expect(flashMock).toHaveBeenCalledWith('SSO configuration deleted', 'success'))
    expect(apiCallMock).toHaveBeenCalledTimes(2)
  })
})
