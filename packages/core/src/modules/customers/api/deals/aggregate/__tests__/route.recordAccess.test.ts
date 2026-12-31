/** @jest-environment node */

import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { createRecordAccessFixture, type RecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'

const executeMock = jest.fn()
let mockFixture: RecordAccessFixture | null = null

const compilerDb = new Kysely<Record<string, Record<string, unknown>>>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (instance) => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
})

const em = {
  getConnection: () => ({ execute: executeMock }),
  getKysely: () => compilerDb,
}

function createContainer() {
  return {
    resolve: jest.fn((name: string) => {
      if (name === 'moduleConfigService') return undefined
      if (name === 'em') return em
      if (name === 'exchangeRateService') return { getRates: jest.fn(async () => new Map()) }
      if (name === 'baseCurrencyService') return { resolveBaseCurrency: jest.fn(async () => ({ status: 'resolved', code: 'USD' })) }
      if (name === 'accessScopeQueryHook') return mockFixture?.queryHook ?? null
      if (name === 'accessScopeFieldHook') return mockFixture?.fieldHook ?? null
      throw new Error(`Unexpected container resolve: ${name}`)
    }),
  }
}

let mockContainer = createContainer()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: userId, tenantId, orgId: organizationId })),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('../../../../lib/stuckDeals', () => ({
  fetchStuckDealIds: jest.fn(async () => []),
}))

import { GET } from '../route'

async function callAggregate() {
  const response = await GET(new Request('http://localhost/api/customers/deals/aggregate'))
  const [sql, values] = executeMock.mock.calls[0] as [string, unknown[]]
  return { status: response.status, sql: String(sql), values }
}

describe('customers deals aggregate route — record access', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockFixture = null
    mockContainer = createContainer()
    executeMock.mockResolvedValueOnce([])
  })

  it('adds the compiled row-access predicate to the aggregate SQL', async () => {
    mockFixture = createRecordAccessFixture({
      decisions: {
        'customers:customer_deal': {
          kind: 'terms',
          terms: [{ op: 'eq', column: 'owner_user_id', value: userId }],
          fingerprint: 'own-deals',
        },
      },
    })

    const { status, sql, values } = await callAggregate()

    expect(status).toBe(200)
    expect(sql).toContain('("customer_deals"."owner_user_id" = ?)')
    expect(values).toEqual([tenantId, organizationId, userId])
  })

  it('collapses the aggregate when the provider denies deals', async () => {
    mockFixture = createRecordAccessFixture({
      decisions: { 'customers:customer_deal': { kind: 'deny', reason: 'not-shared' } },
    })

    const { status, sql } = await callAggregate()

    expect(status).toBe(200)
    expect(sql).toContain('(false)')
  })

  it('rejects the aggregate with 403 when value_amount is masked for the caller', async () => {
    mockFixture = createRecordAccessFixture({
      fieldLevels: { 'customers:customer_deal': { value_amount: 'masked' } },
    })

    const response = await GET(new Request('http://localhost/api/customers/deals/aggregate'))
    const body = await response.json()

    expect(response.status).toBe(403)
    expect(body.code).toBe('ACCESS_FIELD_QUERY_DENIED')
    expect(executeMock).not.toHaveBeenCalled()
    expect(mockFixture.validateCalls[0]?.use.aggregate).toEqual(['value_amount', 'status'])
  })

  it('validates status, pipeline_id, deal_type, owner_user_id, expected_close_at, and legacy search fields', async () => {
    mockFixture = createRecordAccessFixture({
      fieldLevels: { 'customers:customer_deal': { status: 'masked' } },
    })

    const response = await GET(new Request('http://localhost/api/customers/deals/aggregate'))
    expect(response.status).toBe(403)
    expect(executeMock).not.toHaveBeenCalled()

    mockFixture = createRecordAccessFixture({
      fieldLevels: { 'customers:customer_deal': { owner_user_id: 'hidden' } },
    })
    mockContainer = createContainer()
    const ownerResponse = await GET(
      new Request(`http://localhost/api/customers/deals/aggregate?ownerUserId=${userId}`),
    )
    expect(ownerResponse.status).toBe(403)
    expect(mockFixture.validateCalls.at(-1)?.use.filter).toContain('owner_user_id')

    mockFixture = createRecordAccessFixture({
      fieldLevels: { 'customers:customer_deal': { source: 'hidden' } },
    })
    mockContainer = createContainer()
    const searchResponse = await GET(
      new Request('http://localhost/api/customers/deals/aggregate?search=acme'),
    )
    expect(searchResponse.status).toBe(403)
    expect(mockFixture.validateCalls.at(-1)?.use.search).toEqual(
      expect.arrayContaining(['title', 'description', 'status', 'pipeline_stage', 'source', 'cf:competitive_risk']),
    )
  })

  it.each([
    ['needsAttention', ['status', 'expected_close_at', 'created_at']],
    ['isStuck', ['created_at']],
  ])('validates the fields behind the %s filter', async (param, fields) => {
    for (const field of fields) {
      mockFixture = createRecordAccessFixture({ fieldLevels: { 'customers:customer_deal': { [field]: 'hidden' } } })
      mockContainer = createContainer()
      const response = await GET(new Request(`http://localhost/api/customers/deals/aggregate?${param}=true`))
      expect(response.status).toBe(403)
      expect(mockFixture.validateCalls.at(-1)?.use.filter).toEqual(expect.arrayContaining(fields))
    }
    expect(executeMock).not.toHaveBeenCalled()
  })

  it('aggregates normally when the field hook allows value_amount', async () => {
    mockFixture = createRecordAccessFixture({
      fieldLevels: { 'customers:customer_deal': { title: 'masked' } },
    })

    const { status } = await callAggregate()

    expect(status).toBe(200)
    expect(mockFixture.validateCalls).toHaveLength(1)
  })

  it('skips field validation when the field hook does not govern deals', async () => {
    mockFixture = createRecordAccessFixture({
      fieldLevels: { 'customers:customer_person': { email: 'hidden' } },
    })

    const { status } = await callAggregate()

    expect(status).toBe(200)
    expect(mockFixture.validateCalls).toHaveLength(0)
  })

  it('leaves the SQL unchanged without a provider', async () => {
    const { sql, values } = await callAggregate()

    expect(sql).not.toContain('customer_deals"."')
    expect(sql).not.toContain('(false)')
    expect(values).toEqual([tenantId, organizationId])
  })
})
