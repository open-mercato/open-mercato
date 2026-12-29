/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const pipelineId = '44444444-4444-4444-8444-444444444444'
const dealId = '55555555-5555-4555-8555-555555555555'

const executeMock = jest.fn()
const getRatesMock = jest.fn()
const resolveBaseCurrencyMock = jest.fn()
const findMatchingEntityIdsBySearchTokensAcrossSourcesMock = jest.fn()

const em = {
  getConnection: () => ({ execute: executeMock }),
}

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'moduleConfigService') return undefined
    if (name === 'em') return em
    if (name === 'exchangeRateService') return { getRates: getRatesMock }
    if (name === 'baseCurrencyService') return { resolveBaseCurrency: resolveBaseCurrencyMock }
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({
    sub: userId,
    tenantId,
    orgId: organizationId,
  })),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (key: string) => key })),
}))

jest.mock('../../../utils', () => ({
  findMatchingEntityIdsBySearchTokensAcrossSources: (
    ...args: unknown[]
  ) => findMatchingEntityIdsBySearchTokensAcrossSourcesMock(...args),
}))

import { GET } from '../route'

describe('customers deals aggregate route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    executeMock.mockResolvedValueOnce([])
    resolveBaseCurrencyMock.mockResolvedValue({ status: 'resolved', code: 'USD' })
    getRatesMock.mockResolvedValue(new Map())
    findMatchingEntityIdsBySearchTokensAcrossSourcesMock.mockResolvedValue([dealId])
  })

  it('filters closed timestamps inclusively before grouping and rejects malformed timestamps', async () => {
    const date = '2026-03-31T23:59:59Z'
    const base = 'http://localhost/api/customers/deals/aggregate'
    expect((await GET(new Request(`${base}?closedAtFrom=invalid`))).status).toBe(400)
    expect(executeMock).not.toHaveBeenCalled()
    const response = await GET(new Request(`${base}?closedAtFrom=${date}&closedAtTo=${date}`))
    expect(response.status).toBe(200)
    const [sql, values] = executeMock.mock.calls[0]
    expect(sql).toContain('closed_at >= ?')
    expect(sql).toContain('closed_at <= ?')
    expect(values).toEqual([tenantId, organizationId, date, date])
  })

  it('applies search-token matches to aggregate counts and does not coerce false booleans to true', async () => {
    const response = await GET(
      new Request(
        `http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}&search=Acme&isStuck=false&isOverdue=false`,
      ),
    )

    expect(response.status).toBe(200)

    const aggregateCall = executeMock.mock.calls[0]
    const sql = String(aggregateCall[0])
    const values = aggregateCall[1] as string[]

    expect(sql).toContain('pipeline_id = ?')
    expect(sql).toContain('id IN (?)')
    expect(sql).not.toContain('CURRENT_DATE')
    expect(sql).not.toContain('customer_deal_stage_transitions')
    expect(values).toContain(pipelineId)
    expect(values).toContain(dealId)
  })

  it.each([
    { query: 'dealType=a,b', tokens: ['a,b'] },
    { query: 'dealType=Upsell&dealType=upsell&dealType=Upsell', tokens: ['Upsell', 'upsell'] },
    { query: 'dealType=renewal&dealTypeEmpty=false', tokens: ['renewal'] },
    { query: Array(32).fill('dealType=renewal').join('&'), tokens: ['renewal'] },
  ])('binds one SQL placeholder per distinct deal type for $query', async ({ query, tokens }) => {
    const response = await GET(new Request(`http://localhost/api/customers/deals/aggregate?${query}`))

    expect(response.status).toBe(200)
    const [sql, values] = executeMock.mock.calls[0]
    expect(sql).toContain(`deal_type IN (${tokens.map(() => '?').join(',')})`)
    expect(sql).not.toContain('deal_type IS')
    expect(values).toEqual([tenantId, organizationId, ...tokens])
  })

  it.each([
    { query: '', predicate: null },
    { query: 'dealTypeEmpty=true', predicate: 'deal_type IS NULL' },
    { query: 'dealType=%20&dealTypeEmpty=true', predicate: 'deal_type IS NULL' },
    { query: 'dealTypeEmpty=false', predicate: 'deal_type IS NOT NULL' },
  ])('applies the deal type null predicate for "$query"', async ({ query, predicate }) => {
    const response = await GET(new Request(`http://localhost/api/customers/deals/aggregate?${query}`))

    expect(response.status).toBe(200)
    const [sql, values] = executeMock.mock.calls[0]
    if (predicate) expect(sql).toContain(predicate)
    else expect(sql).not.toContain('deal_type')
    expect(values).toEqual([tenantId, organizationId])
  })

  it.each([
    { label: 'contradictory filters', query: 'dealType=renewal&dealTypeEmpty=true', error: 'customers.deals.filters.dealTypeEmptyWithTokens' },
    { label: '33 identical raw tokens', query: Array(33).fill('dealType=renewal').join('&'), error: 'customers.deals.filters.invalidDealType' },
    { label: 'an oversized token', query: `dealType=${'x'.repeat(151)}`, error: 'customers.deals.filters.invalidDealType' },
    { label: 'a NUL in a token', query: 'dealType=a%00b', error: 'customers.deals.filters.invalidDealType' },
    { label: 'an invalid boolean', query: 'dealTypeEmpty=sometimes', error: 'customers.errors.invalid_query' },
    { label: 'multiple empty flags', query: 'dealTypeEmpty=true&dealTypeEmpty=false', error: 'customers.errors.invalid_query' },
  ])('rejects $label before SQL and preserves the aggregate error envelope', async ({ query, error }) => {
    const response = await GET(new Request(`http://localhost/api/customers/deals/aggregate?${query}`))

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error })
    expect(executeMock).not.toHaveBeenCalled()
  })

  it('collapses to zero rows when token lookup has no matches and encryption is enabled (default)', async () => {
    // `customers:customer_deal.title` and `.description` are encrypted at rest, so
    // the ILIKE fallback would silently match nothing on the ciphertext. The route
    // collapses to a sentinel-id restriction instead — keeps the response shape
    // consistent and prevents misleading partial totals.
    findMatchingEntityIdsBySearchTokensAcrossSourcesMock.mockResolvedValueOnce([])

    const response = await GET(
      new Request(`http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}&search=Acme`),
    )

    expect(response.status).toBe(200)

    const aggregateCall = executeMock.mock.calls[0]
    const sql = String(aggregateCall[0])
    const values = aggregateCall[1] as string[]

    expect(sql).not.toContain('title ILIKE')
    expect(sql).not.toContain('description ILIKE')
    // Sentinel UUID forces the WHERE clause to match zero rows.
    expect(values).toContain('00000000-0000-0000-0000-000000000000')
  })

  it('falls back to title and description ILIKE search when encryption is disabled', async () => {
    findMatchingEntityIdsBySearchTokensAcrossSourcesMock.mockResolvedValueOnce([])
    const prev = process.env.TENANT_DATA_ENCRYPTION
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    try {
      const response = await GET(
        new Request(`http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}&search=Acme`),
      )

      expect(response.status).toBe(200)

      const aggregateCall = executeMock.mock.calls[0]
      const sql = String(aggregateCall[0])
      const values = aggregateCall[1] as string[]

      expect(sql).toContain('title ILIKE ?')
      expect(sql).toContain('description ILIKE ?')
      expect(values).toContain('%Acme%')
    } finally {
      if (prev === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = prev
    }
  })

  it('expands won/lost synonyms so kanban and list won filters agree on stored spellings', async () => {
    const response = await GET(
      new Request(
        `http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}&status=won`,
      ),
    )
    expect(response.status).toBe(200)
    const aggregateCall = executeMock.mock.calls[0]
    const sql = String(aggregateCall[0])
    const values = aggregateCall[1] as string[]
    expect(sql).toContain('LOWER(BTRIM(status,')
    // won expands to win + won so both spellings are matched in one query
    expect(values).toContain('win')
    expect(values).toContain('won')
  })

  it('keeps aggregate and list status semantics aligned for win alias', async () => {
    findMatchingEntityIdsBySearchTokensAcrossSourcesMock.mockResolvedValue([dealId])
    const response = await GET(
      new Request(
        `http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}&status=win&status=lost`,
      ),
    )
    expect(response.status).toBe(200)
    const aggregateCall = executeMock.mock.calls[0]
    const values = aggregateCall[1] as string[]
    // win -> win,won and lost -> loose,lost, so all four spellings appear
    expect(values).toEqual(expect.arrayContaining(['win', 'won', 'loose', 'lost']))
  })

  it('is case-insensitive for won/lost and passes through unknown values', async () => {
    executeMock.mockResolvedValueOnce([])
    findMatchingEntityIdsBySearchTokensAcrossSourcesMock.mockResolvedValue([dealId])
    const upperResponse = await GET(
      new Request(`http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}&status=WON`),
    )
    expect(upperResponse.status).toBe(200)
    const upperValues = (executeMock.mock.calls[0][1] as string[])
    expect(upperValues).toEqual(expect.arrayContaining(['win', 'won']))

    executeMock.mockResolvedValueOnce([])
    const unknownResponse = await GET(
      new Request(`http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}&status=renegotiating`),
    )
    expect(unknownResponse.status).toBe(200)
    const unknownValues = (executeMock.mock.calls[1][1] as string[])
    expect(unknownValues).toContain('renegotiating')
  })

  it('converts per-stage totals to base with exact decimal math and returns exact siblings', async () => {
    const stageId = '66666666-6666-4666-8666-666666666666'
    executeMock.mockReset()
    executeMock.mockResolvedValueOnce([
      { stage_id: stageId, currency: 'EUR', total: '1.15', count: '1', open_count: '1' },
      { stage_id: stageId, currency: 'USD', total: '0.005', count: '1', open_count: '1' },
      { stage_id: stageId, currency: 'GBP', total: '7.123456789012345678', count: '1', open_count: '0' },
    ])
    getRatesMock.mockResolvedValueOnce(new Map([
      ['EUR/USD', { rates: [{ rate: '1.3' }] }],
    ]))

    const response = await GET(new Request(`http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}`))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.perStage).toEqual([
      {
        stageId,
        count: 3,
        openCount: 2,
        totalInBaseCurrency: 2,
        totalInBaseCurrencyExact: '1.5',
        byCurrency: [
          { currency: 'GBP', total: 7.123456789012345, totalExact: '7.123456789012345678', count: 1 },
          { currency: 'EUR', total: 1.15, totalExact: '1.15', count: 1 },
          { currency: 'USD', total: 0.005, totalExact: '0.005', count: 1 },
        ],
        convertedAll: false,
        missingRateCurrencies: ['GBP'],
      },
    ])
  })

  it('lets a caller-supplied status filter win over the isOverdue open-status injection', async () => {
    const response = await GET(
      new Request(
        `http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}&status=won&isOverdue=true`,
      ),
    )
    expect(response.status).toBe(200)
    const aggregateCall = executeMock.mock.calls[0]
    const sql = String(aggregateCall[0])
    expect(sql).toContain('expected_close_at < CURRENT_DATE')
    expect(sql).not.toContain("AND status = 'open'")
    const values = aggregateCall[1] as string[]
    expect(values).toEqual(expect.arrayContaining(['win', 'won']))
  })
})

