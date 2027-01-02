/** @jest-environment jsdom */

import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import EudrStatementsPage from '../page'
import { clearAllOperations, getOperationStorageKey, markUndoRefused, setOperationOwner } from '@open-mercato/ui/backend/operations/store'

type StatementRowStub = {
  id: string
  title: string
  commodity: string
  status: string
  updatedAt: string
  latestRisk: null
}

const mockApiCall = jest.fn()
let mockSearchParams = new URLSearchParams()
const mockRunMutation = jest.fn()
const mockConfirm = jest.fn(async () => true)
const mockFlash = jest.fn()
let mockGrantedFeatures: string[] = ['eudr.statements.view', 'eudr.statements.manage']

const messages: Record<string, string> = {
  'eudr.errors.archivedReadOnly': 'Archived statements are read-only.',
  'eudr.statements.list.deleteError': 'Could not delete the statement.',
  'eudr.statements.list.actions.delete': 'Delete',
  'eudr.statements.list.actions.edit': 'Edit',
  'eudr.statements.duplicateAction': 'Duplicate',
}

function statementRow(id: string, status: string): StatementRowStub {
  return {
    id,
    title: `Statement ${id}`,
    commodity: 'coffee',
    status,
    updatedAt: '2026-08-01T10:00:00.000Z',
    latestRisk: null,
  }
}

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ isReady: true, payload: { grantedFeatures: mockGrantedFeatures } }),
}))

jest.mock('next/navigation', () => ({
  usePathname: () => '/backend',
  useSearchParams: () => mockSearchParams,
  useRouter: () => ({ push: jest.fn() }),
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a {...props}>{children}</a>
  ),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({
    data,
    actions,
    rowActions,
    onRowClick,
    emptyState,
    columns,
  }: {
    data?: StatementRowStub[]
    actions?: React.ReactNode
    rowActions?: (row: StatementRowStub) => React.ReactNode
    onRowClick?: (row: StatementRowStub) => void
    emptyState?: React.ReactNode
    columns: Array<{ cell: (context: { row: { original: StatementRowStub } }) => React.ReactNode }>
  }) => (
    <div data-testid="statements-list" data-clickable={Boolean(onRowClick)}>
      {actions}
      {emptyState}
      {(data ?? []).map((row) => (
        <div key={row.id} data-testid={`row-${row.id}`}>
          {columns[0].cell({ row: { original: row } })}
          {rowActions?.(row)}
        </div>
      ))}
    </div>
  ),
}))

jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ items }: { items: Array<{ id?: string; label: string; onSelect?: () => void }> }) => (
    <>
      {items.map((item) => (
        <button key={item.id} type="button" data-testid={`action-${item.id}`} onClick={item.onSelect}>
          {item.label}
        </button>
      ))}
    </>
  ),
}))

jest.mock('@open-mercato/ui/backend/filters/ListEmptyState', () => ({
  ListEmptyState: ({ createHref }: { createHref?: string }) => createHref ? <a href={createHref}>Empty action</a> : null,
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: (...args: unknown[]) => mockRunMutation(...args),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: () => mockConfirm(),
    ConfirmDialogElement: null,
  }),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  withScopedApiRequestHeaders: (_headers: unknown, operation: () => unknown) => operation(),
}))

jest.mock('@open-mercato/ui/backend/utils/optimisticLock', () => ({
  buildOptimisticLockHeader: jest.fn(() => ({})),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => mockFlash(...args),
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: jest.fn(() => false),
}))

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

