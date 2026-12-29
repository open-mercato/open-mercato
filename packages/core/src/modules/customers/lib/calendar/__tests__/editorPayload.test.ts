import {
  buildInteractionPayload,
  buildRecurrenceRule,
  computeDurationMinutes,
  createDefaultFormState,
  defaultRepeatDaysForDateInput,
  editorKindOfInteractionType,
  parseItemToFormState,
  priorityFromNumber,
  PRIORITY_NUMBER,
  type EditorFormState,
} from '../editorPayload'
import { mapInteractionToCalendarItem } from '../mapItem'
import { expandOccurrences } from '../recurrence'
import { groupCalendarItemsByDay } from '../range'
import { makePayload } from './fixtures'
import type { CalendarInteractionPayload, CalendarItem } from '../../../components/calendar/types'

function makeState(overrides: Partial<EditorFormState> = {}): EditorFormState {
  return {
    ...createDefaultFormState(new Date(2026, 5, 12, 0, 0, 0), new Date(2026, 5, 12, 14, 12, 0)),
    timezone: undefined,
    title: 'Q2 Marketing Strategy Sync',
    relatedTo: { id: '11111111-1111-4111-8111-111111111111', kind: 'person', label: 'Sarah Mitchell' },
    ...overrides,
  }
}

function itemFromPayload(payload: Record<string, unknown>, id = 'item-1'): CalendarItem {
  const mapped = mapInteractionToCalendarItem(
    makePayload({
      id,
      interactionType: payload.interactionType as string,
      title: (payload.title as string) ?? null,
      status: (payload.status as string) ?? 'planned',
      scheduledAt: payload.scheduledAt as string,
      timezone: typeof payload.timezone === 'string' ? payload.timezone : null,
      durationMinutes: (payload.durationMinutes as number | null) ?? null,
      allDay: (payload.allDay as boolean | null) ?? null,
      location: (payload.location as string | null) ?? null,
      participants: (payload.participants as CalendarInteractionPayload['participants']) ?? null,
      recurrenceRule: (payload.recurrenceRule as string | null) ?? null,
      recurrenceEnd: (payload.recurrenceEnd as string | null) ?? null,
      ownerUserId: (payload.ownerUserId as string | null) ?? null,
      entityId: (payload.entityId as string | null) ?? null,
      dealId: (payload.dealId as string | null) ?? null,
      body: (payload.body as string | null) ?? null,
      priority: (payload.priority as number | null) ?? null,
    } as Partial<CalendarInteractionPayload> & { id: string }),
    {},
  )
  if (!mapped) throw new Error('[internal] fixture payload did not map to a calendar item')
  return mapped
}

