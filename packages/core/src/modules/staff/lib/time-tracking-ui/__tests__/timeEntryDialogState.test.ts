import {
  clockFromApiValue,
  combineDateAndClock,
  createIntervalState,
  describeTaskOption,
  localizeRateText,
  mergeProjectOptions,
  reduceIntervalState,
  resolveTimeEntryDialogMode,
  shiftIsoDate,
  timeEntryRateOverrideText,
  toTaskOption,
  toTimeEntryRecord,
} from '../timeEntryDialogState'
import { parseLocaleDecimal } from '@open-mercato/shared/lib/number'

describe('time entry interval state (2-of-3 arithmetic)', () => {
  it('derives the end from a start and a duration and marks it computed', () => {
    let state = createIntervalState({})
    state = reduceIntervalState(state, { field: 'start', value: '15:10' })
    state = reduceIntervalState(state, { field: 'duration', minutes: 75, invalid: false })

    expect(state.endText).toBe('16:25')
    expect(state.computed).toBe('end')
  })

  it('moves the badge to the duration when the end is edited', () => {
    let state = createIntervalState({ start: '15:10', durationMinutes: 75 })
    expect(state.computed).toBe('end')

    state = reduceIntervalState(state, { field: 'end', value: '17:00' })

    expect(state.computed).toBe('duration')
    expect(state.durationMinutes).toBe(110)
    expect(state.startText).toBe('15:10')
  })

  it('derives the start from an end and a duration', () => {
    let state = createIntervalState({})
    state = reduceIntervalState(state, { field: 'end', value: '13:30' })
    state = reduceIntervalState(state, { field: 'duration', minutes: 90, invalid: false })

    expect(state.startText).toBe('12:00')
    expect(state.computed).toBe('start')
  })

  it('opens a consistent stored entry with no badge at all', () => {
    const state = createIntervalState({ start: '09:00', end: '10:30', durationMinutes: 90 })
    expect(state.computed).toBeNull()
  })

  it('keeps half-typed clock text instead of rewriting it', () => {
    let state = createIntervalState({ durationMinutes: 60 })
    state = reduceIntervalState(state, { field: 'start', value: '15:1' })
    expect(state.startText).toBe('15:1')
    expect(state.computed).toBeNull()
  })

  it('reads an end before its start as crossing midnight', () => {
    const state = createIntervalState({ start: '23:00', end: '01:00' })
    expect(state.crossesMidnight).toBe(true)
    expect(state.durationMinutes).toBe(120)
  })

  it('snapping the start keeps the duration and moves the end', () => {
    let state = createIntervalState({ start: '11:00', end: '13:00' })
    expect(state.durationMinutes).toBe(120)

    state = reduceIntervalState(state, { field: 'snapStart', value: '13:30' })

    expect(state.startText).toBe('13:30')
    expect(state.durationMinutes).toBe(120)
    expect(state.endText).toBe('15:30')
    expect(state.computed).toBe('end')
  })

  it('bumps the duration epoch only when the derived duration changes', () => {
    let state = createIntervalState({ start: '15:10', durationMinutes: 75 })
    const before = state.durationEpoch

    state = reduceIntervalState(state, { field: 'end', value: '17:00' })
    expect(state.durationEpoch).toBe(before + 1)

    const afterEnd = state.durationEpoch
    state = reduceIntervalState(state, { field: 'duration', minutes: 60, invalid: false })
    expect(state.durationEpoch).toBe(afterEnd)
  })

  it('keeps an invalid duration flag until the field becomes machine-filled', () => {
    let state = createIntervalState({ start: '15:10' })
    state = reduceIntervalState(state, { field: 'duration', minutes: null, invalid: true })
    expect(state.durationInvalid).toBe(true)

    state = reduceIntervalState(state, { field: 'end', value: '16:25' })
    expect(state.durationInvalid).toBe(false)
    expect(state.durationMinutes).toBe(75)
  })
})

