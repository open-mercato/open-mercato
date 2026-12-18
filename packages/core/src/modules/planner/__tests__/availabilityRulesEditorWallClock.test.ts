/** @jest-environment node */

/**
 * The availability editor's weekly writes and reads (issue #5862).
 *
 * The editor used to build a weekly rule's `DTSTART` and `BYDAY` from the
 * browser's clock (`setHours` + `toISOString`, `getDay`) and to read windows
 * back through `getHours`/`getDay`. A browser whose zone differed from the
 * declared `timezone` therefore stored, and displayed, a shifted window. The
 * declared zones below differ from every host zone the suite runs in (`test`
 * in America/New_York, `test:tz` in Pacific/Auckland), so none of these
 * expectations can pass by reading the host clock.
 */

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

import { buildZonedWeeklyRrule } from '../lib/availabilityTimezone'
import { buildWeeklyPayload, resolveRuleWallWindow } from '../components/availabilityRulesEditorState'

const MONDAY = 1
const FROM_WINTER = new Date('2026-01-14T12:00:00Z')
const FROM_SUMMER = new Date('2026-07-15T12:00:00Z')

describe('buildWeeklyPayload', () => {
  it('keeps a valid Warsaw window during the New York spring clock change', () => {
    const from = new Date('2026-03-07T17:00:00Z')
    jest.useFakeTimers({ now: from })
    try {
      const windows = [{ start: '02:30', end: '03:00' }]
      const payload = buildWeeklyPayload([windows])
      expect(payload).toEqual([{ weekday: 0, start: '02:30', end: '03:00' }])
      expect(payload.map(({ weekday, start, end }) => buildZonedWeeklyRrule(weekday, start, end, 'Europe/Warsaw', from)))
        .toEqual(['DTSTART:20260308T013000Z\nDURATION:PT30M\nRRULE:FREQ=WEEKLY;BYDAY=SU'])
    } finally {
      jest.useRealTimers()
    }
  })
})

describe('buildZonedWeeklyRrule', () => {
  it('anchors a Europe/Warsaw Monday 09:00–17:00 at 09:00 Warsaw time in winter', () => {
    const rrule = buildZonedWeeklyRrule(MONDAY, '09:00', '17:00', 'Europe/Warsaw', FROM_WINTER)
    expect(rrule).toBe('DTSTART:20260119T080000Z\nDURATION:PT8H\nRRULE:FREQ=WEEKLY;BYDAY=MO')
  })

  it('follows the declared zone across DST rather than the host clock', () => {
    const rrule = buildZonedWeeklyRrule(MONDAY, '09:00', '17:00', 'Europe/Warsaw', FROM_SUMMER)
    expect(rrule).toBe('DTSTART:20260720T070000Z\nDURATION:PT8H\nRRULE:FREQ=WEEKLY;BYDAY=MO')
  })

  it('handles a half-hour-offset zone', () => {
    const rrule = buildZonedWeeklyRrule(MONDAY, '09:00', '17:30', 'Asia/Kolkata', FROM_WINTER)
    expect(rrule).toBe('DTSTART:20260119T033000Z\nDURATION:PT8H30M\nRRULE:FREQ=WEEKLY;BYDAY=MO')
  })

  it('names the declared-zone weekday in BYDAY when DTSTART falls on the previous UTC day', () => {
    const rrule = buildZonedWeeklyRrule(MONDAY, '08:00', '12:00', 'Pacific/Auckland', FROM_WINTER)
    expect(rrule).toBe('DTSTART:20260118T190000Z\nDURATION:PT4H\nRRULE:FREQ=WEEKLY;BYDAY=MO')
  })

  it('rejects an empty or invalid window', () => {
    expect(buildZonedWeeklyRrule(MONDAY, '17:00', '09:00', 'Europe/Warsaw', FROM_WINTER)).toBeNull()
    expect(buildZonedWeeklyRrule(MONDAY, '09:00', '09:00', 'Europe/Warsaw', FROM_WINTER)).toBeNull()
    expect(buildZonedWeeklyRrule(MONDAY, '25:00', '26:00', 'Europe/Warsaw', FROM_WINTER)).toBeNull()
  })
})

describe('resolveRuleWallWindow', () => {
  it.each([
    ['Europe/Warsaw', FROM_WINTER],
    ['Europe/Warsaw', FROM_SUMMER],
    ['Asia/Kolkata', FROM_WINTER],
    ['Pacific/Auckland', FROM_WINTER],
    ['America/Los_Angeles', FROM_SUMMER],
  ])('reads a %s weekly window back as written (from %s)', (timezone, from) => {
    const rrule = buildZonedWeeklyRrule(MONDAY, '08:00', '12:30', timezone, from)
    expect(rrule).not.toBeNull()
    const window = resolveRuleWallWindow({ id: 'rule-1', rrule: rrule as string, timezone })
    expect(window).toMatchObject({ repeat: 'weekly', weekday: MONDAY, start: '08:00', end: '12:30' })
  })

  it('reads a date-specific window on its declared-zone date', () => {
    const window = resolveRuleWallWindow({
      id: 'rule-2',
      rrule: 'DTSTART:20260614T220000Z\nDURATION:PT2H\nRRULE:FREQ=DAILY;COUNT=1',
      timezone: 'Europe/Warsaw',
    })
    expect(window).toEqual({ repeat: 'once', weekday: MONDAY, dateKey: '2026-06-15', start: '00:00', end: '02:00' })
  })

  it('reads an unresolvable zone as UTC, matching the server expander', () => {
    const window = resolveRuleWallWindow({
      id: 'rule-3',
      rrule: 'DTSTART:20260119T080000Z\nDURATION:PT8H\nRRULE:FREQ=WEEKLY;BYDAY=MO',
      timezone: 'Europe/Warszawa',
    })
    expect(window).toMatchObject({ weekday: MONDAY, start: '08:00', end: '16:00' })
  })
})
