import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { AgentPricingDiscrepancy, AgentPricingDiscrepancyReview } from '../data/entities'
import {
  buildDiscrepancyListQueries,
  listPricingDiscrepancies,
  reviewPricingDiscrepancy,
  toDiscrepancyView,
} from '../lib/pricing/discrepancies'

const findOneMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneMock(...args),
}))

const scope = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' }
const discrepancyId = '33333333-3333-4333-8333-333333333333'
const userId = '44444444-4444-4444-8444-444444444444'

function bindPlaceholders(sql: string, params: unknown[]): string {
  const queue = [...params]
  const bound = sql.replace(/\?/g, () => `'${String(queue.shift())}'`)
  expect(queue).toHaveLength(0)
  return bound
}

function discrepancy(overrides: Partial<AgentPricingDiscrepancy> = {}): AgentPricingDiscrepancy {
  return Object.assign(new AgentPricingDiscrepancy(), {
    id: discrepancyId,
    provider: 'openai',
    model: 'gpt-test',
    meter: 'input',
    primarySource: 'litellm',
    primaryValue: '1.000000',
    checkSource: 'models_dev',
    checkValue: '1.200000',
    diffPct: 20,
    status: 'open',
    detectedAt: new Date('2026-12-01T00:00:00.000Z'),
    resolvedBy: null,
    resolvedAt: null,
    updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    ...overrides,
  })
}

function review(overrides: Partial<AgentPricingDiscrepancyReview> = {}): AgentPricingDiscrepancyReview {
  return Object.assign(new AgentPricingDiscrepancyReview(), {
    id: '55555555-5555-4555-8555-555555555555',
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    discrepancyId,
    status: 'accepted',
    resolvedBy: userId,
    resolvedAt: new Date('2026-12-05T00:00:00.000Z'),
    updatedAt: new Date('2026-12-05T00:00:00.000Z'),
    ...overrides,
  })
}

function fakeEm(execute: jest.Mock = jest.fn(), events: string[] = []) {
  const em = {
    nativeDelete: jest.fn(async () => 1),
    flush: jest.fn(async () => undefined),
    persist: jest.fn(),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => Object.assign(new AgentPricingDiscrepancyReview(), data)),
    getConnection: () => ({ execute }),
    transactional: jest.fn(async <T,>(work: (tx: unknown) => Promise<T>): Promise<T> => {
      events.push('begin')
      const result = await work(em)
      events.push('commit')
      return result
    }),
  }
  return em
}

function mockLookups(row: AgentPricingDiscrepancy | null, existing: AgentPricingDiscrepancyReview | null) {
  findOneMock.mockImplementation(async (_em: unknown, entity: unknown) => {
    if (entity === AgentPricingDiscrepancy) return row
    if (entity === AgentPricingDiscrepancyReview) return existing
    return null
  })
}

beforeEach(() => {
  findOneMock.mockReset()
})

