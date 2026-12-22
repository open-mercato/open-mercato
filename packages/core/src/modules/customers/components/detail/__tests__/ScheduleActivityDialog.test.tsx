/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { resolveDateLocaleSettings } from '@open-mercato/shared/lib/date-locale/resolve'
import { setClientDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-store'
import { ScheduleActivityDialog } from '../ScheduleActivityDialog'
import type { ScheduleActivityEditData } from '../schedule'
import { calendarEventTypes } from '../../../calendar-event-types'
import { findInapplicableCoreFields } from '../../../lib/calendar/interactionApplicability'
import type { ScopedCalendarEventType } from '../../../lib/calendar/eventTypeResolver'

const readApiResultOrThrowMock = jest.fn()
const setConflictMock = jest.fn()
const apiCallOrThrowMock = apiCallOrThrow as jest.Mock
const flashMock = flash as jest.Mock
const mutationPayloadMock = jest.fn()
const mutationOnSuccessMock = jest.fn()
let mockDateTimeFieldsProps: React.ComponentProps<typeof import('../schedule/DateTimeFields').DateTimeFields> | null = null

function createScheduleState(overrides: Record<string, unknown> = {}) {
  return {
    activityType: 'meeting' as const,
    setActivityType: jest.fn(),
    title: 'Quarterly review',
    setTitle: jest.fn(),
    date: new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10),
    setDate: jest.fn(),
    startTime: '13:45',
    setStartTime: jest.fn(),
    duration: 45,
    setDuration: jest.fn(),
    allDay: false,
    setAllDay: jest.fn(),
    description: '',
    setDescription: jest.fn(),
    markdownEnabled: true,
    setMarkdownEnabled: jest.fn(),
    location: '',
    setLocation: jest.fn(),
    reminderMinutes: 15,
    setReminderMinutes: jest.fn(),
    participants: [],
    setParticipants: jest.fn(),
    linkedEntities: [],
    setLinkedEntities: jest.fn(),
    recurrenceEnabled: false,
    setRecurrenceEnabled: jest.fn(),
    recurrenceDays: [true, false, false, false, false, false, false],
    setRecurrenceDays: jest.fn(),
    recurrenceEndType: 'never' as const,
    setRecurrenceEndType: jest.fn(),
    recurrenceCount: '8',
    setRecurrenceCount: jest.fn(),
    recurrenceEndDate: '',
    setRecurrenceEndDate: jest.fn(),
    conflict: null,
    setConflict: setConflictMock,
    saving: false,
    setSaving: jest.fn(),
    guestPermissions: { canInviteOthers: true, canModify: false, canSeeList: true },
    setGuestPermissions: jest.fn(),
    removeParticipant: jest.fn(),
    toggleRecurrenceDay: jest.fn(),
    ...overrides,
  }
}

let mockScheduleState = createScheduleState()
let mockUseRealScheduleState = false
let mockCatalogStatus: 'ready' | 'loading' | 'error' = 'ready'
let mockCatalogItems: readonly ScopedCalendarEventType[] = []
const mockRetryCatalog = jest.fn()
const mockConfirmDialog = jest.fn(async () => true)

jest.mock('../../calendar/editor/useEventTypeCatalog', () => ({
  ...jest.requireActual('../../calendar/editor/useEventTypeCatalog'),
  useEventTypeCatalog: () => ({ status: mockCatalogStatus, items: mockCatalogStatus === 'ready' ? mockCatalogItems : [], retry: mockRetryCatalog }),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: jest.fn(),
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrowMock(...args),
  withScopedApiRequestHeaders: <T,>(_headers: unknown, call: () => T) => call(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async <T,>({ operation, mutationPayload, onSuccess }: {
      operation: () => Promise<T>
      mutationPayload: unknown
      onSuccess?: () => void | Promise<void>
    }) => {
      mutationPayloadMock(mutationPayload)
      mutationOnSuccessMock(onSuccess)
      const result = await operation()
      await onSuccess?.()
      return result
    },
    retryLastMutation: async () => true,
  }),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: mockConfirmDialog,
    ConfirmDialogElement: null,
  }),
}))

jest.mock('@open-mercato/ui/primitives/dialog', () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogContent: ({ children, onKeyDown }: React.HTMLAttributes<HTMLDivElement>) => <div role="dialog" onKeyDown={onKeyDown}>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props}>{children}</button>,
}))

jest.mock('@open-mercato/ui/primitives/icon-button', () => ({
  IconButton: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props}>{children}</button>,
}))

jest.mock('@open-mercato/ui/primitives/alert', () => ({
  Alert: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/inputs', () => ({
  PhoneNumberField: ({
    id,
    value,
    onValueChange,
    externalError,
  }: {
    id?: string
    value?: string | null
    onValueChange: (next: string | undefined) => void
    externalError?: string | null
  }) => (
    <div>
      <input
        id={id}
        aria-label="Phone number"
        value={value ?? ''}
        onChange={(event) => onValueChange(event.target.value || undefined)}
      />
      {externalError ? <p>{externalError}</p> : null}
    </div>
  ),
  SwitchableMarkdownInput: ({ disableMarkdown, value }: { disableMarkdown?: boolean; value: string }) => (
    <textarea
      aria-label="Description"
      data-disable-markdown={disableMarkdown ? 'true' : 'false'}
      value={value}
      readOnly
    />
  ),
}))

jest.mock('../schedule', () => ({
  useScheduleFormState: (params: unknown) => mockUseRealScheduleState
    ? jest.requireActual('../schedule/useScheduleFormState').useScheduleFormState(params)
    : mockScheduleState,
  // Requiredness is the behavior under test in the #5941 cases below, so it
  // keeps the real per-type rules rather than a stub.
  isDateRequired: jest.requireActual('../schedule/fieldConfig').isDateRequired,
  isTimeRequired: jest.requireActual('../schedule/fieldConfig').isTimeRequired,
  resolveScheduleActivityType: jest.requireActual('../schedule/fieldConfig').resolveScheduleActivityType,
  FIELD_VISIBILITY: jest.requireActual('../schedule/fieldConfig').FIELD_VISIBILITY,
  getFieldLabel: (_activityType: string, _fieldId: string, _t: unknown, _labelKey: string, fallback: string) => fallback,
  DateTimeFields: (props: React.ComponentProps<typeof import('../schedule/DateTimeFields').DateTimeFields>) => {
    mockDateTimeFieldsProps = props
    return mockUseRealScheduleState
      ? React.createElement(jest.requireActual('../schedule/DateTimeFields').DateTimeFields, props)
      : null
  },
  ParticipantsField: () => null,
  LocationField: (props: unknown) => mockUseRealScheduleState
    ? React.createElement(jest.requireActual('../schedule/LocationField').LocationField, props)
    : null,
  FooterFields: (props: unknown) => mockUseRealScheduleState
    ? React.createElement(jest.requireActual('../schedule/FooterFields').FooterFields, props)
    : null,
  LinkedEntitiesField: () => null,
}))

