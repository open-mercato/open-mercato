/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { APP_EVENT_DOM_NAME } from '@open-mercato/ui/backend/injection/useAppEvent'
import { useEventBridge } from '@open-mercato/ui/backend/injection/eventBridge'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { apiCall, apiCallOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { TASK_DRAWER_MUTATION_CONTEXT_ID, TaskDrawer } from '../TaskDrawer'
import { buildEntryClocks } from '../taskDrawerData'
import { todayIsoDate } from '../taskDrawerData'

const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const BACKLOG_ID = '22222222-2222-4222-8222-222222222222'
const IN_PROGRESS_ID = '33333333-3333-4333-8333-333333333333'
const DONE_ID = '44444444-4444-4444-8444-444444444444'
const TASK_ID = '55555555-5555-4555-8555-555555555555'
const CHILD_ID = '66666666-6666-4666-8666-666666666666'
const OTHER_TASK_ID = '77777777-7777-4777-8777-777777777777'
const SELF_ID = '88888888-8888-4888-8888-888888888888'
const RUNNING_ENTRY_ID = '99999999-9999-4999-8999-999999999999'
const TAG_BACKEND_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TAG_DESIGN_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const TAG_NEW_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
/** `purple` in `PROJECT_COLORS`, as jsdom serialises the tinted chip. */
const PURPLE_RGB = 'rgba(168, 85, 247'
const VERSION_ONE = '2026-08-12T10:00:00.000Z'
const VERSION_TWO = '2026-08-12T11:00:00.000Z'

const mockConfirm = jest.fn(async () => true)
const mockScrollIntoView = jest.fn()

function interpolate(template: string, params?: Record<string, string | number>): string {
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    params[key] === undefined ? match : String(params[key]),
  )
}

const mockTranslate = (
  key: string,
  fallbackOrParams?: string | Record<string, string | number>,
  params?: Record<string, string | number>,
): string => {
  if (typeof fallbackOrParams === 'string') return interpolate(fallbackOrParams, params)
  return interpolate(key, fallbackOrParams)
}

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => mockTranslate }))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 1,
}))

const mockRouterPush = jest.fn()

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockRouterPush, replace: jest.fn() }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: mockConfirm, ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: jest.fn((error: unknown) => {
    const body = (error as { body?: { code?: string } } | null)?.body
    return body?.code === 'optimistic_lock_conflict'
  }),
}))

const mockMutationContexts: Array<Record<string, unknown>> = []

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation, context }: { operation: () => Promise<unknown>; context: Record<string, unknown> }) => {
      mockMutationContexts.push(context)
      return operation()
    },
    retryLastMutation: jest.fn(async () => true),
  }),
}))

/**
 * Radix' Select needs pointer geometry jsdom does not have, so the primitive is
 * swapped for a native `<select>` that keeps the trigger's label and test id.
 * The assertions are about what a committed choice writes, not about the popup.
 */
let mockUseRealSelect = false

jest.mock('@open-mercato/ui/primitives/select', () => {
  const ReactModule = jest.requireActual('react') as typeof React
  type SlotProps = { children?: React.ReactNode } & Record<string, unknown>
  const Slot = (slot: string) => {
    const Component = (props: SlotProps) => {
      if (mockUseRealSelect) {
        const actual = jest.requireActual<typeof import('@open-mercato/ui/primitives/select')>('@open-mercato/ui/primitives/select')
        const name = `Select${slot[0].toUpperCase()}${slot.slice(1)}` as keyof typeof actual
        return ReactModule.createElement(actual[name] as React.ElementType, props)
      }
      return ReactModule.createElement(ReactModule.Fragment, null, props.children)
    }
    ;(Component as unknown as { __slot: string }).__slot = slot
    return Component
  }
  const SelectTrigger = Slot('trigger')
  const SelectContent = Slot('content')
  const SelectValue = Slot('value')
  const SelectItem = Slot('item')
  const Select = ({
    value,
    onValueChange,
    disabled,
    children,
  }: {
    value?: string
    onValueChange?: (next: string) => void
    disabled?: boolean
    children?: React.ReactNode
  }) => {
    if (mockUseRealSelect) {
      const actual = jest.requireActual<typeof import('@open-mercato/ui/primitives/select')>('@open-mercato/ui/primitives/select')
      return ReactModule.createElement(actual.Select, { value, onValueChange, disabled }, children)
    }
    const nodes = ReactModule.Children.toArray(children) as React.ReactElement[]
    const trigger = nodes.find((node) => (node.type as { __slot?: string })?.__slot === 'trigger')
    const content = nodes.find((node) => (node.type as { __slot?: string })?.__slot === 'content')
    const items = content
      ? (ReactModule.Children.toArray(content.props.children) as React.ReactElement[])
      : []
    const triggerProps = (trigger?.props ?? {}) as Record<string, unknown>
    return ReactModule.createElement(
      'select',
      {
        'aria-label': triggerProps['aria-label'],
        'data-testid': triggerProps['data-testid'],
        value: value ?? '',
        disabled,
        onChange: (event: React.ChangeEvent<HTMLSelectElement>) => onValueChange?.(event.target.value),
      },
      [
        ReactModule.createElement('option', { key: '__empty', value: '' }, ''),
        ...items.map((item) =>
          ReactModule.createElement(
            'option',
            { key: String(item.props.value), value: String(item.props.value) },
            item.props.children,
          ),
        ),
      ],
    )
  }
  return { Select, SelectTrigger, SelectContent, SelectItem, SelectValue, SelectGroup: Slot('group'), SelectLabel: Slot('label'), SelectSeparator: Slot('separator') }
})

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => {
  const actual = jest.requireActual('@open-mercato/ui/backend/utils/apiCall')
  return {
    ...actual,
    apiCall: jest.fn(),
    apiCallOrThrow: jest.fn(),
    withScopedApiRequestHeaders: jest.fn(
      async (_headers: Record<string, string>, run: () => Promise<unknown>) => run(),
    ),
  }
})

const mockApiCall = apiCall as jest.MockedFunction<typeof apiCall>
const mockApiCallOrThrow = apiCallOrThrow as jest.MockedFunction<typeof apiCallOrThrow>
const mockWithScopedHeaders = withScopedApiRequestHeaders as jest.MockedFunction<typeof withScopedApiRequestHeaders>
const mockUseBackendChrome = useBackendChrome as jest.MockedFunction<typeof useBackendChrome>

type Row = Record<string, unknown>

const statusRows: Row[] = [
  { id: BACKLOG_ID, name: 'Backlog', slug: 'backlog', color: 'indigo', position: 1000, is_default: true, is_done: false },
  { id: IN_PROGRESS_ID, name: 'W toku', slug: 'in-progress', color: 'blue', position: 2000, is_default: false, is_done: false },
  { id: DONE_ID, name: 'Zrobione', slug: 'done', color: 'emerald', position: 3000, is_default: false, is_done: true },
]

