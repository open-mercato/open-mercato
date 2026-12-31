/**
 * @jest-environment jsdom
 */

import '@testing-library/jest-dom'
import * as React from 'react'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { raiseCrudError } from '@open-mercato/ui/backend/utils/serverErrors'
import type { InjectionRowActionWidget } from '@open-mercato/shared/modules/widgets/injection'
import { InjectionPosition } from '@open-mercato/shared/modules/widgets/injection-position'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import type { ModuleInjectionWidgetEntry } from '@open-mercato/shared/modules/registry'
import { registerCoreInjectionTables, registerCoreInjectionWidgets, registerEnabledModuleIds } from '@open-mercato/shared/modules/widgets/injection-loader'

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
window.ResizeObserver = MockResizeObserver

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  apiCallOrThrow: jest.fn(),
  readApiResultOrThrow: jest.fn(),
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), refresh: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
  usePathname: () => '',
  useSearchParams: () => new URLSearchParams(),
}))

const mockPermissions = {
  currentUserId: 'user-1',
  canViewTenant: true,
  canUndoSelf: true,
  canUndoTenant: true,
  canRedoSelf: true,
  canRedoTenant: true,
  isLoading: false,
}

jest.mock('@open-mercato/ui/backend/version-history', () => {
  const actual = jest.requireActual('@open-mercato/ui/backend/version-history')
  return {
    ...actual,
    useAuditPermissions: () => mockPermissions,
  }
})

jest.mock('../ActionLogDetailsDialog', () => ({
  ActionLogDetailsDialog: ({ item }: { item: { id: string } }) => (
    <div data-testid="action-log-details-dialog">{item.id}</div>
  ),
}))

import { AuditLogsActions, type ActionLogItem } from '../AuditLogsActions'
import polish from '../../i18n/pl.json'
import { clearAllOperations, setOperationOwner } from '@open-mercato/ui/backend/operations/store'

const baseItem: ActionLogItem = {
  id: 'log-1',
  commandId: 'catalog.products.delete',
  actionLabel: 'Delete product',
  executionState: 'done',
  actorUserId: 'user-1',
  actorUserName: 'Admin',
  tenantId: 'tenant-1',
  tenantName: 'Tenant',
  organizationId: 'org-1',
  organizationName: 'Org',
  resourceKind: 'catalog.product',
  resourceId: 'product-1',
  undoToken: 'undo-token-1',
  createdAt: '2026-10-01T10:00:00.000Z',
  updatedAt: '2026-10-01T10:00:00.000Z',
}

async function findRowButton(name: string): Promise<HTMLElement> {
  const buttons = await screen.findAllByRole('button', { name })
  const inRow = buttons.find((button) => button.closest('tr'))
  if (!inRow) throw new Error(`[internal] no row button named ${name}`)
  return inRow
}

function registerRowWidget(widget?: InjectionRowActionWidget) {
  const entries: ModuleInjectionWidgetEntry[] = widget ? [{
    moduleId: 'test', key: widget.metadata.id, widgetId: widget.metadata.id, source: 'package', loader: async () => widget,
  }] : []
  registerCoreInjectionWidgets(entries)
  registerCoreInjectionTables([{
    moduleId: 'test',
    table: widget ? { 'data-table:audit_logs.actions.list:row-actions': widget.metadata.id } : {},
  }], entries)
  registerEnabledModuleIds(['audit_logs', 'test'])
}

function addInspectAction(onSelect = jest.fn(), relativeTo?: string) {
  registerRowWidget({
    metadata: { id: 'test.audit-row-action' },
    rowActions: [{
      id: 'test.inspect', label: 'Inspect record', onSelect,
      placement: relativeTo ? { position: InjectionPosition.Before, relativeTo } : undefined,
    }],
  })
  return onSelect
}

