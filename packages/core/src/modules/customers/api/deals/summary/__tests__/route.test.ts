/** @jest-environment node */

import {
  averageAmountExact,
  computeDelta,
  convertSumsToBase,
  dominantCurrencyAmount,
  sumsByCurrency,
  getPreviousQuarterWindow,
  getQuarterWindow,
  getTrailingMonths,
} from '../../../../lib/dealsMetrics'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const ownerA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ownerB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const executeMock = jest.fn()
const getRatesMock = jest.fn()
const ratesForOrganization = jest.fn((_organizationId: string) => new Map())
const storedRatesMock = jest.fn(async (params: { requests: Array<{ organizationId: string }> }) =>
  new Map(params.requests.map(({ organizationId }) => [organizationId, ratesForOrganization(organizationId)])),
)
const resolveBaseCurrencyMock = jest.fn()
const getAuthFromRequestMock = jest.fn()
const resolveDealStatusVocabularyMock = jest.fn()
const resolveOrganizationScopeForRequestMock = jest.fn()

const em = {
  getConnection: () => ({ execute: executeMock }),
  getKysely: () => ({}),
}

let exchangeRateServiceStub: Record<string, unknown> = {}

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return em
    if (name === 'exchangeRateService') return exchangeRateServiceStub
    if (name === 'baseCurrencyService') return { resolveBaseCurrency: resolveBaseCurrencyMock }
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequestMock(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeForRequestMock(...args),
}))

jest.mock('../../../../lib/dealStatusVocabulary', () => ({
  resolveDealStatusVocabulary: (...args: unknown[]) => resolveDealStatusVocabularyMock(...args),
}))

const resolveRouteRecordReadGuardMock = jest.fn()

jest.mock('@open-mercato/shared/lib/access/route', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/access/route')
  return {
    ...actual,
    resolveRouteRecordReadGuard: (...args: unknown[]) => resolveRouteRecordReadGuardMock(...args),
    compileRowAccessPredicatePositional: jest.fn(() => ({ sql: '"customer_deals"."owner_user_id" = ?', parameters: [userId] })),
  }
})

const inactiveGuard = {
  isActive: false,
  subject: null,
  access: { fieldHook: null },
  rowPredicate: jest.fn(async () => null),
}

import { GET } from '../route'

const usdOrganizationId = '44444444-4444-4444-8444-444444444444'
const eurOrganizationId = '55555555-5555-4555-8555-555555555555'

type Json = Record<string, unknown>

function rate(value: string): { rate: string } {
  return { rate: value }
}

describe('dealsMetrics pure helpers', () => {
  it('computes quarter windows in UTC and handles the year boundary', () => {
    // 2026-02-15 → Q1 (Jan–Mar) UTC.
    const q1 = getQuarterWindow(new Date('2026-02-15T12:00:00Z'))
    expect(q1.start.toISOString()).toBe('2026-01-01T00:00:00.000Z')
    expect(q1.end.toISOString()).toBe('2026-04-01T00:00:00.000Z')

    const prevOfQ1 = getPreviousQuarterWindow(new Date('2026-02-15T12:00:00Z'))
    expect(prevOfQ1.start.toISOString()).toBe('2025-10-01T00:00:00.000Z')
    expect(prevOfQ1.end.toISOString()).toBe('2026-01-01T00:00:00.000Z')

    // 2026-04-01T00:30 is in Q2 in UTC even if a negative-offset local zone would call it Q1.
    const q2 = getQuarterWindow(new Date('2026-04-01T00:30:00Z'))
    expect(q2.start.toISOString()).toBe('2026-04-01T00:00:00.000Z')
    expect(q2.end.toISOString()).toBe('2026-07-01T00:00:00.000Z')
  })

  it('builds trailing-month buckets oldest → newest with YYYY-MM labels', () => {
    const months = getTrailingMonths(new Date('2026-02-15T00:00:00Z'), 6)
    expect(months.map((m) => m.label)).toEqual([
      '2025-09', '2025-10', '2025-11', '2025-12', '2026-01', '2026-02',
    ])
    expect(months[0].start.toISOString()).toBe('2025-09-01T00:00:00.000Z')
  })

  it('computes delta edge cases without artificial zero-baseline growth', () => {
    expect(computeDelta(50, 0)).toEqual({ value: 0, direction: 'unchanged' })
    expect(computeDelta(0, 0)).toEqual({ value: 0, direction: 'unchanged' })
    expect(computeDelta(150, 100)).toEqual({ value: 50, direction: 'up' })
    expect(computeDelta(80, 100)).toEqual({ value: -20, direction: 'down' })
    expect(computeDelta(100, 100)).toEqual({ value: 0, direction: 'unchanged' })
  })

  it('converts per-currency sums to base, flagging missing rates and the no-base case', () => {
    const rates = new Map([
      ['EUR/USD', { rates: [rate('1.10')], fromCurrencyCode: 'EUR', toCurrencyCode: 'USD', requestedDate: new Date(), actualDate: new Date() }],
    ]) as never
    const converted = convertSumsToBase(
      [
        { currency: 'USD', total: 1000 },
        { currency: 'EUR', total: 100 },
        { currency: 'GBP', total: 50 },
      ],
      'USD',
      rates,
    )
    // 1000 (base) + 100*1.10 (converted) ; GBP missing → excluded + flagged.
    expect(converted.total).toBe(1110)
    expect(converted.convertedAll).toBe(false)
    expect(converted.missingRateCurrencies).toEqual(['GBP'])

    expect(converted.totalExact).toBe('1110')

    const noBase = convertSumsToBase([{ currency: 'USD', total: 10 }], null, new Map() as never)
    expect(noBase.total).toBe(0)
    expect(noBase.totalExact).toBe('0')
    expect(noBase.convertedAll).toBe(false)
    expect(noBase.missingRateCurrencies).toEqual(['USD'])
  })

  it('converts with exact decimal math, preferring totalExact and keeping the unrounded sum', () => {
    const rates = new Map([
      ['EUR/USD', { rates: [rate('1.123456789012345678')], fromCurrencyCode: 'EUR', toCurrencyCode: 'USD', requestedDate: new Date(), actualDate: new Date() }],
    ]) as never
    const converted = convertSumsToBase(
      [
        { currency: 'USD', total: 0.1, totalExact: '0.1' },
        { currency: 'USD', total: 0.2, totalExact: '0.2' },
        { currency: 'EUR', total: 12345678901234.12, totalExact: '12345678901234.123456789' },
      ],
      'USD',
      rates,
    )
    expect(converted.totalExact).toBe('13869836776558.252252399780481330763907942')
    expect(converted.total).toBe(13869836776558)
    expect(converted.convertedAll).toBe(true)
  })

  it('sums amounts per currency exactly in first-seen order, skipping entries without a currency', () => {
    const sums = sumsByCurrency([
      { currency: 'usd', amount: '0.1' },
      { currency: 'EUR', amount: '5' },
      { currency: ' USD ', amount: '0.2' },
      { currency: null, amount: '100' },
      { currency: '', amount: '100' },
    ])
    expect(sums).toEqual([
      { currency: 'USD', total: 0.3, totalExact: '0.3' },
      { currency: 'EUR', total: 5, totalExact: '5' },
    ])
  })

  it('picks the dominant currency exactly, rounding only the display number', () => {
    expect(
      dominantCurrencyAmount([
        { currency: 'BTC', amount: '0.123456789012345678' },
        { currency: 'USD', amount: '900.5' },
        { currency: 'USD', amount: '0.000000000000000001' },
        { currency: 'EUR', amount: '100' },
      ]),
    ).toEqual({ value: 901, valueExact: '900.500000000000000001', currencyCode: 'USD' })
    expect(dominantCurrencyAmount([])).toEqual({ value: 0, valueExact: '0', currencyCode: null })
  })

  it('averages exactly and rounds to the amount precision', () => {
    expect(averageAmountExact('100', 3, 4)).toBe('33.3333')
    expect(averageAmountExact('2', 3, 18)).toBe('0.666666666666666667')
    expect(averageAmountExact('12345678901234.123456789', 1, 4)).toBe('12345678901234.1235')
    expect(averageAmountExact('100', 0, 4)).toBe('0')
  })
})