/** The server the drawer talks to, so a refetch reflects what a write did. */
let taskRow: Row
let childRows: Row[]
let commentRows: Row[]
let entryRows: Row[]
let runningRows: Row[]
let tagRows: Row[]
let attachmentRows: Row[]

function ok<T>(result: T) {
  return { ok: true, status: 200, result, response: {} as Response, cacheStatus: null }
}

function installApiRouter() {
  mockApiCall.mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/attachments?')) return ok({ items: attachmentRows }) as never
    if (url.includes('/comments')) return ok({ items: commentRows, total: commentRows.length }) as never
    if (url.includes('/task-statuses')) return ok({ items: statusRows, total: statusRows.length }) as never
    if (url.includes('/timesheets/tasks?')) {
      const parsed = new URL(url, 'https://test.local')
      if (parsed.searchParams.get('parentTaskId')) {
        return ok({ items: childRows, total: childRows.length }) as never
      }
      return ok({ items: [taskRow], total: 1 }) as never
    }
    if (url.includes('/time-entries?')) {
      if (url.includes('running=true')) return ok({ items: runningRows, total: runningRows.length }) as never
      return ok({ items: entryRows, total: entryRows.length }) as never
    }
    if (url.includes('/team-members/self')) return ok({ member: { id: SELF_ID } }) as never
    if (url.includes('/team-members?')) {
      return ok({ items: [{ id: SELF_ID, display_name: 'Anna Nowak' }], total: 1 }) as never
    }
    if (url.includes('/timesheets/tags?')) return ok({ items: tagRows, total: tagRows.length }) as never
    return ok({ items: [], total: 0 }) as never
  })
  mockApiCallOrThrow.mockImplementation(async () => ok({ ok: true }) as never)
}

function renderDrawer(props: Partial<React.ComponentProps<typeof TaskDrawer>> = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const element = (nextProps: Partial<React.ComponentProps<typeof TaskDrawer>>) => (
    <QueryClientProvider client={queryClient}>
      <TaskDrawer taskId={TASK_ID} open onOpenChange={jest.fn()} projectName="Nordvik" {...nextProps} />
    </QueryClientProvider>
  )
  const view = render(element(props))
  return { ...view, rerenderDrawer: (nextProps: Partial<React.ComponentProps<typeof TaskDrawer>>) => view.rerender(element({ ...props, ...nextProps })) }
}

function writeCalls(pattern: string) {
  return mockApiCallOrThrow.mock.calls.filter(([url]) => String(url).includes(pattern))
}

beforeEach(() => {
  mockUseRealSelect = false
  Element.prototype.scrollIntoView = mockScrollIntoView
  mockScrollIntoView.mockClear()
  jest.clearAllMocks()
  mockMutationContexts.length = 0
  taskRow = {
    id: TASK_ID,
    title: 'Migracja koszyka B2B',
    reference: 'TT-142',
    time_project_id: PROJECT_ID,
    parent_task_id: null,
    task_status_id: IN_PROGRESS_ID,
    assignee_staff_member_id: null,
    position: 1000,
    ownMinutes: 600,
    loggedMinutes: 1365,
    childCount: 1,
    closed_at: null,
    created_at: '2026-06-04T08:00:00.000Z',
    updated_at: VERSION_ONE,
  }
  childRows = [
    {
      id: CHILD_ID,
      title: 'Model danych koszyka',
      time_project_id: PROJECT_ID,
      parent_task_id: TASK_ID,
      task_status_id: BACKLOG_ID,
      assignee_staff_member_id: SELF_ID,
      position: 1000,
      ownMinutes: 765,
      loggedMinutes: 765,
      childCount: 0,
      closed_at: null,
      updated_at: VERSION_ONE,
    },
  ]
  commentRows = []
  attachmentRows = []
  entryRows = [
    {
      id: 'entry-1',
      task_id: TASK_ID,
      date: '2026-07-20',
      description: 'Poprawki mapowania cen',
      duration_minutes: 150,
      is_billable: true,
      cost: 800,
      currencyCode: 'PLN',
    },
    {
      id: 'entry-2',
      task_id: CHILD_ID,
      date: '2026-07-17',
      description: 'Rabaty kontraktowe',
      duration_minutes: 90,
      is_billable: false,
      cost: null,
      currencyCode: 'PLN',
    },
  ]
  runningRows = []
  tagRows = [
    { id: TAG_BACKEND_ID, label: 'Backend', color: 'purple' },
    { id: TAG_DESIGN_ID, label: 'Design', color: 'teal' },
  ]
  installApiRouter()
  mockUseBackendChrome.mockReturnValue({
    payload: {
      grantedFeatures: ['staff.view', 'staff.timesheets.tasks.manage', 'staff.timesheets.rates.view', 'attachments.view'],
    },
    isLoading: false,
    isReady: true,
    refresh: async () => {},
  } as never)
})

