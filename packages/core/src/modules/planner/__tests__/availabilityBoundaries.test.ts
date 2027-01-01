import { reanchorRule } from '../lib/availabilitySchedule'
import { getMergedAvailabilityWindows, type AvailabilityRuleLike } from '../lib/availabilityMerge'
import {
  plannerAvailabilityDateSpecificReplaceSchema,
  plannerAvailabilityRuleCreateSchema,
  plannerAvailabilityRuleUpdateSchema,
  plannerAvailabilityWeeklyReplaceSchema,
} from '../data/validators'

const range = { start: new Date('2026-06-15T00:00:00Z'), end: new Date('2026-06-19T00:00:00Z') }
const hours = { rrule: 'DTSTART:20260615T090000Z;DURATION:PT8H;FREQ=DAILY', timezone: 'Etc/UTC' }
const merge = (...rules: AvailabilityRuleLike[]) => getMergedAvailabilityWindows({ range, rules, respectTimezone: true })
  .map(({ start, end }) => [start.toISOString().slice(5, 16), end.toISOString().slice(5, 16)])

it('subtracts the exact overlap of a multi-day local block from UTC hours', () => {
  expect(merge(hours, { kind: 'unavailability', timezone: 'Europe/Warsaw',
    rrule: 'DTSTART:20260615T120000Z;DURATION:PT72H;FREQ=DAILY;COUNT=1' })).toEqual([
    ['06-15T09:00', '06-15T12:00'], ['06-18T12:00', '06-18T17:00'],
  ])
})

it('subtracts recurring blocks from timed one-off replacements', () => {
  expect(merge({ ...hours, rrule: hours.rrule + ';COUNT=1' }, {
    kind: 'unavailability', rrule: 'DTSTART:20260615T120000Z;DURATION:PT1H;FREQ=DAILY',
  })).toEqual([['06-15T09:00', '06-15T12:00'], ['06-15T13:00', '06-15T17:00']])
})

it('honours TZID, P1D, multi-day BYDAY, INTERVAL and inclusive UNTIL', () => {
  expect(merge({ rrule: 'DTSTART;TZID=Europe/Warsaw:20260615T110000;DURATION:P1D;FREQ=WEEKLY;BYDAY=MO,WE' }))
    .toEqual([['06-15T09:00', '06-16T09:00'], ['06-17T09:00', '06-18T09:00']])
  expect(merge({ rrule: hours.rrule + ';INTERVAL=2;UNTIL=20260617T080000Z' }))
    .toEqual([['06-15T09:00', '06-15T17:00']])
})

it('ignores stored oversize rules and empty ranges', () => {
  expect(merge({ ...hours, rrule: hours.rrule.replace('PT8H', 'P367D') })).toEqual([])
  expect(getMergedAvailabilityWindows({ range: { ...range, end: range.start }, rules: [hours] })).toEqual([])
})

it('applies the same recurrence limits to creates, edits and previously stored rules', () => {
  const id = '123e4567-e89b-12d3-a456-426614174000'
  const scope = { tenantId: id, organizationId: id, subjectType: 'ruleset', subjectId: id, timezone: 'UTC' }
  const rrule = (hours.rrule.replace('PT8H', 'P366D') + ';COUNT=1;X-NOTE=').padEnd(512, 'x')
  const exdates = Array.from({ length: 1000 }, (_, index) => new Date(Date.UTC(2020, 0, index + 1)).toISOString())
  const boundary = { rrule, exdates }
  expect(plannerAvailabilityRuleCreateSchema.safeParse({ ...scope, ...boundary }).success).toBe(true)
  expect(plannerAvailabilityRuleUpdateSchema.safeParse({ id, ...boundary }).success).toBe(true)
  expect(getMergedAvailabilityWindows({ range, rules: [boundary] })).toEqual([
    { start: new Date('2026-06-15T09:00:00Z'), end: new Date('2027-06-16T09:00:00Z') },
  ])
  for (const oversized of [
    { rrule: rrule + 'x' },
    { rrule: hours.rrule.replace('PT8H', 'P366DT1M') },
    { rrule: hours.rrule, exdates: [...exdates, '2024-01-01'] },
  ]) {
    expect(plannerAvailabilityRuleCreateSchema.safeParse({ ...scope, ...oversized }).success).toBe(false)
    expect(plannerAvailabilityRuleUpdateSchema.safeParse({ id, ...oversized }).success).toBe(false)
    expect(merge(oversized)).toEqual([])
  }
})

it('counts excluded starts toward the 5,000 candidate limit and resumes on a later range', () => {
  const rule = { ...hours, exdates: ['2026-06-15T09:00:00Z'] }
  const start = new Date('2026-06-15T09:00:00Z')
  const day = 86_400_000
  const end = new Date(+start + 5001 * day)
  const windows = getMergedAvailabilityWindows({ range: { start, end }, rules: [rule] })
  expect(windows).toHaveLength(4999)
  expect(windows[0].start).toEqual(new Date(+start + day))
  expect(windows.at(-1)?.start).toEqual(new Date(+start + 4999 * day))

  const nextStart = new Date(+start + 5000 * day)
  const next = getMergedAvailabilityWindows({ range: { start: nextStart, end }, rules: [rule] })
  expect(next.map((window) => window.start)).toEqual([nextStart])
})

it('enforces bounds and valid dates before preparing replacement writes', () => {
  const id = '123e4567-e89b-12d3-a456-426614174000'
  const scope = { tenantId: id, organizationId: id, subjectType: 'ruleset', subjectId: id, timezone: 'UTC' }
  const input = { ...scope, windows: Array(168).fill({ weekday: 0, start: '08:00', end: '09:00' }) }
  expect(plannerAvailabilityWeeklyReplaceSchema.safeParse(input).success).toBe(true)
  expect(plannerAvailabilityWeeklyReplaceSchema.safeParse({ ...input, windows: [...input.windows, input.windows[0]] }).success).toBe(false)
  expect(plannerAvailabilityRuleCreateSchema.safeParse({ ...scope, rrule: hours.rrule.replace('PT8H', 'P367D') }).success).toBe(false)
  expect(plannerAvailabilityRuleCreateSchema.safeParse({ ...scope, rrule: hours.rrule, exdates: Array(1001).fill('2026-06-15') }).success).toBe(false)
  expect(plannerAvailabilityDateSpecificReplaceSchema.safeParse({ ...scope, kind: 'unavailability', dates: ['2026-02-28', '2026-02-30'] }).success).toBe(false)
})

it('keeps schedule wall hours and the correct DST day length when changing timezone', () => {
  const local = { ...hours, id: 'monday' }
  expect(reanchorRule(local, 'Europe/Warsaw')).toContain('DTSTART:20260615T070000Z')
  const day = { ...local, rrule: 'DTSTART:20260329T000000Z;DURATION:PT24H;FREQ=DAILY;COUNT=1' }
  expect(reanchorRule(day, 'Europe/Warsaw')).toBe('DTSTART:20260328T230000Z;DURATION:PT23H;FREQ=DAILY;COUNT=1')
})
