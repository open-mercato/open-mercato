import { dayKeyOf, dayLabelOf, previousCalendarDay } from '../backend/processes/[id]/dayHelpers'
import type { DisplaySettings } from '@open-mercato/ui/primitives/date-format'

const t = ((key: string) => key) as unknown as Parameters<typeof dayLabelOf>[1]

const SETTINGS: DisplaySettings = {
  locale: 'en-GB',
  dateFormat: "dd.MM.yyyy 'PROC'",
  dateTimeFormat: 'yyyy-MM-dd HH:mm',
  timeFormat: 'HH:mm',
  timeZone: 'Pacific/Kiritimati',
}

describe('process timeline day helpers', () => {
  describe('dayKeyOf', () => {
    it('returns the calendar day in the configured display timezone for instants', () => {
      // 2026-07-12T22:30:00.000Z is 2026-07-13 in Pacific/Kiritimati (UTC+14) and 2026-07-12 in America/New_York
      expect(dayKeyOf('2026-07-12T22:30:00.000Z', 'Pacific/Kiritimati')).toBe('2026-07-13')
      expect(dayKeyOf('2026-07-12T22:30:00.000Z', 'America/New_York')).toBe('2026-07-12')
    })

    it('keeps bare calendar dates unshifted in every timezone', () => {
      expect(dayKeyOf('2026-07-12', 'America/New_York')).toBe('2026-07-12')
      expect(dayKeyOf('2026-07-12', 'Pacific/Kiritimati')).toBe('2026-07-12')
    })

    it('handles null, empty, and unparseable values safely', () => {
      expect(dayKeyOf(null, 'UTC')).toBe('')
      expect(dayKeyOf('   ', 'UTC')).toBe('')
      expect(dayKeyOf('not-a-date-extra', 'UTC')).toBe('not-a-date')
    })
  })

  describe('previousCalendarDay', () => {
    it('steps back across month, leap-year, and year boundaries without 24h DST drift', () => {
      expect(previousCalendarDay('2026-01-01')).toBe('2025-12-31')
      expect(previousCalendarDay('2026-03-01')).toBe('2026-02-28')
      expect(previousCalendarDay('2024-03-01')).toBe('2024-02-29')
      expect(previousCalendarDay('2026-03-09')).toBe('2026-03-08')
      expect(previousCalendarDay('2026-11-02')).toBe('2026-11-01')
    })
  })

  describe('dayLabelOf', () => {
    it('labels today, yesterday (even on DST spring-forward), and formats older dates using tenant settings', () => {
      // 2026-03-09 00:30 EDT = 2026-03-09T04:30:00.000Z (23h day just passed in America/New_York)
      const nySettings: DisplaySettings = { ...SETTINGS, timeZone: 'America/New_York' }
      const now = new Date('2026-03-09T04:30:00.000Z')
      expect(dayLabelOf('2026-03-09', t, 'en', nySettings, now)).toBe('agent_orchestrator.process.today')
      expect(dayLabelOf('2026-03-08', t, 'en', nySettings, now)).toBe('agent_orchestrator.process.yesterday')
      expect(dayLabelOf('2026-03-05', t, 'en', nySettings, now)).toBe('05.03.2026 PROC')
    })
  })
})