describe('AuditLogsActions row controls', () => {
  beforeEach(() => {
    setOperationOwner('user-1', { tenantId: 'tenant-1', organizationId: 'org-1' })
    clearAllOperations()
    ;(apiCallOrThrow as jest.Mock).mockReset()
    jest.mocked(flash).mockReset()
    Object.assign(mockPermissions, { canUndoSelf: true, canUndoTenant: true, canRedoSelf: true, canRedoTenant: true })
    registerRowWidget()
  })

  afterEach(() => {
    cleanup()
    clearAllOperations()
    setOperationOwner(null)
    registerRowWidget()
  })

  it('runs the undo without opening the details dialog when the row Undo icon is clicked', async () => {
    ;(apiCallOrThrow as jest.Mock).mockResolvedValue({ ok: true })
    const onRefresh = jest.fn().mockResolvedValue(undefined)
    renderWithProviders(<AuditLogsActions items={[baseItem]} onRefresh={onRefresh} />, {
      dict: { 'audit_logs.actions.undo_record': 'Undo row' },
    })

    fireEvent.click(await findRowButton('Undo row'))

    await waitFor(() => expect(apiCallOrThrow).toHaveBeenCalledWith(
      '/api/audit_logs/audit-logs/actions/undo',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ undoToken: 'undo-token-1' }) }),
      expect.anything(),
    ))
    await waitFor(() => expect(onRefresh).toHaveBeenCalled())
    expect(screen.queryByTestId('action-log-details-dialog')).not.toBeInTheDocument()
  })

  it('names each undo control with its action and record (#8874)', async () => {
    renderWithProviders(<AuditLogsActions items={[
      { ...baseItem, snapshotAfter: { name: 'First product' } },
      { ...baseItem, id: 'log-2', resourceId: 'product-2', undoToken: 'token-2', snapshotBefore: { name: 'Second product' } },
    ]} onRefresh={jest.fn()} />, {
      dict: { 'audit_logs.actions.undo_record': 'Undo {action} · {record}' },
    })

    expect(await screen.findByRole('button', { name: 'Undo Delete product · First product' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Undo Delete product · Second product' })).toBeEnabled()
  })

  it.each(['done', 'undone'] as const)('confirms a successful %s operation with its record (#8874)', async (executionState) => {
    jest.mocked(apiCallOrThrow).mockResolvedValue(undefined)
    const onRefresh = jest.fn().mockResolvedValue(undefined)
    renderWithProviders(<AuditLogsActions items={[{
      ...baseItem, executionState, snapshotAfter: { name: 'My product' },
    }]} onRefresh={onRefresh} />, { dict: {
      'audit_logs.actions.undo_record': 'Undo {action} · {record}',
      'audit_logs.actions.redo_record': 'Redo {action} · {record}',
      'audit_logs.actions.undo_success': 'Undone: {action} · {record}',
      'audit_logs.actions.redo_success': 'Redone: {action} · {record}',
    } })
    const verb = executionState === 'done' ? 'Undo' : 'Redo'

    fireEvent.click(await findRowButton(`${verb} Delete product · My product`))

    await waitFor(() => expect(flash).toHaveBeenCalledWith(
      `${executionState === 'done' ? 'Undone' : 'Redone'}: Delete product · My product`, 'success',
    ))
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })

  it('keeps the server reason and never confirms a refused redo (#8874)', async () => {
    jest.mocked(apiCallOrThrow).mockRejectedValue(Object.assign(new Error('The variant was deleted'), { status: 400 }))
    const onRedoError = jest.fn()
    const onRefresh = jest.fn()
    renderWithProviders(<AuditLogsActions items={[{ ...baseItem, executionState: 'undone' }]}
      onRefresh={onRefresh} onRedoError={onRedoError} />, {
      dict: { 'audit_logs.actions.redo_record': 'Redo {action} · {record}' },
    })

    fireEvent.click(await findRowButton('Redo Delete product · catalog.product · product-1'))

    await waitFor(() => expect(onRedoError).toHaveBeenCalledWith('The variant was deleted'))
    expect(flash).not.toHaveBeenCalled()
    expect(onRefresh).not.toHaveBeenCalled()
  })

  it('surfaces a refused undo without opening the details dialog', async () => {
    ;(apiCallOrThrow as jest.Mock).mockRejectedValue(Object.assign(new Error('Undo failed'), { status: 409 }))
    const onUndoError = jest.fn()
    renderWithProviders(
      <AuditLogsActions items={[baseItem]} onRefresh={jest.fn()} onUndoError={onUndoError} />,
      { dict: { 'audit_logs.actions.undo_record': 'Undo row' } },
    )

    fireEvent.click(await findRowButton('Undo row'))

    await waitFor(() => expect(onUndoError).toHaveBeenCalledWith('Undo failed'))
    expect(flash).not.toHaveBeenCalled()
    expect(screen.queryByTestId('action-log-details-dialog')).not.toBeInTheDocument()
  })

  it('does not open the details dialog when the row Redo icon is clicked', async () => {
    ;(apiCallOrThrow as jest.Mock).mockResolvedValue({ ok: true })
    const undoneItem: ActionLogItem = { ...baseItem, executionState: 'undone', undoToken: null }
    renderWithProviders(<AuditLogsActions items={[undoneItem]} onRefresh={jest.fn().mockResolvedValue(undefined)} />, {
      dict: { 'audit_logs.actions.redo_record': 'Redo row' },
    })

    fireEvent.click(await findRowButton('Redo row'))

    await waitFor(() => expect(apiCallOrThrow).toHaveBeenCalled())
    expect(screen.queryByTestId('action-log-details-dialog')).not.toBeInTheDocument()
  })

  it('identifies records, summarizes changes, translates states and keeps native actions sticky', async () => {
    const createdAt = '2026-10-01T10:00:37.000Z'
    renderWithProviders(<AuditLogsActions items={[{
      ...baseItem,
      resourceKind: 'directory.organization',
      snapshotBefore: { view: { name: 'Organization A' } },
      snapshotAfter: { name: 'Organization B' },
      changes: { name: { from: 'Organization A', to: 'Organization B' } },
      createdAt,
    }]} onRefresh={jest.fn()} />, { dict: polish })

    const name = await screen.findByText('Organization B')
    const row = name.closest('tr')!
    expect(within(row).getByText('Nazwa: Organization A → Organization B')).toBeInTheDocument()
    expect(within(row).getByText(polish['audit_logs.version_history.status.done'])).toBeInTheDocument()
    expect(within(row).getByText(formatDisplayDateTime(createdAt, 'en')!)).toBeInTheDocument()
    const undo = within(row).getByRole('button', { name: 'Cofnij: Delete product · Organization B' })
    expect(undo).toHaveAttribute('title', 'Cofnij: Delete product · Organization B')
    expect(undo.closest('td')).toHaveClass('md:sticky', 'md:right-0')
    expect(screen.getByRole('button', { name: polish['audit_logs.actions.undo'] })).toBeInTheDocument()
  })

  it('lets the header toolbar wrap so the undo-last button stays visible on narrow screens', async () => {
    renderWithProviders(<AuditLogsActions items={[baseItem]} onRefresh={jest.fn()}
      headerExtras={<span data-testid="header-extra">extra</span>} />, { dict: polish })
    const undoLast = await screen.findByRole('button', { name: polish['audit_logs.actions.undo'] })
    const toolbar = undoLast.parentElement!
    expect(toolbar).toContainElement(screen.getByTestId('header-extra'))
    expect(toolbar).toHaveClass('flex', 'flex-wrap', 'min-w-0', 'max-w-full')
  })

  it('keeps the ID fallback and only enables the newest undo for each resource', async () => {
    renderWithProviders(<AuditLogsActions items={[baseItem, { ...baseItem, id: 'log-old', undoToken: 'old-token' }]}
      onRefresh={jest.fn()} />, { dict: polish })
    expect(await screen.findAllByText('catalog.product · product-1')).toHaveLength(2)
    expect(screen.getAllByRole('button', { name: 'Cofnij: Delete product · catalog.product · product-1' })).toHaveLength(1)
  })

  it('still opens the details dialog when the row itself is clicked', async () => {
    renderWithProviders(<AuditLogsActions items={[baseItem]} onRefresh={jest.fn()} />, {
      dict: { 'audit_logs.actions.undo_record': 'Undo row' },
    })

    fireEvent.click(await screen.findByText('Delete product'))

    expect(await screen.findByTestId('action-log-details-dialog')).toHaveTextContent('log-1')
    expect(apiCallOrThrow).not.toHaveBeenCalled()
  })

  it.each(['done', 'undone'] as const)('keeps native and contributed actions together for an eligible %s row', async (executionState) => {
    const operation = executionState === 'done' ? 'undo' : 'redo'
    const onInspect = addInspectAction(jest.fn(), operation)
    ;(apiCallOrThrow as jest.Mock).mockResolvedValue({ ok: true })
    const onRefresh = jest.fn().mockResolvedValue(undefined)
    const item = { ...baseItem, executionState }
    renderWithProviders(<AuditLogsActions items={[item]} onRefresh={onRefresh} />, {
      dict: { 'audit_logs.actions.undo_record': 'Undo this action', 'audit_logs.actions.redo_record': 'Redo this action' },
    })

    const trigger = await findRowButton('Open actions')
    expect(trigger.closest('td')).toHaveClass('md:sticky', 'md:right-0')
    fireEvent.click(trigger)
    const label = executionState === 'done' ? 'Undo this action' : 'Redo this action'
    expect(await screen.findByRole('menuitem', { name: label })).toBeInTheDocument()
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Inspect record', label])
    fireEvent.click(screen.getByRole('menuitem', { name: 'Inspect record' }))
    expect(onInspect).toHaveBeenCalledWith(item, expect.objectContaining({ navigate: expect.any(Function) }))
    expect(apiCallOrThrow).not.toHaveBeenCalled()
    expect(screen.queryByTestId('action-log-details-dialog')).not.toBeInTheDocument()

    fireEvent.click(await findRowButton('Open actions'))
    fireEvent.click(await screen.findByRole('menuitem', { name: label }))
    const body = executionState === 'done' ? { undoToken: item.undoToken } : { logId: item.id }
    await waitFor(() => expect(apiCallOrThrow).toHaveBeenCalledWith(
      `/api/audit_logs/audit-logs/actions/${operation}`,
      expect.objectContaining({ method: 'POST', body: JSON.stringify(body) }),
      expect.anything(),
    ))
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1))
    expect(apiCallOrThrow).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('action-log-details-dialog')).not.toBeInTheDocument()
  })

  it.each(['done', 'undone'] as const)('does not grant denied %s operations through contributed actions', async (executionState) => {
    Object.assign(mockPermissions, { canUndoSelf: false, canUndoTenant: false, canRedoSelf: false, canRedoTenant: false })
    const onInspect = addInspectAction()
    renderWithProviders(<AuditLogsActions items={[{ ...baseItem, executionState }]} onRefresh={jest.fn()} />, {
      dict: { 'audit_logs.actions.undo_record': 'Undo this action', 'audit_logs.actions.redo_record': 'Redo this action' },
    })

    fireEvent.click(await findRowButton('Open actions'))
    const inspect = await screen.findByRole('menuitem', { name: 'Inspect record' })
    expect(screen.getAllByRole('menuitem')).toEqual([inspect])
    fireEvent.click(inspect)
    expect(onInspect).toHaveBeenCalledTimes(1)
    expect(apiCallOrThrow).not.toHaveBeenCalled()
    expect(screen.queryByTestId('action-log-details-dialog')).not.toBeInTheDocument()
  })

  it('shows a contributed action only on the rows its isVisible predicate accepts', async () => {
    Object.assign(mockPermissions, { canUndoSelf: false, canUndoTenant: false, canRedoSelf: false, canRedoTenant: false })
    const onSelect = jest.fn()
    registerRowWidget({
      metadata: { id: 'test.audit-row-action' },
      rowActions: [{
        id: 'test.open-run',
        label: 'Open run',
        onSelect,
        isVisible: (row: unknown) => (row as ActionLogItem).id === 'with-run',
      }],
    })
    const items = [
      { ...baseItem, id: 'with-run', actionLabel: 'Agent change' },
      { ...baseItem, id: 'no-run', actionLabel: 'Human change' },
    ]
    renderWithProviders(<AuditLogsActions items={items} onRefresh={jest.fn()} />)

    const agentRow = (await screen.findByText('Agent change')).closest('tr')!
    const humanRow = screen.getByText('Human change').closest('tr')!
    expect(within(humanRow).queryByRole('button', { name: 'Open actions' })).not.toBeInTheDocument()
    fireEvent.click(await within(agentRow).findByRole('button', { name: 'Open actions' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Open run' }))
    expect(onSelect).toHaveBeenCalledWith(items[0], expect.objectContaining({ navigate: expect.any(Function) }))
    expect(screen.queryByTestId('action-log-details-dialog')).not.toBeInTheDocument()
  })

  it('keeps older redo controls disabled without widgets and unavailable in contributed menus', async () => {
    const items = [
      { ...baseItem, id: 'latest', actionLabel: 'Latest undone', executionState: 'undone', updatedAt: '2026-10-01T11:00:00.000Z' },
      { ...baseItem, id: 'older', actionLabel: 'Older undone', executionState: 'undone' },
    ]
    const options = { dict: { 'audit_logs.actions.redo_record': 'Redo this action' } }
    const view = renderWithProviders(<AuditLogsActions items={items} onRefresh={jest.fn()} />, options)
    const older = (await screen.findByText('Older undone')).closest('tr')!
    const disabledRedo = within(older).getByRole('button', { name: 'Redo this action' })
    expect(disabledRedo).toBeDisabled()
    fireEvent.click(disabledRedo)
    expect(apiCallOrThrow).not.toHaveBeenCalled()
    view.unmount()

    addInspectAction()
    renderWithProviders(<AuditLogsActions items={items} onRefresh={jest.fn()} />, options)
    const olderWithWidget = (await screen.findByText('Older undone')).closest('tr')!
    fireEvent.click(await within(olderWithWidget).findByRole('button', { name: 'Open actions' }))
    expect(await screen.findByRole('menuitem', { name: 'Inspect record' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Redo this action' })).not.toBeInTheDocument()
    expect(apiCallOrThrow).not.toHaveBeenCalled()
    expect(screen.queryByTestId('action-log-details-dialog')).not.toBeInTheDocument()
  })

  it('does not offer a second native operation while a contributed-menu undo is pending', async () => {
    addInspectAction()
    let finishUndo!: () => void
    const pendingUndo = new Promise<void>((resolve) => { finishUndo = resolve })
    ;(apiCallOrThrow as jest.Mock).mockReturnValue(pendingUndo)
    const onRefresh = jest.fn().mockResolvedValue(undefined)
    renderWithProviders(<AuditLogsActions items={[baseItem]} onRefresh={onRefresh} />, {
      dict: { 'audit_logs.actions.undo_record': 'Undo this action' },
    })

    try {
      fireEvent.click(await findRowButton('Open actions'))
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Undo this action' }))
      await waitFor(() => expect(apiCallOrThrow).toHaveBeenCalledTimes(1))
      const pendingTrigger = screen.queryByRole('button', { name: 'Open actions' })
      if (pendingTrigger) fireEvent.click(pendingTrigger)
      expect(screen.queryByRole('menuitem', { name: 'Undo this action' })).not.toBeInTheDocument()
      expect(screen.queryByRole('menuitem', { name: 'Redo this action' })).not.toBeInTheDocument()
      expect(onRefresh).not.toHaveBeenCalled()
      expect(screen.queryByTestId('action-log-details-dialog')).not.toBeInTheDocument()
    } finally {
      await act(async () => { finishUndo(); await pendingUndo })
    }
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1))
    expect(apiCallOrThrow).toHaveBeenCalledTimes(1)
  })

  it('hides undo and redo controls, shows "Undo history removed", and skips stripped rows for header undo and latest redo', async () => {
    const items: ActionLogItem[] = [
      {
        ...baseItem,
        id: 'log-done-stripped',
        actionLabel: 'Stripped done action',
        executionState: 'done',
        undoToken: 'stale-token-should-be-ignored',
        strippedAt: '2026-12-10T12:00:00.000Z',
        createdAt: '2026-12-10T11:00:00.000Z',
        updatedAt: '2026-12-10T11:00:00.000Z',
      },
      {
        ...baseItem,
        id: 'log-undone-stripped',
        actionLabel: 'Stripped undone action',
        executionState: 'undone',
        undoToken: null,
        strippedAt: '2026-12-10T12:05:00.000Z',
        createdAt: '2026-12-10T10:30:00.000Z',
        updatedAt: '2026-12-10T11:30:00.000Z',
      },
      {
        ...baseItem,
        id: 'log-done-active',
        actionLabel: 'Active done action',
        executionState: 'done',
        undoToken: 'active-undo-token',
        strippedAt: null,
        createdAt: '2026-12-10T10:00:00.000Z',
        updatedAt: '2026-12-10T10:00:00.000Z',
      },
      {
        ...baseItem,
        id: 'log-undone-active',
        actionLabel: 'Active undone action',
        executionState: 'undone',
        undoToken: null,
        strippedAt: null,
        createdAt: '2026-12-10T09:00:00.000Z',
        updatedAt: '2026-12-10T10:00:00.000Z',
      },
    ]
    ;(apiCallOrThrow as jest.Mock).mockResolvedValue({ ok: true })
    const onRefresh = jest.fn().mockResolvedValue(undefined)
    renderWithProviders(<AuditLogsActions items={items} onRefresh={onRefresh} />, {
      dict: {
        'audit_logs.actions.undo': 'Undo last',
        'audit_logs.actions.undo_record': 'Undo row',
        'audit_logs.actions.redo_record': 'Redo row',
        'audit_logs.actions.history_stripped': 'Undo history removed',
      },
    })

    const strippedDoneRow = (await screen.findByText('Stripped done action')).closest('tr')!
    const strippedUndoneRow = screen.getByText('Stripped undone action').closest('tr')!
    const activeDoneRow = screen.getByText('Active done action').closest('tr')!
    const activeUndoneRow = screen.getByText('Active undone action').closest('tr')!

    expect(within(strippedDoneRow).getByText('Undo history removed')).toBeInTheDocument()
    expect(within(strippedDoneRow).queryByRole('button', { name: 'Undo row' })).not.toBeInTheDocument()
    expect(within(strippedDoneRow).queryByRole('button', { name: 'Redo row' })).not.toBeInTheDocument()

    expect(within(strippedUndoneRow).getByText('Undo history removed')).toBeInTheDocument()
    expect(within(strippedUndoneRow).queryByRole('button', { name: 'Undo row' })).not.toBeInTheDocument()
    expect(within(strippedUndoneRow).queryByRole('button', { name: 'Redo row' })).not.toBeInTheDocument()

    // Active rows stay eligible (not masked by newer stripped rows)
    expect(within(activeDoneRow).getByRole('button', { name: 'Undo row' })).toBeEnabled()
    expect(within(activeUndoneRow).getByRole('button', { name: 'Redo row' })).toBeEnabled()

    // Header Undo button targets active-undo-token, NOT the stripped row
    fireEvent.click(screen.getByRole('button', { name: 'Undo last' }))
    await waitFor(() => expect(apiCallOrThrow).toHaveBeenCalledWith(
      '/api/audit_logs/audit-logs/actions/undo',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ undoToken: 'active-undo-token' }) }),
      expect.anything(),
    ))
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1))

    // Clicking a stripped row still opens the details dialog
    fireEvent.click(await screen.findByText('Stripped done action'))
    expect(await screen.findByTestId('action-log-details-dialog')).toHaveTextContent('log-done-stripped')
  })

  it('waits for the workspace before offering Undo on a tenant audit row', async () => {
    setOperationOwner('user-1', { tenantId: null, organizationId: null })
    renderWithProviders(<AuditLogsActions items={[baseItem]} onRefresh={jest.fn()} />, {
      dict: { 'audit_logs.actions.undo_record': 'Undo row', 'audit_logs.actions.undo': 'Undo header' },
    })

    await screen.findByText('Delete product')
    expect(screen.queryByRole('button', { name: 'Undo row' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Undo header' })).not.toBeInTheDocument()

    act(() => setOperationOwner('user-1', { tenantId: 'tenant-1', organizationId: 'org-1' }))

    expect(await findRowButton('Undo row')).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Undo header' })).toBeEnabled()
  })

  it('keeps a refused Undo hidden on reload while workspace cookies exist before scope hydration', async () => {
    const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
    const otherItem: ActionLogItem = { ...baseItem, id: 'log-other', undoToken: 'other-record', resourceId: 'product-2' }
    jest.mocked(apiCallOrThrow).mockRejectedValueOnce(Object.assign(new Error('Reopen the record'), {
      status: 409, code: 'eudr.errors.undoConflict',
    }))

    const firstMount = renderWithProviders(<AuditLogsActions items={[baseItem, otherItem]} onRefresh={jest.fn()} />, {
      dict: { 'audit_logs.actions.undo_record': 'Undo row', 'audit_logs.actions.undo': 'Undo header' },
    })
    fireEvent.click((await screen.findAllByRole('button', { name: 'Undo row' }))[0])
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Undo row' })).toHaveLength(1))
    firstMount.unmount()

    const prevCookies = document.cookie
    try {
      document.cookie = 'om_selected_tenant=tenant-1; path=/'
      document.cookie = 'om_selected_org=org-1; path=/'
      setOperationOwner('user-1', { tenantId: null, organizationId: null })

      renderWithProviders(<AuditLogsActions items={[baseItem, otherItem]} onRefresh={jest.fn()} />, {
        dict: { 'audit_logs.actions.undo_record': 'Undo row', 'audit_logs.actions.undo': 'Undo header' },
      })

      await screen.findAllByText('Delete product')
      expect(screen.queryByRole('button', { name: 'Undo row' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Undo header' })).not.toBeInTheDocument()

      act(() => setOperationOwner('user-1', scope))

      await waitFor(() => expect(screen.getAllByRole('button', { name: 'Undo row' })).toHaveLength(1))
      expect(screen.getByRole('button', { name: 'Undo header' })).toBeEnabled()
    } finally {
      document.cookie = 'om_selected_tenant=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/'
      document.cookie = 'om_selected_org=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/'
      if (prevCookies) document.cookie = prevCookies
    }
  })

  it('renders translated key-valued actionLabel in the action cell and undo tooltip (#11909)', async () => {
    renderWithProviders(
      <AuditLogsActions
        items={[{
          ...baseItem,
          commandId: 'workflows.tasks.complete',
          actionLabel: 'workflows.tasks.complete',
          snapshotAfter: { name: 'Task A' },
        }]}
        onRefresh={jest.fn()}
      />,
      {
        locale: 'pl',
        dict: {
          ...polish,
          'workflows.tasks.complete': 'Zakończ zadanie',
        },
      },
    )

    expect(await screen.findByText('Zakończ zadanie')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cofnij: Zakończ zadanie · Task A' })).toBeInTheDocument()
  })

  it('removes the row and header Undo after a final EUDR conflict, including after refresh', async () => {
    jest.mocked(apiCallOrThrow).mockRejectedValue(Object.assign(new Error('Reopen the record'), {
      status: 409, code: 'eudr.errors.undoConflict',
    }))
    const onUndoError = jest.fn()
    const onRefresh = jest.fn().mockResolvedValue(undefined)
    const props = { items: [baseItem], onRefresh, onUndoError }
    const view = renderWithProviders(<AuditLogsActions {...props} />, {
      dict: { 'audit_logs.actions.undo_record': 'Undo row', 'audit_logs.actions.undo': 'Undo header' },
    })
    fireEvent.click(await findRowButton('Undo row'))
    await waitFor(() => expect(onUndoError).toHaveBeenCalledWith('Reopen the record'))
    expect(screen.queryByRole('button', { name: 'Undo row' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Undo header' })).not.toBeInTheDocument()
    expect(onRefresh).not.toHaveBeenCalled()
    view.rerender(<AuditLogsActions {...props} items={[{ ...baseItem }]} />)
    expect(screen.queryByRole('button', { name: 'Undo row' })).not.toBeInTheDocument()
  })

  it('keeps header Undo available for another record after a refusal', async () => {
    jest.mocked(apiCallOrThrow)
      .mockRejectedValueOnce(Object.assign(new Error('Reopen the record'), {
        status: 409, code: 'eudr.errors.undoConflict',
      }))
      .mockResolvedValueOnce({ ok: true, status: 200, result: {}, response: new Response(), cacheStatus: null })
    const onUndoError = jest.fn()
    const onRefresh = jest.fn().mockResolvedValue(undefined)
    const items = [
      baseItem,
      { ...baseItem, id: 'log-older', undoToken: 'older-same-record' },
      { ...baseItem, id: 'log-other', undoToken: 'other-record', resourceId: 'product-2' },
    ]
    renderWithProviders(<AuditLogsActions items={items} onRefresh={onRefresh} onUndoError={onUndoError} />, {
      dict: { 'audit_logs.actions.undo_record': 'Undo row', 'audit_logs.actions.undo': 'Undo header' },
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Undo header' }))
    await waitFor(() => expect(onUndoError).toHaveBeenCalledWith('Reopen the record'))
    expect(screen.getAllByRole('button', { name: 'Undo row' })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Undo header' }))
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1))
    expect(apiCallOrThrow).toHaveBeenLastCalledWith(
      '/api/audit_logs/audit-logs/actions/undo',
      expect.objectContaining({ body: JSON.stringify({ undoToken: 'other-record' }) }),
      expect.anything(),
    )
  })

  it('selects the newest done entry by createdAt even when items are sorted ascending', async () => {
    const items: ActionLogItem[] = [
      { ...baseItem, id: 'log-older', actionLabel: 'Older edit', undoToken: 'token-older', createdAt: '2025-01-01T10:00:00.000Z' },
      { ...baseItem, id: 'log-latest', actionLabel: 'Latest edit', undoToken: 'token-latest', createdAt: '2025-01-02T10:00:00.000Z' },
    ]
    renderWithProviders(<AuditLogsActions items={items} onRefresh={jest.fn()} />, {
      dict: { 'audit_logs.actions.undo_record': 'Undo {action}', 'audit_logs.actions.undo': 'Undo header' },
    })

    expect(await screen.findByRole('button', { name: 'Undo Latest edit' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Undo Older edit' })).not.toBeInTheDocument()
  })

  it('picks the newer resource entry for the header Undo button when items across resources are sorted ascending', async () => {
    ;(apiCallOrThrow as jest.Mock).mockResolvedValue({ ok: true })
    const onRefresh = jest.fn().mockResolvedValue(undefined)
    const items: ActionLogItem[] = [
      {
        ...baseItem,
        id: 'log-older-resource',
        resourceId: 'product-1',
        actionLabel: 'Older product edit',
        undoToken: 'token-older-resource',
        createdAt: '2025-01-01T10:00:00.000Z',
      },
      {
        ...baseItem,
        id: 'log-newer-resource',
        resourceId: 'product-2',
        actionLabel: 'Newer product edit',
        undoToken: 'token-newer-resource',
        createdAt: '2025-01-02T10:00:00.000Z',
      },
    ]
    renderWithProviders(<AuditLogsActions items={items} onRefresh={onRefresh} />, {
      dict: { 'audit_logs.actions.undo': 'Undo header' },
    })

    fireEvent.click(await screen.findByRole('button', { name: 'Undo header' }))

    await waitFor(() => expect(apiCallOrThrow).toHaveBeenCalledWith(
      '/api/audit_logs/audit-logs/actions/undo',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ undoToken: 'token-newer-resource' }) }),
      expect.anything(),
    ))
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1))
  })

  it('passes translated forbidden messages when undo or redo returns 403 Forbidden', async () => {
    jest.mocked(apiCallOrThrow)
      .mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 403 }))
      .mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 403 }))
    const onUndoError = jest.fn()
    const onRedoError = jest.fn()
    const dict = {
      'audit_logs.actions.undo_record': 'Undo row',
      'audit_logs.actions.redo_record': 'Redo row',
      'audit_logs.error.undo_forbidden': "You don't have permission to undo this change.",
      'audit_logs.error.redo_forbidden': "You don't have permission to redo this change.",
    }
    const view = renderWithProviders(
      <AuditLogsActions items={[baseItem]} onRefresh={jest.fn()} onUndoError={onUndoError} />,
      { dict },
    )
    fireEvent.click(await findRowButton('Undo row'))
    await waitFor(() => expect(onUndoError).toHaveBeenCalledWith("You don't have permission to undo this change."))
    view.unmount()

    renderWithProviders(
      <AuditLogsActions items={[{ ...baseItem, executionState: 'undone', undoToken: null }]} onRefresh={jest.fn()} onRedoError={onRedoError} />,
      { dict },
    )
    fireEvent.click(await findRowButton('Redo row'))
    await waitFor(() => expect(onRedoError).toHaveBeenCalledWith("You don't have permission to redo this change."))
  })

  it('maps empty-body 403 raised via raiseCrudError to the translated forbidden message for undo and redo (m7)', async () => {
    jest.mocked(apiCallOrThrow)
      .mockImplementationOnce(async (_url, _init, opts) =>
        raiseCrudError(new Response('', { status: 403 }), opts?.errorMessage),
      )
      .mockImplementationOnce(async (_url, _init, opts) =>
        raiseCrudError(new Response('', { status: 403 }), opts?.errorMessage),
      )
      .mockImplementationOnce(async () => raiseCrudError(new Response('', { status: 403 })))
    const onUndoError = jest.fn()
    const onRedoError = jest.fn()
    const dict = {
      'audit_logs.actions.undo_record': 'Undo row',
      'audit_logs.actions.redo_record': 'Redo row',
      'audit_logs.error.undo': 'Unable to undo action',
      'audit_logs.error.redo': 'Unable to redo action',
      'audit_logs.error.undo_forbidden': "You don't have permission to undo this change.",
      'audit_logs.error.redo_forbidden': "You don't have permission to redo this change.",
    }
    const undoView = renderWithProviders(
      <AuditLogsActions items={[baseItem]} onRefresh={jest.fn()} onUndoError={onUndoError} />,
      { dict },
    )
    fireEvent.click(await findRowButton('Undo row'))
    await waitFor(() => expect(onUndoError).toHaveBeenCalledWith("You don't have permission to undo this change."))
    undoView.unmount()

    const redoView = renderWithProviders(
      <AuditLogsActions items={[{ ...baseItem, executionState: 'undone', undoToken: null }]} onRefresh={jest.fn()} onRedoError={onRedoError} />,
      { dict },
    )
    fireEvent.click(await findRowButton('Redo row'))
    await waitFor(() => expect(onRedoError).toHaveBeenCalledWith("You don't have permission to redo this change."))
    redoView.unmount()

    onUndoError.mockClear()
    renderWithProviders(
      <AuditLogsActions items={[baseItem]} onRefresh={jest.fn()} onUndoError={onUndoError} />,
      { dict },
    )
    fireEvent.click(await findRowButton('Undo row'))
    await waitFor(() => expect(onUndoError).toHaveBeenCalledWith("You don't have permission to undo this change."))
  })
})