describe('TaskDrawer', () => {
  it('reopens an assigned employee task with authorized names and no staff directory request', async () => {
    mockUseBackendChrome.mockReturnValue({
      payload: { grantedFeatures: ['staff.timesheets.tasks.view', 'staff.timesheets.tasks.manage'] },
      isLoading: false, isReady: true, refresh: async () => {},
    } as never)
    taskRow = { ...taskRow, assignee_staff_member_id: SELF_ID, _staff: { assigneeName: 'Assigned employee' } }
    childRows = childRows.map((row) => ({ ...row, _staff: { assigneeName: 'Assigned employee' } }))
    const first = renderDrawer()
    await waitFor(() => expect(screen.getByTestId('task-drawer-assignee-select')).toHaveTextContent('Assigned employee'))
    first.unmount()
    renderDrawer()
    await waitFor(() => expect(screen.getByTestId('task-drawer-assignee-select')).toHaveTextContent('Assigned employee'))
    expect(mockApiCall.mock.calls.filter(([url]) => String(url).includes('/team-members?'))).toEqual([])
  })

  it('retains the manager directory names and lookup on reopen', async () => {
    taskRow = { ...taskRow, assignee_staff_member_id: SELF_ID, _staff: { assigneeName: 'Task snapshot name' } }
    renderDrawer()
    await waitFor(() => expect(screen.getByTestId('task-drawer-assignee-select')).toHaveTextContent('Anna Nowak'))
    expect(mockApiCall.mock.calls.some(([url]) => String(url).includes('/team-members?'))).toBe(true)
  })

  it('logs time from the single field with today / me / billable defaults', async () => {
    renderDrawer()
    const field = await screen.findByLabelText('Time to log')

    fireEvent.change(field, { target: { value: '1h 40m' } })
    fireEvent.click(screen.getByTestId('task-drawer-quick-log-submit'))

    await waitFor(() => expect(writeCalls('/time-entries').length).toBe(1))
    const [, init] = writeCalls('/time-entries')[0]
    expect(init?.method).toBe('POST')
    const body = JSON.parse(String(init?.body))
    // The shared duration parser, not a local one: `1h 40m` is 100 minutes.
    expect(body.durationMinutes).toBe(100)
    expect(body.staffMemberId).toBe(SELF_ID)
    expect(body.isBillable).toBe(true)
    expect(body.taskId).toBe(TASK_ID)
    // `todayIsoDate` reads local calendar fields, so asserting against
    // `toISOString()` (UTC) fails between midnight and the UTC offset — 00:00–02:00
    // in CEST. Compare against the same helper the component uses.
    expect(body.date).toBe(todayIsoDate())
  })

  it('logs a described, back-dated, non-billable hour from the Details block', async () => {
    // US-C5's defaults are right for the common case and wrong often enough to
    // matter: yesterday's forgotten hour and any non-billable hour could not be
    // logged from the drawer at all before this.
    renderDrawer()
    const field = await screen.findByLabelText('Time to log')
    fireEvent.change(field, { target: { value: '45m' } })

    fireEvent.click(screen.getByTestId('task-drawer-quick-log-toggle'))
    fireEvent.change(screen.getByTestId('task-drawer-quick-log-description'), {
      target: { value: 'Refinement with the client' },
    })
    fireEvent.change(screen.getByTestId('task-drawer-quick-log-date'), {
      target: { value: '2026-07-14' },
    })
    fireEvent.click(screen.getByTestId('task-drawer-quick-log-billable'))

    fireEvent.click(screen.getByTestId('task-drawer-quick-log-submit'))

    await waitFor(() => expect(writeCalls('/time-entries').length).toBe(1))
    const body = JSON.parse(String(writeCalls('/time-entries')[0][1]?.body))
    expect(body.durationMinutes).toBe(45)
    expect(body.description).toBe('Refinement with the client')
    expect(body.date).toBe('2026-07-14')
    expect(body.isBillable).toBe(false)
    // The person is never overridable here — that is a different act with
    // different permissions and belongs to the full entry form.
    expect(body.staffMemberId).toBe(SELF_ID)
  })

  it('sends the clocks when the Details block supplies them', async () => {
    renderDrawer()
    const field = await screen.findByLabelText('Time to log')
    fireEvent.change(field, { target: { value: '2h' } })

    fireEvent.click(screen.getByTestId('task-drawer-quick-log-toggle'))
    fireEvent.change(screen.getByTestId('task-drawer-quick-log-date'), { target: { value: '2026-07-14' } })
    fireEvent.change(screen.getByTestId('task-drawer-quick-log-start'), { target: { value: '09:30' } })
    fireEvent.change(screen.getByTestId('task-drawer-quick-log-end'), { target: { value: '11:30' } })
    fireEvent.click(screen.getByTestId('task-drawer-quick-log-submit'))

    await waitFor(() => expect(writeCalls('/time-entries').length).toBe(1))
    const body = JSON.parse(String(writeCalls('/time-entries')[0][1]?.body))
    expect(body.startedAt).toBe('2026-07-14T09:30')
    expect(body.endedAt).toBe('2026-07-14T11:30')
    expect(body.durationMinutes).toBe(120)
  })

  it('leaves the clocks unset when they are not filled in', async () => {
    // A duration-only entry must stay duration-only rather than being pinned to
    // a time nobody chose.
    renderDrawer()
    const field = await screen.findByLabelText('Time to log')
    fireEvent.change(field, { target: { value: '30m' } })
    fireEvent.click(screen.getByTestId('task-drawer-quick-log-submit'))

    await waitFor(() => expect(writeCalls('/time-entries').length).toBe(1))
    const body = JSON.parse(String(writeCalls('/time-entries')[0][1]?.body))
    expect(body.startedAt).toBeUndefined()
    expect(body.endedAt).toBeUndefined()
  })

  it('keeps the collapsed quick log to one field so the common path stays fast', async () => {
    renderDrawer()
    await screen.findByLabelText('Time to log')
    expect(screen.queryByTestId('task-drawer-quick-log-description')).not.toBeInTheDocument()
    expect(screen.queryByTestId('task-drawer-quick-log-date')).not.toBeInTheDocument()
  })

  it('keeps unparseable duration text in place and refuses to log it', async () => {
    renderDrawer()
    const field = await screen.findByLabelText('Time to log')

    fireEvent.change(field, { target: { value: '1godz i troche' } })

    expect((field as HTMLInputElement).value).toBe('1godz i troche')
    expect(screen.getByTestId('task-drawer-quick-log-submit')).toBeDisabled()
    expect(screen.getByRole('alert').textContent).toContain('1h 40m')
    expect(writeCalls('/time-entries').length).toBe(0)
  })

  it('asks to stop the timer running on another task before starting one here', async () => {
    runningRows = [
      { id: RUNNING_ENTRY_ID, task_id: OTHER_TASK_ID, started_at: '2026-08-12T09:00:00.000Z', ended_at: null },
    ]
    renderDrawer()

    fireEvent.click(await screen.findByTestId('task-drawer-timer-start'))

    await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(writeCalls('/start-timer').length).toBe(1))
    const stopCall = writeCalls(`/${RUNNING_ENTRY_ID}/timer-stop`)
    expect(stopCall.length).toBe(1)
    // The other timer is stopped first — never two running at once.
    const stopIndex = mockApiCallOrThrow.mock.calls.findIndex(([url]) => String(url).includes('timer-stop'))
    const startIndex = mockApiCallOrThrow.mock.calls.findIndex(([url]) => String(url).includes('start-timer'))
    expect(stopIndex).toBeLessThan(startIndex)
  })

  it('starts without a prompt when no other timer is running', async () => {
    renderDrawer()

    fireEvent.click(await screen.findByTestId('task-drawer-timer-start'))

    await waitFor(() => expect(writeCalls('/start-timer').length).toBe(1))
    expect(mockConfirm).not.toHaveBeenCalled()
  })

  it('ticks a subtask by moving it to the done column, not by writing a boolean', async () => {
    renderDrawer()
    const checkbox = await screen.findByRole('checkbox', { name: 'Mark Model danych koszyka as done' })

    fireEvent.click(checkbox)

    await waitFor(() => expect(writeCalls(`/tasks/${CHILD_ID}/status`).length).toBe(1))
    const [, init] = writeCalls(`/tasks/${CHILD_ID}/status`)[0]
    expect(init?.method).toBe('PATCH')
    expect(JSON.parse(String(init?.body))).toEqual({ taskStatusId: DONE_ID })
    // No task PUT at all — there is no `done` flag on a task (D-2).
    expect(writeCalls('/api/staff/timesheets/tasks').filter(([url]) => !String(url).includes('/status')).length).toBe(0)
    expect(mockWithScopedHeaders.mock.calls[0][0]).toEqual({ [OPTIMISTIC_LOCK_HEADER_NAME]: VERSION_ONE })
  })

  it('returns an unticked subtask to the default column', async () => {
    childRows = [{ ...childRows[0], task_status_id: DONE_ID }]
    renderDrawer()
    const checkbox = await screen.findByRole('checkbox', { name: 'Mark Model danych koszyka as done' })

    fireEvent.click(checkbox)

    await waitFor(() => expect(writeCalls(`/tasks/${CHILD_ID}/status`).length).toBe(1))
    const [, init] = writeCalls(`/tasks/${CHILD_ID}/status`)[0]
    expect(JSON.parse(String(init?.body))).toEqual({ taskStatusId: BACKLOG_ID })
  })

  it('offers no subtask section on a child task, because depth is capped at one', async () => {
    taskRow = { ...taskRow, id: CHILD_ID, parent_task_id: TASK_ID, childCount: 0 }
    renderDrawer({ taskId: CHILD_ID })

    await screen.findByTestId('task-drawer-logged')
    expect(screen.queryByTestId('task-drawer-add-subtask')).toBeNull()
    expect(screen.queryByTestId('task-drawer-subtasks')).toBeNull()
  })

  it('saves a property change with the lock header and refreshes the token for the next save', async () => {
    renderDrawer()
    const assignee = await screen.findByTestId('task-drawer-assignee-select')

    // The row moves on after the first save, exactly as the server would.
    mockApiCallOrThrow.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/staff/timesheets/tasks')) {
        taskRow = { ...taskRow, updated_at: VERSION_TWO, assignee_staff_member_id: SELF_ID }
      }
      return ok({ ok: true }) as never
    })

    fireEvent.change(assignee, { target: { value: SELF_ID } })

    await waitFor(() => expect(writeCalls('/api/staff/timesheets/tasks').length).toBe(1))
    const [, firstInit] = writeCalls('/api/staff/timesheets/tasks')[0]
    expect(firstInit?.method).toBe('PUT')
    expect(JSON.parse(String(firstInit?.body))).toEqual({ id: TASK_ID, assigneeStaffMemberId: SELF_ID })
    expect(mockWithScopedHeaders.mock.calls[0][0]).toEqual({ [OPTIMISTIC_LOCK_HEADER_NAME]: VERSION_ONE })

    // The second field must leave with the version the first one produced.
    await waitFor(() => expect(screen.getByTestId('task-drawer-status-select')).toBeTruthy())
    fireEvent.change(screen.getByTestId('task-drawer-status-select'), { target: { value: DONE_ID } })

    await waitFor(() => expect(writeCalls(`/tasks/${TASK_ID}/status`).length).toBe(1))
    const lastHeader = mockWithScopedHeaders.mock.calls[mockWithScopedHeaders.mock.calls.length - 1][0]
    expect(lastHeader).toEqual({ [OPTIMISTIC_LOCK_HEADER_NAME]: VERSION_TWO })
  })

  it('chains two saves fired before any re-render onto the refreshed token', async () => {
    renderDrawer()
    const assignee = await screen.findByTestId('task-drawer-assignee-select')
    const status = screen.getByTestId('task-drawer-status-select')

    mockApiCallOrThrow.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/staff/timesheets/tasks') && !String(input).includes('/status')) {
        taskRow = { ...taskRow, updated_at: VERSION_TWO, assignee_staff_member_id: SELF_ID }
      }
      return ok({ ok: true }) as never
    })

    // Both fire in the same tick: the second save's closure was built when the
    // token was still VERSION_ONE, so only the ref can save it from a false 409.
    fireEvent.change(assignee, { target: { value: SELF_ID } })
    fireEvent.change(status, { target: { value: DONE_ID } })

    await waitFor(() => expect(writeCalls(`/tasks/${TASK_ID}/status`).length).toBe(1))
    const lastHeader = mockWithScopedHeaders.mock.calls[mockWithScopedHeaders.mock.calls.length - 1][0]
    expect(lastHeader).toEqual({ [OPTIMISTIC_LOCK_HEADER_NAME]: VERSION_TWO })
  })

  it('renders the assigned tags tinted with the colour the tags API returns', async () => {
    // W10: the drawer's tags query projected only `{ id, label }`, so its chips were
    // grey while the entry dialog tinted the same rows from `staff_time_tags.color`.
    taskRow = { ...taskRow, tag_ids: [TAG_BACKEND_ID] }
    renderDrawer()

    const chip = await screen.findByText('Backend')
    expect(chip.style.backgroundColor).toContain(PURPLE_RGB)
    expect(chip.style.borderColor).toContain(PURPLE_RGB)
  })

  it('searches the tag list instead of showing every tag at once', async () => {
    renderDrawer()

    fireEvent.click(await screen.findByTestId('task-drawer-tag-select'))
    fireEvent.change(screen.getByTestId('task-drawer-tag-search'), { target: { value: 'des' } })

    const options = within(screen.getByRole('listbox')).getAllByRole('option')
    expect(options.map((option) => option.textContent)).toEqual(['Design'])
  })

  it('assigns a searched tag through the task-assignments endpoint', async () => {
    renderDrawer()

    fireEvent.click(await screen.findByTestId('task-drawer-tag-select'))
    fireEvent.change(screen.getByTestId('task-drawer-tag-search'), { target: { value: 'back' } })
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: 'Backend' }))

    await waitFor(() => expect(writeCalls('/tags/task-assignments').length).toBe(1))
    const [, init] = writeCalls('/tags/task-assignments')[0]
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({ taskId: TASK_ID, tagIds: [TAG_BACKEND_ID] })
    // The swap must not reroute the write through the entry dialog's tag path.
    expect(writeCalls('/timesheets/time-entries').length).toBe(0)
  })

  it('creates a tag inline and assigns the id the create route returned', async () => {
    mockApiCallOrThrow.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/staff/timesheets/tags') {
        tagRows = [...tagRows, { id: TAG_NEW_ID, label: 'Refaktor', color: 'emerald' }]
        return ok({ id: TAG_NEW_ID }) as never
      }
      return ok({ ok: true }) as never
    })
    renderDrawer()

    fireEvent.click(await screen.findByTestId('task-drawer-tag-select'))
    fireEvent.change(screen.getByTestId('task-drawer-tag-search'), { target: { value: 'Refaktor' } })
    fireEvent.click(await screen.findByTestId('task-drawer-tag-create'))

    await waitFor(() => expect(writeCalls('/tags/task-assignments').length).toBe(1))
    const createCall = mockApiCallOrThrow.mock.calls.find(([url]) => String(url) === '/api/staff/timesheets/tags')
    expect(createCall?.[1]?.method).toBe('POST')
    expect(JSON.parse(String(createCall?.[1]?.body))).toEqual({ label: 'Refaktor', slug: 'refaktor' })
    expect(JSON.parse(String(writeCalls('/tags/task-assignments')[0][1]?.body))).toEqual({
      taskId: TASK_ID,
      tagIds: [TAG_NEW_ID],
    })
  })

  it('removes a tag through the same endpoint and leaves the version pipeline intact', async () => {
    taskRow = { ...taskRow, tag_ids: [TAG_BACKEND_ID] }
    renderDrawer()

    fireEvent.click(await screen.findByLabelText('Remove tag Backend'))

    await waitFor(() => expect(writeCalls('/tags/task-assignments').length).toBe(1))
    const [, init] = writeCalls('/tags/task-assignments')[0]
    expect(init?.method).toBe('DELETE')
    expect(JSON.parse(String(init?.body))).toEqual({ taskId: TASK_ID, tagIds: [TAG_BACKEND_ID] })
    // Tag assignments are their own resource and carry no task version; the swap
    // must leave the per-field lock header pipeline exactly where it was.
    await waitFor(() => expect(screen.getByTestId('task-drawer-status-select')).toBeTruthy())
    fireEvent.change(screen.getByTestId('task-drawer-status-select'), { target: { value: DONE_ID } })
    await waitFor(() => expect(writeCalls(`/tasks/${TASK_ID}/status`).length).toBe(1))
    const lastHeader = mockWithScopedHeaders.mock.calls[mockWithScopedHeaders.mock.calls.length - 1][0]
    expect(lastHeader).toEqual({ [OPTIMISTIC_LOCK_HEADER_NAME]: VERSION_ONE })
  })

  it('posts a comment on ⌘↵', async () => {
    renderDrawer()
    const box = await screen.findByTestId('task-drawer-comment-input')

    fireEvent.change(box, { target: { value: 'Rabaty liczymy od netto.' } })
    fireEvent.keyDown(box, { key: 'Enter', metaKey: true })

    await waitFor(() => expect(writeCalls(`/tasks/${TASK_ID}/comments`).length).toBe(1))
    const [, init] = writeCalls(`/tasks/${TASK_ID}/comments`)[0]
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({ body: 'Rabaty liczymy od netto.', visibility: 'internal' })
  })

  it('offers Claim only when the server says the caller can claim the task', async () => {
    renderDrawer()
    await screen.findByTestId('task-drawer-comment-input')

    expect(screen.queryByTestId('task-drawer-claim')).not.toBeInTheDocument()
    expect(screen.queryByTestId('task-drawer-release')).not.toBeInTheDocument()
  })

  it('claims through the claim endpoint when the server allows it', async () => {
    taskRow = { ...taskRow, _staffAssignment: { canClaim: true, canRelease: false } }
    renderDrawer()

    fireEvent.click(await screen.findByTestId('task-drawer-claim'))

    await waitFor(() => expect(writeCalls(`/tasks/${TASK_ID}/claim`).length).toBe(1))
    expect(writeCalls(`/tasks/${TASK_ID}/claim`)[0][1]?.method).toBe('POST')
    expect(mockWithScopedHeaders).not.toHaveBeenCalled()
  })

  it('tells the loser of a claim race inside the drawer that someone else took the task', async () => {
    taskRow = { ...taskRow, _staffAssignment: { canClaim: true, canRelease: false } }
    mockApiCallOrThrow.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input).includes(`/tasks/${TASK_ID}/claim`)) {
        taskRow = {
          ...taskRow,
          assignee_staff_member_id: OTHER_TASK_ID,
          updated_at: VERSION_TWO,
          _staffAssignment: { canClaim: false, canRelease: false },
        }
        throw Object.assign(new Error('Someone else already took this task.'), {
          status: 409,
          code: 'task_already_claimed',
        })
      }
      return ok({ ok: true }) as never
    })
    renderDrawer()

    fireEvent.click(await screen.findByTestId('task-drawer-claim'))

    expect(await screen.findByTestId('task-drawer-notice')).toHaveTextContent('Someone else already took this task.')
    await waitFor(() => expect(screen.getByTestId('task-drawer-notice')).toHaveFocus())
    expect(mockScrollIntoView.mock.instances.at(-1)).toBe(screen.getByTestId('task-drawer-notice'))
    await waitFor(() => expect(screen.queryByTestId('task-drawer-claim')).not.toBeInTheDocument())
  })

  it('shows a conflicting save inside the drawer instead of only behind it', async () => {
    mockApiCallOrThrow.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input).includes(`/tasks/${TASK_ID}/status`)) {
        throw Object.assign(new Error('Conflict'), {
          status: 409,
          body: { code: 'optimistic_lock_conflict', currentUpdatedAt: VERSION_TWO, expectedUpdatedAt: VERSION_ONE },
        })
      }
      return ok({ ok: true }) as never
    })
    renderDrawer()

    fireEvent.change(await screen.findByTestId('task-drawer-status-select'), { target: { value: DONE_ID } })

    expect(await screen.findByTestId('task-drawer-notice')).toHaveTextContent('Someone else changed this task.')
    await waitFor(() => expect(screen.getByTestId('task-drawer-notice')).toHaveFocus())
    expect(mockScrollIntoView.mock.instances.at(-1)).toBe(screen.getByTestId('task-drawer-notice'))
  })

  it.each(['status', 'assignee'])('retains rejection focus after the real %s Select exits, preserving cancellation and retry focus', async (field) => {
    mockUseRealSelect = true
    const computedStyle = window.getComputedStyle.bind(window)
    const styleSpy = jest.spyOn(window, 'getComputedStyle').mockImplementation((element) => {
      const style = computedStyle(element)
      if (element.getAttribute('role') !== 'listbox') return style
      return new Proxy(style, {
        get: (target, property) => property === 'animationName'
          ? element.getAttribute('data-state') === 'open' ? 'selectOpen' : 'selectClose'
          : Reflect.get(target, property),
      })
    })
    const previousEscape = CSS.escape
    CSS.escape = (value) => value
    mockApiCallOrThrow.mockRejectedValue(Object.assign(new Error('Conflict'), {
      status: 409,
      body: { code: 'optimistic_lock_conflict', currentUpdatedAt: VERSION_TWO, expectedUpdatedAt: VERSION_ONE },
    }))
    const view = renderDrawer()
    try {
      const trigger = await screen.findByTestId(`task-drawer-${field}-select`)
      const optionName = field === 'status' ? 'Zrobione' : 'Anna Nowak'
      const finishExit = async (menu: HTMLElement) => {
        expect(menu).toHaveAttribute('data-state', 'closed')
        const animationEnd = new Event('animationend', { bubbles: true })
        Object.defineProperty(animationEnd, 'animationName', { value: 'selectClose' })
        fireEvent(menu, animationEnd)
        await waitFor(() => expect(menu).not.toBeInTheDocument())
        await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 0)) })
      }
      fireEvent.keyDown(trigger, { key: 'ArrowDown' })
      const menu = await screen.findByRole('listbox')
      fireEvent.keyDown(screen.getByRole('option', { name: optionName }), { key: 'Enter' })
      const notice = await screen.findByTestId('task-drawer-notice')
      await waitFor(() => expect(notice).toHaveFocus())
      await finishExit(menu)
      expect(notice).toHaveFocus()
      expect(notice).toHaveTextContent('Someone else changed this task.')
      expect(mockApiCallOrThrow).toHaveBeenCalledTimes(1)

      fireEvent.keyDown(trigger, { key: 'ArrowDown' })
      const cancelledMenu = await screen.findByRole('listbox')
      fireEvent.keyDown(cancelledMenu, { key: 'Escape' })
      await finishExit(cancelledMenu)
      expect(trigger).toHaveFocus()
      expect(notice).toBeInTheDocument()

      mockApiCallOrThrow.mockResolvedValue(ok({ updatedAt: VERSION_TWO }) as never)
      fireEvent.keyDown(trigger, { key: 'ArrowDown' })
      const retryMenu = await screen.findByRole('listbox')
      fireEvent.keyDown(screen.getByRole('option', { name: optionName }), { key: 'Enter' })
      await waitFor(() => expect(notice).not.toBeInTheDocument())
      await finishExit(retryMenu)
      expect(trigger).toHaveFocus()
      expect(mockApiCallOrThrow).toHaveBeenCalledTimes(2)
    } finally {
      view.unmount()
      await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 0)) })
      styleSpy.mockRestore()
      CSS.escape = previousEscape
    }
  })

  it('does not replay an old rejection when the drawer closes and reopens', async () => {
    mockApiCallOrThrow.mockRejectedValue(new Error('Permission refused.'))
    const { rerenderDrawer } = renderDrawer()
    fireEvent.change(await screen.findByTestId('task-drawer-status-select'), { target: { value: DONE_ID } })
    await waitFor(() => expect(screen.getByTestId('task-drawer-notice')).toHaveFocus())
    expect(mockScrollIntoView).toHaveBeenCalledTimes(1)
    rerenderDrawer({ open: false })
    rerenderDrawer({ open: true })
    await screen.findByTestId('task-drawer-status-select')
    expect(screen.queryByTestId('task-drawer-notice')).not.toBeInTheDocument()
    expect(mockScrollIntoView).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('does not refocus a refined rejection after a delayed refresh (new mutation: %s)', async (newMutation) => {
    renderDrawer()
    const status = await screen.findByTestId('task-drawer-status-select')
    const originalRead = mockApiCall.getMockImplementation()!
    let finishRefetch: (() => void) | undefined
    mockApiCall.mockImplementation((input, ...args) => {
      if (String(input).includes(`/tasks?id=${TASK_ID}`)) {
        return new Promise((resolve) => {
          finishRefetch = () => resolve(ok({ items: [{ ...taskRow, updated_at: VERSION_TWO }], total: 1 }) as never)
        }) as never
      }
      return originalRead(input, ...args)
    })
    mockApiCallOrThrow.mockRejectedValueOnce(new Error('Guard refused the save.'))
    fireEvent.change(status, { target: { value: DONE_ID } })
    await waitFor(() => expect(screen.getByTestId('task-drawer-notice')).toHaveFocus())
    expect(mockScrollIntoView).toHaveBeenCalledTimes(1)
    if (newMutation) {
      mockApiCallOrThrow.mockResolvedValue(ok({ updatedAt: VERSION_TWO }) as never)
      fireEvent.change(status, { target: { value: BACKLOG_ID } })
      await waitFor(() => expect(writeCalls(`/tasks/${TASK_ID}/status`)).toHaveLength(2))
      await waitFor(() => expect(screen.queryByTestId('task-drawer-notice')).not.toBeInTheDocument())
    }
    expect(finishRefetch).toBeDefined()
    await act(async () => { finishRefetch?.() })
    if (!newMutation) {
      await waitFor(() => expect(screen.getByTestId('task-drawer-notice')).toHaveTextContent('Someone else changed this task.'))
    } else {
      expect(screen.queryByTestId('task-drawer-notice')).not.toBeInTheDocument()
    }
    expect(mockScrollIntoView).toHaveBeenCalledTimes(1)
  })

  it('keeps its writes out of record locking with one form id per task across versions', async () => {
    taskRow = { ...taskRow, _staffAssignment: { canClaim: true, canRelease: false } }
    mockApiCallOrThrow.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes(`/tasks/${TASK_ID}/status`)) {
        taskRow = { ...taskRow, task_status_id: DONE_ID, updated_at: VERSION_TWO }
        return ok({ updatedAt: VERSION_TWO }) as never
      }
      return ok({ ok: true }) as never
    })
    renderDrawer()

    fireEvent.change(await screen.findByTestId('task-drawer-status-select'), { target: { value: DONE_ID } })
    await waitFor(() => expect(writeCalls(`/tasks/${TASK_ID}/status`).length).toBe(1))
    expect(mockScrollIntoView).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByTestId('task-drawer-claim'))
    await waitFor(() => expect(writeCalls(`/tasks/${TASK_ID}/claim`).length).toBe(1))

    expect(mockMutationContexts.length).toBeGreaterThanOrEqual(2)
    for (const context of mockMutationContexts) {
      expect(context).not.toHaveProperty('resourceKind')
      expect(context).not.toHaveProperty('resourceId')
      expect(context.formId).toBe(`${TASK_DRAWER_MUTATION_CONTEXT_ID}:${TASK_ID}`)
    }
  })

  it('reports a save a guard refused as a conflict when the task moved underneath it', async () => {
    mockApiCallOrThrow.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input).includes(`/tasks/${TASK_ID}/status`)) {
        taskRow = { ...taskRow, task_status_id: BACKLOG_ID, updated_at: VERSION_TWO }
        throw new Error('Record conflict detected')
      }
      return ok({ ok: true }) as never
    })
    renderDrawer()

    fireEvent.change(await screen.findByTestId('task-drawer-status-select'), { target: { value: DONE_ID } })

    await waitFor(() =>
      expect(screen.getByTestId('task-drawer-notice')).toHaveTextContent('Someone else changed this task.'),
    )
  })

  it('offers Release to the assignee the server names', async () => {
    taskRow = {
      ...taskRow,
      assignee_staff_member_id: SELF_ID,
      _staffAssignment: { canClaim: false, canRelease: true },
    }
    renderDrawer()

    expect(await screen.findByTestId('task-drawer-release')).toBeInTheDocument()
    expect(screen.queryByTestId('task-drawer-claim')).not.toBeInTheDocument()
  })

  function broadcastAssignment(payload: Record<string, unknown>) {
    act(() => {
      window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, {
        detail: { id: 'staff.timesheets.time_task.assignee_changed', payload },
      }))
    })
  }

  it('refreshes an open drawer when another user claims the task', async () => {
    taskRow = { ...taskRow, _staffAssignment: { canClaim: true, canRelease: false } }
    renderDrawer()
    expect(await screen.findByTestId('task-drawer-claim')).toBeInTheDocument()

    taskRow = {
      ...taskRow,
      assignee_staff_member_id: OTHER_TASK_ID,
      updated_at: VERSION_TWO,
      _staffAssignment: { canClaim: false, canRelease: false },
    }
    broadcastAssignment({ id: TASK_ID, changeKind: 'claim', assigneeStaffMemberId: OTHER_TASK_ID })

    await waitFor(() => expect(screen.queryByTestId('task-drawer-claim')).not.toBeInTheDocument())
  })

  it('refreshes an open drawer when the assignee is released remotely', async () => {
    taskRow = {
      ...taskRow,
      assignee_staff_member_id: SELF_ID,
      _staffAssignment: { canClaim: false, canRelease: true },
    }
    renderDrawer()
    expect(await screen.findByTestId('task-drawer-release')).toBeInTheDocument()

    taskRow = {
      ...taskRow,
      assignee_staff_member_id: null,
      updated_at: VERSION_TWO,
      _staffAssignment: { canClaim: true, canRelease: false },
    }
    broadcastAssignment({ id: TASK_ID, changeKind: 'release', assigneeStaffMemberId: null })

    expect(await screen.findByTestId('task-drawer-claim')).toBeInTheDocument()
    expect(screen.queryByTestId('task-drawer-release')).not.toBeInTheDocument()
  })

  it('ignores assignment changes of other tasks', async () => {
    taskRow = { ...taskRow, _staffAssignment: { canClaim: true, canRelease: false } }
    renderDrawer()
    expect(await screen.findByTestId('task-drawer-claim')).toBeInTheDocument()
    const taskFetches = () => mockApiCall.mock.calls.filter(([url]) => String(url).includes(`/timesheets/tasks?id=${TASK_ID}`)).length
    const before = taskFetches()

    broadcastAssignment({ id: OTHER_TASK_ID, changeKind: 'claim', assigneeStaffMemberId: SELF_ID })

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(taskFetches()).toBe(before)
  })

  it('shows the two-button support composer on a portal ticket', async () => {
    taskRow = {
      ...taskRow,
      source: 'portal',
      _staffSupport: {
        ticket: {
          id: 'ticket-1',
          supportReference: 'SUP-1001',
          category: { value: 'billing', label: 'Billing' },
          routedVia: 'category',
          portalStatus: 'in_progress',
          customerSnapshot: { displayName: 'Nordvik AS', kind: 'company' },
          reportedByCustomerUserId: null,
          unnotifiedAt: null,
          customerRequest: { subject: 'Invoice question', body: 'Why two invoices?' },
        },
      },
    }
    renderDrawer()

    expect(await screen.findByTestId('task-drawer-comment-reply-customer')).toBeInTheDocument()
    expect(screen.getByTestId('task-drawer-comment-internal-note')).toBeInTheDocument()
    expect(screen.queryByTestId('task-drawer-comment-submit')).not.toBeInTheDocument()

    fireEvent.change(screen.getByTestId('task-drawer-comment-input'), { target: { value: 'Checking now.' } })
    fireEvent.click(screen.getByTestId('task-drawer-comment-reply-customer'))

    await waitFor(() => expect(writeCalls(`/tasks/${TASK_ID}/comments`).length).toBe(1))
    const [, init] = writeCalls(`/tasks/${TASK_ID}/comments`)[0]
    expect(JSON.parse(String(init?.body))).toEqual({ body: 'Checking now.', visibility: 'customer' })
  })

  function makeSupportTicket() {
    taskRow = {
      ...taskRow,
      source: 'portal',
      _staffSupport: {
        ticket: {
          id: 'ticket-1',
          supportReference: 'SUP-1001',
          category: { value: 'billing', label: 'Billing' },
          routedVia: 'category',
          portalStatus: 'in_progress',
          customerSnapshot: { displayName: 'Nordvik AS', kind: 'company' },
          reportedByCustomerUserId: null,
          unnotifiedAt: null,
          customerRequest: { subject: 'Invoice question', body: 'Why two invoices?' },
        },
      },
    }
  }

  function broadcastSupportActivity(kind: string, eventTaskId = TASK_ID) {
    act(() => {
      window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, {
        detail: {
          id: 'staff.support_ticket.activity_recorded',
          payload: { id: 'ticket-1', taskId: eventTaskId, projectId: PROJECT_ID, kind },
        },
      }))
    })
  }

  const customerFile = {
    id: 'attachment-1',
    url: '/api/attachments/file/attachment-1',
    fileName: 'invoice-scan.pdf',
    fileSize: 2048,
    tags: ['customer-visible', 'customer-upload:customer-user-1'],
  }

  it('omits ticket files and their request without attachments.view', async () => {
    mockUseBackendChrome.mockReturnValue({
      payload: { grantedFeatures: ['staff.timesheets.tasks.view', 'staff.timesheets.tasks.manage'] },
      isLoading: false, isReady: true, refresh: async () => {},
    } as never)
    makeSupportTicket()
    renderDrawer()
    await screen.findByTestId('task-drawer-assignee-select')
    expect(screen.queryByTestId('support-attachments-section')).not.toBeInTheDocument()
    expect(mockApiCall.mock.calls.some(([url]) => String(url).includes('/api/attachments?'))).toBe(false)
  })

  it('refetches the ticket files when a customer uploads and replies while the drawer stays open', async () => {
    makeSupportTicket()
    renderDrawer()
    expect(await screen.findByText('No files on this ticket.')).toBeInTheDocument()

    attachmentRows = [customerFile]
    commentRows = [
      {
        id: 'comment-1',
        body: 'Scan attached.',
        visibility: 'customer',
        author_kind: 'customer',
        created_at: '2026-08-12T12:00:00.000Z',
        updated_at: '2026-08-12T12:00:00.000Z',
      },
    ]
    broadcastSupportActivity('attachment_added')
    broadcastSupportActivity('customer_replied')

    expect(await screen.findByText('Scan attached.')).toBeInTheDocument()
    expect(await screen.findByText('invoice-scan.pdf')).toBeInTheDocument()
    expect(within(screen.getByTestId('support-attachments-section')).getByText('From customer')).toBeInTheDocument()
    expect(screen.queryByText('No files on this ticket.')).not.toBeInTheDocument()
  })

  it('refetches the ticket files on a customer upload that comes without a reply', async () => {
    makeSupportTicket()
    renderDrawer()
    expect(await screen.findByText('No files on this ticket.')).toBeInTheDocument()

    attachmentRows = [customerFile]
    broadcastSupportActivity('attachment_added')

    expect(await screen.findByText('invoice-scan.pdf')).toBeInTheDocument()
  })

  describe('through the real browser event bridge', () => {
    class BridgeEventSource {
      static instances: BridgeEventSource[] = []
      onopen: ((event: Event) => void) | null = null
      onmessage: ((event: MessageEvent) => void) | null = null
      onerror: ((event: Event) => void) | null = null
      close = jest.fn()
      constructor() {
        BridgeEventSource.instances.push(this)
      }
    }

    const originalEventSource = (window as unknown as { EventSource?: typeof EventSource }).EventSource

    function BridgeHost() {
      useEventBridge()
      return null
    }

    function renderDrawerWithBridge() {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
      render(
        <QueryClientProvider client={queryClient}>
          <BridgeHost />
          <TaskDrawer taskId={TASK_ID} open onOpenChange={jest.fn()} projectName="Nordvik" />
        </QueryClientProvider>,
      )
      const source = BridgeEventSource.instances[0]
      act(() => source.onopen?.(new Event('open')))
      return source
    }

    function streamAttachmentActivity(source: BridgeEventSource, attachmentId: string) {
      act(() => {
        source.onmessage?.(new MessageEvent('message', {
          data: JSON.stringify({
            id: 'staff.support_ticket.activity_recorded',
            payload: { id: 'ticket-1', taskId: TASK_ID, projectId: PROJECT_ID, kind: 'attachment_added', attachmentId },
            timestamp: Date.now(),
            organizationId: 'org-1',
          }),
        }))
      })
    }

    const secondFile = { ...customerFile, id: 'attachment-2', url: '/api/attachments/file/attachment-2', fileName: 'receipt.pdf' }
    const attachmentFetches = () => mockApiCall.mock.calls.filter(([url]) => String(url).includes('/api/attachments?')).length

    beforeEach(() => {
      BridgeEventSource.instances = []
      ;(window as unknown as { EventSource?: unknown }).EventSource = BridgeEventSource
    })

    afterEach(() => {
      ;(window as unknown as { EventSource?: unknown }).EventSource = originalEventSource
    })

    it('refreshes again for a second upload that arrives within 500 ms of the first', async () => {
      makeSupportTicket()
      const source = renderDrawerWithBridge()
      expect(await screen.findByText('No files on this ticket.')).toBeInTheDocument()

      const startedAt = Date.now()
      attachmentRows = [customerFile]
      streamAttachmentActivity(source, customerFile.id)
      expect(await screen.findByText('invoice-scan.pdf')).toBeInTheDocument()

      attachmentRows = [customerFile, secondFile]
      streamAttachmentActivity(source, secondFile.id)
      expect(Date.now() - startedAt).toBeLessThan(500)

      expect(await screen.findByText('receipt.pdf')).toBeInTheDocument()
    })

    it('still drops an identical repeat within 500 ms, which is why each upload carries its attachment id', async () => {
      makeSupportTicket()
      const source = renderDrawerWithBridge()
      expect(await screen.findByText('No files on this ticket.')).toBeInTheDocument()

      attachmentRows = [customerFile]
      streamAttachmentActivity(source, customerFile.id)
      expect(await screen.findByText('invoice-scan.pdf')).toBeInTheDocument()
      const afterFirst = attachmentFetches()

      attachmentRows = [customerFile, secondFile]
      streamAttachmentActivity(source, customerFile.id)
      await new Promise((resolve) => setTimeout(resolve, 20))

      expect(attachmentFetches()).toBe(afterFirst)
      expect(screen.queryByText('receipt.pdf')).not.toBeInTheDocument()
    })
  })

  it('leaves the ticket files alone when the activity belongs to another ticket', async () => {
    makeSupportTicket()
    renderDrawer()
    expect(await screen.findByText('No files on this ticket.')).toBeInTheDocument()
    const attachmentFetches = () => mockApiCall.mock.calls.filter(([url]) => String(url).includes('/api/attachments?')).length
    const before = attachmentFetches()

    attachmentRows = [customerFile]
    broadcastSupportActivity('attachment_added', OTHER_TASK_ID)

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(attachmentFetches()).toBe(before)
    expect(screen.queryByText('invoice-scan.pdf')).not.toBeInTheDocument()
  })

  it('shows the inclusive rollup as the headline and the own/children split beneath it', async () => {
    renderDrawer()

    // 1365 minutes is the rollup; 600 is this task's own time.
    expect((await screen.findByTestId('task-drawer-logged-total')).textContent).toBe('22:45')
    expect(screen.getByTestId('task-drawer-logged-split').textContent).toBe('own 10h, subtasks 12h 45m')
  })

  it('renders the cost badge for a caller holding rates.view', async () => {
    renderDrawer()
    expect(await screen.findByTestId('task-drawer-cost')).toBeTruthy()
  })

  it('renders no money at all without rates.view', async () => {
    mockUseBackendChrome.mockReturnValue({
      payload: { grantedFeatures: ['staff.timesheets.tasks.manage'] },
      isLoading: false,
      isReady: true,
      refresh: async () => {},
    } as never)
    renderDrawer()

    await screen.findByTestId('task-drawer-logged')
    expect(screen.queryByTestId('task-drawer-cost')).toBeNull()
  })

  it('links "show all" at the entries list, scoped to this task', async () => {
    renderDrawer()
    fireEvent.click(await screen.findByText('Show all'))
    expect(mockRouterPush).toHaveBeenCalledWith(`/backend/staff/time-tracking/entries?taskId=${TASK_ID}`)
  })

  it('creates a subtask as a child task of this one', async () => {
    renderDrawer()
    fireEvent.click(await screen.findByTestId('task-drawer-add-subtask'))
    const input = screen.getByTestId('task-drawer-subtask-input')

    fireEvent.change(input, { target: { value: 'Testy wydajnościowe' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() => expect(writeCalls('/api/staff/timesheets/tasks').length).toBe(1))
    const [, init] = writeCalls('/api/staff/timesheets/tasks')[0]
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toMatchObject({
      parentTaskId: TASK_ID,
      timeProjectId: PROJECT_ID,
      title: 'Testy wydajnościowe',
    })
  })
})

