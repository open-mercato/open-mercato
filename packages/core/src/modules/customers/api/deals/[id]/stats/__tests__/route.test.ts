/** @jest-environment node */

import { RawQueryFragment } from '@mikro-orm/core'
import { getCurrentCacheTenant } from '@open-mercato/cache'
import { createRecordAccessFixture, type RecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'

const originalCacheFlag = process.env.ENABLE_CRUD_API_CACHE
const dealId = '550e8400-e29b-41d4-a716-446655440000'
const closedDeal = {
  id: dealId,
  organizationId: 'org-1',
  tenantId: 'tenant-1',
  closureOutcome: 'won',
  valueAmount: '12000',
  valueCurrency: 'USD',
  createdAt: new Date('2026-04-01T08:00:00.000Z'),
  closedAt: new Date('2026-04-14T16:30:00.000Z'),
  updatedAt: new Date('2026-04-14T16:30:00.000Z'),
}
const organizationScope = {
  filterIds: ['org-1', 'org-2'],
  allowedIds: ['org-1', 'org-2'],
  selectedId: 'org-1',
  tenantId: 'tenant-1',
}

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockUserHasAllFeatures = jest.fn()
const mockCache = { get: jest.fn(), set: jest.fn() }
const mockReportError = jest.fn()
const mockGetTelemetryRuntime = jest.fn()

const mockEm = {
  count: jest.fn(),
  findOne: jest.fn(),
  find: jest.fn(),
  getMetadata: jest.fn(),
  getKysely: jest.fn(),
}

let mockRecordAccessFixture: RecordAccessFixture | null = null

const createMockContainer = () => ({
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'rbacService') return { userHasAllFeatures: mockUserHasAllFeatures }
    if (token === 'cache') return mockCache
    if (token === 'accessScopeQueryHook') return mockRecordAccessFixture?.queryHook ?? null
    if (token === 'accessScopeFieldHook') return mockRecordAccessFixture?.fieldHook ?? null
    return null
  }),
})

let mockContainer = createMockContainer()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((request: Request) => mockGetAuthFromRequest(request)),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn((args: unknown) => mockResolveOrganizationScopeForRequest(args)),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn((...args: unknown[]) => mockFindOneWithDecryption(...args)),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => mockGetTelemetryRuntime(),
}))

async function readStats(id = dealId) {
  const { GET } = await import('../route')
  return GET(new Request(`http://localhost/api/customers/deals/${id}/stats`), { params: { id } })
}

