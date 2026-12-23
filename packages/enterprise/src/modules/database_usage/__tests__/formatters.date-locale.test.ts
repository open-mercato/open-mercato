import { formatSnapshotTimestamp } from '../components/formatters'

describe('database_usage formatSnapshotTimestamp', () => {
  it('formats snapshot timestamps using tenant display settings', () => {
    expect(
      formatSnapshotTimestamp('2026-07-12T22:30:00.000Z', 'en', {
        locale: 'en-GB',
        dateFormat: 'dd.MM.yyyy',
        dateTimeFormat: "yyyy-MM-dd HH:mm 'DBU'",
        timeFormat: 'HH:mm',
        timeZone: 'Pacific/Kiritimati',
      }),
    ).toBe('2026-07-13 12:30 DBU')
  })

  it('returns em-dash for null or invalid input', () => {
    expect(formatSnapshotTimestamp(null)).toBe('—')
    expect(formatSnapshotTimestamp('invalid')).toBe('—')
  })
})