describe('calendar edit patches', () => {
  it.each([1, 2])('renames a weekly occurrence at index %i using the original series across DST', (index) => {
    const raw = makePayload({
      id: 'series', timezone: 'Europe/Warsaw', scheduledAt: '2026-03-23T09:00:00.000Z',
      durationMinutes: 45, recurrenceRule: 'FREQ=WEEKLY;COUNT=3',
    })
    const range = { from: new Date('2026-03-23'), to: new Date('2026-04-07') }
    const occurrences = expandOccurrences(mapInteractionToCalendarItem(raw, {})!, range)
    const initialState = parseItemToFormState(occurrences[index])
    expect(initialState).toMatchObject({
      date: '2026-03-23', startTime: '10:00', endDate: '2026-03-23', endTime: '10:45', repeatCount: 3,
    })
    const options = { mode: 'edit' as const, id: raw.id, initialState }
    const patch = buildInteractionPayload({ ...initialState, title: 'Renamed' }, options)
    for (const key of ['date', 'time', 'scheduledAt', 'timezone', 'durationMinutes', 'allDay', 'recurrenceRule', 'recurrenceEnd']) {
      expect(patch).not.toHaveProperty(key)
    }
    const saved = mapInteractionToCalendarItem({ ...raw, ...patch }, {})!
    expect(expandOccurrences(saved, range).map(({ start }) => start.toISOString())).toEqual([
      '2026-03-23T09:00:00.000Z', '2026-03-30T08:00:00.000Z', '2026-04-06T08:00:00.000Z',
    ])
    expect(buildInteractionPayload({ ...initialState, startTime: '10:15', repeatCount: 5 }, options))
      .toMatchObject({ scheduledAt: '2026-03-23T09:15:00.000Z', durationMinutes: 30, recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=5' })
  })

  it.each(['in_progress', 'waiting', 'completed', 'done'])('retains the original %s status and task details', (status) => {
    const raw = makePayload({
      id: 'task', interactionType: 'task', status, priority: 27,
      participants: [{ email: 'guest@example.org', status: 'accepted', rsvpStatus: 'accepted' }],
    })
    const initialState = parseItemToFormState(mapInteractionToCalendarItem(raw, {})!)
    expect(initialState.status).toBe(status)
    const options = { mode: 'edit' as const, initialState, id: raw.id }
    const patch = buildInteractionPayload({ ...initialState, title: 'Renamed' }, options)
    for (const key of ['status', 'priority', 'participants']) expect(patch).not.toHaveProperty(key)
    const saved = mapInteractionToCalendarItem({ ...raw, ...patch }, {})!
    expect(saved.raw).toMatchObject({ status, priority: 27, participants: raw.participants })
    expect(saved.status).toBe(['done', 'completed'].includes(status) ? 'done' : 'planned')
    expect(buildInteractionPayload({ ...initialState, status: 'canceled', priority: 'high' }, options))
      .toMatchObject({ status: 'canceled', priority: 90 })
  })

  it('updates only the duration when the end of a single meeting changes, and saves an intentional move', () => {
    const raw = makePayload({
      id: 'single', timezone: 'Europe/Warsaw', scheduledAt: '2026-03-23T09:00:00.000Z', durationMinutes: 45,
    })
    const initialState = parseItemToFormState(mapInteractionToCalendarItem(raw, {})!)
    const options = { mode: 'edit' as const, initialState, id: raw.id }
    const longer = buildInteractionPayload({ ...initialState, endTime: '11:30' }, options)
    expect(longer.durationMinutes).toBe(90)
    expect(longer).not.toHaveProperty('scheduledAt')
    const moved = buildInteractionPayload({ ...initialState, date: '2026-03-30', endDate: '2026-03-30' }, options)
    expect(moved).toMatchObject({ scheduledAt: '2026-03-30T08:00:00.000Z', durationMinutes: 45 })
  })

  it('keeps three local days for each weekly occurrence across a clock change', () => {
    const raw = makePayload({
      id: 'three-days', timezone: 'Europe/Warsaw', scheduledAt: '2026-03-20T23:00:00.000Z', allDay: true,
      durationMinutes: 4320, recurrenceRule: 'FREQ=WEEKLY;COUNT=3',
    })
    const item = mapInteractionToCalendarItem(raw, {})!
    const range = { from: new Date('2026-03-20'), to: new Date('2026-04-07') }
    expect(expandOccurrences(item, range).map(({ end }) => end.toISOString())).toEqual([
      '2026-03-23T22:59:59.999Z', '2026-03-30T21:59:59.999Z', '2026-04-06T21:59:59.999Z',
    ])
    const tail = expandOccurrences(item, { from: new Date('2026-03-30T21:59:00Z'), to: new Date('2026-03-30T22:00:00Z') })
    expect(tail).toHaveLength(1)
    expect(tail[0].start.toISOString()).toBe('2026-03-27T23:00:00.000Z')
  })

  it.each([
    ['UTC', '2026-06-01', '2026-06-01T00:00:00Z', '2026-06-03T23:59:59.999Z', 4320],
    ['Europe/Warsaw', '2026-03-28', '2026-03-27T23:00:00Z', '2026-03-30T21:59:59.999Z', 4260],
    ['Europe/Warsaw', '2026-10-24', '2026-10-23T22:00:00Z', '2026-10-26T22:59:59.999Z', 4380],
  ] as const)('shows all three calendar days and keeps the span in %s from %s', (timezone, date, scheduledAt, end, durationMinutes) => {
    const raw = makePayload({ id: 'all-day', timezone, allDay: true, scheduledAt, durationMinutes })
    const item = mapInteractionToCalendarItem(raw, {})!
    expect(item.end.toISOString()).toBe(end)
    const days = Array.from({ length: 4 }, (_, offset) => {
      const day = new Date(`${date}T12:00:00`)
      day.setDate(day.getDate() + offset)
      return day
    })
    const byDay = groupCalendarItemsByDay([item], timezone, days)
    expect([...byDay.values()]).toEqual([[item], [item], [item]])
    expect(groupCalendarItemsByDay([item], 'Asia/Tokyo', days)).toEqual(byDay)
    expect(groupCalendarItemsByDay([item], 'America/New_York', days)).toEqual(byDay)
    const initialState = parseItemToFormState(item)
    const options = { mode: 'edit' as const, initialState, id: raw.id }
    expect(buildInteractionPayload({ ...initialState, title: 'Renamed' }, options)).not.toHaveProperty('durationMinutes')
    expect(buildInteractionPayload(initialState, { mode: 'create' }).durationMinutes).toBe(durationMinutes)
    expect(buildInteractionPayload({ ...initialState, endDate: date }, options).durationMinutes).toBeNull()
  })
})

describe('editorKindOfInteractionType', () => {
  it('maps known interaction types onto editor kinds and defaults to meeting', () => {
    expect(editorKindOfInteractionType('video-call')).toBe('call')
    expect(editorKindOfInteractionType('webinar')).toBe('event')
    expect(editorKindOfInteractionType('todo')).toBe('task')
    expect(editorKindOfInteractionType('custom-type')).toBe('meeting')
  })
})

describe('createDefaultFormState', () => {
  it('starts at the next full hour on the default date with a 90 minute duration', () => {
    const state = createDefaultFormState(new Date(2026, 5, 20), new Date(2026, 5, 12, 14, 12, 0))
    expect(state.date).toBe('2026-06-20')
    expect(state.startTime).toBe('15:00')
    expect(state.endDate).toBe('2026-06-20')
    expect(state.endTime).toBe('16:30')
    expect(state.kind).toBe('meeting')
    expect(state.status).toBe('planned')
  })

  it('rolls today defaultDate forward to the next day when the next full hour crosses midnight', () => {
    const state = createDefaultFormState(new Date(2026, 11, 16), new Date(2026, 11, 16, 23, 15, 0))
    expect(state.date).toBe('2026-12-17')
    expect(state.startTime).toBe('00:00')
    expect(state.endDate).toBe('2026-12-17')
    expect(state.endTime).toBe('01:30')
    // 2026-12-17 is a Thursday (index 3 in Mon-first repeatDays).
    expect(state.repeatDays).toEqual([false, false, false, true, false, false, false])
  })

  it('keeps an explicitly selected non-today defaultDate when the next full hour crosses midnight', () => {
    const state = createDefaultFormState(new Date(2026, 11, 20), new Date(2026, 11, 16, 23, 15, 0))
    expect(state.date).toBe('2026-12-20')
    expect(state.startTime).toBe('00:00')
    expect(state.endDate).toBe('2026-12-20')
    expect(state.endTime).toBe('01:30')
  })
})

describe('buildInteractionPayload — meeting', () => {
  it('produces a create payload with computed duration and planned status', () => {
    const state = makeState({ description: 'Align on Q2 mix.', location: 'https://meet.google.com/abc-defg-hij' })
    const payload = buildInteractionPayload(state, { mode: 'create' })
    expect(payload.id).toBeUndefined()
    expect(payload.entityId).toBe('11111111-1111-4111-8111-111111111111')
    expect(payload.interactionType).toBe('meeting')
    expect(payload.status).toBe('planned')
    expect(payload.durationMinutes).toBe(90)
    expect(payload.allDay).toBe(false)
    expect(payload.location).toBe('https://meet.google.com/abc-defg-hij')
    expect(payload.body).toBe('Align on Q2 mix.')
    expect(payload.scheduledAt).toBe(new Date('2026-06-12T15:00:00').toISOString())
    expect(payload.recurrenceRule).toBeNull()
    expect(payload).not.toHaveProperty('priority')
    expect(payload).not.toHaveProperty('ownerUserId')
  })

  it('round-trips through the calendar item mapping', () => {
    const state = makeState({
      category: 'meeting',
      participants: [
        { userId: '22222222-2222-4222-8222-222222222222', name: 'Anna Kowalska', email: 'anna@acme.test', isCustomer: false },
        { userId: '33333333-3333-4333-8333-333333333333', name: 'Globex Corp, J. Diaz', isCustomer: true },
      ],
      description: 'Budget split and launch calendar.',
    })
    const payload = buildInteractionPayload(state, { mode: 'create' })
    const parsed = parseItemToFormState(itemFromPayload(payload))
    expect(parsed.kind).toBe('meeting')
    expect(parsed.title).toBe(state.title)
    expect(parsed.date).toBe(state.date)
    expect(parsed.startTime).toBe(state.startTime)
    expect(parsed.endDate).toBe(state.endDate)
    expect(parsed.endTime).toBe(state.endTime)
    expect(parsed.description).toBe('Budget split and launch calendar.')
    expect(parsed.participants).toEqual([
      { userId: '22222222-2222-4222-8222-222222222222', name: 'Anna Kowalska', email: 'anna@acme.test', isCustomer: false, status: 'pending' },
      { userId: '33333333-3333-4333-8333-333333333333', name: 'Globex Corp, J. Diaz', email: undefined, isCustomer: true, status: 'customer' },
    ])
    expect(parsed.relatedTo?.id).toBe(state.relatedTo?.id)
    expect(parsed.status).toBe('planned')
  })

  it('round-trips a guest participant that has no userId', () => {
    const payload = buildInteractionPayload(
      makeState({
        category: 'meeting',
        participants: [{ name: 'External Guest', email: 'guest@example.org', isCustomer: false }],
      }),
      { mode: 'create' },
    )
    const parsed = parseItemToFormState(itemFromPayload(payload))
    expect(parsed.participants).toEqual([
      { userId: undefined, name: 'External Guest', email: 'guest@example.org', isCustomer: false, status: 'pending' },
    ])
  })

  it('preserves stored participant statuses on a save that does not touch participants', () => {
    const storedParticipants = [
      { userId: '22222222-2222-4222-8222-222222222222', name: 'Anna', status: 'accepted' },
      { userId: '33333333-3333-4333-8333-333333333333', name: 'Globex', status: 'customer' },
      { userId: '44444444-4444-4444-8444-444444444444', name: 'Tom', status: 'declined' },
      { name: 'Guest', email: 'guest@example.org', status: 'organizer', role: 'organizer', rsvpStatus: 'accepted' },
      { userId: '55555555-5555-4555-8555-555555555555', name: 'No status' },
    ]
    const item = itemFromPayload({
      ...buildInteractionPayload(makeState({ category: 'meeting' }), { mode: 'create' }),
      participants: storedParticipants,
    })
    const state = parseItemToFormState(item)
    const payload = buildInteractionPayload({ ...state, title: 'Renamed' }, { mode: 'edit', id: item.id })
    expect(payload.participants).toEqual([
      { userId: '22222222-2222-4222-8222-222222222222', name: 'Anna', email: undefined, status: 'accepted' },
      { userId: '33333333-3333-4333-8333-333333333333', name: 'Globex', email: undefined, status: 'customer' },
      { userId: '44444444-4444-4444-8444-444444444444', name: 'Tom', email: undefined, status: 'declined' },
      { userId: undefined, name: 'Guest', email: 'guest@example.org', status: 'organizer', role: 'organizer', rsvpStatus: 'accepted' },
      { userId: '55555555-5555-4555-8555-555555555555', name: 'No status', email: undefined, status: 'pending' },
    ])
  })

  it('derives the status from the customer flag when it is toggled', () => {
    const payload = buildInteractionPayload(
      makeState({
        category: 'meeting',
        participants: [
          { userId: '22222222-2222-4222-8222-222222222222', name: 'Was customer', isCustomer: false, status: 'customer' },
          { userId: '33333333-3333-4333-8333-333333333333', name: 'Now customer', isCustomer: true, status: 'accepted' },
        ],
      }),
      { mode: 'edit', id: 'item-1' },
    )
    expect(payload.participants).toEqual([
      { userId: '22222222-2222-4222-8222-222222222222', name: 'Was customer', email: undefined, status: 'pending' },
      { userId: '33333333-3333-4333-8333-333333333333', name: 'Now customer', email: undefined, status: 'customer' },
    ])
  })
})

describe('buildInteractionPayload — recurrence', () => {
  it('builds a weekly BYDAY rule from monday-first day flags', () => {
    const state = makeState({
      repeatFreq: 'weekly',
      repeatDays: [true, false, true, false, false, false, false],
    })
    expect(buildRecurrenceRule(state)).toBe('FREQ=WEEKLY;BYDAY=MO,WE')
  })

  it('falls back to the start weekday when no day pill is active', () => {
    const state = makeState({ repeatFreq: 'weekly', repeatDays: [false, false, false, false, false, false, false] })
    expect(buildRecurrenceRule(state)).toBe('FREQ=WEEKLY;BYDAY=FR')
  })

  it('derives the default weekly day pill from the start date input, not from today', () => {
    expect(defaultRepeatDaysForDateInput('2026-06-09')).toEqual([
      false, true, false, false, false, false, false,
    ])
    const movedToTuesday = makeState({
      date: '2026-06-09',
      repeatFreq: 'weekly',
      repeatDays: defaultRepeatDaysForDateInput('2026-06-09'),
    })
    expect(buildRecurrenceRule(movedToTuesday)).toBe('FREQ=WEEKLY;BYDAY=TU')
  })

  it('appends COUNT for the After end mode and round-trips it', () => {
    const state = makeState({
      repeatFreq: 'weekly',
      repeatDays: [true, false, true, false, false, false, false],
      repeatEndType: 'count',
      repeatCount: 6,
    })
    const payload = buildInteractionPayload(state, { mode: 'create' })
    expect(payload.recurrenceRule).toBe('FREQ=WEEKLY;BYDAY=MO,WE;COUNT=6')
    const parsed = parseItemToFormState(itemFromPayload(payload))
    expect(parsed.repeatFreq).toBe('weekly')
    expect(parsed.repeatDays).toEqual([true, false, true, false, false, false, false])
    expect(parsed.repeatEndType).toBe('count')
    expect(parsed.repeatCount).toBe(6)
  })

  it('appends UNTIL for the On date end mode and round-trips the date', () => {
    const until = '2020-08-31'
    const state = makeState({
      repeatFreq: 'weekly',
      repeatDays: [false, true, false, false, false, false, false],
      repeatEndType: 'date',
      repeatUntilDate: until,
    })
    const payload = buildInteractionPayload(state, { mode: 'create' })
    expect(payload.recurrenceRule).toBe('FREQ=WEEKLY;BYDAY=TU;UNTIL=20200831T235959Z')
    expect(payload.recurrenceEnd).toBe(new Date(until).toISOString())
    const parsed = parseItemToFormState(itemFromPayload(payload))
    expect(parsed.repeatEndType).toBe('date')
    expect(parsed.repeatUntilDate).toBe(until)
  })

  it('supports the daily frequency within the platform parser subset', () => {
    const state = makeState({ repeatFreq: 'daily' })
    const payload = buildInteractionPayload(state, { mode: 'create' })
    expect(payload.recurrenceRule).toBe('FREQ=DAILY')
    const parsed = parseItemToFormState(itemFromPayload(payload))
    expect(parsed.repeatFreq).toBe('daily')
  })
})

describe('buildInteractionPayload — all day', () => {
  it('schedules at local midnight with no duration and round-trips the flag', () => {
    const state = makeState({ allDay: true })
    const payload = buildInteractionPayload(state, { mode: 'create' })
    expect(payload.time).toBe('00:00')
    expect(payload.scheduledAt).toBe(new Date('2026-06-12T00:00:00').toISOString())
    expect(payload.durationMinutes).toBeNull()
    expect(payload.allDay).toBe(true)
    const parsed = parseItemToFormState(itemFromPayload(payload))
    expect(parsed.allDay).toBe(true)
    expect(parsed.date).toBe('2026-06-12')
  })
})

describe('buildInteractionPayload — single date kinds', () => {
  it.each(['call', 'email', 'task'] as const)('%s sends no duration and keeps the single datetime', (kind) => {
    const state = makeState({ kind })
    const payload = buildInteractionPayload(state, { mode: 'create' })
    expect(payload.durationMinutes).toBeNull()
    expect(payload.scheduledAt).toBe(new Date('2026-06-12T15:00:00').toISOString())
    const parsed = parseItemToFormState(itemFromPayload(payload))
    expect(parsed.kind).toBe(kind)
    expect(parsed.date).toBe('2026-06-12')
    expect(parsed.startTime).toBe('15:00')
  })

  it('note omits all-day, repeat, location and people entirely', () => {
    const state = makeState({
      kind: 'note',
      allDay: true,
      repeatFreq: 'weekly',
      location: 'somewhere',
      participants: [{ userId: '44444444-4444-4444-8444-444444444444', name: 'X', isCustomer: false }],
    })
    const payload = buildInteractionPayload(state, { mode: 'create' })
    expect(payload.allDay).toBeNull()
    expect(payload.recurrenceRule).toBeNull()
    expect(payload.location).toBeNull()
    expect(payload.participants).toBeNull()
    expect(payload.time).toBe('15:00')
  })

  it('call sends the phone/link through location', () => {
    const state = makeState({ kind: 'call', location: '+48 600 123 456' })
    const payload = buildInteractionPayload(state, { mode: 'create' })
    expect(payload.location).toBe('+48 600 123 456')
  })
})

describe('buildInteractionPayload — task', () => {
  it('maps assignee to ownerUserId and priority to the numeric scale', () => {
    const state = makeState({
      kind: 'task',
      assigneeUserId: '55555555-5555-4555-8555-555555555555',
      assigneeName: 'Anna Kowalska',
      priority: 'high',
    })
    const payload = buildInteractionPayload(state, { mode: 'create' })
    expect(payload.ownerUserId).toBe('55555555-5555-4555-8555-555555555555')
    expect(payload.priority).toBe(PRIORITY_NUMBER.high)
    expect(payload.participants).toBeNull()
    const parsed = parseItemToFormState(itemFromPayload(payload))
    expect(parsed.kind).toBe('task')
    expect(parsed.assigneeUserId).toBe('55555555-5555-4555-8555-555555555555')
    expect(parsed.priority).toBe('high')
  })

  it('keeps priority thresholds symmetric with the numeric mapping', () => {
    expect(priorityFromNumber(PRIORITY_NUMBER.low)).toBe('low')
    expect(priorityFromNumber(PRIORITY_NUMBER.medium)).toBe('medium')
    expect(priorityFromNumber(PRIORITY_NUMBER.high)).toBe('high')
    expect(priorityFromNumber(null)).toBe('medium')
  })
})

describe('buildInteractionPayload — edit mode', () => {
  it('includes the id, preserves status, and selects the explicit category as interaction type', () => {
    const state = makeState({ status: 'done', category: 'sales-call', kind: 'call' })
    const payload = buildInteractionPayload(state, { mode: 'edit', id: 'abc-123' })
    expect(payload.id).toBe('abc-123')
    expect(payload.status).toBe('done')
    expect(payload.interactionType).toBe('sales-call')
  })
})

describe('computeDurationMinutes', () => {
  it('returns null for non-positive ranges', () => {
    const state = makeState({ endDate: '2026-06-12', endTime: '15:00' })
    expect(computeDurationMinutes(state)).toBeNull()
  })

  it('spans midnight across end dates', () => {
    const state = makeState({ date: '2020-06-12', startTime: '23:00', endDate: '2020-06-13', endTime: '00:30' })
    expect(computeDurationMinutes(state)).toBe(90)
  })
})