describe('buildEntryClocks', () => {
  it('derives the end from a lone start so the entry is not a running timer', () => {
    // `started_at IS NOT NULL AND ended_at IS NULL` is how the list identifies a
    // running timer, and no segment exists to stop one created this way.
    expect(buildEntryClocks({ date: '2026-08-10', startClock: '12:00', endClock: null, minutes: 120 }))
      .toEqual({ startedAt: '2026-08-10T12:00', endedAt: '2026-08-10T14:00' })
  })

  it('derives the start from a lone end', () => {
    expect(buildEntryClocks({ date: '2026-08-10', startClock: null, endClock: '17:30', minutes: 90 }))
      .toEqual({ startedAt: '2026-08-10T16:00', endedAt: '2026-08-10T17:30' })
  })

  it('leaves a duration-only entry alone', () => {
    expect(buildEntryClocks({ date: '2026-08-10', startClock: null, endClock: null, minutes: 30 })).toEqual({})
  })

  it('keeps both clocks when both are given, even if they disagree with the duration', () => {
    // The user typed them; the form does not silently overrule what they entered.
    expect(buildEntryClocks({ date: '2026-08-10', startClock: '09:00', endClock: '10:00', minutes: 240 }))
      .toEqual({ startedAt: '2026-08-10T09:00', endedAt: '2026-08-10T10:00' })
  })

  it('wraps a derived end past midnight rather than producing an invalid clock', () => {
    expect(buildEntryClocks({ date: '2026-08-10', startClock: '23:30', endClock: null, minutes: 60 }))
      .toEqual({ startedAt: '2026-08-10T23:30', endedAt: '2026-08-10T00:30' })
  })
})