describe('customers deals summary route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    getAuthFromRequestMock.mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })
    resolveRouteRecordReadGuardMock.mockReturnValue(inactiveGuard)
    resolveOrganizationScopeForRequestMock.mockResolvedValue({ tenantId, filterIds: [organizationId] })
    resolveDealStatusVocabularyMock.mockResolvedValue({
      vocabulary: { won: ['win', 'won'], lost: ['lost', 'loose'], closed: ['closed'] },
      source: 'default',
      updatedAt: null,
    })
    getRatesMock.mockResolvedValue(new Map())
    exchangeRateServiceStub = { getRates: getRatesMock, getStoredRatesForOrganizations: storedRatesMock }
    ratesForOrganization.mockReturnValue(new Map())
    resolveBaseCurrencyMock.mockResolvedValue({ status: 'resolved', code: 'USD' })
    jest.useFakeTimers()
    // Fix "today" so the trailing-window bucketing is deterministic.
    jest.setSystemTime(new Date('2026-02-15T12:00:00Z'))
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('returns 401 when auth lacks a tenant', async () => {
    getAuthFromRequestMock.mockResolvedValueOnce({ sub: userId, tenantId: null, orgId: null })
    const response = await GET(new Request('http://localhost/api/customers/deals/summary'))
    expect(response.status).toBe(401)
    expect(executeMock).not.toHaveBeenCalled()
    expect(resolveDealStatusVocabularyMock).not.toHaveBeenCalled()
  })

  it.each(['tenant', 'env'])('resolves %s outcome vocabulary for the effective authenticated tenant', async (source) => {
    const effectiveTenantId = '44444444-4444-4444-8444-444444444444'
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({ tenantId: effectiveTenantId, filterIds: [organizationId] })
    resolveDealStatusVocabularyMock.mockResolvedValueOnce({
      vocabulary: { won: ['signed'], lost: ['declined'], closed: ['archived'] },
      source,
      updatedAt: null,
    })
    executeMock.mockResolvedValue([])

    const response = await GET(new Request('http://localhost/api/customers/deals/summary?tenantId=untrusted'))

    expect(response.status).toBe(200)
    expect(resolveDealStatusVocabularyMock).toHaveBeenCalledWith(container, effectiveTenantId)
    expect(executeMock.mock.calls[2][1]).toEqual(expect.arrayContaining([effectiveTenantId, organizationId, 'signed', 'win', 'won']))
    expect(executeMock.mock.calls[3][1]).toContain('declined')
    expect(executeMock.mock.calls[4][1]).toContain('signed')
    expect(executeMock.mock.calls[0][1]).toEqual([effectiveTenantId, organizationId, 'open', 'in_progress'])
  })

  it('counts only the deals the caller may read when record access narrows deals', async () => {
    executeMock.mockResolvedValue([])
    const rowPredicate = jest.fn(async () => ({}))
    resolveRouteRecordReadGuardMock.mockReturnValue({
      isActive: true,
      subject: { kind: 'user', tenantId },
      access: { fieldHook: null },
      rowPredicate,
    })

    const response = await GET(new Request('http://localhost/api/customers/deals/summary'))

    expect(response.status).toBe(200)
    expect(rowPredicate).toHaveBeenCalledWith('customers:customer_deal', 'customer_deals')
    expect(executeMock).toHaveBeenCalledTimes(8)
    for (const queryCall of executeMock.mock.calls) {
      expect(String(queryCall[0])).toContain('("customer_deals"."owner_user_id" = ?)')
      expect(queryCall[1]).toContain(userId)
    }
  })

  it('refuses the summary when the caller may not read the aggregated deal value', async () => {
    const validateQuery = jest.fn(async () => {
      throw Object.assign(new Error('denied'), { code: 'ACCESS_FIELD_QUERY_DENIED' })
    })
    resolveRouteRecordReadGuardMock.mockReturnValue({
      isActive: true,
      subject: { kind: 'user', tenantId },
      access: { fieldHook: { validateQuery } },
      rowPredicate: jest.fn(async () => null),
    })

    const response = await GET(new Request('http://localhost/api/customers/deals/summary'))

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual(expect.objectContaining({ code: 'ACCESS_FIELD_QUERY_DENIED' }))
    expect(validateQuery).toHaveBeenCalledWith('customers:customer_deal', expect.anything(), expect.objectContaining({ aggregate: ['value_amount'] }))
    expect(executeMock).not.toHaveBeenCalled()
  })

  it('passes built-in aliases to summary queries so historical won rows agree with other readers', async () => {
    executeMock.mockResolvedValue([])

    const response = await GET(new Request('http://localhost/api/customers/deals/summary'))

    expect(response.status).toBe(200)
    expect(String(executeMock.mock.calls[2][0])).toContain('LOWER(BTRIM(status,')
    expect(String(executeMock.mock.calls[2][0])).toContain("IN (?,?) OR closure_outcome = 'won'")
    expect(String(executeMock.mock.calls[3][0])).toContain("IN (?,?) OR closure_outcome = 'lost'")
    expect(executeMock.mock.calls[2][1]).toEqual(expect.arrayContaining(['win', 'won']))
    expect(executeMock.mock.calls[4][1]).toEqual(['win', 'won', 'lost', 'loose', tenantId, organizationId, '2025-09-01T00:00:00.000Z'])
  })

  // A null `orgId` is how an all-organizations selection reaches this route (the super-admin
  // org cookie override clears it), not a sign of a broken session. Answering 401 sent
  // `apiFetch` into a session-refresh loop that reloaded the deals page forever.
  it('does not treat an all-organizations selection as an auth failure', async () => {
    getAuthFromRequestMock.mockResolvedValueOnce({ sub: userId, tenantId, orgId: null })
    executeMock.mockResolvedValue([])
    const response = await GET(new Request('http://localhost/api/customers/deals/summary'))
    expect(response.status).toBe(200)
  })

  it('computes KPI values, deltas, UTC quarter bucketing, multi-currency conversion and need-attention union', async () => {
    // Base currency = USD; EUR rate present, GBP rate missing.
    ratesForOrganization.mockReturnValue(
      new Map([
        ['EUR/USD', { rates: [rate('1.20')], fromCurrencyCode: 'EUR', toCurrencyCode: 'USD', requestedDate: new Date(), actualDate: new Date() }],
      ]),
    )

    executeMock
      // 1) open pipeline rows (stage/currency/total/count/owner)
      .mockResolvedValueOnce([
        { organization_id: organizationId, stage: 'qualification', currency: 'USD', total: '1000', count: '2', owner_user_id: ownerA },
        { organization_id: organizationId, stage: 'qualification', currency: 'EUR', total: '100', count: '1', owner_user_id: ownerB },
        { organization_id: organizationId, stage: 'proposal', currency: 'GBP', total: '50', count: '1', owner_user_id: ownerA },
      ])
      // 2) inflow rows (open value created current vs previous quarter)
      .mockResolvedValueOnce([
        { organization_id: organizationId, currency: 'USD', current_total: '600', current_count: '2', previous_total: '300', previous_count: '1' },
      ])
      // 3) won rows (updated_at current vs previous quarter)
      .mockResolvedValueOnce([
        { organization_id: organizationId, currency: 'USD', current_total: '800', current_count: '2', previous_total: '400', previous_count: '1' },
      ])
      // 4) win/loss counts (current/previous quarter)
      .mockResolvedValueOnce([
        { current_won: '3', current_lost: '1', previous_won: '1', previous_lost: '1' },
      ])
      // 5) win-rate series (trailing months)
      .mockResolvedValueOnce([
        { period: '2026-02', won: '3', lost: '1' },
        { period: '2026-01', won: '1', lost: '3' },
      ])
      // 5b) pipeline inflow series (open deals created per trailing month)
      .mockResolvedValueOnce([])
      // 5c) won value series (deals won per trailing month)
      .mockResolvedValueOnce([])
      // 6) count of deals matching either attention condition
      .mockResolvedValueOnce([{ count: '2' }])

    const response = await GET(new Request('http://localhost/api/customers/deals/summary'))
    expect(response.status).toBe(200)
    const body = (await response.json()) as Json & {
      pipelineValue: Json & { stages: Json[]; delta: Json }
      activeDeals: Json & { owners: Json[] }
      wonThisQuarter: Json
      winRate: Json & { series: Json[] }
    }

    expect(body.baseCurrencyCode).toBe('USD')
    // GBP had no rate → not fully converted, GBP disclosed.
    expect(body.convertedAll).toBe(false)
    expect(body.missingRateCurrencies).toEqual(['GBP'])

    // Pipeline value: 1000 USD + 100*1.20 EUR = 1120 (GBP excluded).
    expect(body.pipelineValue.value).toBe(1120)
    expect(body.pipelineValue.valueExact).toBe('1120')
    // Inflow delta: 600 vs 300 → +100% up.
    expect(body.pipelineValue.delta).toEqual({ value: 100, direction: 'up' })
    // Per-stage breakdown (qualification = 1000 + 120; proposal = GBP excluded → 0).
    const stages = body.pipelineValue.stages as Array<{ stage: string | null; count: number; value: number; valueExact: string }>
    const qualification = stages.find((s) => s.stage === 'qualification')
    const proposal = stages.find((s) => s.stage === 'proposal')
    expect(qualification).toEqual({ stage: 'qualification', count: 3, value: 1120, valueExact: '1120' })
    expect(proposal).toEqual({ stage: 'proposal', count: 1, value: 0, valueExact: '0' })

    // Active deals: total open count = 2 + 1 + 1 = 4; distinct owners = 2.
    expect(body.activeDeals.value).toBe(4)
    expect(body.activeDeals.ownersCount).toBe(2)
    // The SQL count arrives as a PostgreSQL bigint string.
    expect(body.activeDeals.needAttention).toBe(2)
    expect(body.activeDeals.delta).toEqual({ value: 100, direction: 'up' })
    // Owners ranked by open-deal count: ownerA (3) before ownerB (1).
    const owners = body.activeDeals.owners as Array<{ id: string; count: number }>
    expect(owners[0]).toEqual({ id: ownerA, count: 3 })
    expect(owners[1]).toEqual({ id: ownerB, count: 1 })
    expect(body.activeDeals.ownersOverflow).toBe(0)

    // Won this quarter: 800 USD; dealsClosed = 2; avg = 400; delta 800 vs 400 = +100%.
    expect(body.wonThisQuarter.value).toBe(800)
    expect(body.wonThisQuarter.dealsClosed).toBe(2)
    expect(body.wonThisQuarter.avgDeal).toBe(400)
    expect(body.wonThisQuarter.valueExact).toBe('800')
    expect(body.wonThisQuarter.avgDealExact).toBe('400')
    expect(body.wonThisQuarter.delta).toEqual({ value: 100, direction: 'up' })

    // Win rate: current 3/(3+1)=75%; previous 1/(1+1)=50%; deltaPp = +25 up.
    expect(body.winRate.value).toBe(75)
    expect(body.winRate.previousValue).toBe(50)
    expect(body.winRate.deltaPp).toBe(25)
    expect(body.winRate.direction).toBe('up')
    // Series: 6 trailing months ending 2026-02, missing months filled with 0.
    const series = body.winRate.series as Array<{ period: string; rate: number }>
    expect(series).toHaveLength(6)
    expect(series.map((p) => p.period)).toEqual(['2025-09', '2025-10', '2025-11', '2025-12', '2026-01', '2026-02'])
    expect(series[series.length - 1]).toEqual({ period: '2026-02', rate: 0.75 })
    expect(series.find((p) => p.period === '2026-01')).toEqual({ period: '2026-01', rate: 0.25 })
    expect(series.find((p) => p.period === '2025-11')).toEqual({ period: '2025-11', rate: 0 })

    // Without `?range` the current calendar quarter (UTC) is compared with the previous one.
    const inflowCall = executeMock.mock.calls[1]
    const inflowValues = inflowCall[1] as string[]
    expect(inflowValues).toContain('2026-01-01T00:00:00.000Z')
    expect(inflowValues).toContain('2026-04-01T00:00:00.000Z')
    expect(inflowValues).toContain('2025-10-01T00:00:00.000Z')
  })

  it('does not require a rate for a currency whose deals fall outside both windows (#11534)', async () => {
    executeMock
      .mockResolvedValueOnce([
        { organization_id: organizationId, stage: 'qualified', currency: 'USD', total: '500', count: '1', owner_user_id: ownerA },
      ])
      .mockResolvedValueOnce([
        { organization_id: organizationId, currency: 'USD', current_total: '500', current_count: '1', previous_total: '0', previous_count: '0' },
        { organization_id: organizationId, currency: 'CHF', current_total: '0', current_count: '0', previous_total: '0', previous_count: '0' },
      ])
      .mockResolvedValueOnce([
        { organization_id: organizationId, currency: 'USD', current_total: '300', current_count: '1', previous_total: '0', previous_count: '0' },
        { organization_id: organizationId, currency: 'CHF', current_total: '0', current_count: '0', previous_total: '0', previous_count: '0' },
      ])
      .mockResolvedValueOnce([{ current_won: '1', current_lost: '0', previous_won: '0', previous_lost: '0' }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])

    const response = await GET(new Request('http://localhost/api/customers/deals/summary?range=6m'))
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      baseCurrencyCode: string | null
      convertedAll: boolean
      missingRateCurrencies: string[]
      pipelineValue: { value: number }
      wonThisQuarter: { value: number; dealsClosed: number }
    }
    expect(body.baseCurrencyCode).toBe('USD')
    expect(body.convertedAll).toBe(true)
    expect(body.missingRateCurrencies).toEqual([])
    expect(body.pipelineValue.value).toBe(500)
    expect(body.wonThisQuarter).toEqual(expect.objectContaining({ value: 300, dealsClosed: 1 }))
    expect(storedRatesMock).not.toHaveBeenCalled()
  })

  it('still discloses a missing rate for a currency with deals in the previous window only', async () => {
    executeMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { organization_id: organizationId, currency: 'USD', current_total: '300', current_count: '1', previous_total: '0', previous_count: '0' },
        { organization_id: organizationId, currency: 'CHF', current_total: '0', current_count: '0', previous_total: '1000', previous_count: '1' },
      ])
      .mockResolvedValueOnce([{ current_won: '1', current_lost: '0', previous_won: '1', previous_lost: '0' }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])

    const response = await GET(new Request('http://localhost/api/customers/deals/summary'))
    expect(response.status).toBe(200)
    const body = (await response.json()) as { convertedAll: boolean; missingRateCurrencies: string[] }
    expect(body.convertedAll).toBe(false)
    expect(body.missingRateCurrencies).toEqual(['CHF'])
  })

  it('falls back to the dominant currency total when no base currency is configured', async () => {
    resolveBaseCurrencyMock.mockResolvedValueOnce({ status: 'missing' })
    executeMock
      // 1) open pipeline rows: USD dominant, EUR smaller
      .mockResolvedValueOnce([
        { organization_id: organizationId, stage: 'qualification', currency: 'USD', total: '900', count: '3', owner_user_id: ownerA },
        { organization_id: organizationId, stage: 'qualification', currency: 'EUR', total: '100', count: '1', owner_user_id: ownerB },
      ])
      // 2) inflow
      .mockResolvedValueOnce([])
      // 3) won
      .mockResolvedValueOnce([])
      // 4) win/loss
      .mockResolvedValueOnce([{ current_won: '0', current_lost: '0', previous_won: '0', previous_lost: '0' }])
      // 5) series
      .mockResolvedValueOnce([])
      // 5b) pipeline inflow series (open deals created per trailing month)
      .mockResolvedValueOnce([])
      // 5c) won value series (deals won per trailing month)
      .mockResolvedValueOnce([])
      // 6) overdue
      .mockResolvedValueOnce([])

    const response = await GET(new Request('http://localhost/api/customers/deals/summary'))
    expect(response.status).toBe(200)
    const body = (await response.json()) as Json & { pipelineValue: Json }

    expect(body.baseCurrencyCode).toBeNull()
    expect(body.convertedAll).toBe(false)
    // Dominant currency total (USD 900, larger than EUR 100).
    expect((body.pipelineValue as { value: number }).value).toBe(900)
    expect((body.pipelineValue as { valueExact: string }).valueExact).toBe('900')
    // getRates not consulted without a base currency.
    expect(storedRatesMock).not.toHaveBeenCalled()
    // Win rate degrades to 0 with no closed deals.
    expect((body.winRate as { value: number }).value).toBe(0)
    expect((body.winRate as { direction: string }).direction).toBe('unchanged')
  })

  it('returns exact *Exact siblings beyond float precision while keeping the rounded KPI numbers', async () => {
    ratesForOrganization.mockReturnValue(
      new Map([
        ['EUR/USD', { rates: [rate('1.123456789012345678')], fromCurrencyCode: 'EUR', toCurrencyCode: 'USD', requestedDate: new Date(), actualDate: new Date() }],
      ]),
    )
    executeMock
      .mockResolvedValueOnce([
        { organization_id: organizationId, stage: 'qualification', currency: 'USD', total: '98765432109876.987654321', count: '1', owner_user_id: ownerA },
        { organization_id: organizationId, stage: 'proposal', currency: 'EUR', total: '0.000000000000000001', count: '1', owner_user_id: ownerB },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { organization_id: organizationId, currency: 'USD', current_total: '12345678901234.123456789012', current_count: '2', previous_total: '0', previous_count: '0' },
        { organization_id: organizationId, currency: 'EUR', current_total: '10', current_count: '1', previous_total: '0', previous_count: '0' },
      ])
      .mockResolvedValueOnce([{ current_won: '3', current_lost: '0', previous_won: '0', previous_lost: '0' }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])

    const response = await GET(new Request('http://localhost/api/customers/deals/summary'))
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      pipelineValue: { value: number; valueExact: string; stages: Array<{ stage: string; value: number; valueExact: string }> }
      wonThisQuarter: { value: number; valueExact: string; avgDeal: number; avgDealExact: string; dealsClosed: number }
    }

    expect(body.pipelineValue.valueExact).toBe('98765432109876.987654321000000001123456789012345678')
    expect(body.pipelineValue.value).toBe(98765432109877)
    expect(body.pipelineValue.stages).toEqual([
      { stage: 'qualification', count: 1, value: 98765432109877, valueExact: '98765432109876.987654321' },
      { stage: 'proposal', count: 1, value: 0, valueExact: '0.000000000000000001123456789012345678' },
    ])

    expect(body.wonThisQuarter.valueExact).toBe('12345678901245.35802467913545678')
    expect(body.wonThisQuarter.value).toBe(12345678901245)
    expect(body.wonThisQuarter.dealsClosed).toBe(3)
    expect(body.wonThisQuarter.avgDeal).toBe(4115226300415)
    expect(body.wonThisQuarter.avgDealExact).toBe('4115226300415.1193')
  })

  it('keeps the dominant currency exact sum and its precision when no base currency is configured', async () => {
    resolveBaseCurrencyMock.mockResolvedValueOnce({ status: 'missing' })
    executeMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { currency: 'USD', current_total: '1.5', current_count: '1', previous_total: '0', previous_count: '0' },
        { currency: 'EUR', current_total: '100.000000001', current_count: '2', previous_total: '0', previous_count: '0' },
      ])
      .mockResolvedValueOnce([{ current_won: '3', current_lost: '0', previous_won: '0', previous_lost: '0' }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])

    const response = await GET(new Request('http://localhost/api/customers/deals/summary'))
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      wonThisQuarter: { value: number; valueExact: string; avgDeal: number; avgDealExact: string }
    }
    expect(body.wonThisQuarter.value).toBe(100)
    expect(body.wonThisQuarter.valueExact).toBe('100.000000001')
    expect(body.wonThisQuarter.avgDeal).toBe(33)
    expect(body.wonThisQuarter.avgDealExact).toBe('33.3333')
  })

  describe('range parameter', () => {
    type MonthlyRow = { organization_id: string; period: string; currency: string | null; count: string; total: string }
    type RangeBody = {
      range: string
      convertedAll: boolean
      missingRateCurrencies: string[]
      pipelineValue: { series: Array<{ period: string; value: number }> }
      activeDeals: { series: Array<{ period: string; count: number }> }
      wonThisQuarter: { value: number; series: Array<{ period: string; value: number }> }
      winRate: { series: Array<{ period: string; rate: number }> }
    }

    const inflowSeriesRows: MonthlyRow[] = [
      { organization_id: organizationId, period: '2026-02', currency: 'USD', count: '2', total: '1000' },
      { organization_id: organizationId, period: '2026-02', currency: 'eur', count: '1', total: '100' },
      { organization_id: organizationId, period: '2026-02', currency: 'GBP', count: '1', total: '50' },
      { organization_id: organizationId, period: '2026-01', currency: 'EUR', count: '3', total: '200' },
      { organization_id: organizationId, period: '2025-12', currency: 'USD', count: '1', total: '70' },
      { organization_id: organizationId, period: '2025-04', currency: 'USD', count: '4', total: '400' },
    ]
    const wonSeriesRows: MonthlyRow[] = [
      { organization_id: organizationId, period: '2026-02', currency: 'USD', count: '1', total: '500' },
      { organization_id: organizationId, period: '2026-02', currency: 'EUR', count: '1', total: '50' },
      { organization_id: organizationId, period: '2025-03', currency: 'USD', count: '1', total: '90' },
    ]

    async function requestSummary(query: string): Promise<RangeBody> {
      ratesForOrganization.mockReturnValue(
        new Map([
          ['EUR/USD', { rates: [rate('1.20')], fromCurrencyCode: 'EUR', toCurrencyCode: 'USD', requestedDate: new Date(), actualDate: new Date() }],
        ]),
      )
      executeMock
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ current_won: '0', current_lost: '0', previous_won: '0', previous_lost: '0' }])
        .mockResolvedValueOnce([{ period: '2026-02', won: '1', lost: '1' }])
        .mockResolvedValueOnce(inflowSeriesRows)
        .mockResolvedValueOnce(wonSeriesRows)
        .mockResolvedValueOnce([])
      const response = await GET(new Request(`http://localhost/api/customers/deals/summary${query}`))
      expect(response.status).toBe(200)
      return (await response.json()) as RangeBody
    }

    function windowValues(callIndex: number): string[] {
      return executeMock.mock.calls[callIndex][1] as string[]
    }

    it('keeps exact monthly series sums next to the display value', async () => {
      ratesForOrganization.mockReturnValue(new Map())
      executeMock
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ current_won: '0', current_lost: '0', previous_won: '0', previous_lost: '0' }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          { organization_id: organizationId, period: '2026-02', currency: 'USD', count: '2', total: '25.123456789012345678' },
        ])
        .mockResolvedValueOnce([
          { organization_id: organizationId, period: '2026-02', currency: 'USD', count: '1', total: '0.000000000000000001' },
        ])
        .mockResolvedValueOnce([])
      const response = await GET(new Request('http://localhost/api/customers/deals/summary?range=3m'))
      const body = (await response.json()) as RangeBody

      expect(body.pipelineValue.series[2]).toEqual({ period: '2026-02', value: 25, valueExact: '25.123456789012345678' })
      expect(body.wonThisQuarter.series[2]).toEqual({ period: '2026-02', value: 0, valueExact: '0.000000000000000001' })
    })

    it('range=3m compares the trailing 3 months and buckets mixed currencies per month', async () => {
      const body = await requestSummary('?range=3m')

      expect(body.range).toBe('3m')
      expect(body.pipelineValue.series).toEqual([
        { period: '2025-12', value: 70, valueExact: '70' },
        { period: '2026-01', value: 240, valueExact: '240' },
        { period: '2026-02', value: 1120, valueExact: '1120' },
      ])
      expect(body.activeDeals.series).toEqual([
        { period: '2025-12', count: 1 },
        { period: '2026-01', count: 3 },
        { period: '2026-02', count: 4 },
      ])
      expect(body.wonThisQuarter.series).toEqual([
        { period: '2025-12', value: 0, valueExact: '0' },
        { period: '2026-01', value: 0, valueExact: '0' },
        { period: '2026-02', value: 560, valueExact: '560' },
      ])
      expect(body.winRate.series.map((point) => point.period)).toEqual(['2025-12', '2026-01', '2026-02'])
      expect(body.convertedAll).toBe(false)
      expect(body.missingRateCurrencies).toEqual(['GBP'])
      expect(windowValues(1).slice(0, 2)).toEqual(['2025-12-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z'])
      expect(windowValues(1).slice(4, 6)).toEqual(['2025-09-01T00:00:00.000Z', '2025-12-01T00:00:00.000Z'])
      expect(windowValues(5).at(-1)).toBe('2025-12-01T00:00:00.000Z')
    })

    it('range=12m returns 12 monthly points over the trailing year', async () => {
      const body = await requestSummary('?range=12m')

      expect(body.range).toBe('12m')
      expect(body.pipelineValue.series).toHaveLength(12)
      expect(body.activeDeals.series).toHaveLength(12)
      expect(body.wonThisQuarter.series).toHaveLength(12)
      expect(body.winRate.series).toHaveLength(12)
      expect(body.pipelineValue.series[0]).toEqual({ period: '2025-03', value: 0, valueExact: '0' })
      expect(body.pipelineValue.series.find((point) => point.period === '2025-04')).toEqual({ period: '2025-04', value: 400, valueExact: '400' })
      expect(body.wonThisQuarter.series[0]).toEqual({ period: '2025-03', value: 90, valueExact: '90' })
      expect(body.wonThisQuarter.series[11]).toEqual({ period: '2026-02', value: 560, valueExact: '560' })
      expect(windowValues(1).slice(0, 2)).toEqual(['2025-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z'])
      expect(windowValues(1).slice(4, 6)).toEqual(['2024-03-01T00:00:00.000Z', '2025-03-01T00:00:00.000Z'])
    })

    it.each([
      ['an absent value', ''],
      ['an invalid value', '?range=bogus'],
      ['an explicit quarter', '?range=quarter'],
    ])('%s keeps the calendar quarter windows and the 6-month series', async (_label, query) => {
      const body = await requestSummary(query)

      expect(body.range).toBe('quarter')
      expect(windowValues(1).slice(0, 2)).toEqual(['2026-01-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'])
      expect(windowValues(1).slice(4, 6)).toEqual(['2025-10-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'])
      expect(windowValues(2).slice(0, 2)).toEqual(['2026-01-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'])
      expect(windowValues(3).slice(0, 2)).toEqual(['win', 'won'])
      expect(windowValues(3).slice(2, 4)).toEqual(['2026-01-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'])
      expect(body.pipelineValue.series.map((point) => point.period)).toEqual(['2025-09', '2025-10', '2025-11', '2025-12', '2026-01', '2026-02'])
      expect(body.pipelineValue.series[5]).toEqual({ period: '2026-02', value: 1120, valueExact: '1120' })
      expect(body.wonThisQuarter.series[5]).toEqual({ period: '2026-02', value: 560, valueExact: '560' })
      expect(body.winRate.series).toHaveLength(6)
    })
  })

  describe('across several organizations (#8243)', () => {
    function mockEmptyTail(series: { inflow?: unknown[]; won?: unknown[] } = {}) {
      executeMock
        .mockResolvedValueOnce([{ current_won: '0', current_lost: '0', previous_won: '0', previous_lost: '0' }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(series.inflow ?? [])
        .mockResolvedValueOnce(series.won ?? [])
        .mockResolvedValueOnce([])
    }

    function eurRate(value: string) {
      return { rates: [rate(value)], fromCurrencyCode: 'EUR', toCurrencyCode: 'USD', requestedDate: new Date(), actualDate: new Date() }
    }

    it('reports no base currency when the organizations in scope disagree, whatever their order', async () => {
      const baseByOrganization: Record<string, string> = { [usdOrganizationId]: 'USD', [eurOrganizationId]: 'EUR' }
      resolveBaseCurrencyMock.mockImplementation(async ({ organizationIds }: { organizationIds: string[] }) => {
        const codes = new Set(organizationIds.map((id) => baseByOrganization[id]))
        return codes.size === 1 ? { status: 'resolved', code: [...codes][0] } : { status: 'ambiguous' }
      })

      for (const filterIds of [[usdOrganizationId, eurOrganizationId], [eurOrganizationId, usdOrganizationId]]) {
        resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({ tenantId, filterIds })
        executeMock
          .mockResolvedValueOnce([
            { organization_id: usdOrganizationId, stage: 'qualification', currency: 'USD', total: '1000', count: '1', owner_user_id: ownerA },
            { organization_id: eurOrganizationId, stage: 'qualification', currency: 'EUR', total: '1000', count: '1', owner_user_id: ownerB },
          ])
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([])
        mockEmptyTail()

        const response = await GET(new Request('http://localhost/api/customers/deals/summary'))
        const body = (await response.json()) as { baseCurrencyCode: string | null; convertedAll: boolean; missingRateCurrencies: string[] }

        expect(body.baseCurrencyCode).toBeNull()
        expect(body.convertedAll).toBe(false)
        expect([...body.missingRateCurrencies].sort()).toEqual(['EUR', 'USD'])
      }
      expect(storedRatesMock).not.toHaveBeenCalled()
    })

    it('converts each organization\'s deals with the rates entered in that organization', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({ tenantId, filterIds: [usdOrganizationId, eurOrganizationId] })
      ratesForOrganization.mockImplementation((organizationId) =>
        new Map([['EUR/USD', eurRate(organizationId === usdOrganizationId ? '1.10' : '1.20')]]),
      )
      executeMock
        .mockResolvedValueOnce([
          { organization_id: usdOrganizationId, stage: 'qualification', currency: 'EUR', total: '100', count: '1', owner_user_id: ownerA },
          { organization_id: eurOrganizationId, stage: 'qualification', currency: 'EUR', total: '100', count: '1', owner_user_id: ownerB },
          { organization_id: eurOrganizationId, stage: 'qualification', currency: 'USD', total: '50', count: '1', owner_user_id: ownerB },
        ])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
      mockEmptyTail()

      const response = await GET(new Request('http://localhost/api/customers/deals/summary'))
      const body = (await response.json()) as { baseCurrencyCode: string | null; convertedAll: boolean; pipelineValue: { value: number } }

      expect(resolveBaseCurrencyMock).toHaveBeenCalledWith({
        tenantId,
        organizationIds: [usdOrganizationId, eurOrganizationId],
      })
      expect(body.baseCurrencyCode).toBe('USD')
      expect(body.convertedAll).toBe(true)
      expect(body.pipelineValue.value).toBe(280)
      expect(storedRatesMock).toHaveBeenCalledTimes(1)
      expect(getRatesMock).not.toHaveBeenCalled()
      const [batch] = storedRatesMock.mock.calls[0] as unknown as [{ tenantId: string; requests: Array<{ organizationId: string; pairs: unknown[] }> }]
      expect(batch.tenantId).toBe(tenantId)
      expect([...batch.requests].sort((a, b) => a.organizationId.localeCompare(b.organizationId))).toEqual([
        { organizationId: usdOrganizationId, pairs: [{ fromCurrencyCode: 'EUR', toCurrencyCode: 'USD' }] },
        { organizationId: eurOrganizationId, pairs: [{ fromCurrencyCode: 'EUR', toCurrencyCode: 'USD' }] },
      ])
    })

    it('discloses a currency as missing when only another organization has a rate for it', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({ tenantId, filterIds: [usdOrganizationId, eurOrganizationId] })
      ratesForOrganization.mockImplementation((organizationId) =>
        organizationId === usdOrganizationId ? new Map([['EUR/USD', eurRate('1.10')]]) : new Map(),
      )
      executeMock
        .mockResolvedValueOnce([
          { organization_id: usdOrganizationId, stage: 'qualification', currency: 'USD', total: '1000', count: '1', owner_user_id: ownerA },
          { organization_id: eurOrganizationId, stage: 'qualification', currency: 'EUR', total: '1000', count: '1', owner_user_id: ownerB },
        ])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
      mockEmptyTail()

      const response = await GET(new Request('http://localhost/api/customers/deals/summary'))
      const body = (await response.json()) as { convertedAll: boolean; missingRateCurrencies: string[]; pipelineValue: { value: number } }

      expect(body.convertedAll).toBe(false)
      expect(body.missingRateCurrencies).toEqual(['EUR'])
      expect(body.pipelineValue.value).toBe(1000)
    })

    it('looks up missing rates for every organization in one batched call instead of one per organization', async () => {
      const organizationIds = [usdOrganizationId, eurOrganizationId, organizationId]
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({ tenantId, filterIds: organizationIds })
      executeMock
        .mockResolvedValueOnce(organizationIds.map((id) => (
          { organization_id: id, stage: 'qualification', currency: 'EUR', total: '100', count: '1', owner_user_id: ownerA }
        )))
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
      mockEmptyTail()

      const response = await GET(new Request('http://localhost/api/customers/deals/summary'))
      const body = (await response.json()) as { convertedAll: boolean; missingRateCurrencies: string[]; pipelineValue: { value: number } }

      expect(storedRatesMock).toHaveBeenCalledTimes(1)
      expect(getRatesMock).not.toHaveBeenCalled()
      const [batch] = storedRatesMock.mock.calls[0] as unknown as [{ requests: Array<{ organizationId: string }>; maxDaysBack: number }]
      expect(batch.requests.map((entry) => entry.organizationId).sort()).toEqual([...organizationIds].sort())
      expect(batch.maxDaysBack).toBe(60)
      expect(body.convertedAll).toBe(false)
      expect(body.missingRateCurrencies).toEqual(['EUR'])
      expect(body.pipelineValue.value).toBe(0)
    })

    it('falls back to per-organization getRates when an overriding exchange-rate service has no batched lookup', async () => {
      exchangeRateServiceStub = { getRates: getRatesMock }
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({ tenantId, filterIds: [usdOrganizationId, eurOrganizationId] })
      getRatesMock.mockImplementation(async ({ scope }: { scope: { organizationId: string } }) =>
        new Map([['EUR/USD', eurRate(scope.organizationId === usdOrganizationId ? '1.10' : '1.20')]]),
      )
      executeMock
        .mockResolvedValueOnce([
          { organization_id: usdOrganizationId, stage: 'qualification', currency: 'EUR', total: '100', count: '1', owner_user_id: ownerA },
          { organization_id: eurOrganizationId, stage: 'qualification', currency: 'EUR', total: '100', count: '1', owner_user_id: ownerB },
        ])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
      mockEmptyTail()

      const response = await GET(new Request('http://localhost/api/customers/deals/summary'))
      const body = (await response.json()) as { convertedAll: boolean; pipelineValue: { value: number } }

      expect(body.convertedAll).toBe(true)
      expect(body.pipelineValue.value).toBe(230)
      expect(getRatesMock.mock.calls.map(([params]) => params.scope.organizationId).sort())
        .toEqual([usdOrganizationId, eurOrganizationId].sort())
    })

    it('rounds once after combining organization subtotals for pipeline, won and deltas', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({ tenantId, filterIds: [usdOrganizationId, eurOrganizationId] })
      executeMock
        .mockResolvedValueOnce([
          { organization_id: usdOrganizationId, stage: 'qualification', currency: 'USD', total: '0.40', count: '1', owner_user_id: ownerA },
          { organization_id: eurOrganizationId, stage: 'qualification', currency: 'USD', total: '0.40', count: '1', owner_user_id: ownerB },
        ])
        .mockResolvedValueOnce([
          { organization_id: usdOrganizationId, currency: 'USD', current_total: '0.40', current_count: '1', previous_total: '1.30', previous_count: '1' },
          { organization_id: eurOrganizationId, currency: 'USD', current_total: '0.40', current_count: '1', previous_total: '1.30', previous_count: '1' },
        ])
        .mockResolvedValueOnce([
          { organization_id: usdOrganizationId, currency: 'USD', current_total: '0.40', current_count: '1', previous_total: '1.30', previous_count: '1' },
          { organization_id: eurOrganizationId, currency: 'USD', current_total: '0.40', current_count: '1', previous_total: '1.30', previous_count: '1' },
        ])
      mockEmptyTail()

      const response = await GET(new Request('http://localhost/api/customers/deals/summary'))
      const body = (await response.json()) as {
        pipelineValue: { value: number; valueExact: string; delta: { value: number; direction: string }; stages: Array<{ value: number; valueExact: string }> }
        wonThisQuarter: { value: number; valueExact: string; delta: { value: number; direction: string } }
      }

      expect(body.pipelineValue.value).toBe(1)
      expect(body.pipelineValue.valueExact).toBe('0.8')
      expect(body.pipelineValue.stages[0]?.value).toBe(1)
      expect(body.pipelineValue.stages[0]?.valueExact).toBe('0.8')
      expect(body.pipelineValue.delta).toEqual({ value: -67, direction: 'down' })
      expect(body.wonThisQuarter.value).toBe(1)
      expect(body.wonThisQuarter.valueExact).toBe('0.8')
      expect(body.wonThisQuarter.delta).toEqual({ value: -67, direction: 'down' })
    })

    it('converts the trend series per organization with its own rates and rounds each point once', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({ tenantId, filterIds: [usdOrganizationId, eurOrganizationId] })
      ratesForOrganization.mockImplementation((organizationId) =>
        new Map([['EUR/USD', eurRate(organizationId === usdOrganizationId ? '1.123456789012345678' : '1.20')]]),
      )
      executeMock
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
      mockEmptyTail({
        inflow: [
          { organization_id: usdOrganizationId, period: '2026-02', currency: 'EUR', count: '1', total: '100' },
          { organization_id: eurOrganizationId, period: '2026-02', currency: 'EUR', count: '1', total: '100' },
          { organization_id: usdOrganizationId, period: '2026-01', currency: 'USD', count: '1', total: '0.40' },
          { organization_id: eurOrganizationId, period: '2026-01', currency: 'USD', count: '1', total: '0.40' },
        ],
        won: [
          { organization_id: usdOrganizationId, period: '2026-02', currency: 'EUR', count: '1', total: '10' },
          { organization_id: eurOrganizationId, period: '2026-02', currency: 'EUR', count: '1', total: '10' },
          { organization_id: usdOrganizationId, period: '2026-01', currency: 'USD', count: '1', total: '0.40' },
          { organization_id: eurOrganizationId, period: '2026-01', currency: 'USD', count: '1', total: '0.40' },
        ],
      })

      const response = await GET(new Request('http://localhost/api/customers/deals/summary?range=3m'))
      const body = (await response.json()) as {
        convertedAll: boolean
        pipelineValue: { series: Array<{ period: string; value: number }> }
        activeDeals: { series: Array<{ period: string; count: number }> }
        wonThisQuarter: { series: Array<{ period: string; value: number }> }
      }

      expect(body.convertedAll).toBe(true)
      expect(storedRatesMock).toHaveBeenCalledTimes(1)
      expect(body.pipelineValue.series).toEqual([
        { period: '2025-12', value: 0, valueExact: '0' },
        { period: '2026-01', value: 1, valueExact: '0.8' },
        { period: '2026-02', value: 232, valueExact: '232.3456789012345678' },
      ])
      expect(body.activeDeals.series.map((point) => point.count)).toEqual([0, 2, 2])
      expect(body.wonThisQuarter.series).toEqual([
        { period: '2025-12', value: 0, valueExact: '0' },
        { period: '2026-01', value: 1, valueExact: '0.8' },
        { period: '2026-02', value: 23, valueExact: '23.23456789012345678' },
      ])
    })
  })
})
