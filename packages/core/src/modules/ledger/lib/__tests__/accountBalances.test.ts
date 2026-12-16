import {
  EMPTY_TURNOVER,
  asOfWindow,
  assertBalanceWindow,
  computeAccountFigures,
  formatCanonicalAmount,
  isIsoDate,
  signedBalance,
} from '../accountBalances'

const units = (value: string) => {
  const [whole, fraction = ''] = value.replace('-', '').split('.')
  const magnitude = BigInt(whole) * BigInt(10000) + BigInt(fraction.padEnd(4, '0'))
  return value.startsWith('-') ? -magnitude : magnitude
}

describe('formatCanonicalAmount', () => {
  it.each([
    ['0', '0.0000'],
    ['1', '0.0001'],
    ['12345', '1.2345'],
    ['-12345', '-1.2345'],
    ['-1', '-0.0001'],
    ['100000000', '10000.0000'],
  ])('formats %s units as %s', (input, expected) => {
    expect(formatCanonicalAmount(BigInt(input))).toBe(expected)
  })

  it('never emits a negative zero', () => {
    expect(formatCanonicalAmount(-BigInt(0))).toBe('0.0000')
  })

  it('keeps every digit of sums beyond numeric(19,4) and Number precision', () => {
    const huge = units('999999999999999.9999') * BigInt(3)
    expect(formatCanonicalAmount(huge)).toBe('2999999999999999.9997')
  })
})

describe('signedBalance', () => {
  it('is debit minus credit on a DEBIT-normal account', () => {
    expect(signedBalance(units('100'), units('30'), 'DEBIT')).toBe(units('70'))
  })

  it('is credit minus debit on a CREDIT-normal account', () => {
    expect(signedBalance(units('100'), units('30'), 'CREDIT')).toBe(units('-70'))
  })
})

describe('computeAccountFigures', () => {
  const turnover = {
    openingDebit: units('1000'),
    openingCredit: units('250.5'),
    periodDebit: units('300.1234'),
    periodCredit: units('50'),
    ytdDebit: units('800.1234'),
    ytdCredit: units('150'),
  }

  it('derives opening, period, year-to-date and closing figures for a DEBIT account', () => {
    expect(computeAccountFigures(turnover, 'DEBIT')).toEqual({
      openingBalance: '749.5000',
      periodDebit: '300.1234',
      periodCredit: '50.0000',
      ytdDebit: '800.1234',
      ytdCredit: '150.0000',
      closingBalance: '999.6234',
    })
  })

  it('flips the opening and closing sign for a CREDIT account but keeps turnover unsigned', () => {
    expect(computeAccountFigures(turnover, 'CREDIT')).toEqual({
      openingBalance: '-749.5000',
      periodDebit: '300.1234',
      periodCredit: '50.0000',
      ytdDebit: '800.1234',
      ytdCredit: '150.0000',
      closingBalance: '-999.6234',
    })
  })

  it('reports zeros for an account without lines', () => {
    expect(computeAccountFigures(EMPTY_TURNOVER, 'DEBIT')).toEqual({
      openingBalance: '0.0000',
      periodDebit: '0.0000',
      periodCredit: '0.0000',
      ytdDebit: '0.0000',
      ytdCredit: '0.0000',
      closingBalance: '0.0000',
    })
  })
})

describe('balance windows', () => {
  it('accepts only real calendar dates', () => {
    expect(isIsoDate('2026-02-28')).toBe(true)
    expect(isIsoDate('2028-02-29')).toBe(true)
    expect(isIsoDate('2026-02-29')).toBe(false)
    expect(isIsoDate('2026-13-01')).toBe(false)
    expect(isIsoDate('2026-1-01')).toBe(false)
    expect(isIsoDate('2026-01-01T00:00:00Z')).toBe(false)
  })

  it('requires yearStart <= periodStart <= periodEnd', () => {
    expect(() => assertBalanceWindow({ yearStart: '2026-01-01', periodStart: '2026-03-01', periodEnd: '2026-03-31' })).not.toThrow()
    expect(() => assertBalanceWindow({ yearStart: '2026-04-01', periodStart: '2026-03-01', periodEnd: '2026-03-31' })).toThrow('[internal]')
    expect(() => assertBalanceWindow({ yearStart: '2026-01-01', periodStart: '2026-04-01', periodEnd: '2026-03-31' })).toThrow('[internal]')
    expect(() => assertBalanceWindow({ yearStart: 'x', periodStart: '2026-04-01', periodEnd: '2026-04-30' })).toThrow('[internal]')
  })

  it('builds an as-of window that ends on the requested day', () => {
    expect(asOfWindow('2026-05-31')).toEqual({ yearStart: '2026-05-31', periodStart: '2026-05-31', periodEnd: '2026-05-31' })
  })
})
