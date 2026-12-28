import { createMoney, restoreMoney } from '@open-mercato/shared/lib/money'
import {
  assembleTrialBalanceRows,
  isChartConsistent,
  isGoLiveReportable,
  isZeroSum,
  resolveFiscalYear,
  type ChartAccount,
  type ChartType,
} from '../trialBalanceRules'
import { EMPTY_TURNOVER, type AccountTurnoverUnits } from '../accountBalances'

const currency = restoreMoney({ amount: '0', currencyCode: 'PLN', currencyDecimalPlaces: 2 }).currency
const money = (amount: string) => createMoney(amount, currency)

const months = (year: number, from: number, count: number, prefix = 'p') =>
  Array.from({ length: count }, (_, index) => {
    const start = new Date(Date.UTC(year, from - 1 + index, 1))
    const end = new Date(Date.UTC(year, from + index, 0))
    return { id: `${prefix}${index}`, startDate: start.toISOString().slice(0, 10), endDate: end.toISOString().slice(0, 10) }
  })

const units = (value: number) => BigInt(Math.round(value * 10000))
const turnover = (partial: Partial<Record<keyof AccountTurnoverUnits, number>>): AccountTurnoverUnits => ({
  ...EMPTY_TURNOVER,
  ...Object.fromEntries(Object.entries(partial).map(([key, value]) => [key, units(value as number)])),
})

describe('resolveFiscalYear', () => {
  it('resolves a calendar year from monthly periods', () => {
    expect(resolveFiscalYear(months(2026, 1, 12), 'p4')).toEqual({ startDate: '2026-01-01', endDate: '2026-12-31' })
  })

  it('splits a multi-year contiguous run into 12-month years from the run start', () => {
    const periods = months(2025, 1, 24)
    expect(resolveFiscalYear(periods, 'p13')).toEqual({ startDate: '2026-01-01', endDate: '2026-12-31' })
  })

  it('supports a non-calendar year anchored on the first period', () => {
    expect(resolveFiscalYear(months(2025, 7, 12), 'p8')).toEqual({ startDate: '2025-07-01', endDate: '2026-06-30' })
  })

  it('starts a new run after a gap', () => {
    const periods = [...months(2025, 1, 3, 'a'), ...months(2025, 6, 3, 'b')]
    expect(resolveFiscalYear(periods, 'b1')).toEqual({ startDate: '2025-06-01', endDate: '2026-05-31' })
  })

  it('accepts a quarterly period inside the year', () => {
    const periods = [
      { id: 'q1', startDate: '2026-01-01', endDate: '2026-03-31' },
      { id: 'q2', startDate: '2026-04-01', endDate: '2026-06-30' },
    ]
    expect(resolveFiscalYear(periods, 'q2')).toEqual({ startDate: '2026-01-01', endDate: '2026-12-31' })
  })

  it.each([
    ['unknown target', months(2026, 1, 3), 'missing'],
    ['overlap', [...months(2026, 1, 2), { id: 'x', startDate: '2026-01-15', endDate: '2026-02-14' }], 'p0'],
    ['run not on a first of month', [{ id: 'm', startDate: '2026-01-15', endDate: '2026-02-14' }], 'm'],
    ['period crossing a 12-month boundary', [...months(2025, 1, 11), { id: 'long', startDate: '2025-12-01', endDate: '2026-01-31' }], 'long'],
  ])('returns null for %s', (_label, periods, target) => {
    expect(resolveFiscalYear(periods, target)).toBeNull()
  })
})

describe('isGoLiveReportable', () => {
  it('refuses the period containing go-live and earlier periods', () => {
    expect(isGoLiveReportable('2026-01-15', '2026-01-01')).toBe(false)
    expect(isGoLiveReportable('2026-01-01', '2026-01-01')).toBe(false)
    expect(isGoLiveReportable('2026-01-15', '2025-12-01')).toBe(false)
  })

  it('allows a later period of the same fiscal year', () => {
    expect(isGoLiveReportable('2026-01-15', '2026-02-01')).toBe(true)
  })

  it('refuses everything without any posting', () => {
    expect(isGoLiveReportable(null, '2026-02-01')).toBe(false)
  })
})

