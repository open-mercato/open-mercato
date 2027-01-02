import {
  buildTrialBalanceRows,
  classifyTrialBalanceFailure,
  countTrialBalanceAccounts,
  defaultReportPeriod,
  formatReportAmount,
  normalizeTrialBalancePage,
  periodsOfOrganization,
  type TrialBalanceResponsePage,
  type TrialBalanceApiRow,
} from '../trialBalanceView'

const figures = {
  openingBalance: '0.0000',
  periodDebit: '0.0000',
  periodCredit: '0.0000',
  ytdDebit: '0.0000',
  ytdCredit: '0.0000',
  closingBalance: '0.0000',
}

const typeRow = (typeId: string, number: string, name: string, extra: Partial<TrialBalanceApiRow> = {}): TrialBalanceApiRow => ({
  rowKind: 'type', accountTypeId: typeId, accountTypeNumber: number, accountId: null, accountNumber: null,
  description: name, normalBalance: 'DEBIT', ...figures, ...extra,
})
const accountRow = (typeId: string, number: string, id: string, extra: Partial<TrialBalanceApiRow> = {}): TrialBalanceApiRow => ({
  rowKind: 'account', accountTypeId: typeId, accountTypeNumber: number.split('-')[0], accountId: id, accountNumber: number,
  description: `Account ${number}`, normalBalance: 'DEBIT', ...figures, ...extra,
})

describe('formatReportAmount', () => {
  it('keeps exact values with grouping and two to four decimals', () => {
    expect(formatReportAmount('1234567.5000', 'en')).toBe('1,234,567.50')
    expect(formatReportAmount('0.0017', 'en')).toBe('0.0017')
    expect(formatReportAmount('-12.3400', 'en')).toBe('-12.34')
    expect(formatReportAmount('99999999999999.9999', 'en')).toBe('99,999,999,999,999.9999')
  })

  it('uses the locale separators', () => {
    expect(formatReportAmount('18450.0000', 'pl').replace(/\s/g, ' ')).toBe('18 450,00')
    expect(formatReportAmount('18450.0000', 'de')).toBe('18.450,00')
  })
})

describe('buildTrialBalanceRows', () => {
  it('nests accounts under their type row and counts them', () => {
    const rows = buildTrialBalanceRows([
      typeRow('t1', '101', 'Kasa', { periodDebit: '10.0000' }),
      accountRow('t1', '101-1', 'a1', { periodDebit: '4.0000' }),
      accountRow('t1', '101-2', 'a2', { periodDebit: '6.0000' }),
      typeRow('t2', '202', 'Dostawcy'),
      accountRow('t2', '202-1', 'a3'),
    ])
    expect(rows.map((row) => [row.label, row.accountCount, row.periodDebit])).toEqual([
      ['101 Kasa', 2, '10.0000'],
      ['202 Dostawcy', 1, '0.0000'],
    ])
    expect(rows[0].subRows.map((row) => row.label)).toEqual(['101-1 Account 101-1', '101-2 Account 101-2'])
    expect(countTrialBalanceAccounts(rows)).toBe(3)
  })

  it('joins a type whose accounts continue on the next page', () => {
    const rows = buildTrialBalanceRows([
      typeRow('t1', '101', 'Kasa'),
      accountRow('t1', '101-1', 'a1'),
      accountRow('t1', '101-2', 'a2'),
    ].concat([accountRow('t1', '101-3', 'a3')]))
    expect(rows).toHaveLength(1)
    expect(rows[0].accountCount).toBe(3)
  })
})

