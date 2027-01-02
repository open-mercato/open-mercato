/**
 * @jest-environment jsdom
 */
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import type { TodoLinkSummary } from '../types'
import { TasksSection } from '../TasksSection'
import { buildTaskSubmitPayload } from '../TaskForm'

const usePersonTasksMock = jest.fn()
const useInteractionsMock = jest.fn()
const confirmMock = jest.fn()
const readApiResultOrThrowMock = jest.fn()
const taskDialogMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/apiCall'),
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrowMock(...args),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: (...args: unknown[]) => confirmMock(...args),
    ConfirmDialogElement: <div data-testid="confirm-dialog-element" />,
  }),
}))

jest.mock('../hooks/usePersonTasks', () => ({
  usePersonTasks: (...args: unknown[]) => usePersonTasksMock(...args),
}))

jest.mock('../hooks/useInteractions', () => ({
  useInteractions: (...args: unknown[]) => useInteractionsMock(...args),
}))

jest.mock('../TaskDialog', () => ({
  TaskDialog: (props: unknown) => { taskDialogMock(props); return null },
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  LoadingMessage: () => null,
  ErrorMessage: ({ label }: { label: string }) => <div role="alert">{label}</div>,
  TabEmptyState: ({ title, children }: { title: string; children?: React.ReactNode }) => (
    <div>
      <div>{title}</div>
      {children}
    </div>
  ),
}))

jest.mock('../../../lib/interactionCompatibility', () => ({
  CUSTOMER_INTERACTION_TASK_SOURCE: 'customers:interaction',
  mapInteractionRecordToTodoSummary: jest.fn((interaction: unknown) => interaction),
}))

const sampleTask: TodoLinkSummary = {
  id: 'link-1',
  todoId: 'todo-1',
  todoSource: 'customers',
  createdAt: '2026-01-01T10:00:00.000Z',
  title: 'Follow up call',
}