jest.mock('@open-mercato/ui/primitives/status-badge', () => ({
  StatusBadge: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 1,
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (key: string) => messages[key] ?? key
  return { useLocale: () => 'en', useT: () => translate }
})

async function renderListWith(rows: StatementRowStub[]): Promise<void> {
  mockApiCall.mockResolvedValue({
    ok: true,
    result: { items: rows, total: rows.length, totalPages: 1 },
  })
  render(<EudrStatementsPage />)
  await waitFor(() => expect(screen.getByTestId(`row-${rows[0].id}`)).toBeTruthy())
}

function linkHrefs(): Array<string | null> {
  return screen.queryAllByRole('link').map((link) => link.getAttribute('href'))
}

describe('EUDR statements list', () => {
  beforeEach(() => {
    mockSearchParams = new URLSearchParams()
    jest.clearAllMocks()
    mockConfirm.mockResolvedValue(true)
    mockGrantedFeatures = ['eudr.statements.view', 'eudr.statements.manage']
  })

  it('loads available statements directly from the overview link', async () => {
    mockSearchParams.set('status', 'available')
    await renderListWith([statementRow('available-1', 'available')])
    expect(mockApiCall.mock.calls[0][0]).toContain('status=available')
  })

  it('ignores unknown status values instead of sending invalid filters', async () => {
    mockSearchParams.set('status', 'unknown')
    await renderListWith([statementRow('draft-1', 'draft')])
    expect(mockApiCall.mock.calls[0][0]).not.toContain('status=')
  })

  it('offers Delete for a statement that can still be deleted', async () => {
    await renderListWith([statementRow('draft-1', 'draft')])

    expect(screen.queryByTestId('action-delete')).not.toBeNull()
  })

  it('hides Delete for an archived statement, which the server always refuses', async () => {
    await renderListWith([statementRow('archived-1', 'archived')])

    expect(screen.queryByTestId('action-edit')).not.toBeNull()
    expect(screen.queryByTestId('action-duplicate')).not.toBeNull()
    expect(screen.queryByTestId('action-delete')).toBeNull()
  })

  it('names the reason when a delete is refused instead of showing generic copy', async () => {
    mockRunMutation.mockRejectedValue(
      Object.assign(new Error('[internal] eudr statement delete failed'), {
        status: 400,
        error: 'eudr.errors.archivedReadOnly',
      }),
    )

    await renderListWith([statementRow('draft-1', 'draft')])
    fireEvent.click(screen.getByTestId('action-delete'))

    await waitFor(() => expect(mockFlash).toHaveBeenCalled())
    expect(mockFlash).toHaveBeenCalledWith('Archived statements are read-only.', 'error')
  })

  it('falls back to the generic copy when the failure carries no reason', async () => {
    mockRunMutation.mockRejectedValue(new Error('Failed to fetch'))

    await renderListWith([statementRow('draft-1', 'draft')])
    fireEvent.click(screen.getByTestId('action-delete'))

    await waitFor(() => expect(mockFlash).toHaveBeenCalled())
    expect(mockFlash).toHaveBeenCalledWith('Could not delete the statement.', 'error')
  })
  it('reloads current rows when an undo is refused', async () => {
    setOperationOwner('operator', { tenantId: 'tenant', organizationId: 'organization' })
    clearAllOperations()
    try {
      await renderListWith([statementRow('current-1', 'draft')])
      mockApiCall.mockResolvedValue({
        ok: true, result: { items: [{ ...statementRow('current-1', 'draft'), title: 'Later version kept' }], total: 1, totalPages: 1 },
      })
      const previousCalls = mockApiCall.mock.calls.length
      act(() => markUndoRefused('stale-statement-undo', getOperationStorageKey()))
      await waitFor(() => expect(mockApiCall.mock.calls.length).toBeGreaterThan(previousCalls))
      await waitFor(() => expect(screen.getByText('Later version kept')).toBeTruthy())
    } finally {
      act(() => {
        clearAllOperations()
        setOperationOwner(null)
      })
    }
  })

  it('hides create, row actions and editor links from a statements viewer', async () => {
    mockGrantedFeatures = ['eudr.statements.view']
    await renderListWith([statementRow('draft-1', 'draft')])

    expect(screen.getByText('Statement draft-1')).toBeTruthy()
    expect(linkHrefs()).toEqual([])
    expect(screen.queryByTestId('action-edit')).toBeNull()
    expect(screen.queryByTestId('action-duplicate')).toBeNull()
    expect(screen.queryByTestId('action-delete')).toBeNull()
    expect(screen.getByTestId('statements-list')).toHaveAttribute('data-clickable', 'false')
  })

  it('keeps create, row actions and editor links for a statements manager', async () => {
    mockGrantedFeatures = ['eudr.statements.*']
    await renderListWith([statementRow('draft-1', 'draft')])

    expect(linkHrefs()).toEqual(expect.arrayContaining([
      '/backend/eudr/statements/create',
      '/backend/eudr/statements/draft-1',
    ]))
    expect(screen.queryByTestId('action-edit')).not.toBeNull()
    expect(screen.queryByTestId('action-duplicate')).not.toBeNull()
    expect(screen.queryByTestId('action-delete')).not.toBeNull()
    expect(screen.getByTestId('statements-list')).toHaveAttribute('data-clickable', 'true')
  })
})