describe('effective discrepancy status', () => {
  it('shows the global status when the organization has no review', () => {
    const view = toDiscrepancyView(discrepancy({ status: 'outdated' }), null)
    expect(view.status).toBe('outdated')
    expect(view.globalStatus).toBe('outdated')
    expect(view.updatedAt).toBe('2026-12-01T00:00:00.000Z')
  })

  it('lets the organization review override the global status', () => {
    const view = toDiscrepancyView(discrepancy(), review({ status: 'dismissed' }))
    expect(view.status).toBe('dismissed')
    expect(view.globalStatus).toBe('open')
    expect(view.resolvedBy).toBe(userId)
    expect(view.updatedAt).toBe('2026-12-05T00:00:00.000Z')
  })

  it('filters on the effective status with a left join scoped to the caller', () => {
    const queries = buildDiscrepancyListQueries(scope, { status: 'accepted', q: 'gpt_%', limit: 25 })
    expect(queries.items.sql).toContain('left join agent_pricing_discrepancy_reviews r')
    expect(queries.items.sql).toContain('r.tenant_id = ? and r.organization_id = ?')
    expect(queries.items.sql).toContain('coalesce(r.status, d.status) = ?')
    expect(queries.items.params).toEqual([scope.tenantId, scope.organizationId, 'accepted', '%gpt\\_\\%%', '%gpt\\_\\%%', 25])
    expect(queries.counts.params).toEqual(['accepted', '%gpt\\_\\%%', '%gpt\\_\\%%', scope.tenantId, scope.organizationId])
    expect(queries.items.sql).not.toContain(scope.tenantId)
  })

  it('binds every placeholder to the value its clause expects, in both queries', () => {
    const queries = buildDiscrepancyListQueries(scope, { status: 'open', q: 'gpt', limit: 1 })
    for (const query of [queries.items, queries.counts]) {
      const bound = bindPlaceholders(query.sql, query.params)
      expect(bound).toContain(`r.tenant_id = '${scope.tenantId}' and r.organization_id = '${scope.organizationId}'`)
      expect(bound).toContain(`coalesce(r.status, d.status) = 'open'`)
      expect(bound).toContain(`(d.model ilike '%gpt%' or d.provider ilike '%gpt%')`)
    }
  })

  it('merges review columns from the joined rows', async () => {
    const execute = jest.fn(async (sql: string) => {
      if (sql.includes('count(*)')) return [{ total: '2', open_count: '1' }]
      return [
        {
          id: discrepancyId, provider: 'openai', model: 'gpt-test', meter: 'input', primary_source: 'litellm', primary_value: '1', check_source: 'models_dev', check_value: '2',
          diff_pct: 50, status: 'open', detected_at: new Date('2026-12-01T00:00:00.000Z'), resolved_by: null, resolved_at: null, updated_at: new Date('2026-12-01T00:00:00.000Z'),
          review_status: 'accepted', review_resolved_by: userId, review_resolved_at: new Date('2026-12-05T00:00:00.000Z'), review_updated_at: new Date('2026-12-05T00:00:00.000Z'),
        },
        {
          id: 'other', provider: 'openai', model: 'gpt-other', meter: 'output', primary_source: 'litellm', primary_value: '1', check_source: 'models_dev', check_value: '2',
          diff_pct: '50', status: 'open', detected_at: '2026-12-02T00:00:00.000Z', resolved_by: null, resolved_at: null, updated_at: '2026-12-02T00:00:00.000Z',
          review_status: null, review_resolved_by: null, review_resolved_at: null, review_updated_at: null,
        },
      ]
    })
    const result = await listPricingDiscrepancies(fakeEm(execute) as unknown as EntityManager, scope, { status: 'all', limit: 50 })
    expect(result.total).toBe(2)
    expect(result.openCount).toBe(1)
    expect(result.items.map((item) => item.status)).toEqual(['accepted', 'open'])
    expect(result.items[1].diffPct).toBe(50)
  })
})

