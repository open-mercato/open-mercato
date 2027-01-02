import { entryBalance, findPeriodForDate, formatLongDate, formatPeriodLabel } from '../journalEntryDetail'

const periods = [
  { id: 'p1', organizationId: 'org-a', startDate: '2026-08-01', endDate: '2026-08-31', isLocked: true },
  { id: 'p2', organizationId: 'org-a', startDate: '2026-09-01', endDate: '2026-09-30', isLocked: false },
]

describe('findPeriodForDate', () => {
  it('finds the period containing the date, boundaries included', () => {
    expect(findPeriodForDate(periods, '2026-09-01', 'org-a')?.id).toBe('p2')
    expect(findPeriodForDate(periods, '2026-08-31', 'org-a')?.id).toBe('p1')
    expect(findPeriodForDate(periods, '2026-09-25T10:00:00.000Z', 'org-a')?.id).toBe('p2')
  })

  it('uses only the periods of the entry organization', () => {
    const twoOrganizations = [
      { id: 'a-mar', organizationId: 'org-a', startDate: '2026-03-01', endDate: '2026-03-31', isLocked: true },
      { id: 'b-mar', organizationId: 'org-b', startDate: '2026-03-15', endDate: '2026-03-31', isLocked: false },
    ]
    expect(findPeriodForDate(twoOrganizations, '2026-03-20', 'org-b')?.id).toBe('b-mar')
    expect(findPeriodForDate(twoOrganizations, '2026-03-20', 'org-a')?.id).toBe('a-mar')
    expect(findPeriodForDate(twoOrganizations, '2026-03-05', 'org-b')).toBeNull()
  })

  it('returns null outside every period', () => {
    expect(findPeriodForDate(periods, '2026-10-01', 'org-a')).toBeNull()
  })
})

describe('entryBalance', () => {
  it('sums debit and credit exactly', () => {
    const balance = entryBalance([
      { debit: '0.1000', credit: '0' },
      { debit: '0.2000', credit: '0' },
      { debit: '0', credit: '0.3000' },
    ])
    expect(balance).toEqual({ debit: BigInt(3000), credit: BigInt(3000), difference: BigInt(0), balanced: true })
  })

  it('reports the signed difference of an unbalanced entry', () => {
    const balance = entryBalance([
      { debit: '100.0000', credit: '0' },
      { debit: '0', credit: '99.9999' },
    ])
    expect(balance.difference).toBe(BigInt(1))
    expect(balance.balanced).toBe(false)
  })
})

describe('date labels', () => {
  it('formats a calendar date in the locale regardless of time zone', () => {
    expect(formatLongDate('2026-09-25', 'pl')).toBe('25 września 2026')
    expect(formatLongDate('2026-09-25', 'en')).toBe('September 25, 2026')
    expect(formatLongDate('2026-09-25T23:30:00.000Z', 'en')).toBe('September 25, 2026')
  })

  it('names a calendar-month period by its month', () => {
    expect(formatPeriodLabel(periods[1], 'en')).toBe('September 2026')
    expect(formatPeriodLabel(periods[1], 'pl').toLowerCase()).toBe('wrzesień 2026')
  })

  it('shows the range of a period that is not a calendar month', () => {
    expect(formatPeriodLabel({ id: 'q', startDate: '2026-07-01', endDate: '2026-09-30', isLocked: false }, 'en'))
      .toBe('July 1, 2026 – September 30, 2026')
  })
})