async function flushConflictCheck() {
  await act(async () => {
    jest.advanceTimersByTime(500)
  })
  await waitFor(() => {
    expect(readApiResultOrThrowMock).toHaveBeenCalled()
  })
}

describe('ScheduleActivityDialog', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    readApiResultOrThrowMock.mockReset()
    apiCallOrThrowMock.mockReset()
    flashMock.mockReset()
    mutationPayloadMock.mockReset()
    mutationOnSuccessMock.mockReset()
    mockDateTimeFieldsProps = null
    setConflictMock.mockReset()
    mockScheduleState = createScheduleState()
    mockUseRealScheduleState = false
    mockCatalogStatus = 'ready'
    mockCatalogItems = []
    mockRetryCatalog.mockReset()
    mockConfirmDialog.mockClear()
    readApiResultOrThrowMock.mockResolvedValue({ ok: true, result: { hasConflicts: false, conflicts: [] } })
  })

  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  it.each(['person', 'company'] as const)('preserves untouched nullable fields on a %s location edit (#8730)', async (entityType) => {
    mockUseRealScheduleState = true
    renderWithProviders(
      <ScheduleActivityDialog
        open
        onClose={() => undefined}
        entityId="owned-customer"
        entityType={entityType}
        editData={{
          id: 'owned-activity', interactionType: 'meeting', title: 'Existing meeting',
          scheduledAt: new Date(Date.now() + 60 * 86_400_000).toISOString(),
          allDay: null, reminderMinutes: null, visibility: null, location: 'Original room',
        }}
      />,
    )
    fireEvent.change(screen.getByDisplayValue('Original room'), { target: { value: 'Another room' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Update activity$/ })) })

    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1)
    const payload = JSON.parse(apiCallOrThrowMock.mock.calls[0][1].body) as Record<string, unknown>
    expect(payload.location).toBe('Another room')
    expect(payload).not.toHaveProperty('allDay')
    expect(payload).not.toHaveProperty('reminderMinutes')
    expect(payload).not.toHaveProperty('visibility')
  })

  it.each([null, 'Existing title'])('edits a composer task with title %s while preserving its historical schedule', async (title) => {
    mockUseRealScheduleState = true
    renderWithProviders(
      <ScheduleActivityDialog open onClose={() => undefined} entityId="owned-customer" entityType="person"
        editData={{ id: 'composer-task', interactionType: 'task', title,
          body: 'Call customer\nDiscuss pricing', occurredAt: '2025-11-15T10:00:00.000Z', scheduledAt: null }} />,
    )
    expect(screen.getByPlaceholderText('Activity title...')).toHaveValue(title ?? 'Call customer')
    const updateButton = screen.getByRole('button', { name: /^Update activity$/ })
    expect(updateButton).toBeEnabled()
    await act(async () => { fireEvent.click(updateButton) })
    const payload = JSON.parse(apiCallOrThrowMock.mock.calls[0][1].body) as Record<string, unknown>
    expect(payload.title).toBe(title ?? 'Call customer')
    expect(payload.body).toBe('Call customer\nDiscuss pricing')
    expect(payload).not.toHaveProperty('status')
    expect(payload).not.toHaveProperty('scheduledAt')
    expect(payload).not.toHaveProperty('occurredAt')
  })

  it.each([null, '2025-11-15T10:00:23.456Z'])('preserves the untouched schedule %s on a reminder-only edit', async (scheduledAt) => {
    mockUseRealScheduleState = true
    renderWithProviders(
      <ScheduleActivityDialog open onClose={() => undefined} entityId="owned-customer" entityType="company"
        editData={{
          id: 'owned-activity', title: 'Historical meeting', interactionType: 'meeting',
          occurredAt: '2025-11-15T10:00:00.000Z', scheduledAt, reminderMinutes: 15, visibility: 'public',
        }} />,
    )
    fireEvent.change(screen.getByDisplayValue('15 min before'), { target: { value: '30' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Update activity$/ })) })

    const payload = JSON.parse(apiCallOrThrowMock.mock.calls[0][1].body) as Record<string, unknown>
    expect(payload.reminderMinutes).toBe(30)
    expect(payload).not.toHaveProperty('scheduledAt')
    expect(payload).not.toHaveProperty('date')
    expect(payload).not.toHaveProperty('time')
    expect(payload).not.toHaveProperty('occurredAt')
    expect(payload).not.toHaveProperty('visibility')
  })

  it.each(['date', 'startTime', 'allDay'] as const)('saves an explicitly changed %s on a historical meeting', async (field) => {
    mockUseRealScheduleState = true
    renderWithProviders(
      <ScheduleActivityDialog open onClose={() => undefined} entityId="owned-customer" entityType="company"
        editData={{
          id: 'owned-activity', title: 'Historical meeting', interactionType: 'meeting',
          occurredAt: '2025-11-15T10:00:00.000Z', scheduledAt: null,
        }} />,
    )
    await act(async () => {
      if (field === 'date') mockDateTimeFieldsProps?.setDate('2025-11-17')
      else if (field === 'startTime') mockDateTimeFieldsProps?.setStartTime('16:45')
      else mockDateTimeFieldsProps?.setAllDay(true)
    })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Update activity$/ })) })

    const payload = JSON.parse(apiCallOrThrowMock.mock.calls[0][1].body) as Record<string, unknown>
    expect(payload.scheduledAt).toBe(new Date(`${payload.date}T${payload.time}:00`).toISOString())
    if (field === 'date') expect(payload.date).toBe('2025-11-17')
    if (field === 'startTime') expect(payload.time).toBe('16:45')
    if (field === 'allDay') expect(payload.time).toBe('00:00')
    expect(payload).not.toHaveProperty('occurredAt')
  })

  it('submits deliberately changed nullable controls on edit', async () => {
    mockUseRealScheduleState = true
    renderWithProviders(
      <ScheduleActivityDialog open onClose={() => undefined} entityId="owned-customer" entityType="person"
        editData={{ id: 'owned-activity', title: 'Existing meeting', interactionType: 'meeting', allDay: null, reminderMinutes: null, visibility: 'public' }} />,
    )
    fireEvent.click(screen.getByRole('checkbox', { name: 'All day' }))
    fireEvent.change(screen.getByDisplayValue('15 min before'), { target: { value: '60' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Update activity$/ })) })
    const payload = JSON.parse(apiCallOrThrowMock.mock.calls[0][1].body) as Record<string, unknown>
    expect(payload).toMatchObject({ allDay: true, reminderMinutes: 60 })
    expect(payload).not.toHaveProperty('visibility')
  })

  it.each([
    { description: 'Original&#x20;', expectedBody: undefined, expectedFormat: undefined },
    { description: 'Edited \\&#x20; then a space&#x20;', expectedBody: 'Edited \\&#x20; then a space&#x20;', expectedFormat: 'markdown' },
    { description: '', expectedBody: null, expectedFormat: null },
  ])('preserves note metadata when reselecting its type and editing the description to $description', async ({ description, expectedBody, expectedFormat }) => {
    mockScheduleState = createScheduleState({ activityType: 'note', title: 'Existing note', description })
    apiCallOrThrowMock.mockResolvedValue({ ok: true })
    renderWithProviders(
      <ScheduleActivityDialog
        open
        onClose={jest.fn()}
        entityId="11111111-1111-4111-8111-111111111111"
        editData={{ id: 'note-id', interactionType: 'note', body: 'Original&#x20;', scheduledAt: null, visibility: null }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /^Note$/ }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Update activity$/ })) })

    const init = apiCallOrThrowMock.mock.calls[0][1] as { method: string; body: string }
    const payload = JSON.parse(init.body) as Record<string, unknown>
    expect(payload.body).toBe(expectedBody)
    expect(payload.bodyFormat).toBe(expectedFormat)
    expect(payload).not.toHaveProperty('scheduledAt')
    expect(payload).not.toHaveProperty('visibility')
    expect(payload).not.toHaveProperty('dealId')
    expect(payload).not.toHaveProperty('linkedEntities')
  })

  it.each(['keyboard', 'button'] as const)(
    'ignores another shortcut while a %s save is pending despite an advisory conflict',
    async (firstActivation) => {
      mockScheduleState = createScheduleState({ conflict: 'Overlaps with: Weekly planning' })
      let completeSave = () => {}
      apiCallOrThrowMock.mockReturnValueOnce(new Promise<void>((resolve) => { completeSave = resolve }))
      const onClose = jest.fn()
      renderWithProviders(<ScheduleActivityDialog open onClose={onClose} entityId="person-1" entityType="person" />)

      const dialog = screen.getByRole('dialog')
      const saveButton = screen.getByRole('button', { name: 'Save activity' })
      expect(screen.getByText('Calendar conflict')).toBeVisible()

      act(() => {
        if (firstActivation === 'button') fireEvent.click(saveButton)
        else fireEvent.keyDown(dialog, { key: 'Enter', ctrlKey: true })
        fireEvent.keyDown(dialog, { key: 'Enter', ctrlKey: true })
      })
      const launches = apiCallOrThrowMock.mock.calls.length
      await act(async () => { completeSave() })

      expect(launches).toBe(1)
      expect(onClose).toHaveBeenCalledTimes(1)
    },
  )

  it('allows a deliberate retry after a failed save', async () => {
    apiCallOrThrowMock.mockRejectedValueOnce(new Error('save failed')).mockResolvedValueOnce({ ok: true })
    const onClose = jest.fn()
    renderWithProviders(<ScheduleActivityDialog open onClose={onClose} entityId="person-1" entityType="person" />)

    const dialog = screen.getByRole('dialog')
    await act(async () => { fireEvent.keyDown(dialog, { key: 'Enter', metaKey: true }) })
    expect(onClose).not.toHaveBeenCalled()

    await act(async () => { fireEvent.keyDown(dialog, { key: 'Enter', metaKey: true }) })
    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(2)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('refreshes once after a direct save', async () => {
    apiCallOrThrowMock.mockResolvedValue({ ok: true })
    const onActivityCreated = jest.fn()
    renderWithProviders(
      <ScheduleActivityDialog open onClose={jest.fn()} entityId="person-1" entityType="person" onActivityCreated={onActivityCreated} />,
    )

    await act(async () => { fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter', metaKey: true }) })
    await act(async () => { jest.advanceTimersByTime(50) })

    expect(onActivityCreated).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['closes the unchanged dialog and refreshes', null],
    ['keeps an edited dialog open and still refreshes', 'title'],
    ['keeps a call open when its phone number changed and still refreshes', 'phone'],
  ] as const)('%s when the conflict UI later retries a rejected save successfully', async (_label, editedBeforeRetry) => {
    if (editedBeforeRetry === 'phone') {
      mockScheduleState = createScheduleState({ activityType: 'call', title: 'Follow-up call' })
    }
    apiCallOrThrowMock.mockRejectedValueOnce(new Error('[internal] blocked by a mutation guard'))
    const onActivityCreated = jest.fn()
    const onClose = jest.fn()
    const dialog = () => (
      <ScheduleActivityDialog open onClose={onClose} entityId="person-1" entityType="person" onActivityCreated={onActivityCreated} />
    )
    const { rerender } = renderWithProviders(dialog())
    await act(async () => { fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter', metaKey: true }) })
    await act(async () => { jest.advanceTimersByTime(50) })
    expect(onActivityCreated).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    const replayOnSuccess = mutationOnSuccessMock.mock.calls.at(-1)?.[0] as (() => void | Promise<void>) | undefined
    if (editedBeforeRetry === 'title') {
      mockScheduleState = createScheduleState({ title: 'Quarterly review with finance' })
      await act(async () => { rerender(dialog()) })
    }
    if (editedBeforeRetry === 'phone') {
      fireEvent.change(screen.getByLabelText('Phone number'), { target: { value: '+1 212 555 1234' } })
    }

    await act(async () => { await replayOnSuccess?.() })

    expect(onClose).toHaveBeenCalledTimes(editedBeforeRetry ? 0 : 1)
    expect(onActivityCreated).toHaveBeenCalledTimes(1)
  })

  describe('custom activity edits (#8026)', () => {
    function renderCustomActivity(baseKind: 'note' | 'task' | 'meeting', endTime = false, durationMinutes: number | null = null) {
      const baseline = calendarEventTypes.find((definition) => definition.key === baseKind)!
      mockCatalogItems = [{
        ...baseline,
        key: 'qa-custom-type',
        behavior: { ...baseline.behavior, fields: { ...baseline.behavior.fields, endTime } },
        provenance: {},
        historical: false,
        selectable: true,
        adminConfigurable: true,
        source: 'local',
        isInherited: false,
        isLocalOverride: false,
        updatedAt: null,
        missingCustomFieldsetIds: [],
      }]
      mockUseRealScheduleState = true
      apiCallOrThrowMock.mockResolvedValue({ ok: true })
      const dialog = (
        <ScheduleActivityDialog
          open
          onClose={() => undefined}
          entityId="company-1"
          entityType="company"
          editData={{
            id: '11111111-1111-4111-8111-111111111111',
            interactionType: 'qa-custom-type',
            title: 'Note test',
            durationMinutes,
            scheduledAt: '2026-10-27T10:00:00.000Z',
            priority: 90,
          }}
        />
      )
      const rendered = renderWithProviders(dialog)
      return { ...rendered, renderAgain: () => rendered.rerender(React.cloneElement(dialog)) }
    }

    it.each(['note', 'meeting'] as const)('does not add a duration on a title-only custom %s edit', async (baseKind) => {
      renderCustomActivity(baseKind)
      expect(screen.queryByText('Duration')).not.toBeInTheDocument()
      fireEvent.change(screen.getByDisplayValue('Note test'), { target: { value: 'Note test edited' } })
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Update activity$/ })) })

      expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1)
      const init = apiCallOrThrowMock.mock.calls[0][1] as { method: string; body: string }
      const payload = JSON.parse(init.body) as Record<string, unknown>
      expect(init.method).toBe('PUT')
      expect(payload.interactionType).toBe('qa-custom-type')
      expect(mutationPayloadMock).toHaveBeenCalledWith(expect.objectContaining({ interactionType: 'qa-custom-type' }))
      expect(payload.title).toBe('Note test edited')
      expect(payload).not.toHaveProperty('durationMinutes')
      expect(payload).not.toHaveProperty('priority')
      if (baseKind === 'note') expect(payload).not.toHaveProperty('scheduledAt')
    })

    it('preserves an existing hidden duration instead of clearing it', async () => {
      renderCustomActivity('note', false, 45)
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Update activity$/ })) })
      const payload = JSON.parse(apiCallOrThrowMock.mock.calls[0][1].body) as Record<string, unknown>
      expect(payload).not.toHaveProperty('durationMinutes')
    })

    it('honors an explicit switch from a custom Note to the built-in Note', async () => {
      renderCustomActivity('note')
      fireEvent.click(screen.getByRole('button', { name: /^Note$/ }))
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Update activity$/ })) })
      const payload = JSON.parse(apiCallOrThrowMock.mock.calls[0][1].body) as Record<string, unknown>
      expect(payload.interactionType).toBe('note')
      expect(payload.durationMinutes).toBeNull()
    })

    it('keeps custom Task priority and applicable duration', async () => {
      renderCustomActivity('task', true)
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Update activity$/ })) })

      const payload = JSON.parse(apiCallOrThrowMock.mock.calls[0][1].body) as Record<string, unknown>
      expect(payload.interactionType).toBe('qa-custom-type')
      expect(payload.priority).toBe(90)
      expect(payload.durationMinutes).toBe(30)
    })

    it.each(['loading', 'error'] as const)('blocks button and keyboard saves while the catalog is %s', async (status) => {
      mockCatalogStatus = status
      renderCustomActivity('note')
      const submit = screen.getByRole('button', { name: /^Update activity$/ })
      expect(submit).toBeDisabled()
      await act(async () => {
        fireEvent.click(submit)
        fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter', ctrlKey: true })
      })
      expect(apiCallOrThrowMock).not.toHaveBeenCalled()
      if (status === 'error') {
        fireEvent.click(screen.getByRole('button', { name: /Retry/i }))
        expect(mockRetryCatalog).toHaveBeenCalledTimes(1)
      }
    })

    it('opens Note fields after the asynchronous catalog resolves', async () => {
      mockCatalogStatus = 'loading'
      const view = renderCustomActivity('note')
      expect(screen.queryByDisplayValue('Note test')).not.toBeInTheDocument()
      mockCatalogStatus = 'ready'
      view.renderAgain()
      fireEvent.change(screen.getByDisplayValue('Note test'), { target: { value: 'Loaded note edited' } })
      await act(async () => { fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter', ctrlKey: true }) })
      const payload = JSON.parse(apiCallOrThrowMock.mock.calls[0][1].body) as Record<string, unknown>
      expect(payload.title).toBe('Loaded note edited')
      expect(payload.interactionType).toBe('qa-custom-type')
      expect(payload).not.toHaveProperty('durationMinutes')
    })

    it.each(['note', 'meeting'] as const)('does not treat custom %s catalog resolution as an unsaved edit', async (baseKind) => {
      mockCatalogStatus = 'loading'
      const view = renderCustomActivity(baseKind)
      mockCatalogStatus = 'ready'
      view.renderAgain()
      await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: /^Cancel$/ }).at(-1)!) })
      expect(mockConfirmDialog).not.toHaveBeenCalled()
    })

    it.each(['note', 'meeting'] as const)('confirms closing after the first custom %s title edit following catalog loading', async (baseKind) => {
      mockCatalogStatus = 'loading'
      const view = renderCustomActivity(baseKind)
      mockCatalogStatus = 'ready'
      view.renderAgain()
      fireEvent.change(screen.getByDisplayValue('Note test'), { target: { value: 'Unsaved title' } })
      await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: /^Cancel$/ }).at(-1)!) })
      expect(mockConfirmDialog).toHaveBeenCalledTimes(1)
    })
  })

  it.each([
    ['call', false, /^Log call$/],
    ['call', true, /^Update activity$/],
    ['task', false, /^Save task$/],
    ['task', true, /^Update activity$/],
  ] as const)('submits an applicable %s duration payload when editing=%s', async (activityType, editing, buttonName) => {
    mockScheduleState = createScheduleState({ activityType, title: 'Follow up' })
    apiCallOrThrowMock.mockResolvedValue({ ok: true })
    renderWithProviders(<ScheduleActivityDialog open onClose={() => undefined} entityId="person-1" entityType="person" editData={editing ? { id: '11111111-1111-4111-8111-111111111111', interactionType: activityType } : null} />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: buttonName })) })
    expect(apiCallOrThrowMock).toHaveBeenCalled()
    const init = apiCallOrThrowMock.mock.calls.at(-1)?.[1] as { method: string; body: string }
    const payload = JSON.parse(init.body) as Record<string, unknown>
    expect(init.method).toBe(editing ? 'PUT' : 'POST')
    expect(payload.durationMinutes).toBe(45)
    expect(findInapplicableCoreFields(calendarEventTypes.find((type) => type.key === activityType)!.behavior, payload)).toEqual([])
  })

  it.each([
    'event',      // built-in Event — outside this dialog's five legacy kinds
    'workshop',   // custom dictionary key an admin configured
    'legacy-sms', // historical key no longer offered by the type picker
  ])('opens and saves an unsupported "%s" interactionType without crashing (#7486)', async (interactionType) => {
    mockScheduleState = createScheduleState({ activityType: interactionType, title: 'Follow up' })
    apiCallOrThrowMock.mockResolvedValue({ ok: true })
    renderWithProviders(
      <ScheduleActivityDialog
        open
        onClose={() => undefined}
        entityId="person-1"
        entityType="person"
        editData={{ id: '11111111-1111-4111-8111-111111111111', interactionType }}
      />,
    )
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Update activity$/ })) })
    expect(apiCallOrThrowMock).toHaveBeenCalled()
    const init = apiCallOrThrowMock.mock.calls.at(-1)?.[1] as { method: string; body: string }
    const payload = JSON.parse(init.body) as Record<string, unknown>
    // The raw persisted type is preserved verbatim — never silently rewritten to 'meeting'.
    expect(payload.interactionType).toBe(interactionType)
    expect(payload.durationMinutes).toBe(45)
  })

  it('passes excludeId when checking conflicts for an edited activity', async () => {
    renderWithProviders(
      <ScheduleActivityDialog
        open
        onClose={() => undefined}
        entityId="person-1"
        entityType="person"
        editData={{ id: '11111111-1111-4111-8111-111111111111' }}
      />,
    )

    await flushConflictCheck()

    const requestUrl = new URL(String(readApiResultOrThrowMock.mock.calls.at(-1)?.[0] ?? ''), 'http://localhost')
    expect(requestUrl.searchParams.get('excludeId')).toBe('11111111-1111-4111-8111-111111111111')
  })

  describe('configured display zone (the zone the activity cards render in)', () => {
    function lastSavedPayload() {
      const requestInit = apiCallOrThrowMock.mock.calls.at(-1)?.[1] as { body?: string } | undefined
      return JSON.parse(String(requestInit?.body ?? '{}')) as Record<string, unknown>
    }

    beforeEach(() => {
      setClientDateLocaleSettings(resolveDateLocaleSettings({ tenant: { timeZone: 'Europe/Warsaw' }, env: {} }))
      mockScheduleState = createScheduleState({ date: '2026-06-12', startTime: '10:00' })
    })

    afterEach(() => setClientDateLocaleSettings(null))

    it('sends the configured zone offset with the conflict check, whatever the device zone', async () => {
      jest.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(300)
      renderWithProviders(<ScheduleActivityDialog open onClose={() => undefined} entityId="person-1" entityType="person" />)

      await flushConflictCheck()

      const requestUrl = new URL(String(readApiResultOrThrowMock.mock.calls.at(-1)?.[0] ?? ''), 'http://localhost')
      expect(requestUrl.searchParams.get('timezoneOffsetMinutes')).toBe('120')
    })

    it('names conflicts on the configured clock', async () => {
      readApiResultOrThrowMock.mockResolvedValue({
        ok: true,
        result: {
          hasConflicts: true,
          conflicts: [
            {
              id: 'c-1',
              title: 'Standup',
              startTime: '08:00',
              endTime: '08:30',
              startsAt: '2026-06-12T08:00:00.000Z',
              endsAt: '2026-06-12T08:30:00.000Z',
              type: 'meeting',
            },
          ],
        },
      })
      renderWithProviders(<ScheduleActivityDialog open onClose={() => undefined} entityId="person-1" entityType="person" />)

      await flushConflictCheck()
      await waitFor(() => expect(setConflictMock).toHaveBeenCalledWith(expect.stringMatching(/10:00.*10:30.*Standup/)))
    })

    it('saves the typed time as that wall clock in the configured zone', async () => {
      renderWithProviders(<ScheduleActivityDialog open onClose={() => undefined} entityId="person-1" entityType="person" />)

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Save activity$/ }))
      })

      expect(apiCallOrThrowMock).toHaveBeenCalled()
      expect(lastSavedPayload().scheduledAt).toBe('2026-06-12T08:00:00.000Z')
    })
  })

  describe('conflict warning envelope unwrap (#8047)', () => {
    it('shows no conflict when the API returns no conflicts in the standard envelope', async () => {
      readApiResultOrThrowMock.mockResolvedValue({ ok: true, result: { hasConflicts: false, conflicts: [] } })

      renderWithProviders(
        <ScheduleActivityDialog
          open
          onClose={() => undefined}
          entityId="person-1"
          entityType="person"
        />,
      )

      await flushConflictCheck()

      expect(setConflictMock).toHaveBeenLastCalledWith(null)
    })

    it('calls setConflict with the conflict description when the API returns conflicts in the standard {ok,result} envelope (#8047)', async () => {
      readApiResultOrThrowMock.mockResolvedValue({
        ok: true,
        result: {
          hasConflicts: true,
          conflicts: [
            { id: 'aaaa-1111', title: 'Meeting A', startTime: '10:00', endTime: '11:00', type: 'meeting' },
          ],
        },
      })

      renderWithProviders(
        <ScheduleActivityDialog
          open
          onClose={() => undefined}
          entityId="person-1"
          entityType="person"
        />,
      )

      await flushConflictCheck()

      expect(setConflictMock).toHaveBeenLastCalledWith(
        expect.stringContaining('Meeting A'),
      )
    })
  })

  it('shows an inline phone error without submitting an invalid call phone', async () => {
    mockScheduleState = createScheduleState({
      activityType: 'call',
      title: 'Follow-up call',
    })

    renderWithProviders(
      <ScheduleActivityDialog
        open
        onClose={() => undefined}
        entityId="person-1"
        entityType="person"
      />,
    )

    fireEvent.change(screen.getByLabelText('Phone number'), {
      target: { value: 'not-a-phone' },
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Log call$/ }))
    })

    const expectedMessage = 'Enter a valid phone number with country code (e.g. +1 212 555 1234)'
    expect(apiCallOrThrowMock).not.toHaveBeenCalled()
    expect(screen.getByText(expectedMessage)).toBeInTheDocument()
    expect(flashMock).toHaveBeenCalledWith(expectedMessage, 'error')
  })

  it('renders without crashing when editing a note activity (regression #2388)', () => {
    mockScheduleState = createScheduleState({
      activityType: 'note' as const,
      title: 'My note',
    })

    expect(() =>
      renderWithProviders(
        <ScheduleActivityDialog
          open
          onClose={() => undefined}
          entityId="deal-1"
          entityType="deal"
          editData={{
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            interactionType: 'note',
            title: 'My note',
          }}
        />,
      ),
    ).not.toThrow()

    expect(screen.getByText('Update activity')).toBeInTheDocument()
  })

  it('preserves a completed historical note schedule and visibility on a title-only edit', async () => {
    mockUseRealScheduleState = true
    renderWithProviders(
      <ScheduleActivityDialog
        open
        onClose={() => undefined}
        entityId="person-1"
        entityType="person"
        editData={{
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          interactionType: 'note',
          title: 'Historical note',
          status: 'done',
          scheduledAt: null,
          occurredAt: '2026-11-10T13:00:00.000Z',
          visibility: null,
          body: 'Keep this body',
        }}
      />,
    )
    fireEvent.change(screen.getByDisplayValue('Historical note'), { target: { value: 'Renamed historical note' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Update activity$/ })) })
    const payload = JSON.parse(apiCallOrThrowMock.mock.calls[0][1].body) as Record<string, unknown>
    expect(payload).toMatchObject({ title: 'Renamed historical note' })
    for (const field of ['body', 'bodyFormat', 'scheduledAt', 'date', 'time', 'visibility', 'occurredAt', 'status']) {
      expect(payload).not.toHaveProperty(field)
    }
  })

  it('keeps visibility read-only when editing an existing public note', async () => {
    mockUseRealScheduleState = true
    renderWithProviders(
      <ScheduleActivityDialog
        open
        onClose={() => undefined}
        entityId="person-1"
        entityType="person"
        editData={{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', interactionType: 'note', title: 'Historical note', visibility: 'public' }}
      />,
    )
    expect(screen.queryByText('Visibility')).not.toBeInTheDocument()
    expect(screen.queryByDisplayValue('Public')).not.toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Update activity$/ })) })
    const payload = JSON.parse(apiCallOrThrowMock.mock.calls[0][1].body) as Record<string, unknown>
    expect(payload).not.toHaveProperty('visibility')
  })

  describe('undated backlog task (regression #5941)', () => {
    function lastSavedPayload() {
      const requestInit = apiCallOrThrowMock.mock.calls.at(-1)?.[1] as { body?: string } | undefined
      return JSON.parse(String(requestInit?.body ?? '{}')) as Record<string, unknown>
    }

    function renderDialog() {
      renderWithProviders(
        <ScheduleActivityDialog
          open
          onClose={() => undefined}
          entityId="person-1"
          entityType="person"
        />,
      )
    }

    it('saves a task with no due date and posts an explicit null instead of an invalid timestamp', async () => {
      mockScheduleState = createScheduleState({
        activityType: 'task' as const,
        title: 'Call back after their vacation',
        date: '',
        startTime: '',
      })

      renderDialog()

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Save task$/ }))
      })

      expect(apiCallOrThrowMock).toHaveBeenCalled()
      const payload = lastSavedPayload()
      expect(payload.scheduledAt).toBeNull()
      expect(payload.date).toBeNull()
      expect(payload.time).toBeNull()
      expect(flashMock).not.toHaveBeenCalledWith('Date is required', 'error')
    })

    it('leaves the save button enabled for a dateless task', () => {
      mockScheduleState = createScheduleState({
        activityType: 'task' as const,
        title: 'Call back after their vacation',
        date: '',
        startTime: '',
      })

      renderDialog()

      expect(screen.getByRole('button', { name: /^Save task$/ })).not.toBeDisabled()
    })

    it('still blocks a calendar-bound meeting that has no date', async () => {
      mockScheduleState = createScheduleState({
        activityType: 'meeting' as const,
        title: 'Quarterly review',
        date: '',
        startTime: '',
      })

      renderDialog()

      const saveButton = screen.getByRole('button', { name: /^Save activity$/ })
      expect(saveButton).toBeDisabled()

      await act(async () => {
        fireEvent.click(saveButton)
      })

      expect(apiCallOrThrowMock).not.toHaveBeenCalled()
    })
  })

  describe('recurrence ending after a number of occurrences', () => {
    function lastSavedPayload() {
      const requestInit = apiCallOrThrowMock.mock.calls.at(-1)?.[1] as { body?: string } | undefined
      return JSON.parse(String(requestInit?.body ?? '{}')) as Record<string, unknown>
    }

    function renderMeeting(overrides: Record<string, unknown>) {
      mockScheduleState = createScheduleState({
        activityType: 'meeting' as const,
        title: 'Weekly sync',
        recurrenceEnabled: true,
        recurrenceDays: [true, false, true, false, false, false, false],
        recurrenceEndType: 'count' as const,
        ...overrides,
      })
      renderWithProviders(
        <ScheduleActivityDialog
          open
          onClose={() => undefined}
          entityId="person-1"
          entityType="person"
        />,
      )
      return screen.getByRole('button', { name: /^Save activity$/ })
    }

    it('saves the typed number of occurrences', async () => {
      const saveButton = renderMeeting({ recurrenceCount: '5' })
      expect(saveButton).not.toBeDisabled()

      await act(async () => {
        fireEvent.click(saveButton)
      })

      expect(lastSavedPayload().recurrenceRule).toBe('FREQ=WEEKLY;BYDAY=MO,WE;COUNT=5')
    })

    it.each([
      ['an empty field', ''],
      ['zero', '0'],
      ['a fraction', '2.5'],
    ])('does not save a series with %s as its number of occurrences', async (_label, draft) => {
      const saveButton = renderMeeting({ recurrenceCount: draft })
      expect(saveButton).toBeDisabled()

      await act(async () => {
        fireEvent.click(saveButton)
      })

      expect(apiCallOrThrowMock).not.toHaveBeenCalled()
    })

    it('does not save a series that ends before its first date', async () => {
      const saveButton = renderMeeting({
        date: '2026-11-13',
        recurrenceEndType: 'date' as const,
        recurrenceEndDate: '2026-10-30',
      })
      expect(saveButton).toBeDisabled()

      await act(async () => {
        fireEvent.click(saveButton)
      })

      expect(apiCallOrThrowMock).not.toHaveBeenCalled()
    })

    it('saves a series that ends on or after its first date', async () => {
      const saveButton = renderMeeting({
        date: '2026-11-13',
        recurrenceEndType: 'date' as const,
        recurrenceEndDate: '2026-11-13',
      })
      expect(saveButton).not.toBeDisabled()

      await act(async () => {
        fireEvent.click(saveButton)
      })

      expect(lastSavedPayload().recurrenceRule).toBe('FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20261113T235959Z')
    })

    it('ignores the occurrences draft when the series does not end by count', async () => {
      const saveButton = renderMeeting({ recurrenceCount: '', recurrenceEndType: 'never' as const })
      expect(saveButton).not.toBeDisabled()

      await act(async () => {
        fireEvent.click(saveButton)
      })

      expect(lastSavedPayload().recurrenceRule).toBe('FREQ=WEEKLY;BYDAY=MO,WE')
    })

    it.each([
      ['call', 'an empty occurrences count', { recurrenceCount: '' }],
      ['task', 'an empty occurrences count', { recurrenceCount: '' }],
      ['call', 'an end date before the first date', { date: '2026-11-13', recurrenceEndType: 'date' as const, recurrenceEndDate: '2026-10-30' }],
      ['task', 'an end date before the first date', { date: '2026-11-13', recurrenceEndType: 'date' as const, recurrenceEndDate: '2026-10-30' }],
    ])('saves a %s without recurrence when the hidden series draft has %s', async (activityType, _label, draft) => {
      mockScheduleState = createScheduleState({
        activityType,
        title: 'Follow up',
        recurrenceEnabled: true,
        recurrenceDays: [true, false, true, false, false, false, false],
        recurrenceEndType: 'count' as const,
        ...draft,
      })
      renderWithProviders(
        <ScheduleActivityDialog
          open
          onClose={() => undefined}
          entityId="person-1"
          entityType="person"
        />,
      )
      const saveButton = screen.getByRole('button', { name: /^(Log call|Save task)$/ })
      expect(saveButton).not.toBeDisabled()

      await act(async () => {
        fireEvent.click(saveButton)
      })

      expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1)
      expect(lastSavedPayload().recurrenceRule).toBeNull()
      expect(lastSavedPayload().recurrenceEnd).toBeNull()
      expect(flashMock).not.toHaveBeenCalledWith(expect.anything(), 'error')
    })
  })

  describe('activity status on save (regression #6481)', () => {
    function lastSavedRequest() {
      const requestInit = apiCallOrThrowMock.mock.calls.at(-1)?.[1] as { method?: string; body?: string } | undefined
      return {
        method: requestInit?.method,
        payload: JSON.parse(String(requestInit?.body ?? '{}')) as Record<string, unknown>,
      }
    }

    it('omits status when editing a completed meeting so it is not re-opened as planned', async () => {
      mockScheduleState = createScheduleState({ activityType: 'meeting' as const, title: 'Renamed review' })

      renderWithProviders(
        <ScheduleActivityDialog
          open
          onClose={() => undefined}
          entityId="person-1"
          entityType="person"
          editData={{
            id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
            interactionType: 'meeting',
            title: 'Quarterly review',
            status: 'done',
            occurredAt: '2026-09-22T10:00:00.000Z',
          } as ScheduleActivityEditData}
        />,
      )

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Update activity$/ }))
      })

      const { method, payload } = lastSavedRequest()
      expect(method).toBe('PUT')
      expect(payload.title).toBe('Renamed review')
      expect(payload).not.toHaveProperty('status')
      expect(payload).not.toHaveProperty('occurredAt')
    })

    it.each([
      ['meeting', 'Save activity'],
      ['call', 'Log call'],
      ['task', 'Save task'],
      ['email', 'Send email'],
      ['note', 'Save note'],
    ] as const)('creates a planned %s without a visibility control or payload field', async (interactionType, saveLabel) => {
      mockUseRealScheduleState = true

      renderWithProviders(
        <ScheduleActivityDialog
          open
          onClose={() => undefined}
          entityId="person-1"
          entityType="person"
          editData={{ title: 'Follow up', interactionType }}
        />,
      )

      expect(screen.queryByText('Visibility')).not.toBeInTheDocument()
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: saveLabel }))
      })

      const { method, payload } = lastSavedRequest()
      expect(method).toBe('POST')
      expect(payload).toMatchObject({ status: 'planned', interactionType })
      expect(payload).not.toHaveProperty('visibility')
    })
  })

  it('renders an ingested email body as plain text instead of Markdown (#5903)', () => {
    // Plain-text email bodies routinely contain `<address>` and `<url>` tokens,
    // which are invalid MDX, so the Markdown editor must not be used for them.
    const emailBody = 'Sender <sender@example.com>\n<https://example.com/>'
    mockScheduleState = createScheduleState({
      activityType: 'email' as const,
      title: 'Email subject',
      description: emailBody,
    })

    renderWithProviders(
      <ScheduleActivityDialog
        open
        onClose={() => undefined}
        entityId="person-1"
        entityType="person"
        editData={{
          id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          interactionType: 'email',
          title: 'Email subject',
          body: emailBody,
        }}
      />,
    )

    const description = screen.getByLabelText('Description') as HTMLTextAreaElement
    expect(description.dataset.disableMarkdown).toBe('true')
    expect(description.value).toBe(emailBody)
  })

  it('keeps the Markdown editor for note descriptions', () => {
    mockScheduleState = createScheduleState({
      activityType: 'note' as const,
      title: 'My note',
      description: '**bold**',
    })

    renderWithProviders(
      <ScheduleActivityDialog
        open
        onClose={() => undefined}
        entityId="deal-1"
        entityType="deal"
      />,
    )

    const description = screen.getByLabelText('Description') as HTMLTextAreaElement
    expect(description.dataset.disableMarkdown).toBe('false')
  })

  describe('task priority (regression #5943)', () => {
    const TASK_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

    function renderTaskDialog(editData?: ScheduleActivityEditData) {
      mockScheduleState = createScheduleState({ activityType: 'task' as const, title: 'Follow up' })
      renderWithProviders(
        <ScheduleActivityDialog
          open
          onClose={() => undefined}
          entityId="person-1"
          entityType="person"
          editData={editData ?? null}
        />,
      )
    }

    function lastSavedPayload() {
      const requestInit = apiCallOrThrowMock.mock.calls.at(-1)?.[1] as { body?: string } | undefined
      return JSON.parse(String(requestInit?.body ?? '{}')) as Record<string, unknown>
    }

    async function save(buttonName: RegExp) {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: buttonName }))
      })
    }

    it('seeds the control from the interaction priority column instead of always showing Medium', () => {
      renderTaskDialog({ id: TASK_ID, interactionType: 'task', priority: 90 })

      expect(screen.getByRole('button', { name: 'High' })).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByRole('button', { name: 'Medium' })).toHaveAttribute('aria-pressed', 'false')
    })

    it('ignores the legacy customValues.taskPriority so a cleared priority cannot be resurrected', () => {
      renderTaskDialog({
        id: TASK_ID,
        interactionType: 'task',
        priority: null,
        customValues: { taskPriority: 'urgent' },
      } as ScheduleActivityEditData)

      expect(screen.getByRole('button', { name: 'None' })).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByRole('button', { name: 'High' })).toHaveAttribute('aria-pressed', 'false')
    })

    it('keeps the stored number when the selected level still matches its bucket', async () => {
      renderTaskDialog({ id: TASK_ID, interactionType: 'task', priority: 100 })

      await save(/^Update activity$/)

      expect(lastSavedPayload().priority).toBe(100)
    })

    it('snaps to the canonical number when the level actually changes', async () => {
      renderTaskDialog({ id: TASK_ID, interactionType: 'task', priority: 100 })

      fireEvent.click(screen.getByRole('button', { name: 'Low' }))
      await save(/^Update activity$/)

      expect(lastSavedPayload().priority).toBe(10)
    })

    it('shows None when the priority column is unset', () => {
      renderTaskDialog({ id: TASK_ID, interactionType: 'task', priority: null })

      expect(screen.getByRole('button', { name: 'None' })).toHaveAttribute('aria-pressed', 'true')
    })

    it('writes the selected level to the priority column and no longer to customValues', async () => {
      renderTaskDialog()

      fireEvent.click(screen.getByRole('button', { name: 'High' }))
      await save(/^Save task$/)

      const payload = lastSavedPayload()
      expect(payload.priority).toBe(90)
      expect(payload).not.toHaveProperty('customValues')
    })

    it('clears the priority column when None is selected', async () => {
      renderTaskDialog({ id: TASK_ID, interactionType: 'task', priority: 90 })

      fireEvent.click(screen.getByRole('button', { name: 'None' }))
      await save(/^Update activity$/)

      expect(lastSavedPayload().priority).toBeNull()
    })

    it('omits priority for non-task activities so a type switch never clears the column', async () => {
      mockScheduleState = createScheduleState({ activityType: 'meeting' as const, title: 'Quarterly review' })
      renderWithProviders(
        <ScheduleActivityDialog
          open
          onClose={() => undefined}
          entityId="person-1"
          entityType="person"
        />,
      )

      await save(/^Save activity$/)

      expect(lastSavedPayload()).not.toHaveProperty('priority')
    })
  })

  describe('entityId on edit (regression #6050)', () => {
    const ACTIVITY_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

    function lastSavedPayload() {
      const requestInit = apiCallOrThrowMock.mock.calls.at(-1)?.[1] as { body?: string } | undefined
      return JSON.parse(String(requestInit?.body ?? '{}')) as Record<string, unknown>
    }

    it('pins the payload to editData.entityId instead of the currently-selected entity prop', async () => {
      renderWithProviders(
        <ScheduleActivityDialog
          open
          onClose={() => undefined}
          entityId="company-2"
          entityType="company"
          editData={{ id: ACTIVITY_ID, interactionType: 'meeting', title: 'Quarterly review', entityId: 'person-1' }}
        />,
      )

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Update activity$/ }))
      })

      expect(lastSavedPayload().entityId).toBe('person-1')
    })

    it('falls back to the entityId prop on edit when editData has no entityId', async () => {
      renderWithProviders(
        <ScheduleActivityDialog
          open
          onClose={() => undefined}
          entityId="person-1"
          entityType="person"
          editData={{ id: ACTIVITY_ID, interactionType: 'meeting', title: 'Quarterly review' }}
        />,
      )

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Update activity$/ }))
      })

      expect(lastSavedPayload().entityId).toBe('person-1')
    })

    it('uses the entityId prop when creating a new activity', async () => {
      renderWithProviders(
        <ScheduleActivityDialog
          open
          onClose={() => undefined}
          entityId="person-1"
          entityType="person"
        />,
      )

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Save activity$/ }))
      })

      expect(lastSavedPayload().entityId).toBe('person-1')
    })
  })

  describe('call fields and required title', () => {
    const CALL_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

    function lastSavedPayload() {
      const requestInit = apiCallOrThrowMock.mock.calls.at(-1)?.[1] as { body?: string } | undefined
      return JSON.parse(String(requestInit?.body ?? '{}')) as Record<string, unknown>
    }

    function renderCallDialog(editData?: ScheduleActivityEditData) {
      mockScheduleState = createScheduleState({ activityType: 'call' as const, title: 'Follow-up call' })
      return renderWithProviders(
        <ScheduleActivityDialog
          open
          onClose={() => undefined}
          entityId="person-1"
          entityType="person"
          editData={editData}
        />,
      )
    }

    it('no longer offers the write-only call outcome chips', () => {
      renderCallDialog()

      expect(screen.queryByText('Outcome')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Connected' })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Outbound' })).toBeInTheDocument()
    })

    it('leaves a stored call outcome out of the edit payload so it is not overwritten', async () => {
      renderCallDialog({
        id: CALL_ID,
        interactionType: 'call',
        title: 'Follow-up call',
        customValues: { callDirection: 'inbound', callOutcome: 'voicemail' },
      })

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Update activity$/ }))
      })

      const customValues = lastSavedPayload().customValues as Record<string, unknown>
      expect(customValues).toEqual({ callDirection: 'inbound' })
    })

    it('marks the title as required', () => {
      renderCallDialog()

      const titleInput = screen.getByPlaceholderText('Activity title...')
      expect(titleInput).toHaveAttribute('aria-required', 'true')
      expect(titleInput.closest('div')?.querySelector('label span[aria-hidden="true"]')).toHaveTextContent('*')
    })
  })

  it('shows Save note button when creating a new note activity', () => {
    mockScheduleState = createScheduleState({
      activityType: 'note' as const,
      title: '',
    })

    renderWithProviders(
      <ScheduleActivityDialog
        open
        onClose={() => undefined}
        entityId="deal-1"
        entityType="deal"
      />,
    )

    expect(screen.getByText('Save note')).toBeInTheDocument()
  })

  it('includes organizationId in the POST payload when scheduling on a child-organization record (#11959)', async () => {
    const childOrgId = '22222222-2222-4222-8222-222222222222'
    mockScheduleState = createScheduleState({
      activityType: 'task' as const,
      title: 'Child org follow-up',
    })

    renderWithProviders(
      <ScheduleActivityDialog
        open
        onClose={() => undefined}
        entityId="11111111-1111-4111-8111-111111111111"
        dealId="33333333-3333-4333-8333-333333333333"
        organizationId={childOrgId}
        entityType="person"
      />,
    )

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Save task$/ }))
    })

    const postCall = apiCallOrThrowMock.mock.calls.find(
      ([url, init]) => url === '/api/customers/interactions' && (init as RequestInit | undefined)?.method === 'POST',
    )
    expect(postCall).toBeDefined()
    const body = JSON.parse(String((postCall![1] as RequestInit).body)) as Record<string, unknown>
    expect(body.organizationId).toBe(childOrgId)
    expect(body.dealId).toBe('33333333-3333-4333-8333-333333333333')
  })
})