describe('time entry dialog helpers', () => {
  it('keeps an exact rate sibling alongside the legacy numeric rate', () => {
    const exact = '98.765432109876543212'
    const record = toTimeEntryRecord({ id: 'e1', rate_override_amount: exact })
    expect(record?.rateOverrideAmount).toBe(Number(exact))
    expect(record?.rateOverrideAmountExact).toBe(exact)
  })

  it('shifts a calendar date across a month boundary', () => {
    expect(shiftIsoDate('2026-07-31', 1)).toBe('2026-08-01')
  })

  it('composes a wall clock into an instant and adds a day when it crossed midnight', () => {
    const sameDay = combineDateAndClock('2026-07-20', '23:00')
    const nextDay = combineDateAndClock('2026-07-20', '01:00', 1)
    expect(sameDay).not.toBeNull()
    expect(nextDay).not.toBeNull()
    expect(new Date(nextDay as string).getTime() - new Date(sameDay as string).getTime()).toBe(2 * 60 * 60 * 1000)
  })

  it('reads a clock from both a wall clock and a stored timestamp', () => {
    expect(clockFromApiValue('11:45')).toBe('11:45')
    expect(clockFromApiValue(new Date(2026, 6, 20, 9, 5).toISOString())).toBe('09:05')
    expect(clockFromApiValue(null)).toBe('')
  })

  it('labels a task with its customer and project', () => {
    const label = describeTaskOption(
      { id: 'a', title: 'Migracja koszyka B2B', timeProjectId: 'p' },
      {
        id: 'p',
        name: 'migracja B2B',
        customerName: 'Nordvik',
        hourlyRate: 320,
        currencyCode: 'PLN',
        billableByDefault: true,
      },
    )
    expect(label).toBe('Migracja koszyka B2B — Nordvik — migracja B2B')
  })

  it('reads a locked entry row', () => {
    const record = toTimeEntryRecord({
      id: 'e1',
      date: '2026-07-20',
      started_at: '2026-07-20T09:00:00.000Z',
      duration_minutes: 60,
      notes: 'Analiza',
      isLocked: true,
      lockedReportId: 'r1',
      updated_at: '2026-07-20T10:00:00.000Z',
      tags: [{ id: 'tag-1', label: 'rozwój' }],
    })
    expect(record?.isLocked).toBe(true)
    expect(record?.lockedReportId).toBe('r1')
    expect(record?.tagIds).toEqual(['tag-1'])
    expect(record?.description).toBe('Analiza')
  })
})

describe('task option references', () => {
  it('carries the reference through from the API row', () => {
    const option = toTaskOption({ id: 't1', title: 'Booking flow rebuild', reference: 'APOLLO-14' })
    expect(option?.reference).toBe('APOLLO-14')
  })

  it('leads the picker label with the reference', () => {
    // "APOLLO-14" is what people say to each other and what a report quotes; two
    // projects with a "Consulting / workshops" are indistinguishable without it.
    const option = toTaskOption({ id: 't1', title: 'Consulting / workshops', reference: 'HBH-3' })!
    const label = describeTaskOption(option, {
      id: 'p1',
      name: 'HBH',
      customerName: 'HBH',
      hourlyRate: null,
      currencyCode: null,
      billableByDefault: true,
    })
    expect(label).toBe('HBH-3 · Consulting / workshops — HBH — HBH')
  })

  it('falls back to the plain label when a task has no reference', () => {
    const option = toTaskOption({ id: 't1', title: 'Untracked' })!
    expect(describeTaskOption(option, null)).toBe('Untracked')
  })
})

describe('time entry override rate precision', () => {
  const PRECISE_RATE = '98.765432109876543212'

  it('keeps the exact stored override string next to its float copy', () => {
    const record = toTimeEntryRecord({ id: 'e1', date: '2026-07-20', rate_override_amount: PRECISE_RATE })
    expect(record?.rateOverrideAmountExact).toBe(PRECISE_RATE)
    expect(record?.rateOverrideAmount).toBe(Number(PRECISE_RATE))
    expect(record ? timeEntryRateOverrideText(record) : null).toBe(PRECISE_RATE)
  })

  it('reads a camelCase or numeric override and no override at all', () => {
    expect(toTimeEntryRecord({ id: 'e1', rateOverrideAmount: '120.50' })?.rateOverrideAmountExact).toBe('120.5')
    expect(toTimeEntryRecord({ id: 'e1', rate_override_amount: 260 })?.rateOverrideAmountExact).toBe('260')
    expect(toTimeEntryRecord({ id: 'e1' })?.rateOverrideAmountExact).toBeNull()
  })

  it('falls back to the float copy for a record mapped without the exact field', () => {
    expect(timeEntryRateOverrideText({ rateOverrideAmount: 180.5 })).toBe('180.5')
    expect(timeEntryRateOverrideText({ rateOverrideAmount: null })).toBeNull()
  })
})

