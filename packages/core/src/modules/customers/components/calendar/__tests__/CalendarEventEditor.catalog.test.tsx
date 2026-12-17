/** @jest-environment jsdom */

import * as React from 'react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { calendarEventTypes, type CalendarEventTypePanelProps } from '../../../calendar-event-types'
import { findConflicts } from '../../../lib/calendar/conflicts'
import type { ScopedCalendarEventType } from '../../../lib/calendar/eventTypeResolver'
import { mapInteractionToCalendarItem } from '../../../lib/calendar/mapItem'
import { buildCalendarItem } from './fixtures'
import * as timezoneHelpers from '@open-mercato/core/helpers/calendar/timezone'

const crudPropsMock = jest.fn()
const apiCallOrThrowMock = jest.fn()
const confirmMock = jest.fn()
const groupSetValueMock = jest.fn()
const fetchCalendarCandidatesMock = jest.fn()
let renderGroups = false

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: (...args: unknown[]) => apiCallOrThrowMock(...args),
}))

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  useInjectionWidgets: () => ({ widgets: [], loading: false, error: null }),
}))

jest.mock('@open-mercato/ui/backend/utils/customFieldForms', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/customFieldForms'),
  fetchCustomFieldFormStructure: async () => ({ definitions: [
    { key: 'visit_notes', kind: 'text', label: 'Visit notes', fieldset: 'visit_details' },
    { key: 'meeting_notes', kind: 'text', label: 'Meeting notes', fieldset: 'meeting_details' },
    { key: 'internal_notes', kind: 'text', label: 'Internal notes', fieldset: 'internal' },
  ] }),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: confirmMock, ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: Record<string, unknown>) => {
    crudPropsMock(props)
    const [values, setValues] = React.useState(props.initialValues as Record<string, unknown>)
    const setValue = React.useCallback((key: string, value: unknown) => {
      groupSetValueMock(key, value)
      setValues((previous) => ({ ...previous, [key]: value }))
    }, [])
    const groups = props.groups as Array<{ id: string; component?: (ctx: { values: Record<string, unknown>; errors: Record<string, string>; setValue: (key: string, value: unknown) => void }) => React.ReactNode }>
    return <form id={props.formId as string}>{renderGroups ? groups.map((group) => <React.Fragment key={group.id}>{group.component?.({ values, errors: {}, setValue })}</React.Fragment>) : null}</form>
  },
}))

jest.mock('../editor/EventTypePanel', () => ({
  EventTypePanel: ({ definition, capabilities, setValue }: CalendarEventTypePanelProps) => (
    <div data-testid="type-panel">
      {capabilities.resourcesEnabled && definition.behavior.fields.resources ? (
        <button type="button" onClick={() => setValue('resources', [])}>Remove resource</button>
      ) : null}
    </div>
  ),
}))
jest.mock('../useCalendarItems', () => ({
  fetchCalendarCandidates: (...args: unknown[]) => fetchCalendarCandidatesMock(...args),
}))

const visitType: ScopedCalendarEventType = {
  ...calendarEventTypes[0]!,
  key: 'visit',
  label: 'Visit',
  behavior: { ...calendarEventTypes[0]!.behavior, customFieldsetIds: ['visit_details'] },
  selectable: true,
  source: 'example',
  provenance: {},
  historical: false,
  adminConfigurable: true,
  isInherited: false,
  isLocalOverride: false,
  updatedAt: null,
  missingCustomFieldsetIds: [],
}
const meetingType: ScopedCalendarEventType = {
  ...visitType,
  key: 'meeting',
  label: 'Meeting',
  behavior: { ...visitType.behavior, customFieldsetIds: ['meeting_details'] },
}
let catalogState: { status: 'loading' | 'ready' | 'error'; items: readonly ScopedCalendarEventType[] } = {
  status: 'ready', items: [visitType],
}

jest.mock('../editor/useEventTypeCatalog', () => ({
  ...jest.requireActual('../editor/useEventTypeCatalog'),
  useEventTypeCatalog: () => ({ ...catalogState, retry: jest.fn() }),
}))