describe('assembleTrialBalanceRows', () => {
  const types: ChartType[] = [
    { id: 't8', number: '801', name: 'Capital', normalBalance: 'CREDIT' },
    { id: 't1', number: '101', name: 'Cash', normalBalance: 'DEBIT' },
  ]
  const accounts: ChartAccount[] = [
    { id: 'a2', number: '101-10', description: 'Petty cash', accountTypeId: 't1' },
    { id: 'a1', number: '101-2', description: 'Main cash', accountTypeId: 't1' },
    { id: 'a3', number: '801-1', description: 'Share capital', accountTypeId: 't8' },
  ]
  const turnovers = new Map([
    ['a1', turnover({ openingDebit: 100, periodDebit: 20, periodCredit: 5, ytdDebit: 120, ytdCredit: 5 })],
    ['a2', turnover({ periodDebit: 1.5 })],
    ['a3', turnover({ openingCredit: 100, periodCredit: 16.5, ytdCredit: 116.5 })],
  ])

  it('orders each type before its accounts and numbers naturally', () => {
    const rows = assembleTrialBalanceRows(types, accounts, turnovers, currency)
    expect(rows.map((row) => [row.rowKind, row.accountNumber ?? row.accountTypeNumber])).toEqual([
      ['type', '101'], ['account', '101-2'], ['account', '101-10'],
      ['type', '801'], ['account', '801-1'],
    ])
  })

  it('makes a type row the sum of its accounts without counting anything twice', () => {
    const rows = assembleTrialBalanceRows(types, accounts, turnovers, currency)
    const cashType = rows[0]
    expect(cashType).toMatchObject({
      openingBalance: money('100.0000'), periodDebit: money('21.5000'), periodCredit: money('5.0000'),
      ytdDebit: money('120.0000'), ytdCredit: money('5.0000'), closingBalance: money('116.5000'), parentAccountId: null, accountId: null,
    })
    const accountRows = rows.filter((row) => row.rowKind === 'account')
    const sum = (key: 'periodDebit' | 'periodCredit') =>
      accountRows.reduce((total, row) => total + BigInt(row[key].amount.toFixed(4).replace('.', '')), BigInt(0))
    expect(sum('periodDebit')).toBe(sum('periodCredit'))
  })

  it('shows a CREDIT-normal type and account positive on the credit side', () => {
    const rows = assembleTrialBalanceRows(types, accounts, turnovers, currency)
    expect(rows[3]).toMatchObject({ rowKind: 'type', openingBalance: money('100.0000'), closingBalance: money('116.5000') })
    expect(rows[4]).toMatchObject({ rowKind: 'account', accountId: 'a3', closingBalance: money('116.5000') })
  })

  it('keeps empty types and accounts with zero figures', () => {
    const rows = assembleTrialBalanceRows([{ id: 't9', number: '900', name: 'Empty', normalBalance: 'DEBIT' }], [], new Map(), currency)
    expect(rows).toHaveLength(1)
    expect(rows[0].closingBalance).toEqual(money('0.0000'))
  })
})

describe('isChartConsistent and isZeroSum', () => {
  const types: ChartType[] = [{ id: 't1', number: '101', name: 'Cash', normalBalance: 'DEBIT' }]
  const accounts: ChartAccount[] = [{ id: 'a1', number: '101-1', description: null, accountTypeId: 't1' }]
  const totals = turnover({ periodDebit: 10, periodCredit: 10 })

  it('accepts postings that all land on live accounts and add up to the journal', () => {
    expect(isChartConsistent(types, accounts, new Map([['a1', totals]]), totals)).toBe(true)
  })

  it('rejects postings on an account missing from the chart', () => {
    expect(isChartConsistent(types, accounts, new Map([['ghost', totals]]), totals)).toBe(false)
  })

  it('rejects an account whose type is missing', () => {
    expect(isChartConsistent([], accounts, new Map(), EMPTY_TURNOVER)).toBe(false)
  })

  it('rejects rows that do not add up to the journal totals', () => {
    expect(isChartConsistent(types, accounts, new Map([['a1', totals]]), turnover({ periodDebit: 11, periodCredit: 10 }))).toBe(false)
  })

  it('checks debits equal credits for opening, period and year to date', () => {
    expect(isZeroSum(totals)).toBe(true)
    expect(isZeroSum(turnover({ ytdDebit: 1 }))).toBe(false)
    expect(isZeroSum(turnover({ openingCredit: 1 }))).toBe(false)
  })
})