describe('resolveTimeEntryDialogMode', () => {
  const projectOnly = { taskId: null, timeProjectId: 'project-1' }
  const withTask = { taskId: 'task-1', timeProjectId: 'project-1' }

  it('opens a project-only entry in project mode whatever the prop or setting says', () => {
    expect(resolveTimeEntryDialogMode({ entry: projectOnly, propMode: 'task', settingMode: 'task' })).toBe('project')
  })

  it('lets the prop override the tenant setting', () => {
    expect(resolveTimeEntryDialogMode({ entry: withTask, propMode: 'task', settingMode: 'project' })).toBe('task')
    expect(resolveTimeEntryDialogMode({ entry: null, propMode: 'project', settingMode: 'task' })).toBe('project')
  })

  it('follows the tenant setting when no prop is passed', () => {
    expect(resolveTimeEntryDialogMode({ entry: null, propMode: undefined, settingMode: 'project' })).toBe('project')
    expect(resolveTimeEntryDialogMode({ entry: withTask, propMode: null, settingMode: 'project' })).toBe('project')
  })

  it('falls back to task mode while the setting is unknown', () => {
    expect(resolveTimeEntryDialogMode({ entry: null, propMode: undefined, settingMode: null })).toBe('task')
    expect(resolveTimeEntryDialogMode({ entry: { taskId: null, timeProjectId: null }, propMode: undefined, settingMode: undefined })).toBe('task')
  })
})

describe('resolveTimeEntryDialogMode with a settings object from before #6989', () => {
  it('treats an absent entryMode as task mode', () => {
    const legacyDefaults: { entryMode?: 'task' | 'project' } = {}
    expect(resolveTimeEntryDialogMode({ entry: null, propMode: undefined, settingMode: legacyDefaults.entryMode })).toBe(
      'task',
    )
  })
})

describe('mergeProjectOptions', () => {
  const alpha = { id: 'p-alpha', name: 'Alpha', customerName: null, hourlyRate: null, currencyCode: null, billableByDefault: null }
  const beta = { id: 'p-beta', name: 'Beta', customerName: 'Acme', hourlyRate: 120, currencyCode: 'EUR', billableByDefault: true }

  it('returns the same map when nothing new was found', () => {
    const current = new Map([[alpha.id, alpha]])
    expect(mergeProjectOptions(current, [])).toBe(current)
    expect(mergeProjectOptions(current, [{ ...alpha, name: 'Alpha renamed' }])).toBe(current)
  })

  it('adds new projects and keeps the first copy of a known one', () => {
    const current = new Map([[alpha.id, alpha]])
    const merged = mergeProjectOptions(current, [{ ...alpha, name: 'Alpha renamed' }, beta, { ...beta, name: 'Beta 2' }])
    expect(merged).not.toBe(current)
    expect(merged.get(alpha.id)?.name).toBe('Alpha')
    expect(merged.get(beta.id)?.name).toBe('Beta')
    expect(merged.size).toBe(2)
  })
})

describe('localizeRateText', () => {
  it.each([
    ['100.5', 'pl', '100,5'],
    ['100.5', 'en', '100.5'],
    ['1234567.5', 'de', '1234567,5'],
    ['12.34567891', 'pl', '12,34567891'],
    ['100', 'es', '100'],
    ['100.5', 'fa', '100.5'],
    ['100.5', 'ar-EG', '100.5'],
    ['100.5', 'pl--pl', '100.5'],
  ])('shows %p for %s as %p', (text, locale, expected) => {
    expect(localizeRateText(text, locale)).toBe(expected)
  })

  it.each(['en', 'pl', 'de', 'es', 'ko', 'fa', 'bn', 'ar-EG', 'mr', 'th-TH-u-nu-thai'])(
    'keeps the exact stored digits under %s',
    (locale) => {
      for (const text of ['0', '100.5', '12.34567891', '1234567.5']) {
        expect(parseLocaleDecimal(localizeRateText(text, locale))).toBe(text)
      }
    },
  )
})