describe('GET /api/customers/deals/[id]/stats', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date(2026, 3, 15, 12) })
    process.env.ENABLE_CRUD_API_CACHE = 'false'
    jest.resetModules()
    mockGetAuthFromRequest.mockReset()
    mockResolveOrganizationScopeForRequest.mockReset()
    mockFindOneWithDecryption.mockReset()
    mockUserHasAllFeatures.mockReset()
    mockEm.count.mockReset()
    mockEm.findOne.mockReset()
    mockEm.find.mockReset()
    mockEm.getMetadata.mockReset()
    mockEm.getKysely.mockReset()
    mockRecordAccessFixture = null
    mockContainer = createMockContainer()
    mockCache.get.mockReset()
    mockCache.set.mockReset()
    mockReportError.mockReset()
    mockGetTelemetryRuntime.mockReset().mockReturnValue({ reportError: mockReportError })

    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
      isApiKey: false,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      filterIds: ['org-1'],
      selectedId: 'org-1',
      tenantId: 'tenant-1',
    })
    mockUserHasAllFeatures.mockResolvedValue(true)
  })

  afterEach(() => {
    if (originalCacheFlag === undefined) delete process.env.ENABLE_CRUD_API_CACHE
    else process.env.ENABLE_CRUD_API_CACHE = originalCacheFlag
    jest.useRealTimers()
  })

  it('skips cache resolution and work when the flag is off', async () => {
    mockFindOneWithDecryption.mockResolvedValue(closedDeal)
    mockEm.count.mockResolvedValue(1)

    expect((await readStats()).status).toBe(200)
    expect(mockContainer.resolve).not.toHaveBeenCalledWith('cache')
    expect(mockCache.get).not.toHaveBeenCalled()
    expect(mockCache.set).not.toHaveBeenCalled()
    expect(mockEm.count).toHaveBeenCalledTimes(2)
  })

  describe('with the CRUD cache enabled', () => {
    beforeEach(() => {
      process.env.ENABLE_CRUD_API_CACHE = 'true'
      mockFindOneWithDecryption.mockResolvedValue(closedDeal)
      mockEm.count.mockResolvedValue(1)
      mockResolveOrganizationScopeForRequest.mockResolvedValue(organizationScope)
      jest.useFakeTimers({ now: new Date(2026, 3, 14, 12) })
    })

    it('stores the payload in tenant context and skips both counts on an authorized hit', async () => {
      const readTenants: Array<string | null> = []
      const writeTenants: Array<string | null> = []
      mockCache.get.mockImplementation(async () => {
        readTenants.push(getCurrentCacheTenant())
        return mockCache.set.mock.calls.at(-1)?.[1]
      })
      mockCache.set.mockImplementation(async () => {
        writeTenants.push(getCurrentCacheTenant())
      })

      const payload = await (await readStats()).json()
      const [key] = mockCache.get.mock.calls[0]
      expect(mockCache.set).toHaveBeenCalledWith(key, payload, {
        ttl: 60_000,
        tags: [
          'crud:customers.deal:tenant:tenant-1:org:org-1:collection',
          'crud:customers.pipeline:tenant:tenant-1:org:org-1:collection',
          'crud:dictionaries.entry:tenant:tenant-1:org:org-1:collection',
        ],
      })
      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        ...organizationScope,
        filterIds: ['org-2', 'org-1'],
        allowedIds: ['org-2', 'org-1'],
      })

      expect(await (await readStats()).json()).toEqual(payload)
      expect(mockCache.get).toHaveBeenLastCalledWith(key)
      expect(mockCache.set).toHaveBeenCalledTimes(1)
      expect(readTenants).toEqual(['tenant-1', 'tenant-1'])
      expect(writeTenants).toEqual(['tenant-1'])
      expect(mockFindOneWithDecryption).toHaveBeenCalledTimes(2)
      expect(mockEm.count).toHaveBeenCalledTimes(2)
    })

    it.each([
      ['tenant', { tenantId: 'tenant-2' }, {}, new Date(2026, 3, 14, 12)],
      ['organization', { organizationId: 'org-2' }, {}, new Date(2026, 3, 14, 12)],
      ['deal', { id: '550e8400-e29b-41d4-a716-446655440001' }, {}, new Date(2026, 3, 14, 12)],
      ['RBAC scope', {}, { filterIds: ['org-1'] }, new Date(2026, 3, 14, 12)],
      ['week', {}, {}, new Date(2026, 3, 20, 12)],
    ] satisfies [string, Partial<typeof closedDeal>, Partial<typeof organizationScope>, Date][])(
      'changes the cache key across a different %s',
      async (_axis, dealChanges, scopeChanges, nextTime) => {
        expect((await readStats()).status).toBe(200)
        const nextDeal = { ...closedDeal, ...dealChanges }
        mockFindOneWithDecryption.mockResolvedValue(nextDeal)
        mockResolveOrganizationScopeForRequest.mockResolvedValue({ ...organizationScope, ...scopeChanges })
        jest.setSystemTime(nextTime)

        expect((await readStats(nextDeal.id)).status).toBe(200)
        expect(mockCache.get.mock.calls[1][0]).not.toBe(mockCache.get.mock.calls[0][0])
      },
    )

    it('changes the cache key at a quarter boundary within the same week', async () => {
      jest.setSystemTime(new Date('2026-03-31T23:59:59Z'))
      expect((await readStats()).status).toBe(200)
      jest.setSystemTime(new Date('2026-04-01T00:00:00Z'))
      expect((await readStats()).status).toBe(200)

      expect(mockCache.get.mock.calls[1][0]).not.toBe(mockCache.get.mock.calls[0][0])
    })

    it('withholds the pipeline name after a scoped grant is revoked on a warm cache', async () => {
      const entries = new Map<string, unknown>()
      mockCache.get.mockImplementation(async (key: string) => entries.get(key))
      mockCache.set.mockImplementation(async (key: string, value: unknown) => entries.set(key, value))
      mockFindOneWithDecryption.mockImplementation(async (_em, entity) => entity.name === 'CustomerDeal'
        ? { ...closedDeal, pipelineId: 'pipeline-1' }
        : { name: 'Enterprise sales' })
      mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', orgId: 'org-2', tenantId: 'tenant-1' })

      expect(await (await readStats()).json()).toMatchObject({ pipelineName: 'Enterprise sales' })
      mockUserHasAllFeatures.mockResolvedValue(false)
      mockFindOneWithDecryption.mockClear()
      expect(await (await readStats()).json()).toMatchObject({ pipelineName: null, dealsClosedThisPeriod: 1 })
      expect(mockUserHasAllFeatures).toHaveBeenLastCalledWith('user-1', ['customers.pipelines.view'], { tenantId: 'tenant-1', organizationId: 'org-1' })
      expect(mockFindOneWithDecryption).toHaveBeenCalledTimes(1)
      expect(entries.size).toBe(2)
    })

    it('checks current organization access and closure before looking up a warm entry', async () => {
      expect((await readStats()).status).toBe(200)
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({ ...organizationScope, filterIds: [] })

      expect((await readStats()).status).toBe(404)
      mockFindOneWithDecryption.mockResolvedValueOnce({ ...closedDeal, closureOutcome: null })
      expect((await readStats()).status).toBe(400)
      expect(mockCache.get).toHaveBeenCalledTimes(1)
      expect(mockCache.set).toHaveBeenCalledTimes(1)
    })

    it('uses the database after a cache read or write failure or an invalid cached payload', async () => {
      const readError = new Error('cache read failed')
      const writeError = new Error('cache write failed')
      mockCache.get.mockRejectedValueOnce(readError).mockResolvedValueOnce({ invalid: true })
      mockCache.set.mockRejectedValueOnce(writeError)

      for (const expected of [1, 2]) {
        mockEm.count.mockResolvedValue(expected)
        const response = await readStats()
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({ dealsClosedThisPeriod: expected })
      }
      expect(mockEm.count).toHaveBeenCalledTimes(4)
      expect(mockReportError.mock.calls).toEqual([
        [readError, { module: 'customers', code: 'customers.deal_stats_cache_read_failed' }],
        [writeError, { module: 'customers', code: 'customers.deal_stats_cache_write_failed' }],
      ])
    })

    it('preserves the cache failure fallback when telemetry is disabled', async () => {
      mockGetTelemetryRuntime.mockReturnValue(null)
      mockCache.get.mockRejectedValueOnce(new Error('cache read failed'))
      mockCache.set.mockRejectedValueOnce(new Error('cache write failed'))

      const response = await readStats()

      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ dealsClosedThisPeriod: 1 })
      expect(mockEm.count).toHaveBeenCalledTimes(2)
      expect(mockReportError).not.toHaveBeenCalled()
    })
  })

  it('returns DEAL_NOT_CLOSED when the deal has no closure outcome', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: '550e8400-e29b-41d4-a716-446655440000',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      closureOutcome: null,
      createdAt: new Date('2026-04-10T08:00:00.000Z'),
      closedAt: new Date('2026-04-14T16:30:00.000Z'),
      updatedAt: new Date('2026-04-14T16:30:00.000Z'),
      deletedAt: null,
    })

    const { GET } = await import('../route')
    const response = await GET(
      new Request('http://localhost/api/customers/deals/550e8400-e29b-41d4-a716-446655440000/stats'),
      { params: { id: '550e8400-e29b-41d4-a716-446655440000' } },
    )
    const body = await response.json()

    expect(response.status).toBe(400)
    expect(body).toEqual({
      error: 'Deal is not closed',
      code: 'DEAL_NOT_CLOSED',
    })
  })

  it('returns weekly closure counts, sales cycle, and quarter rank for a won deal', async () => {
    mockFindOneWithDecryption
      .mockResolvedValueOnce({
        id: '550e8400-e29b-41d4-a716-446655440000',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        pipelineId: '550e8400-e29b-41d4-a716-446655440010',
        valueAmount: '12000',
        valueCurrency: 'USD',
        closureOutcome: 'won',
        lossReasonId: null,
        createdAt: new Date('2026-04-01T08:00:00.000Z'),
        closedAt: new Date('2026-04-14T16:30:00.000Z'),
        updatedAt: new Date('2026-04-14T16:30:00.000Z'),
        deletedAt: null,
      })
      .mockResolvedValueOnce({
        id: '550e8400-e29b-41d4-a716-446655440010',
        name: 'Enterprise pipeline',
      })

    mockEm.count
      .mockResolvedValueOnce(4)
      .mockResolvedValueOnce(2)

    const { GET } = await import('../route')
    const response = await GET(
      new Request('http://localhost/api/customers/deals/550e8400-e29b-41d4-a716-446655440000/stats'),
      { params: { id: '550e8400-e29b-41d4-a716-446655440000' } },
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toEqual({
      dealValue: 12000,
      dealValueExact: '12000',
      dealCurrency: 'USD',
      closureOutcome: 'won',
      closedAt: '2026-04-14T16:30:00.000Z',
      actualClosedAt: '2026-04-14T16:30:00.000Z',
      pipelineName: 'Enterprise pipeline',
      dealsClosedThisPeriod: 4,
      salesCycleDays: 13,
      dealRankInQuarter: 3,
      lossReason: null,
    })
  })

  it('keeps the original sales cycle when a later edit crosses a quarter boundary', async () => {
    const createdAt = new Date(2026, 2, 1, 12)
    const closedAt = new Date(2026, 2, 31, 12)
    mockFindOneWithDecryption.mockResolvedValue({ ...closedDeal, createdAt, closedAt })
    mockEm.count.mockResolvedValue(0)
    const response = await readStats()
    expect(await response.json()).toMatchObject({
      closedAt: closedAt.toISOString(), actualClosedAt: closedAt.toISOString(),
      salesCycleDays: Math.floor((closedAt.getTime() - createdAt.getTime()) / 86400000),
      dealsClosedThisPeriod: 0, dealRankInQuarter: null,
    })
    expect(mockEm.count).toHaveBeenCalledTimes(1)
    expect(mockEm.count.mock.calls[0][1]).toMatchObject({
      closedAt: { $gte: new Date(2026, 3, 13), $lt: new Date(2026, 3, 20) },
    })
  })

  it('keeps the legacy timestamp bridge but never uses it for unknown historical closures', async () => {
    mockFindOneWithDecryption.mockResolvedValue({ ...closedDeal, closedAt: null })
    mockEm.count.mockResolvedValue(0)
    expect(await (await readStats()).json()).toMatchObject({
      closedAt: closedDeal.updatedAt.toISOString(), actualClosedAt: null,
      salesCycleDays: null, dealRankInQuarter: null,
    })
    expect(mockEm.count).toHaveBeenCalledTimes(1)
  })

  it.each([null, ' ', '???'])('skips the rank for an unusable currency %s', async (valueCurrency) => {
    mockFindOneWithDecryption.mockResolvedValue({ ...closedDeal, valueCurrency })
    mockEm.count.mockResolvedValue(2)
    expect(await (await readStats()).json()).toMatchObject({ dealRankInQuarter: null })
    expect(mockEm.count).toHaveBeenCalledTimes(1)
  })

  it('compares only wins from the same currency, quarter and scope', async () => {
    mockFindOneWithDecryption.mockResolvedValue({ ...closedDeal, valueCurrency: 'usd' })
    mockEm.count.mockResolvedValue(2)
    expect(await (await readStats()).json()).toMatchObject({ dealRankInQuarter: 3 })
    expect(mockEm.count.mock.calls[1][1]).toEqual({
      tenantId: closedDeal.tenantId, organizationId: closedDeal.organizationId, deletedAt: null,
      closureOutcome: 'won', valueCurrency: { $ilike: 'USD' }, valueAmount: { $gt: '12000' },
      closedAt: { $gte: new Date('2026-04-01T00:00:00Z'), $lt: new Date('2026-07-01T00:00:00Z') },
    })
  })

  it('returns the loss reason label for a lost deal', async () => {
    mockFindOneWithDecryption
      .mockResolvedValueOnce({
        id: '550e8400-e29b-41d4-a716-446655440000',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        pipelineId: '550e8400-e29b-41d4-a716-446655440010',
        valueAmount: '9000',
        valueCurrency: 'EUR',
        closureOutcome: 'lost',
        lossReasonId: 'loss-reason-1',
        createdAt: new Date('2026-04-05T10:00:00.000Z'),
        closedAt: new Date('2026-04-12T08:00:00.000Z'),
        updatedAt: new Date('2026-04-12T08:00:00.000Z'),
        deletedAt: null,
      })
      .mockResolvedValueOnce({
        id: '550e8400-e29b-41d4-a716-446655440010',
        name: 'Mid-market pipeline',
      })
      .mockResolvedValueOnce({
        id: 'loss-reason-1',
        label: 'Pricing',
        value: 'Pricing',
        dictionary: {
          key: 'sales.deal_loss_reason',
        },
      })

    mockEm.count.mockResolvedValueOnce(2)

    const { GET } = await import('../route')
    const response = await GET(
      new Request('http://localhost/api/customers/deals/550e8400-e29b-41d4-a716-446655440000/stats'),
      { params: { id: '550e8400-e29b-41d4-a716-446655440000' } },
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toEqual({
      dealValue: 9000,
      dealValueExact: '9000',
      dealCurrency: 'EUR',
      closureOutcome: 'lost',
      closedAt: '2026-04-12T08:00:00.000Z',
      actualClosedAt: '2026-04-12T08:00:00.000Z',
      pipelineName: 'Mid-market pipeline',
      dealsClosedThisPeriod: 2,
      salesCycleDays: 6,
      dealRankInQuarter: null,
      lossReason: 'Pricing',
    })
  })

  describe('record-level and field-level access enforcement', () => {
    it('disables CRUD cache and nulls out masked/hidden fields without running suppressed lookups', async () => {
      process.env.ENABLE_CRUD_API_CACHE = 'true'
      mockRecordAccessFixture = createRecordAccessFixture({
        fieldLevels: {
          'customers:customer_deal': {
            value_amount: 'masked',
            value_currency: 'hidden',
            pipeline_id: 'masked',
            loss_reason_id: 'hidden',
          },
        },
      })
      mockContainer = createMockContainer()
      mockFindOneWithDecryption.mockResolvedValueOnce({
        ...closedDeal,
        pipelineId: '550e8400-e29b-41d4-a716-446655440010',
        lossReasonId: 'loss-reason-1',
      })
      mockEm.count.mockResolvedValueOnce(3)

      const response = await readStats()
      const body = await response.json()

      expect(response.status).toBe(200)
      expect(mockCache.get).not.toHaveBeenCalled()
      expect(mockCache.set).not.toHaveBeenCalled()
      expect(body).toEqual({
        dealValue: null,
        dealValueExact: null,
        dealCurrency: null,
        closureOutcome: 'won',
        closedAt: '2026-04-14T16:30:00.000Z',
        actualClosedAt: '2026-04-14T16:30:00.000Z',
        pipelineName: null,
        dealsClosedThisPeriod: 3,
        salesCycleDays: 13,
        dealRankInQuarter: null,
        lossReason: null,
      })
      // Only dealsClosedThisPeriod count runs; rank count is skipped because value_amount is masked.
      expect(mockEm.count).toHaveBeenCalledTimes(1)
      // Only CustomerDeal lookup runs; pipeline and loss reason lookups are skipped.
      expect(mockFindOneWithDecryption).toHaveBeenCalledTimes(1)
    })

    it.each([
      { label: 'closed won deal', deal: { ...closedDeal, closureOutcome: 'won', lossReasonId: null } },
      { label: 'closed lost deal with loss reason', deal: { ...closedDeal, closureOutcome: 'lost', lossReasonId: 'loss-reason-1' } },
      { label: 'open deal without closureOutcome', deal: { ...closedDeal, closureOutcome: null, lossReasonId: null } },
    ])('returns 403 uniformly without leaking closure state for a $label when closure_outcome is hidden', async ({ deal }) => {
      mockRecordAccessFixture = createRecordAccessFixture({
        fieldLevels: {
          'customers:customer_deal': {
            closure_outcome: 'hidden',
          },
        },
      })
      mockContainer = createMockContainer()
      mockFindOneWithDecryption.mockResolvedValueOnce(deal)

      const response = await readStats()
      const body = await response.json()

      expect(response.status).toBe(403)
      expect(body).toEqual({ error: 'Forbidden' })
      expect(mockEm.count).not.toHaveBeenCalled()
      expect(mockFindOneWithDecryption).toHaveBeenCalledTimes(1)
    })

    it('denies stats before computing metrics when the actual close date is hidden', async () => {
      mockRecordAccessFixture = createRecordAccessFixture({
        fieldLevels: { 'customers:customer_deal': { closed_at: 'hidden' } },
      })
      mockContainer = createMockContainer()
      mockFindOneWithDecryption.mockResolvedValueOnce(closedDeal)
      expect((await readStats()).status).toBe(403)
      expect(mockEm.count).not.toHaveBeenCalled()
    })

    it('counts an exists policy in SQL for both weekly totals and rank', async () => {
      const { createRecordingKysely } = await import('../../../../../lib/__tests__/recordingKysely')
      mockEm.getKysely.mockReturnValue(createRecordingKysely(() => [{ id: dealId }]).db)
      mockEm.getMetadata.mockReturnValue({
        find: () => ({ tableName: 'customer_deals', properties: {} }),
      })
      mockRecordAccessFixture = createRecordAccessFixture({
        decisions: {
          'customers:customer_deal': {
            kind: 'terms',
            terms: [{
              op: 'exists',
              table: 'customer_deal_people',
              joinColumn: 'deal_id',
              where: [{ op: 'eq', column: 'person_entity_id', value: 'person-1' }],
            }],
            fingerprint: 'linked-person',
          },
        },
      })
      mockContainer = createMockContainer()
      mockFindOneWithDecryption.mockResolvedValueOnce(closedDeal)
      mockEm.count.mockResolvedValueOnce(4).mockResolvedValueOnce(2)

      const response = await readStats()
      expect(await response.json()).toMatchObject({ dealsClosedThisPeriod: 4, dealRankInQuarter: 3 })
      expect(mockEm.find).not.toHaveBeenCalled()
      expect(mockEm.count).toHaveBeenCalledTimes(2)
      for (const [, where] of mockEm.count.mock.calls) {
        const [key] = Object.getOwnPropertySymbols(where)
        const fragment = RawQueryFragment.getKnownFragment(key)
        expect(fragment?.sql).toContain('exists (select 1 from "customer_deal_people"')
        expect(fragment?.params).toEqual(['person-1'])
      }
    })

    it('scopes peer CustomerDeal counts with recordAccess.ormScope when a row rule is active', async () => {
      const { createRecordingKysely } = await import('../../../../../lib/__tests__/recordingKysely')
      const kysely = createRecordingKysely(() => [{ id: dealId }])
      mockEm.getKysely.mockReturnValue(kysely.db)
      mockEm.getMetadata.mockReturnValue({
        find: (entity: string | { name?: string }) => {
          const name = typeof entity === 'string' ? entity : entity?.name
          return name === 'CustomerDeal'
            ? {
                tableName: 'customer_deals',
                properties: {
                  ownerUserId: { name: 'ownerUserId', fieldNames: ['owner_user_id'] },
                },
              }
            : undefined
        },
      })
      mockRecordAccessFixture = createRecordAccessFixture({
        decisions: {
          'customers:customer_deal': {
            kind: 'terms',
            terms: [{ op: 'eq', column: 'owner_user_id', value: 'user-1' }],
            fingerprint: 'own-deals',
          },
        },
      })
      mockContainer = createMockContainer()
      mockFindOneWithDecryption.mockResolvedValueOnce(closedDeal)
      mockEm.count
        .mockResolvedValueOnce(2)
        .mockResolvedValueOnce(1)

      const response = await readStats()
      const body = await response.json()

      expect(response.status).toBe(200)
      expect(body.dealsClosedThisPeriod).toBe(2)
      expect(body.dealRankInQuarter).toBe(2)
      expect(mockEm.count).toHaveBeenCalledTimes(2)
      expect(mockEm.count.mock.calls[0][1]).toMatchObject({
        $and: [{ ownerUserId: 'user-1' }],
      })
      expect(mockEm.count.mock.calls[1][1]).toMatchObject({
        $and: [{ ownerUserId: 'user-1' }],
      })
    })
  })

  it('denies non-super-admin principals with null tenantId before querying or decrypting (#2825)', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'api-key-1',
      tenantId: null,
      orgId: null,
      isApiKey: true,
      isSuperAdmin: false,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      filterIds: null,
      selectedId: null,
      tenantId: null,
    })

    const response = await readStats()

    expect(response.status).toBe(404)
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })

  it('injects caller tenantId into the WHERE clause for tenant-bound reads (#2825)', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(null)

    const response = await readStats()

    expect(response.status).toBe(404)
    expect(mockFindOneWithDecryption).toHaveBeenCalledTimes(1)
    expect(mockFindOneWithDecryption.mock.calls[0][2]).toEqual({
      id: dealId,
      deletedAt: null,
      tenantId: 'tenant-1',
    })
  })
})
