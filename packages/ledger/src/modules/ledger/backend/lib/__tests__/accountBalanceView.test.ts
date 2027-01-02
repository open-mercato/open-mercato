import {
  accountBalanceFromResponse,
  accountBalancePrecondition,
  fromIsoDay,
  maxBalanceDay,
  toIsoDay,
} from '../accountBalanceView'

describe('accountBalancePrecondition', () => {
  const base = { canViewReports: true, selectedOrganizationId: 'org-a', accountOrganizationId: 'org-a' }

  it('hides the panel without ledger.reports.view', () => {
    expect(accountBalancePrecondition({ ...base, canViewReports: false })).toEqual({ kind: 'hidden' })
  })

  it('waits while the backend chrome loads', () => {
    expect(accountBalancePrecondition({ ...base, selectedOrganizationId: undefined })).toEqual({ kind: 'loading' })
  })

  it('asks for one organization under "All organizations"', () => {
    expect(accountBalancePrecondition({ ...base, selectedOrganizationId: null })).toEqual({ kind: 'organization_required' })
  })

  it('does not ask for an account of another organization than the selected one', () => {
    expect(accountBalancePrecondition({ ...base, selectedOrganizationId: 'org-b' })).toEqual({ kind: 'other_organization' })
  })

  it('lets the request go for an account of the selected organization', () => {
    expect(accountBalancePrecondition(base)).toBeNull()
  })
})

describe('accountBalanceFromResponse', () => {
  it('200 with the balance is available', () => {
    expect(accountBalanceFromResponse(200, { balance: { amount: '70.1233', currencyCode: 'PLN' }, asOf: '2026-12-02', currencyId: 'cur-1' }))
      .toEqual({ kind: 'available', balance: '70.1233', asOf: '2026-12-02', currencyId: 'cur-1' })
  })

  it('200 with a bare decimal string instead of Money is a failure', () => {
    expect(accountBalanceFromResponse(200, { balance: '70.1233', asOf: '2026-12-02', currencyId: 'cur-1' })).toEqual({ kind: 'failed' })
  })

  it('200 without the figures is a failure', () => {
    expect(accountBalanceFromResponse(200, { asOf: '2026-12-02' })).toEqual({ kind: 'failed' })
  })

  it.each([
    [503, 'reporting_not_activated'],
    [503, 'report_hierarchy_invalid'],
    [422, 'report_future_date_unsupported'],
    [422, 'accounting_policy_unavailable'],
    [404, 'account_not_found'],
    [400, 'invalid_input'],
  ])('%s %s is a problem with the route message', (status, error) => {
    expect(accountBalanceFromResponse(status, { error, message: 'Translated message' }))
      .toEqual({ kind: 'problem', problem: error, message: 'Translated message' })
  })

  it('400 organization_required asks for one organization', () => {
    expect(accountBalanceFromResponse(400, { error: 'organization_required' })).toEqual({ kind: 'organization_required' })
  })

  it('403 is forbidden', () => {
    expect(accountBalanceFromResponse(403, null)).toEqual({ kind: 'forbidden' })
  })

  it('500 and unknown errors fail', () => {
    expect(accountBalanceFromResponse(500, { error: 'internal_error' })).toEqual({ kind: 'failed' })
    expect(accountBalanceFromResponse(0, null)).toEqual({ kind: 'failed' })
  })
})

describe('toIsoDay / fromIsoDay', () => {
  it('round-trips a local calendar day', () => {
    const day = fromIsoDay('2026-02-28') as Date
    expect(day.getFullYear()).toBe(2026)
    expect(day.getMonth()).toBe(1)
    expect(day.getDate()).toBe(28)
    expect(toIsoDay(day)).toBe('2026-02-28')
  })

  it('rejects a malformed day', () => {
    expect(fromIsoDay('2026-2-28')).toBeNull()
  })
})

describe('maxBalanceDay', () => {
  it.each([
    ['late evening UTC (already the next day in Warsaw)', '2026-12-02T23:30:00Z', '2026-12-02'],
    ['just after midnight UTC (still the previous day in New York)', '2026-12-03T00:30:00Z', '2026-12-03'],
    ['midday', '2026-06-30T12:00:00Z', '2026-06-30'],
  ])('is the UTC calendar day at %s', (_case, now, expected) => {
    expect(toIsoDay(maxBalanceDay(new Date(now)))).toBe(expected)
  })
})
