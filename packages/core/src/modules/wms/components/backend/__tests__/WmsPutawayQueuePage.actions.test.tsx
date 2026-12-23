/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { QueryClient } from '@tanstack/react-query'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import WmsPutawayQueuePage from '../WmsPutawayQueuePage'

const apiCallMock = jest.fn()

type MockAccess = {
  loading: boolean
  organizationId: string | null
  tenantId: string | null
  userId: string
  scopeReady: boolean
  canAdjust: boolean
  canManagePutaway: boolean
  canMove: boolean
}

let mockAccess: MockAccess = {
  loading: false,
  organizationId: 'org-1',
  tenantId: 'tenant-1',
  userId: 'user-self',
  scopeReady: true,
  canAdjust: false,
  canManagePutaway: false,
  canMove: false,
}

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}))

jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ items }: { items: Array<{ id: string; label: string; onSelect: () => void }> }) => (
    <div data-testid="row-actions">
      {items.map((item) => (
        <button key={item.id} type="button" data-action-id={item.id} onClick={item.onSelect}>
          {item.label}
        </button>
      ))}
    </div>
  ),
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: (props: {
    data: Array<Record<string, unknown> & { id: string }>
    rowActions?: (row: Record<string, unknown>) => React.ReactNode
  }) => (
    <table>
      <tbody>
        {props.data.map((row) => (
          <tr key={row.id} data-testid={`row-${row.id}`}>
            <td>{row.id}</td>
            <td data-testid={`actions-${row.id}`}>{props.rowActions ? props.rowActions(row) : null}</td>
          </tr>
        ))}
      </tbody>
    </table>
  ),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async <T,>({ operation }: { operation: () => Promise<T> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('../useWmsInventoryMutationAccess', () => ({
  useWmsInventoryMutationAccess: () => mockAccess,
}))

jest.mock('../AssignPutawayTaskDialog', () => ({ AssignPutawayTaskDialog: () => null }))
jest.mock('../MoveInventoryDialog', () => ({ MoveInventoryDialog: () => null }))
jest.mock('../CompletePutawayTaskDialog', () => ({
  CompletePutawayTaskDialog: ({ open, task }: { open: boolean; task: { id: string } | null }) =>
    open ? <div data-testid="complete-dialog-open">{task?.id}</div> : null,
}))

const TASKS = [
  { id: 'task-own-open', status: 'open', assigned_to: 'user-self', quantity: 1, warehouse_id: 'wh-1' },
  { id: 'task-own-progress', status: 'in_progress', assigned_to: 'user-self', quantity: 1, warehouse_id: 'wh-1' },
  { id: 'task-other-open', status: 'open', assigned_to: 'user-other', quantity: 1, warehouse_id: 'wh-1' },
  { id: 'task-unassigned-open', status: 'open', assigned_to: null, quantity: 1, warehouse_id: 'wh-1' },
]

function actionIdsFor(rowId: string): string[] {
  const cell = screen.getByTestId(`actions-${rowId}`)
  return Array.from(cell.querySelectorAll<HTMLButtonElement>('button[data-action-id]')).map(
    (btn) => btn.dataset.actionId ?? '',
  )
}

describe('WmsPutawayQueuePage RBAC row actions and dialog mount (#10082)', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
    apiCallMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/wms/putaway-tasks')) {
        return { ok: true, status: 200, result: { items: TASKS, total: TASKS.length, totalPages: 1 } }
      }
      return { ok: true, status: 200, result: { items: [], total: 0, totalPages: 1 } }
    })
  })

  it('shows Complete and mounts CompletePutawayTaskDialog for manage_putaway lead without adjust_inventory', async () => {
    mockAccess = {
      loading: false,
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      userId: 'user-self',
      scopeReady: true,
      canAdjust: false,
      canManagePutaway: true,
      canMove: false,
    }

    renderWithProviders(<WmsPutawayQueuePage />, {
      queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    })

    await waitFor(() => expect(screen.getByTestId('row-task-unassigned-open')).toBeTruthy())

    expect(actionIdsFor('task-unassigned-open')).toEqual(['assign', 'assign-me', 'start', 'complete', 'cancel'])
    expect(actionIdsFor('task-own-open')).toEqual(['assign', 'start', 'complete', 'cancel'])
    expect(actionIdsFor('task-own-progress')).toEqual(['assign', 'complete', 'cancel'])
    expect(actionIdsFor('task-other-open')).toEqual(['assign', 'assign-me', 'start', 'complete', 'cancel'])

    const completeBtn = screen
      .getByTestId('actions-task-unassigned-open')
      .querySelector<HTMLButtonElement>('button[data-action-id="complete"]')
    expect(completeBtn).not.toBeNull()
    fireEvent.click(completeBtn!)

    expect(await screen.findByTestId('complete-dialog-open')).toHaveTextContent('task-unassigned-open')
  })

  it('shows Start and Complete only on own tasks for adjust_inventory operator without manage_putaway', async () => {
    mockAccess = {
      loading: false,
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      userId: 'user-self',
      scopeReady: true,
      canAdjust: true,
      canManagePutaway: false,
      canMove: true,
    }

    renderWithProviders(<WmsPutawayQueuePage />, {
      queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    })

    await waitFor(() => expect(screen.getByTestId('row-task-own-open')).toBeTruthy())

    expect(actionIdsFor('task-own-open')).toEqual(['start', 'complete'])
    expect(actionIdsFor('task-own-progress')).toEqual(['complete'])
    expect(actionIdsFor('task-other-open')).toEqual([])
    expect(actionIdsFor('task-unassigned-open')).toEqual([])

    const completeBtn = screen
      .getByTestId('actions-task-own-open')
      .querySelector<HTMLButtonElement>('button[data-action-id="complete"]')
    expect(completeBtn).not.toBeNull()
    fireEvent.click(completeBtn!)
    expect(await screen.findByTestId('complete-dialog-open')).toHaveTextContent('task-own-open')
  })

  it('hides all row actions for a view-only user', async () => {
    mockAccess = {
      loading: false,
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      userId: 'user-self',
      scopeReady: true,
      canAdjust: false,
      canManagePutaway: false,
      canMove: false,
    }

    renderWithProviders(<WmsPutawayQueuePage />, {
      queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    })

    await waitFor(() => expect(screen.getByTestId('row-task-own-open')).toBeTruthy())

    expect(actionIdsFor('task-own-open')).toEqual([])
    expect(actionIdsFor('task-own-progress')).toEqual([])
    expect(actionIdsFor('task-other-open')).toEqual([])
    expect(actionIdsFor('task-unassigned-open')).toEqual([])
  })

  it('still dispatches Start using session scope when organization switcher has not hydrated yet', async () => {
    mockAccess = {
      loading: false,
      organizationId: null,
      tenantId: null,
      userId: 'user-self',
      scopeReady: false,
      canAdjust: true,
      canManagePutaway: false,
      canMove: true,
    }

    renderWithProviders(<WmsPutawayQueuePage />, {
      queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    })

    await waitFor(() => expect(screen.getByTestId('row-task-own-open')).toBeTruthy())

    const startBtn = screen
      .getByTestId('actions-task-own-open')
      .querySelector<HTMLButtonElement>('button[data-action-id="start"]')
    expect(startBtn).not.toBeNull()
    fireEvent.click(startBtn!)

    await waitFor(() =>
      expect(apiCallMock).toHaveBeenCalledWith(
        '/api/wms/putaway-tasks/task-own-open/start',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({}),
        }),
      ),
    )
  })
})
