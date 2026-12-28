import { createMoney, restoreMoney } from '@open-mercato/shared/lib/money'
import {
  EMPTY_TURNOVER,
  asOfWindow,
  assertBalanceWindow,
  computeAccountFigures,
  formatCanonicalAmount,
  isIsoDate,
  resolveReportCurrency,
  signedBalance,
  serializeReportMoney,
} from '../accountBalances'

const currency = restoreMoney({ amount: '0', currencyCode: 'PLN', currencyDecimalPlaces: 2 }).currency
const money = (amount: string) => createMoney(amount, currency)

describe('resolveReportCurrency', () => {
  const scope = { tenantId: 'tenant', organizationId: 'org' }
  const read = (rows: object[]) => {
    const container = {} as Parameters<typeof resolveReportCurrency>[0]
    const em = { execute: jest.fn().mockResolvedValue(rows) } as unknown as Parameters<typeof resolveReportCurrency>[1]
    return resolveReportCurrency(container, em, scope, 'base-id')
  }

  it('uses the fenced inactive currency precision for existing history', async () => {
    await expect(read([{ code: 'PLN', decimal_places: 2, is_active: false }])).resolves.toEqual(currency)
  })

  it('rejects a missing or invalid currency snapshot', async () => {
    await expect(read([])).resolves.toBeNull()
    await expect(read([{ code: '', decimal_places: 2, is_active: false }])).resolves.toBeNull()
  })
})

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

describe('serializeReportMoney', () => {
  it.each(['0.0000', '-10.5000', '2999999999999999.9997'])('preserves %s with its currency', (amount) => {
    expect(serializeReportMoney(money(amount))).toEqual({ amount, currencyCode: 'PLN' })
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
    expect(computeAccountFigures(turnover, 'DEBIT', currency)).toEqual({
      openingBalance: money('749.5000'),
      periodDebit: money('300.1234'),
      periodCredit: money('50.0000'),
      ytdDebit: money('800.1234'),
      ytdCredit: money('150.0000'),
      closingBalance: money('999.6234'),
    })
  })

  it('flips the opening and closing sign for a CREDIT account but keeps turnover unsigned', () => {
    expect(computeAccountFigures(turnover, 'CREDIT', currency)).toEqual({
      openingBalance: money('-749.5000'),
      periodDebit: money('300.1234'),
      periodCredit: money('50.0000'),
      ytdDebit: money('800.1234'),
      ytdCredit: money('150.0000'),
      closingBalance: money('-999.6234'),
    })
  })

  it('reports zeros for an account without lines', () => {
    expect(computeAccountFigures(EMPTY_TURNOVER, 'DEBIT', currency)).toEqual({
      openingBalance: money('0.0000'),
      periodDebit: money('0.0000'),
      periodCredit: money('0.0000'),
      ytdDebit: money('0.0000'),
      ytdCredit: money('0.0000'),
      closingBalance: money('0.0000'),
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
