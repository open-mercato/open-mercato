import { getMergedAvailabilityWindows, type AvailabilityRuleLike } from '../lib/availabilityMerge'

const timezone = 'Pacific/Auckland'
const aucklandDec24 = { start: new Date('2026-12-23T11:00:00Z'), end: new Date('2026-12-24T11:00:00Z') }
const thursdayHours: AvailabilityRuleLike = {
  id: 'thursday-hours',
  rrule: 'DTSTART:20261216T190000Z\nDURATION:PT10H\nRRULE:FREQ=WEEKLY',
  timezone,
}

function toIsoWindow(window: { start: Date; end: Date }) {
  return { start: window.start.toISOString(), end: window.end.toISOString() }
}

function merge(rules: AvailabilityRuleLike[], range = aucklandDec24) {
  return getMergedAvailabilityWindows({ rules, range, respectTimezone: true }).map(toIsoWindow)
}

describe('getMergedAvailabilityWindows once rules', () => {
  it('replaces the weekly hours of a zone day with the timed date-specific windows only', () => {
    expect(merge([
      thursdayHours,
      { id: 'morning', rrule: 'DTSTART:20261223T200000Z\nDURATION:PT3H\nRRULE:FREQ=DAILY;COUNT=1', timezone },
      { id: 'afternoon', rrule: 'DTSTART:20261224T000000Z\nDURATION:PT4H\nRRULE:FREQ=DAILY;COUNT=1', timezone },
    ])).toEqual([
      { start: '2026-12-23T20:00:00.000Z', end: '2026-12-23T23:00:00.000Z' },
      { start: '2026-12-24T00:00:00.000Z', end: '2026-12-24T04:00:00.000Z' },
    ])
  })

  it('keeps a full-day date-specific rule spanning the whole zone day', () => {
    expect(merge([
      thursdayHours,
      { id: 'all-day', rrule: 'DTSTART:20261223T110000Z\nDURATION:PT24H\nRRULE:FREQ=DAILY;COUNT=1', timezone },
    ])).toEqual([{ start: '2026-12-23T11:00:00.000Z', end: '2026-12-24T11:00:00.000Z' }])
  })

  it('expands a timed once rule to its duration when a caller projects it as an interval', () => {
    expect(merge([
      { id: 'lunch', rrule: 'DTSTART:20261224T000000Z\nDURATION:PT1H\nRRULE:FREQ=DAILY;COUNT=1', timezone },
    ])).toEqual([{ start: '2026-12-24T00:00:00.000Z', end: '2026-12-24T01:00:00.000Z' }])
  })

  it('assigns a once rule after local midnight to the next zone day', () => {
    const range = { start: new Date('2026-12-23T11:00:00Z'), end: new Date('2026-12-25T11:00:00Z') }
    expect(merge([
      thursdayHours,
      { id: 'christmas', rrule: 'DTSTART:20261224T113000Z\nDURATION:PT1H\nRRULE:FREQ=DAILY;COUNT=1', timezone },
    ], range)).toEqual([
      { start: '2026-12-23T19:00:00.000Z', end: '2026-12-24T05:00:00.000Z' },
      { start: '2026-12-24T11:30:00.000Z', end: '2026-12-24T12:30:00.000Z' },
    ])
  })

  it('drops the zone day when a once unavailability shares it with a once availability', () => {
    expect(merge([
      thursdayHours,
      { id: 'morning', rrule: 'DTSTART:20261223T200000Z\nDURATION:PT3H\nRRULE:FREQ=DAILY;COUNT=1', timezone },
      { id: 'closed', rrule: 'DTSTART:20261223T110000Z\nDURATION:PT24H\nRRULE:FREQ=DAILY;COUNT=1', timezone, kind: 'unavailability' },
    ])).toEqual([])
  })

  it.each(['availability', 'unavailability'] as const)('leaves weekly hours in place when a once %s is excluded', (kind) => {
    expect(merge([
      thursdayHours,
      {
        id: 'excluded-override',
        rrule: 'DTSTART:20261223T200000Z\nDURATION:PT3H\nRRULE:FREQ=DAILY;COUNT=1',
        timezone,
        kind,
        exdates: ['2026-12-24'],
      },
    ])).toEqual([{ start: '2026-12-23T19:00:00.000Z', end: '2026-12-24T05:00:00.000Z' }])
  })
})