it.each(['win', 'win,lost'])('preserves CSV outcome transport %s with comma-containing tenant aliases', async (status) => {
  const originalResolve = container.resolve.getMockImplementation()!
  const vocabulary = { won: ['signed, approved', 'win,lost'], lost: ['declined'], closed: ['archived'] }
  container.resolve.mockImplementation((name: string) => name === 'moduleConfigService'
    ? { getRecord: async () => ({ source: 'tenant', tenantId, value: vocabulary, updatedAt: '2026-10-18T00:00:00.000Z' }) }
    : originalResolve(name))
  executeMock.mockReset().mockResolvedValue([])
  try {
    const response = await GET(new Request(`http://localhost/api/customers/deals/aggregate?${new URLSearchParams({ status })}`))
    expect(response.status).toBe(200)
    const bindings = executeMock.mock.calls.flatMap((call: unknown[]) => Array.isArray(call[1]) ? call[1] : [])
    expect(bindings).toEqual(expect.arrayContaining(['signed, approved', 'win,lost', 'win', 'won']))
    if (status === 'win,lost') expect(bindings).toEqual(expect.arrayContaining(['declined', 'lost', 'loose']))
    else expect(bindings).not.toContain('declined')
  } finally {
    container.resolve.mockImplementation(originalResolve)
  }
})