import { CalendarEventEditor } from '../CalendarEventEditor'

describe('CalendarEventEditor catalog host', () => {
  beforeEach(() => {
    renderGroups = false
    crudPropsMock.mockClear()
    apiCallOrThrowMock.mockReset()
    confirmMock.mockReset()
    groupSetValueMock.mockReset()
    fetchCalendarCandidatesMock.mockReset().mockResolvedValue({ payloads: [] })
    catalogState = { status: 'ready', items: [visitType] }
  })

  it.each([
    { reason: 'the event type hides the picker', resourcesEnabled: true, typeAllowsResources: false, switchType: false },
    { reason: 'the resources module is unavailable', resourcesEnabled: false, typeAllowsResources: true, switchType: false },
    { reason: 'a type switch hides the picker after an unsaved removal', resourcesEnabled: true, typeAllowsResources: true, switchType: true },
  ])('matches the grid for retained resources when $reason', async ({ resourcesEnabled, typeAllowsResources, switchType }) => {
    renderGroups = true
    const editableType = {
      ...meetingType,
      behavior: { ...meetingType.behavior, fields: { ...meetingType.behavior.fields, resources: typeAllowsResources } },
    }
    const note = calendarEventTypes.find((type) => type.key === 'note')!
    const hiddenType = { ...meetingType, ...note, behavior: { ...note.behavior, fields: { ...note.behavior.fields, resources: false } } }
    catalogState = { status: 'ready', items: [editableType, hiddenType] }
    const interaction = {
      id: 'retained-booking',
      interactionType: 'meeting',
      title: 'Retained booking',
      status: 'planned',
      scheduledAt: '2026-08-10T12:00:00.000Z',
      timezone: 'UTC',
      linkedEntities: [{ id: 'room-1', type: 'resource', label: 'Boardroom' }],
    }
    const overlapping = { ...interaction, id: 'other-booking', title: 'Overlapping booking', scheduledAt: '2026-08-10T12:15:00.000Z' }
    const item = mapInteractionToCalendarItem(interaction, {})!
    const other = mapInteractionToCalendarItem(overlapping, {})!
    fetchCalendarCandidatesMock.mockResolvedValue({ payloads: [interaction, overlapping] })

    expect(findConflicts([item, other]).get(item.id)).toEqual([other.id])
    renderWithProviders(
      <CalendarEventEditor open mode="edit" item={item} resourcesEnabled={resourcesEnabled} onOpenChange={() => {}} onSaved={() => {}} />,
    )

    const warning = /Overlapping booking \(Boardroom\)/
    if (switchType) {
      await screen.findByText(warning)
      fireEvent.click(screen.getByRole('button', { name: 'Remove resource' }))
      await waitFor(() => expect(screen.queryByText(warning)).not.toBeInTheDocument())
      fireEvent.click(screen.getByRole('button', { name: 'Note', exact: true }))
    }

    expect(await screen.findByText(warning)).toBeInTheDocument()
  })

  it('builds selected-type fields in the module and keeps the shared CrudForm generic', async () => {
    const item = buildCalendarItem({
      interactionType: 'visit',
      updatedAt: '2026-09-29T12:00:00.000Z',
      raw: { id: 'item-1', interactionType: 'visit', status: 'planned' },
    })
    renderWithProviders(
      <CalendarEventEditor
        open
        mode="edit"
        item={item}
        typeLabels={{}}
        onOpenChange={() => {}}
        onSaved={() => {}}
      />,
    )

    await waitFor(() => {
      const props = crudPropsMock.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined
      expect(props?.calendarEventTypeKey).toBeUndefined()
      expect(props?.customFieldsetAllowlist).toBeUndefined()
      expect(props?.entityIds).toBeUndefined()
      expect(props?.fields).toEqual([expect.objectContaining({ id: 'cf_visit_notes' })])
      expect(props?.injectionSpotId).toBe('crud-form:customers.customer_interaction')
      expect(props?.initialValues).toMatchObject({ updatedAt: '2026-09-29T12:00:00.000Z' })
    })
  })

  it('submits a meeting with no related record', async () => {
    catalogState = { status: 'ready', items: [meetingType] }
    apiCallOrThrowMock.mockResolvedValueOnce({ result: { id: 'interaction-standup' } })
    renderWithProviders(<CalendarEventEditor open mode="create" onOpenChange={() => {}} onSaved={() => {}} />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save event' })).not.toBeDisabled())
    const props = crudPropsMock.mock.calls.at(-1)?.[0] as Record<string, unknown>
    const submit = props.onSubmit as (values: Record<string, unknown>) => Promise<void>
    await act(async () => {
      await submit({ ...(props.initialValues as Record<string, unknown>), title: 'Internal standup' })
    })
    expect(apiCallOrThrowMock).toHaveBeenCalledWith('/api/customers/interactions', expect.objectContaining({ method: 'POST' }))
    expect(JSON.parse(apiCallOrThrowMock.mock.calls[0]?.[1].body)).toMatchObject({
      title: 'Internal standup',
      entityId: null,
      dealId: null,
    })
  })

  it('still requires a related record for email', async () => {
    const email = calendarEventTypes.find((type) => type.key === 'email')!
    catalogState = { status: 'ready', items: [{ ...meetingType, ...email }] }
    renderWithProviders(<CalendarEventEditor open mode="create" onOpenChange={() => {}} onSaved={() => {}} />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save event' })).not.toBeDisabled())
    const props = crudPropsMock.mock.calls.at(-1)?.[0] as Record<string, unknown>
    const submit = props.onSubmit as (values: Record<string, unknown>) => Promise<void>
    await expect(submit({ ...(props.initialValues as Record<string, unknown>), title: 'Customer email' })).rejects.toMatchObject({
      fieldErrors: { relatedTo: 'Select a person or company to link this event' },
    })
    expect(apiCallOrThrowMock).not.toHaveBeenCalled()
  })

  it('clears a deal from a meeting without a primary CRM record', async () => {
    renderGroups = true
    catalogState = { status: 'ready', items: [meetingType] }
    const item = buildCalendarItem({ dealId: 'deal-1' })
    renderWithProviders(<CalendarEventEditor open mode="edit" item={item} onOpenChange={() => {}} onSaved={() => {}} />)
    const clear = await screen.findByRole('button', { name: 'Clear related record' })
    fireEvent.click(clear)
    expect(groupSetValueMock).toHaveBeenCalledWith('dealId', null)
    expect(clear).not.toBeInTheDocument()
  })

  it('uses configured behavior for a mixed-case stored key and preserves that key on save', async () => {
    const note = calendarEventTypes.find((type) => type.key === 'note')!
    catalogState = { status: 'ready', items: [{ ...visitType, key: 'site visit', behavior: { ...note.behavior, customFieldsetIds: ['visit_details'] } }] }
    renderWithProviders(<CalendarEventEditor open mode="edit" item={buildCalendarItem({ interactionType: 'Site Visit', category: 'Site Visit' })} typeLabels={{}} onOpenChange={() => {}} onSaved={() => {}} />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save event' })).not.toBeDisabled())
    const props = crudPropsMock.mock.calls.at(-1)?.[0] as Record<string, unknown>
    expect(props.fields).toEqual([expect.objectContaining({ id: 'cf_visit_notes' })])
    await act(async () => {
      await (props.onSubmit as (values: Record<string, unknown>) => Promise<void>)({ ...(props.initialValues as Record<string, unknown>), relatedTo: { id: 'person-1', kind: 'person', label: 'Person' } })
    })
    const payload = JSON.parse(apiCallOrThrowMock.mock.calls[0]?.[1].body) as Record<string, unknown>
    expect(payload.interactionType).toBe('Site Visit')
    expect(payload.enforceSelectableType).toBe(true)
    expect(payload.durationMinutes).toBeNull()
    expect(payload.location).toBeNull()
  })

  it.each([...calendarEventTypes.map((type) => type.key), 'visit'])('renders the host timezone selector for %s including custom panels', async (key) => {
    renderGroups = true
    const baseline = calendarEventTypes.find((type) => type.key === key)
    catalogState = { status: 'ready', items: [{ ...visitType, ...(baseline ?? {}), key }] }
    renderWithProviders(<CalendarEventEditor open mode="edit" item={buildCalendarItem({ interactionType: key, raw: { id: 'item-1', interactionType: key, status: 'planned', timezone: 'Europe/Warsaw' } })} typeLabels={{}} onOpenChange={() => {}} onSaved={() => {}} />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save event' })).not.toBeDisabled())
    expect(screen.getByRole('combobox', { name: 'Time zone' })).toHaveTextContent('Europe/Warsaw')
    expect(screen.getByTestId('type-panel')).toBeInTheDocument()
  })

  it('renders a stored valid timezone alias that is absent from the canonical option list', async () => {
    renderGroups = true
    catalogState = { status: 'ready', items: [meetingType] }
    renderWithProviders(<CalendarEventEditor open mode="edit" item={buildCalendarItem({ raw: { id: 'item-1', interactionType: 'meeting', status: 'planned', timezone: 'US/Eastern' } })} typeLabels={{}} onOpenChange={() => {}} onSaved={() => {}} />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Time zone' })).toHaveTextContent('US/Eastern'))
  })

  it('keeps the full timezone list unmounted while typing and hovering over event types', async () => {
    renderGroups = true
    catalogState = { status: 'ready', items: [meetingType, visitType] }
    const optionsSpy = jest.spyOn(timezoneHelpers, 'calendarTimezoneOptions')
    const scrollDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: jest.fn() })
    try {
      renderWithProviders(<CalendarEventEditor open mode="create" onOpenChange={() => {}} onSaved={() => {}} />)
      await waitFor(() => expect(screen.getByRole('button', { name: 'Save event' })).not.toBeDisabled())
      expect(optionsSpy).not.toHaveBeenCalled()
      fireEvent.change(screen.getByRole('textbox', { name: 'Title' }), { target: { value: 'Planning' } })
      fireEvent.pointerMove(screen.getByRole('button', { name: 'Visit', exact: true }))
      expect(screen.getByRole('textbox', { name: 'Title' })).toHaveValue('Planning')
      expect(optionsSpy).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'Visit', exact: true }))
      expect(screen.getByRole('textbox', { name: 'Title' })).toHaveValue('Planning')
      expect(optionsSpy).not.toHaveBeenCalled()
      fireEvent.keyDown(screen.getByRole('combobox', { name: 'Time zone' }), { key: 'ArrowDown' })
      await waitFor(() => expect(screen.getByRole('option', { name: 'UTC', exact: true })).toBeInTheDocument())
      expect(optionsSpy).toHaveBeenCalledTimes(1)
      fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' })
      await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument())
      expect(screen.getByRole('textbox', { name: 'Title' })).toHaveValue('Planning')
    } finally {
      optionsSpy.mockRestore()
      if (scrollDescriptor) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollDescriptor)
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    }
  })

  it('seeds the first selectable type without mutating an untouched new form', async () => {
    renderGroups = true
    catalogState = { status: 'ready', items: [visitType] }
    renderWithProviders(<CalendarEventEditor open mode="create" typeLabels={{}} onOpenChange={() => {}} onSaved={() => {}} />)
    await waitFor(() => {
      const props = crudPropsMock.mock.calls.at(-1)?.[0] as Record<string, unknown>
      expect(props.initialValues).toMatchObject({ category: 'visit', kind: visitType.behavior.baseKind })
    })
    expect(groupSetValueMock).not.toHaveBeenCalled()
  })

  it('waits for the create catalog before exposing a form when meeting is disabled', async () => {
    catalogState = { status: 'loading', items: [] }
    const view = renderWithProviders(
      <CalendarEventEditor
        open
        mode="create"
        typeLabels={{}}
        onOpenChange={() => {}}
        onSaved={() => {}}
      />,
    )
    await act(async () => {})

    expect(crudPropsMock).not.toHaveBeenCalled()
    expect(document.getElementById('customers-calendar-event-editor')).not.toBeInTheDocument()

    catalogState = { status: 'ready', items: [visitType] }
    view.rerender(
      <CalendarEventEditor
        open
        mode="create"
        typeLabels={{}}
        onOpenChange={() => {}}
        onSaved={() => {}}
      />,
    )

    await waitFor(() => {
      const props = crudPropsMock.mock.calls.at(-1)?.[0] as Record<string, unknown>
      expect(props.initialValues).toMatchObject({ category: 'visit', kind: visitType.behavior.baseKind })
    })
  })

  it('keeps the edit form hidden until the catalog and custom fields are ready', async () => {
    catalogState = { status: 'loading', items: [] }
    const item = buildCalendarItem({
      interactionType: 'visit',
      raw: { id: 'item-1', interactionType: 'visit', status: 'planned' },
    })
    const view = renderWithProviders(
      <CalendarEventEditor open mode="edit" item={item} typeLabels={{}} onOpenChange={() => {}} onSaved={() => {}} />,
    )
    await act(async () => {})

    expect(crudPropsMock).not.toHaveBeenCalled()
    expect(document.getElementById('customers-calendar-event-editor')).not.toBeInTheDocument()
    expect(screen.getByText('customers.calendar.editor.catalogLoading')).toBeInTheDocument()

    catalogState = { status: 'ready', items: [visitType] }
    view.rerender(
      <CalendarEventEditor open mode="edit" item={item} typeLabels={{}} onOpenChange={() => {}} onSaved={() => {}} />,
    )

    await waitFor(() => {
      const props = crudPropsMock.mock.calls.at(-1)?.[0] as Record<string, unknown>
      expect(props.fields).toEqual([expect.objectContaining({ id: 'cf_visit_notes' })])
    })
    expect(screen.queryByText('customers.calendar.editor.catalogLoading')).not.toBeInTheDocument()
  })

  it.each([
    { scenario: 'preserves untouched legacy scheduling fields on a location-only edit', editSchedule: false },
    { scenario: 'saves explicitly edited scheduling fields on a legacy event', editSchedule: true },
  ])('$scenario', async ({ editSchedule }) => {
    catalogState = { status: 'ready', items: [meetingType] }
    const item = buildCalendarItem({
      raw: { id: 'item-1', interactionType: 'meeting', status: 'planned', timezone: null, allDay: null },
    })
    renderWithProviders(<CalendarEventEditor open mode="edit" item={item} onOpenChange={() => {}} onSaved={() => {}} />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save event' })).not.toBeDisabled())
    const props = crudPropsMock.mock.calls.at(-1)?.[0] as Record<string, unknown>
    const initialValues = props.initialValues as Record<string, unknown>
    const timezone = initialValues.timezone === 'UTC' ? 'Europe/Warsaw' : 'UTC'
    const submit = props.onSubmit as (values: Record<string, unknown>) => Promise<void>
    await act(async () => {
      await submit({
        ...initialValues,
        relatedTo: { id: 'person-1', kind: 'person', label: 'Person' },
        location: 'Conference room',
        ...(editSchedule ? { timezone, allDay: true } : {}),
      })
    })
    const payload = JSON.parse(apiCallOrThrowMock.mock.calls[0]?.[1].body) as Record<string, unknown>
    expect(apiCallOrThrowMock.mock.calls[0]?.[1].method).toBe('PUT')
    expect(payload).toMatchObject({ id: item.id, location: 'Conference room' })
    if (editSchedule) {
      expect(payload).toMatchObject({ timezone, allDay: true, time: '00:00' })
    } else {
      expect(payload).not.toHaveProperty('timezone')
      expect(payload).not.toHaveProperty('allDay')
    }
  })

  it('saves the chosen timezone and rejects a DST gap without sending a write', async () => {
    catalogState = { status: 'ready', items: [meetingType] }
    renderWithProviders(<CalendarEventEditor open mode="edit" item={buildCalendarItem({ raw: { id: 'item-1', interactionType: 'meeting', status: 'planned', timezone: 'Europe/Warsaw' } })} typeLabels={{}} onOpenChange={() => {}} onSaved={() => {}} />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save event' })).not.toBeDisabled())
    const props = crudPropsMock.mock.calls.at(-1)?.[0] as Record<string, unknown>
    const submit = props.onSubmit as (values: Record<string, unknown>) => Promise<void>
    const values = { ...(props.initialValues as Record<string, unknown>), timezone: 'Europe/Warsaw', date: '2026-09-29', startTime: '09:15', endDate: '2026-09-29', endTime: '12:00', relatedTo: { id: 'person-1', kind: 'person', label: 'Person' } }
    await act(async () => { await submit(values) })
    expect(JSON.parse(apiCallOrThrowMock.mock.calls[0]?.[1].body)).toMatchObject({ timezone: 'Europe/Warsaw', scheduledAt: '2026-09-29T07:15:00.000Z', durationMinutes: 165 })
    apiCallOrThrowMock.mockClear()
    await act(async () => { await expect(submit({ ...values, date: '2026-03-29', startTime: '02:30' })).rejects.toMatchObject({ fieldErrors: { startTime: 'This local time does not exist in the selected time zone' } }) })
    await act(async () => { await expect(submit({ ...values, timezone: 'Pacific/Apia', date: '2011-12-29', startTime: '10:00', endDate: '2011-12-29', endTime: '11:00', repeatFreq: 'daily', repeatEndType: 'date', repeatUntilDate: '2011-12-30' })).rejects.toMatchObject({ fieldErrors: { repeatUntilDate: 'This local time does not exist in the selected time zone' } }) })
    expect(apiCallOrThrowMock).not.toHaveBeenCalled()
  })

  it('keeps the create form unavailable when the authoritative catalog is unavailable', async () => {
    catalogState = { status: 'error', items: [] }
    renderWithProviders(
      <CalendarEventEditor
        open
        mode="create"
        typeLabels={{}}
        onOpenChange={() => {}}
        onSaved={() => {}}
      />,
    )
    expect(screen.getByRole('button', { name: 'Save event' })).toBeDisabled()
    expect(crudPropsMock).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'customers.calendar.errors.retry' })).toBeInTheDocument()
    await act(async () => {})
  })

  it('previews exact cleared fields and preserves the draft when the type switch is cancelled', async () => {
    catalogState = { status: 'ready', items: [visitType, meetingType] }
    const conflict = Object.assign(new Error('Confirmation required'), {
      status: 409,
      code: 'calendar_type_change_confirmation_required',
      fields: ['location', 'cf_visit_notes'],
    })
    apiCallOrThrowMock.mockRejectedValueOnce(conflict)
    confirmMock.mockResolvedValueOnce(false)
    const onOpenChange = jest.fn()
    const onSaved = jest.fn()
    renderWithProviders(
      <CalendarEventEditor
        open
        mode="edit"
        item={buildCalendarItem({ interactionType: 'visit', category: 'visit' })}
        typeLabels={{}}
        onOpenChange={onOpenChange}
        onSaved={onSaved}
      />,
    )

    await waitFor(() => expect(screen.getByRole('button', { name: 'Save event' })).not.toBeDisabled())
    const props = crudPropsMock.mock.calls.at(-1)?.[0] as Record<string, unknown>
    const onSubmit = props.onSubmit as (values: Record<string, unknown>) => Promise<void>
    await act(async () => {
      await onSubmit({ ...(props.initialValues as Record<string, unknown>), category: 'meeting', relatedTo: { id: 'person-1', kind: 'person', label: 'Person' } })
    })

    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1)
    expect(confirmMock).toHaveBeenCalledWith(expect.objectContaining({
      variant: 'destructive',
      text: expect.stringContaining('customers.calendar.editor.location, Visit notes'),
    }))
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(onSaved).not.toHaveBeenCalled()
  })

  it('retries a confirmed type switch with the explicit discard flag', async () => {
    catalogState = { status: 'ready', items: [visitType, meetingType] }
    const conflict = Object.assign(new Error('Confirmation required'), {
      status: 409,
      code: 'calendar_type_change_confirmation_required',
      fields: ['location'],
    })
    apiCallOrThrowMock.mockRejectedValueOnce(conflict).mockResolvedValueOnce({})
    confirmMock.mockResolvedValueOnce(true)
    const onOpenChange = jest.fn()
    const onSaved = jest.fn()
    renderWithProviders(
      <CalendarEventEditor
        open
        mode="edit"
        item={buildCalendarItem({ interactionType: 'visit', category: 'visit' })}
        typeLabels={{}}
        onOpenChange={onOpenChange}
        onSaved={onSaved}
      />,
    )

    await waitFor(() => expect(screen.getByRole('button', { name: 'Save event' })).not.toBeDisabled())
    const props = crudPropsMock.mock.calls.at(-1)?.[0] as Record<string, unknown>
    const onSubmit = props.onSubmit as (values: Record<string, unknown>) => Promise<void>
    await act(async () => {
      await onSubmit({ ...(props.initialValues as Record<string, unknown>), category: 'meeting', relatedTo: { id: 'person-1', kind: 'person', label: 'Person' } })
    })

    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(2)
    const firstBody = JSON.parse((apiCallOrThrowMock.mock.calls[0]?.[1] as { body: string }).body)
    const confirmedBody = JSON.parse((apiCallOrThrowMock.mock.calls[1]?.[1] as { body: string }).body)
    expect(firstBody.confirmDiscardInapplicableValues).toBeUndefined()
    expect(confirmedBody).toMatchObject({ ...firstBody, confirmDiscardInapplicableValues: true })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
  describe('returns the saved record id to CrudForm', () => {
    const submitEditor = async (mode: 'create' | 'edit') => {
      catalogState = { status: 'ready', items: [visitType, meetingType] }
      renderWithProviders(
        <CalendarEventEditor
          open
          mode={mode}
          item={mode === 'edit' ? buildCalendarItem({ interactionType: 'visit', category: 'visit' }) : undefined}
          typeLabels={{}}
          onOpenChange={jest.fn()}
          onSaved={jest.fn()}
        />,
      )
      await waitFor(() => expect(screen.getByRole('button', { name: 'Save event' })).not.toBeDisabled())
      const props = crudPropsMock.mock.calls.at(-1)?.[0] as Record<string, unknown>
      const onSubmit = props.onSubmit as (values: Record<string, unknown>) => Promise<unknown>
      let submitResult: unknown
      await act(async () => {
        submitResult = await onSubmit({ ...(props.initialValues as Record<string, unknown>), category: 'visit', title: 'Visit', relatedTo: { id: 'person-1', kind: 'person', label: 'Person' } })
      })
      return submitResult
    }

    it('returns resourceId after creating an event', async () => {
      apiCallOrThrowMock.mockResolvedValueOnce({ result: { id: 'interaction-1' } })
      await expect(submitEditor('create')).resolves.toEqual({ resourceId: 'interaction-1' })
    })

    it('returns resourceId when a create succeeds after the discard confirmation retry', async () => {
      const conflict = Object.assign(new Error('Confirmation required'), {
        status: 409,
        code: 'calendar_type_change_confirmation_required',
        fields: ['location'],
      })
      apiCallOrThrowMock.mockRejectedValueOnce(conflict).mockResolvedValueOnce({ result: { id: 'interaction-2' } })
      confirmMock.mockResolvedValueOnce(true)
      await expect(submitEditor('create')).resolves.toEqual({ resourceId: 'interaction-2' })
      expect(apiCallOrThrowMock).toHaveBeenCalledTimes(2)
    })

    it('returns nothing when editing an event', async () => {
      apiCallOrThrowMock.mockResolvedValueOnce({ result: { id: 'interaction-3' } })
      await expect(submitEditor('edit')).resolves.toBeUndefined()
    })
  })
})