describe('TasksSection', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    confirmMock.mockResolvedValue(true)
    usePersonTasksMock.mockReturnValue({
      tasks: [],
      isInitialLoading: false,
      isLoadingMore: false,
      isMutating: false,
      hasMore: false,
      pendingTaskId: null,
      error: null,
      loadMore: jest.fn(async () => undefined),
      refresh: jest.fn(async () => undefined),
      createTask: jest.fn(async () => undefined),
      updateTask: jest.fn(async () => undefined),
      toggleTask: jest.fn(async () => undefined),
      unlinkTask: jest.fn(async () => undefined),
    })
    useInteractionsMock.mockReturnValue({
      interactions: [],
      isInitialLoading: false,
      isLoadingMore: false,
      isMutating: false,
      hasMore: false,
      pendingId: null,
      error: null,
      loadMore: jest.fn(async () => undefined),
      refresh: jest.fn(async () => undefined),
      createInteraction: jest.fn(async () => undefined),
      updateInteraction: jest.fn(async () => undefined),
      completeInteraction: jest.fn(async () => undefined),
      deleteInteraction: jest.fn(async () => undefined),
    })
  })

  it('still refreshes the legacy list after unlinking a task', async () => {
    const unlinkTask = jest.fn()
    const refresh = jest.fn()
    const onDataRefresh = jest.fn()
    usePersonTasksMock.mockReturnValue({ tasks: [sampleTask], unlinkTask, refresh })
    renderWithProviders(
      <TasksSection
        entityId="customer-1"
        initialTasks={[sampleTask]}
        emptyLabel="No date"
        addActionLabel="Add task"
        emptyState={{ title: 'No tasks yet', actionLabel: 'Add task' }}
        onDataRefresh={onDataRefresh}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(unlinkTask).toHaveBeenCalledWith(sampleTask)
    expect(onDataRefresh).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('keeps tasks visible without offering writes in read-only mode (canonical=%s)', (useCanonicalInteractions) => {
    usePersonTasksMock.mockReturnValue({ tasks: [sampleTask] })
    useInteractionsMock.mockReturnValue({ interactions: [sampleTask] })
    const onActionChange = jest.fn()

    renderWithProviders(
      <TasksSection
        entityId="customer-1"
        initialTasks={[sampleTask]}
        emptyLabel="No date"
        addActionLabel="Add task"
        emptyState={{ title: 'No tasks yet', actionLabel: 'Add task' }}
        onActionChange={onActionChange}
        useCanonicalInteractions={useCanonicalInteractions}
        readOnly
        runGuardedMutation={(operation) => operation()}
      />,
    )

    expect(screen.getByText('Follow up call')).toBeVisible()
    expect(screen.getByRole('checkbox')).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Cancel task' })).not.toBeInTheDocument()
    expect(onActionChange.mock.calls).toEqual([[null]])
    expect(taskDialogMock).not.toHaveBeenCalled()
  })

  it('names the required feature in the submission error if the server rejects a task write', async () => {
    const error = Object.assign(new Error('Forbidden'), {
      status: 403,
      requiredFeatures: ['customers.interactions.manage'],
    })
    const onActionChange = jest.fn()
    usePersonTasksMock.mockReturnValue({
      ...usePersonTasksMock(),
      createTask: jest.fn().mockRejectedValue(error),
    })

    renderWithProviders(
      <TasksSection
        entityId="customer-1"
        initialTasks={[]}
        emptyLabel="No date"
        addActionLabel="Add task"
        emptyState={{ title: 'No tasks yet', actionLabel: 'Add task' }}
        onActionChange={onActionChange}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    act(() => onActionChange.mock.lastCall?.[0].onClick())
    const dialog = taskDialogMock.mock.lastCall?.[0]
    expect(dialog?.open).toBe(true)
    await expect(dialog?.onSubmit({ base: { title: 'Follow up call' }, custom: {} }))
      .rejects.toThrow('customers.interactions.manage')
  })

  it('keeps the View all tasks navigation visible even when the task list is empty', () => {
    renderWithProviders(
      <TasksSection
        entityId="customer-1"
        initialTasks={[]}
        emptyLabel="No date"
        addActionLabel="Create task"
        emptyState={{
          title: 'No tasks yet',
          actionLabel: 'Create task',
        }}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    expect(screen.getByRole('link', { name: 'View all tasks' })).toHaveAttribute('href', '/backend/customer-tasks?customerId=customer-1')
  })

  it('scopes the View all tasks link to the current customer when the section lists tasks', () => {
    usePersonTasksMock.mockReturnValue({
      ...usePersonTasksMock(),
      tasks: [sampleTask],
    })
    renderWithProviders(
      <TasksSection
        entityId="customer-1"
        initialTasks={[sampleTask]}
        emptyLabel="No date"
        addActionLabel="Create task"
        emptyState={{ title: 'No tasks yet', actionLabel: 'Create task' }}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    expect(screen.getByText('Follow up call')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'View all tasks' })).toHaveAttribute('href', '/backend/customer-tasks?customerId=customer-1')
  })

  it('links to the unfiltered task list when the section has no customer yet', () => {
    renderWithProviders(
      <TasksSection
        entityId={null}
        initialTasks={[]}
        emptyLabel="No date"
        addActionLabel="Create task"
        emptyState={{ title: 'No tasks yet', actionLabel: 'Create task' }}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    expect(screen.getByRole('link', { name: 'View all tasks' })).toHaveAttribute('href', '/backend/customer-tasks')
  })

  it.each([false, true])('shows an initial read error instead of an empty task list (canonical=%s)', (useCanonicalInteractions) => {
    const failedRead = {
      tasks: [],
      interactions: [],
      isInitialLoading: false,
      isLoadingMore: false,
      isMutating: false,
      hasMore: false,
      error: 'Task reader is unavailable',
    }
    usePersonTasksMock.mockReturnValue(failedRead)
    useInteractionsMock.mockReturnValue(failedRead)

    renderWithProviders(
      <TasksSection
        entityId="customer-1"
        initialTasks={[]}
        emptyLabel="No date"
        addActionLabel="Create task"
        emptyState={{ title: 'No tasks yet', actionLabel: 'Create task' }}
        useCanonicalInteractions={useCanonicalInteractions}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    expect(screen.getByRole('alert')).toHaveTextContent('Task reader is unavailable')
    expect(screen.queryByText('No tasks yet')).not.toBeInTheDocument()
  })

  it.each([false, true])('retains loaded tasks while showing a later read error (canonical=%s)', (useCanonicalInteractions) => {
    const failedRead = {
      tasks: [sampleTask],
      interactions: [sampleTask],
      isInitialLoading: false,
      isLoadingMore: false,
      isMutating: false,
      hasMore: false,
      error: 'Task refresh failed',
    }
    usePersonTasksMock.mockReturnValue(failedRead)
    useInteractionsMock.mockReturnValue(failedRead)

    renderWithProviders(
      <TasksSection
        entityId="customer-1"
        initialTasks={[sampleTask]}
        emptyLabel="No date"
        addActionLabel="Create task"
        emptyState={{ title: 'No tasks yet', actionLabel: 'Create task' }}
        useCanonicalInteractions={useCanonicalInteractions}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    expect(screen.getByRole('alert')).toHaveTextContent('Task refresh failed')
    expect(screen.getByText('Follow up call')).toBeVisible()
    expect(screen.queryByText('No tasks yet')).not.toBeInTheDocument()
  })

  it('emits the persistent section action when entityId is provided', () => {
    const onActionChange = jest.fn()
    renderWithProviders(
      <TasksSection
        entityId="customer-1"
        initialTasks={[]}
        emptyLabel="No date"
        addActionLabel="Create task"
        emptyState={{ title: 'No tasks yet', actionLabel: 'Create task' }}
        onActionChange={onActionChange}
        runGuardedMutation={(operation) => operation()}
      />,
    )
    const lastNonNull = [...onActionChange.mock.calls]
      .map((call) => call[0])
      .reverse()
      .find((value) => value !== null)
    expect(lastNonNull).not.toBeUndefined()
    expect(lastNonNull.label).toBe('Create task')
  })

  it('omits the inline empty-state CTA so the section header owns the action', () => {
    renderWithProviders(
      <TasksSection
        entityId="customer-1"
        initialTasks={[]}
        emptyLabel="No date"
        addActionLabel="Create task"
        emptyState={{ title: 'No tasks yet', actionLabel: 'Create task' }}
        runGuardedMutation={(operation) => operation()}
      />,
    )
    expect(screen.queryByRole('button', { name: 'Create task' })).toBeNull()
    expect(screen.getByText('No tasks yet')).toBeInTheDocument()
  })

  it('loads native and legacy tasks through the mounted compatibility loader after remounting', async () => {
    const nativeRow = {
      id: 'native-task',
      todoId: 'native-task',
      todoSource: 'customers:interaction',
      todoTitle: 'Native follow up',
      todoIsDone: true,
      todoUpdatedAt: '2026-10-16T10:00:00.000Z',
      createdAt: '2026-10-16T09:00:00.000Z',
    }
    const legacyRow = {
      ...nativeRow,
      id: 'legacy-link',
      todoId: 'legacy-todo',
      todoSource: 'example:todo',
      todoTitle: 'Legacy follow up',
      todoIsDone: false,
    }
    readApiResultOrThrowMock.mockImplementation(async (path: string) => ({
      items: path.startsWith('/api/customers/interactions/tasks?') ? [nativeRow, legacyRow] : [legacyRow],
      total: 2,
      page: 1,
      pageSize: 20,
    }))
    usePersonTasksMock.mockImplementation(jest.requireActual('../hooks/usePersonTasks').usePersonTasks)
    const section = (
      <TasksSection
        entityId="customer-1"
        initialTasks={[]}
        emptyLabel="No date"
        addActionLabel="Create task"
        emptyState={{ title: 'No tasks yet', actionLabel: 'Create task' }}
        runGuardedMutation={(operation) => operation()}
      />
    )

    const firstMount = renderWithProviders(section)
    expect(await screen.findByText('Native follow up')).toBeInTheDocument()
    expect(screen.getByText('Legacy follow up')).toBeInTheDocument()
    expect(screen.queryByText('No tasks yet')).toBeNull()
    expect(screen.getAllByRole('button', { name: 'Edit' })).toHaveLength(2)
    expect(screen.getAllByRole('button', { name: 'Delete' })).toHaveLength(2)
    expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(1)

    firstMount.unmount()
    renderWithProviders(section)

    expect(await screen.findByText('Native follow up')).toBeInTheDocument()
    expect(screen.getByText('Legacy follow up')).toBeInTheDocument()
  })

  it.each([false, true])('roundtrips an old untitled task through edit without losing its description (canonical=%s)', (useCanonicalInteractions) => {
    const task = { ...sampleTask, title: null, description: 'Follow up call\nDiscuss pricing', status: 'done', isDone: true }
    usePersonTasksMock.mockReturnValue({ ...usePersonTasksMock(), tasks: [task] })
    useInteractionsMock.mockReturnValue({ ...useInteractionsMock(), interactions: [task] })
    renderWithProviders(<TasksSection entityId="customer-1" initialTasks={[]} useCanonicalInteractions={useCanonicalInteractions}
      emptyLabel="No date" addActionLabel="Create task" emptyState={{ title: 'No tasks yet', actionLabel: 'Create task' }}
      runGuardedMutation={(operation) => operation()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const { initialValues } = taskDialogMock.mock.calls.at(-1)[0]
    expect(initialValues).toMatchObject({ title: 'Follow up call', description: task.description, is_done: true })
    expect(buildTaskSubmitPayload(initialValues, (key, fallback) => fallback ?? key).base).toMatchObject({
      title: 'Follow up call', description: task.description, is_done: true,
    })
  })

  it.each(['canceled', 'in_progress', 'waiting'])('uses the rich editor for native %s tasks in compatibility mode', (status) => {
    usePersonTasksMock.mockReturnValue({
      ...usePersonTasksMock(),
      tasks: [{ ...sampleTask, todoSource: 'customers:interaction', status, isDone: false }],
    })
    renderWithProviders(
      <TasksSection entityId="customer-1" initialTasks={[]} emptyLabel="No date"
        addActionLabel="Create task" emptyState={{ title: 'No tasks yet', actionLabel: 'Create task' }}
        runGuardedMutation={(operation) => operation()} />,
    )
    if (status === 'canceled') expect(screen.getByRole('checkbox')).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(taskDialogMock).toHaveBeenLastCalledWith(expect.objectContaining({
      open: true, useCanonicalInteractions: true, initialValues: expect.objectContaining({ status }),
    }))
  })

  it.each([
    { isDone: false, status: 'planned' },
    { isDone: true, status: 'done' },
  ])('lets the legacy done checkbox decide when editing a task with isDone=$isDone', ({ isDone, status }) => {
    usePersonTasksMock.mockReturnValue({
      ...usePersonTasksMock(),
      tasks: [{ ...sampleTask, status, isDone }],
    })
    renderWithProviders(
      <TasksSection entityId="customer-1" initialTasks={[]} emptyLabel="No date"
        addActionLabel="Create task" emptyState={{ title: 'No tasks yet', actionLabel: 'Create task' }}
        runGuardedMutation={(operation) => operation()} />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const dialogProps = taskDialogMock.mock.lastCall?.[0] as {
      useCanonicalInteractions: boolean
      initialValues: Record<string, unknown>
    }
    expect(dialogProps.useCanonicalInteractions).toBe(false)
    expect(dialogProps.initialValues).toEqual(expect.objectContaining({ is_done: isDone }))
    expect(dialogProps.initialValues).not.toHaveProperty('status')
    const toggled = buildTaskSubmitPayload({ ...dialogProps.initialValues, is_done: !isDone }, (key, fallback) => fallback ?? key)
    expect(toggled.base.is_done).toBe(!isDone)
  })

  it('keeps the task status in the canonical edit form', () => {
    useInteractionsMock.mockReturnValue({
      ...useInteractionsMock(),
      interactions: [{ ...sampleTask, status: 'planned', isDone: false }],
    })
    renderWithProviders(
      <TasksSection entityId="customer-1" initialTasks={[]} useCanonicalInteractions emptyLabel="No date"
        addActionLabel="Create task" emptyState={{ title: 'No tasks yet', actionLabel: 'Create task' }}
        runGuardedMutation={(operation) => operation()} />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(taskDialogMock).toHaveBeenLastCalledWith(expect.objectContaining({
      open: true,
      useCanonicalInteractions: true,
      initialValues: expect.objectContaining({ status: 'planned', is_done: false }),
    }))
  })

  it('forwards injected fields alongside custom values on canonical create and edit', async () => {
    const interactions = { ...useInteractionsMock(), interactions: [sampleTask] }
    useInteractionsMock.mockReturnValue(interactions)
    const onActionChange = jest.fn()
    renderWithProviders(
      <TasksSection
        entityId="customer-1"
        initialTasks={[]}
        useCanonicalInteractions
        emptyLabel="No date"
        addActionLabel="Create task"
        emptyState={{ title: 'No tasks yet', actionLabel: 'Create task' }}
        onActionChange={onActionChange}
        runGuardedMutation={(operation) => operation()}
      />,
    )
    const payload = {
      base: { title: 'Follow up', status: 'waiting' },
      custom: { severity: 'high' },
      extra: { severity: 'injected', reminderOffset: 0 },
    }
    const expected = { ...payload.base, injectedFields: payload.extra, customValues: payload.custom }
    act(() => onActionChange.mock.lastCall?.[0].onClick())
    await act(async () => { await taskDialogMock.mock.lastCall?.[0].onSubmit(payload) })
    expect(interactions.createInteraction).toHaveBeenCalledWith(expect.objectContaining({
      ...expected, entityId: 'customer-1', interactionType: 'task',
    }))

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    await act(async () => { await taskDialogMock.mock.lastCall?.[0].onSubmit(payload) })
    expect(interactions.updateInteraction).toHaveBeenCalledWith(sampleTask.todoId, expect.objectContaining(expected))
  })

  it('continues to render unified tasks from the canonical interactions loader', () => {
    useInteractionsMock.mockReturnValue({
      ...useInteractionsMock(),
      interactions: [{ ...sampleTask, id: 'native-task', todoId: 'native-task', title: 'Unified task', status: 'canceled' }],
    })

    renderWithProviders(
      <TasksSection
        entityId="customer-1"
        initialTasks={[]}
        useCanonicalInteractions
        emptyLabel="No date"
        addActionLabel="Create task"
        emptyState={{ title: 'No tasks yet', actionLabel: 'Create task' }}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    expect(screen.getByText('Unified task')).toBeInTheDocument()
    expect(screen.getByRole('checkbox')).toBeDisabled()
    expect(useInteractionsMock).toHaveBeenLastCalledWith({ entityId: 'customer-1', typeFilter: 'task' })
  })

  describe('delete confirmation (#5937)', () => {
    function renderWithTask(unlinkTask: jest.Mock) {
      usePersonTasksMock.mockReturnValue({
        tasks: [sampleTask],
        isInitialLoading: false,
        isLoadingMore: false,
        isMutating: false,
        hasMore: false,
        pendingTaskId: null,
        error: null,
        loadMore: jest.fn(async () => undefined),
        refresh: jest.fn(async () => undefined),
        createTask: jest.fn(async () => undefined),
        updateTask: jest.fn(async () => undefined),
        toggleTask: jest.fn(async () => undefined),
        unlinkTask,
      })
      return renderWithProviders(
        <TasksSection
          entityId="customer-1"
          initialTasks={[sampleTask]}
          emptyLabel="No date"
          addActionLabel="Create task"
          emptyState={{ title: 'No tasks yet', actionLabel: 'Create task' }}
          runGuardedMutation={(operation) => operation()}
        />,
      )
    }

    it('mounts the confirmation dialog element so confirm() has a host', () => {
      renderWithTask(jest.fn(async () => undefined))
      expect(screen.getByTestId('confirm-dialog-element')).toBeInTheDocument()
    })

    it('asks for destructive confirmation before deleting instead of deleting on the first click', async () => {
      const unlinkTask = jest.fn(async () => undefined)
      // Leave the confirmation unresolved: this models the user still looking at
      // the dialog, which is exactly the window in which the bug deleted the task.
      confirmMock.mockReturnValue(new Promise<boolean>(() => {}))
      renderWithTask(unlinkTask)

      fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

      expect(confirmMock).toHaveBeenCalledTimes(1)
      expect(confirmMock).toHaveBeenCalledWith(expect.objectContaining({ variant: 'destructive' }))
      expect(unlinkTask).not.toHaveBeenCalled()
    })

    it('deletes the task once the confirmation is approved', async () => {
      const unlinkTask = jest.fn(async () => undefined)
      confirmMock.mockResolvedValue(true)
      renderWithTask(unlinkTask)

      fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

      await waitFor(() => expect(unlinkTask).toHaveBeenCalledTimes(1))
      expect(unlinkTask).toHaveBeenCalledWith(expect.objectContaining({ id: 'link-1', todoId: 'todo-1' }))
    })

    it('leaves the task untouched when the confirmation is dismissed', async () => {
      const unlinkTask = jest.fn(async () => undefined)
      confirmMock.mockResolvedValue(false)
      renderWithTask(unlinkTask)

      fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

      await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1))
      expect(unlinkTask).not.toHaveBeenCalled()
    })
  })
})