describe('classifyTrialBalanceFailure', () => {
  it('maps the route codes', () => {
    expect(classifyTrialBalanceFailure(409, { error: 'report_changed' })).toBe('report_changed')
    expect(classifyTrialBalanceFailure(503, { error: 'reporting_not_activated' })).toBe('reporting_not_activated')
    expect(classifyTrialBalanceFailure(422, { error: 'go_live_reporting_unsupported' })).toBe('go_live_reporting_unsupported')
    expect(classifyTrialBalanceFailure(422, { error: 'report_future_date_unsupported' })).toBe('report_future_date_unsupported')
    expect(classifyTrialBalanceFailure(422, { error: 'accounting_policy_unavailable' })).toBe('accounting_policy_unavailable')
    expect(classifyTrialBalanceFailure(400, { error: 'organization_required' })).toBe('organization_required')
    expect(classifyTrialBalanceFailure(403, null)).toBe('forbidden')
    expect(classifyTrialBalanceFailure(500, { error: 'internal_error' })).toBe('failed')
  })
})

describe('periodsOfOrganization', () => {
  it('keeps only the periods of the reported organization', () => {
    const periods = [
      { id: 'a-mar', organizationId: 'org-a', startDate: '2026-03-01', endDate: '2026-03-31', isLocked: true },
      { id: 'b-mar', organizationId: 'org-b', startDate: '2026-03-01', endDate: '2026-03-31', isLocked: false },
      { id: 'b-apr', organizationId: 'org-b', startDate: '2026-04-01', endDate: '2026-04-30', isLocked: false },
    ]
    expect(periodsOfOrganization(periods, 'org-b').map((period) => period.id)).toEqual(['b-mar', 'b-apr'])
    expect(periodsOfOrganization(periods, 'org-c')).toEqual([])
  })
})

describe('defaultReportPeriod', () => {
  const periods = [
    { id: 'aug', organizationId: 'org', startDate: '2026-08-01', endDate: '2026-08-31', isLocked: true },
    { id: 'oct', organizationId: 'org', startDate: '2026-10-01', endDate: '2026-10-31', isLocked: false },
    { id: 'sep', organizationId: 'org', startDate: '2026-09-01', endDate: '2026-09-30', isLocked: false },
  ]
  it('opens on the latest period that has ended, today included', () => {
    expect(defaultReportPeriod(periods, '2026-10-15')?.id).toBe('sep')
    expect(defaultReportPeriod(periods, '2026-10-31')?.id).toBe('oct')
  })
  it('falls back to the latest period when none has ended', () => {
    expect(defaultReportPeriod(periods, '2026-01-01')?.id).toBe('oct')
    expect(defaultReportPeriod([], '2026-01-01')).toBeNull()
  })
})

describe('normalizeTrialBalancePage', () => {
  const money = (amount: string) => ({ amount, currencyCode: 'PLN' })
  const responsePage = (closing: unknown): TrialBalanceResponsePage => ({
    periodId: 'p1', periodStart: '2026-09-01', periodEnd: '2026-09-30', fiscalYearStart: '2026-01-01', fiscalYearEnd: '2026-12-31',
    currencyId: 'pln', reportVersion: 'v1', zeroSumCheck: true, page: 1, totalPages: 1,
    totals: { periodDebit: money('250.1234'), periodCredit: money('250.1234'), ytdDebit: money('1250.1234'), ytdCredit: money('1250.1234') },
    rows: [{
      rowKind: 'account', accountTypeId: 't1', accountTypeNumber: '101', accountId: 'a1', accountNumber: '101-1', description: null, normalBalance: 'DEBIT',
      openingBalance: money('1000.0000'), periodDebit: money('250.1234'), periodCredit: money('0.0000'),
      ytdDebit: money('1250.1234'), ytdCredit: money('0.0000'), closingBalance: closing as { amount: string; currencyCode: string },
    }],
  })

  it('reads every report Money amount as an exact decimal string', () => {
    const page = normalizeTrialBalancePage(responsePage(money('1250.1234')))
    expect(page?.totals).toEqual({ periodDebit: '250.1234', periodCredit: '250.1234', ytdDebit: '1250.1234', ytdCredit: '1250.1234' })
    expect(page?.rows[0]).toMatchObject({ openingBalance: '1000.0000', periodDebit: '250.1234', closingBalance: '1250.1234', accountNumber: '101-1' })
  })

  it('refuses a page with an amount that is not report Money', () => {
    expect(normalizeTrialBalancePage(responsePage('1250.1234'))).toBeNull()
  })
})
