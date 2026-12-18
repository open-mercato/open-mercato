import { formatDateTime } from '../components/format'

describe('data_exit formatDateTime', () => {
  it('formats timestamps with the supplied tenant display settings', () => {
    const formatted = formatDateTime('2026-07-12T22:30:00.000Z', 'en', {
      locale: 'en-GB',
      dateFormat: 'dd.MM.yyyy',
      dateTimeFormat: "yyyy-MM-dd HH:mm 'DE'",
      timeFormat: 'HH:mm',
      timeZone: 'Pacific/Kiritimati',
    })
    expect(formatted).toBe('2026-07-13 12:30 DE')
  })

  it('returns em-dash for null or invalid timestamps', () => {
    expect(formatDateTime(null)).toBe('—')
    expect(formatDateTime('not-a-timestamp')).toBe('—')
  })
})