describe('reviewPricingDiscrepancy', () => {
  it('creates a tenant review and never writes the global row', async () => {
    const row = discrepancy()
    mockLookups(row, null)
    const em = fakeEm()
    const view = await reviewPricingDiscrepancy(em as unknown as EntityManager, { scope, discrepancyId, status: 'accepted', userId, now: new Date('2026-12-06T00:00:00.000Z') })
    expect(em.create).toHaveBeenCalledWith(AgentPricingDiscrepancyReview, expect.objectContaining({ ...scope, discrepancyId, status: 'accepted', resolvedBy: userId }))
    expect(em.persist).toHaveBeenCalled()
    expect(row.status).toBe('open')
    expect(view?.status).toBe('accepted')
    expect(view?.globalStatus).toBe('open')
  })

  it('updates the existing review in place', async () => {
    const existing = review({ status: 'accepted' })
    mockLookups(discrepancy(), existing)
    const em = fakeEm()
    const view = await reviewPricingDiscrepancy(em as unknown as EntityManager, { scope, discrepancyId, status: 'dismissed', userId, expectedUpdatedAt: '2026-12-05T00:00:00.000Z' })
    expect(em.create).not.toHaveBeenCalled()
    expect(existing.status).toBe('dismissed')
    expect(view?.status).toBe('dismissed')
  })

  it('deletes the review on open, so the global status shows again', async () => {
    const existing = review()
    mockLookups(discrepancy({ status: 'outdated' }), existing)
    const em = fakeEm()
    const view = await reviewPricingDiscrepancy(em as unknown as EntityManager, { scope, discrepancyId, status: 'open', userId })
    expect(em.nativeDelete).toHaveBeenCalledWith(AgentPricingDiscrepancyReview, { id: existing.id, ...scope })
    expect(view?.status).toBe('outdated')
    expect(view?.updatedAt).toBe('2026-12-01T00:00:00.000Z')
  })

  it('rejects a stale version against the review updatedAt with 409', async () => {
    mockLookups(discrepancy(), review())
    const em = fakeEm()
    await expect(
      reviewPricingDiscrepancy(em as unknown as EntityManager, { scope, discrepancyId, status: 'dismissed', userId, expectedUpdatedAt: '2026-12-01T00:00:00.000Z' }),
    ).rejects.toMatchObject({ status: 409 })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('locks against the discrepancy updatedAt when no review exists', async () => {
    mockLookups(discrepancy(), null)
    const em = fakeEm()
    await expect(
      reviewPricingDiscrepancy(em as unknown as EntityManager, { scope, discrepancyId, status: 'accepted', userId, expectedUpdatedAt: '2026-11-30T00:00:00.000Z' }),
    ).rejects.toMatchObject({ status: 409 })
  })

  it('looks the review up in the caller scope only', async () => {
    mockLookups(discrepancy(), null)
    await reviewPricingDiscrepancy(fakeEm() as unknown as EntityManager, { scope, discrepancyId, status: 'accepted', userId })
    const reviewCall = findOneMock.mock.calls.find((call) => call[1] === AgentPricingDiscrepancyReview)
    expect(reviewCall?.[2]).toEqual({ ...scope, discrepancyId })
    expect(reviewCall?.[4]).toEqual(scope)
  })

  it('checks the version on the review locked for update and writes in the same transaction', async () => {
    const existing = review({ status: 'accepted' })
    const events: string[] = []
    findOneMock.mockImplementation(async (_em: unknown, entity: unknown, _where: unknown, options?: { lockMode?: unknown }) => {
      if (entity === AgentPricingDiscrepancy) return discrepancy()
      if (entity === AgentPricingDiscrepancyReview) {
        events.push(`lock:${String(options?.lockMode)}`)
        return existing
      }
      return null
    })
    const em = fakeEm(jest.fn(), events)
    em.flush.mockImplementation(async () => {
      events.push('flush')
    })
    await reviewPricingDiscrepancy(em as unknown as EntityManager, { scope, discrepancyId, status: 'dismissed', userId, expectedUpdatedAt: '2026-12-05T00:00:00.000Z' })
    expect(events).toEqual(['begin', `lock:${String(LockMode.PESSIMISTIC_WRITE)}`, 'flush', 'commit'])
  })

  it('a stale concurrent review fails inside the transaction and writes nothing', async () => {
    mockLookups(discrepancy(), review({ updatedAt: new Date('2026-12-07T00:00:00.000Z') }))
    const em = fakeEm()
    await expect(
      reviewPricingDiscrepancy(em as unknown as EntityManager, { scope, discrepancyId, status: 'open', userId, expectedUpdatedAt: '2026-12-05T00:00:00.000Z' }),
    ).rejects.toMatchObject({ status: 409 })
    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(em.nativeDelete).not.toHaveBeenCalled()
  })

  it('returns null for an unknown discrepancy', async () => {
    mockLookups(null, null)
    expect(await reviewPricingDiscrepancy(fakeEm() as unknown as EntityManager, { scope, discrepancyId, status: 'accepted', userId })).toBeNull()
  })
})
