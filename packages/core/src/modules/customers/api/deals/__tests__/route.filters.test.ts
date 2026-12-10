/** @jest-environment node */

import { z } from 'zod'
import { GET, buildDealListFilters, dealListQuerySchema, findDealListQueryContradiction, openApi } from '../route'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'

function createDealFilterContext(rows: Array<{ id: string }>, url = 'https://example.test/api/customers/deals'): {
  ctx: CrudCtx
  execute: jest.Mock
} {
  const execute = jest.fn(async () => rows)
  const em = {
    getConnection: () => ({ execute }),
  }
  const ctx = {
    auth: { tenantId, orgId: organizationId },
    request: new Request(url),
    container: {
      resolve: (key: string) => {
        if (key !== 'em') throw new Error(`Unexpected container key: ${key}`)
        return em
      },
    },
  } as unknown as CrudCtx

  return { ctx, execute }
}

// mergeAdvancedFilterTree returns `{ $and: [routeFilters, treeWhere] }` when the route
// contributed filters and the bare treeWhere otherwise — unwrap deterministically.
function extractTreeWhere(calledFilters: Record<string, unknown>): Record<string, unknown> {
  const andClauses = calledFilters.$and as Array<Record<string, unknown>> | undefined
  return andClauses && Array.isArray(andClauses)
    ? andClauses[andClauses.length - 1]
    : calledFilters
}

describe('customers deals list filters', () => {
  it('parses explicit false booleans without applying stuck or overdue filters', async () => {
    const parsed = dealListQuerySchema.parse({
      isStuck: 'false',
      isOverdue: 'false',
      pipelineStageId: '__unassigned',
    })

    expect(parsed.isStuck).toBe(false)
    expect(parsed.isOverdue).toBe(false)

    const filters = await buildDealListFilters(parsed)

    expect(filters.pipeline_stage_id).toEqual({ $eq: null })
    expect(filters.expected_close_at).toBeUndefined()
  })

  it('keeps uuid pipeline stages as regular equality filters', async () => {
    const stageId = '11111111-1111-4111-8111-111111111111'
    const parsed = dealListQuerySchema.parse({ pipelineStageId: stageId })

    const filters = await buildDealListFilters(parsed)

    expect(filters.pipeline_stage_id).toEqual({ $eq: stageId })
  })

  it.each(['Marketing Qualified Lead', 'marketing_qualified_lead', 'MARKETING_QUALIFIED_LEAD'])(
    'matches both stored spellings when filtering by %s',
    async (pipelineStage) => {
      const filters = await buildDealListFilters(dealListQuerySchema.parse({ pipelineStage }))

      expect(filters.$and).toEqual([{
        $or: [
          { pipeline_stage: { $ilike: 'marketing\\_qualified\\_lead' } },
          { pipeline_stage: { $ilike: 'Marketing Qualified Lead' } },
        ],
      }])
    },
  )

  it('applies $in when multiple statuses are provided', async () => {
    const parsed = dealListQuerySchema.parse({ status: ['open', 'won'] })
    const filters = await buildDealListFilters(parsed)
    // 'won' expands to canonical 'win' + alias 'won' so kanban + list agree regardless of spelling
    expect(filters.status).toEqual({ $in: ['open', 'win', 'won'] })
  })

  it('combines tenant terminal aliases with literal deal types and built-in pipeline stages', async () => {
    const query = dealListQuerySchema.parse({
      status: 'win',
      dealType: ['Enterprise, annual'],
      pipelineStage: 'Marketing Qualified Lead',
    })
    const filters = await buildDealListFilters(query, undefined, {
      won: ['Signed'], lost: ['Declined'], closed: ['Archived'],
    })

    expect(filters.status).toEqual({ $in: ['Signed', 'win', 'won'] })
    expect(filters.deal_type).toEqual({ $in: ['Enterprise, annual'] })
    expect(filters.$and).toEqual([{
      $or: [
        { pipeline_stage: { $ilike: 'marketing\\_qualified\\_lead' } },
        { pipeline_stage: { $ilike: 'Marketing Qualified Lead' } },
      ],
    }])
  })

  it('expands won/lost synonyms so kanban Win/Lose filters match list semantics', async () => {
    const wonParsed = dealListQuerySchema.parse({ status: ['won'] })
    const wonFilters = await buildDealListFilters(wonParsed)
    expect(wonFilters.status).toEqual({ $in: ['win', 'won'] })

    const winParsed = dealListQuerySchema.parse({ status: ['win'] })
    const winFilters = await buildDealListFilters(winParsed)
    expect(winFilters.status).toEqual({ $in: ['win', 'won'] })

    const lostParsed = dealListQuerySchema.parse({ status: ['lost'] })
    const lostFilters = await buildDealListFilters(lostParsed)
    expect(lostFilters.status).toEqual({ $in: expect.arrayContaining(['lost', 'loose']) })
    expect(lostFilters.status.$in).toHaveLength(2)
  })

  it('is case-insensitive for won/lost aliases and preserves unknown values', async () => {
    const upperWon = dealListQuerySchema.parse({ status: ['WON'] })
    const upperWonFilters = await buildDealListFilters(upperWon)
    // Strict superset: canonical spellings plus the caller's original token.
    expect(upperWonFilters.status).toEqual({ $in: ['win', 'won', 'WON'] })

    const mixed = dealListQuerySchema.parse({ status: ['wOn', 'LOST'] })
    const mixedFilters = await buildDealListFilters(mixed)
    expect((mixedFilters.status as { $in: string[] }).$in.sort()).toEqual(
      ['wOn', 'LOST', 'win', 'won', 'loose', 'lost'].sort(),
    )

    const unknown = dealListQuerySchema.parse({ status: ['renegotiating'] })
    const unknownFilters = await buildDealListFilters(unknown)
    expect(unknownFilters.status).toEqual({ $eq: 'renegotiating' })
  })

  it('expands the closed filter to the full terminal set', async () => {
    const parsed = dealListQuerySchema.parse({ status: ['closed'] })
    const filters = await buildDealListFilters(parsed)
    expect(filters.status).toEqual({ $in: expect.arrayContaining(['win', 'won', 'loose', 'lost', 'closed']) })
  })

  it('expands status aliases in the advanced-filter tree so list and kanban agree', async () => {
    const { makeRuleTree } = await import('@open-mercato/shared/lib/query/advanced-filter-tree')
    const { serializeTree } = await import('@open-mercato/shared/lib/query/advanced-filter')
    const tree = makeRuleTree({ field: 'status', operator: 'is', value: 'win' })
    const serialized = serializeTree(tree)
    const query = dealListQuerySchema.parse(serialized as Record<string, unknown>)
    const { ctx } = createDealFilterContext([])
    const utils = await import('../../utils')
    const spy = jest.spyOn(utils, 'findMatchingEntityIdsWithQueryEngine').mockResolvedValue(['11111111-1111-4111-8111-111111111111'])
    const filters = await buildDealListFilters(query as unknown as DealListQuery, ctx)
    expect(spy).toHaveBeenCalled()
    const calledFilters = (spy.mock.calls[0][0] as { filters: Record<string, unknown> }).filters
    // `filters` is non-empty on the ctx path, so mergeAdvancedFilterTree always emits $and.
    const treeWhere = extractTreeWhere(calledFilters)
    expect(treeWhere.status).toEqual({ $in: ['win', 'won'] })
    // Also ensure the final restrictedIds were intersected
    expect(filters.id).toEqual({ $in: ['11111111-1111-4111-8111-111111111111'] })
    spy.mockRestore()
  })

  it('expands is_not status rules to is_none_of with both spellings', async () => {
    const { makeRuleTree } = await import('@open-mercato/shared/lib/query/advanced-filter-tree')
    const { serializeTree } = await import('@open-mercato/shared/lib/query/advanced-filter')
    const tree = makeRuleTree({ field: 'status', operator: 'is_not', value: 'won' })
    const serialized = serializeTree(tree)
    const query = dealListQuerySchema.parse(serialized as Record<string, unknown>)
    const { ctx } = createDealFilterContext([])
    const utils = await import('../../utils')
    const spy = jest.spyOn(utils, 'findMatchingEntityIdsWithQueryEngine').mockResolvedValue([])
    await buildDealListFilters(query as unknown as DealListQuery, ctx)
    const calledFilters = (spy.mock.calls[0][0] as { filters: Record<string, unknown> }).filters
    const treeWhere = extractTreeWhere(calledFilters)
    expect(treeWhere.status).toEqual({ $nin: expect.arrayContaining(['win', 'won']) })
    spy.mockRestore()
  })

  it('expands is_any_of status rules preserving array semantics', async () => {
    const { makeMultiRuleTree, makeRuleTree } = await import('@open-mercato/shared/lib/query/advanced-filter-tree')
    void makeMultiRuleTree
    const { serializeTree } = await import('@open-mercato/shared/lib/query/advanced-filter')
    const tree = makeRuleTree({ field: 'status', operator: 'is_any_of', value: ['open', 'won'] })
    const serialized = serializeTree(tree)
    const query = dealListQuerySchema.parse(serialized as Record<string, unknown>)
    const { ctx } = createDealFilterContext([])
    const utils = await import('../../utils')
    const spy = jest.spyOn(utils, 'findMatchingEntityIdsWithQueryEngine').mockResolvedValue([])
    await buildDealListFilters(query as unknown as DealListQuery, ctx)
    const calledFilters = (spy.mock.calls[0][0] as { filters: Record<string, unknown> }).filters
    const treeWhere = extractTreeWhere(calledFilters)
    const inVals = (treeWhere.status as { $in: string[] }).$in
    expect(inVals).toContain('open')
    expect(inVals).toContain('win')
    expect(inVals).toContain('won')
    spy.mockRestore()
  })

  it('expands built-in stage aliases in the Deals list advanced filter', async () => {
    const { makeRuleTree } = await import('@open-mercato/shared/lib/query/advanced-filter-tree')
    const { serializeTree } = await import('@open-mercato/shared/lib/query/advanced-filter')
    const tree = makeRuleTree({ field: 'pipeline_stage', operator: 'is_any_of', value: ['Marketing Qualified Lead', 'Custom stage'] })
    const query = dealListQuerySchema.parse(serializeTree(tree))
    const { ctx } = createDealFilterContext([])
    const utils = await import('../../utils')
    const spy = jest.spyOn(utils, 'findMatchingEntityIdsWithQueryEngine').mockResolvedValue([])
    await buildDealListFilters(query, ctx)

    const treeWhere = extractTreeWhere(spy.mock.calls[0][0].filters)
    expect(treeWhere.pipeline_stage).toEqual({ $in: ['Marketing Qualified Lead', 'marketing_qualified_lead', 'Custom stage'] })
    spy.mockRestore()
  })

  it('expands a closed rule on the tree to the full terminal set', async () => {
    const { makeRuleTree } = await import('@open-mercato/shared/lib/query/advanced-filter-tree')
    const { serializeTree } = await import('@open-mercato/shared/lib/query/advanced-filter')
    const tree = makeRuleTree({ field: 'status', operator: 'is', value: 'closed' })
    const serialized = serializeTree(tree)
    const query = dealListQuerySchema.parse(serialized as Record<string, unknown>)
    const { ctx } = createDealFilterContext([])
    const utils = await import('../../utils')
    const spy = jest.spyOn(utils, 'findMatchingEntityIdsWithQueryEngine').mockResolvedValue([])
    await buildDealListFilters(query as unknown as DealListQuery, ctx)
    const calledFilters = (spy.mock.calls[0][0] as { filters: Record<string, unknown> }).filters
    const treeWhere = extractTreeWhere(calledFilters)
    const inVals = (treeWhere.status as { $in: string[] }).$in
    for (const terminal of ['win', 'won', 'loose', 'lost', 'closed']) {
      expect(inVals).toContain(terminal)
    }
    spy.mockRestore()
  })

  it('leaves non-set operators like contains on status untouched', async () => {
    const { makeRuleTree } = await import('@open-mercato/shared/lib/query/advanced-filter-tree')
    const { serializeTree } = await import('@open-mercato/shared/lib/query/advanced-filter')
    const tree = makeRuleTree({ field: 'status', operator: 'contains', value: 'win' })
    const serialized = serializeTree(tree)
    const query = dealListQuerySchema.parse(serialized as Record<string, unknown>)
    const { ctx } = createDealFilterContext([])
    const utils = await import('../../utils')
    const spy = jest.spyOn(utils, 'findMatchingEntityIdsWithQueryEngine').mockResolvedValue([])
    await buildDealListFilters(query as unknown as DealListQuery, ctx)
    const calledFilters = (spy.mock.calls[0][0] as { filters: Record<string, unknown> }).filters
    const treeWhere = extractTreeWhere(calledFilters)
    // Exact scalar $ilike — the corrupted path would compile to '%win,won%', so an
    // exact match is what makes this test fail if the STATUS_TREE_OPERATORS guard
    // is ever dropped.
    expect(treeWhere.status).toEqual({ $ilike: '%win%' })
    spy.mockRestore()
  })

  it('kanban ?status=win and list filter[status][is]=win compile to the same match set', async () => {
    const { makeRuleTree } = await import('@open-mercato/shared/lib/query/advanced-filter-tree')
    const { serializeTree } = await import('@open-mercato/shared/lib/query/advanced-filter')
    const utils = await import('../../utils')

    const kanbanQuery = dealListQuerySchema.parse({ status: 'win' })
    const listTree = makeRuleTree({ field: 'status', operator: 'is', value: 'win' })
    const listQuery = dealListQuerySchema.parse(serializeTree(listTree) as Record<string, unknown>)

    const { ctx: kanbanCtx } = createDealFilterContext([], 'https://example.test/api/customers/deals?status=win')
    const kanbanSpy = jest.spyOn(utils, 'findMatchingEntityIdsWithQueryEngine').mockResolvedValue([])
    const kanbanFilters = await buildDealListFilters(kanbanQuery as unknown as DealListQuery, kanbanCtx)

    const { ctx: listCtx } = createDealFilterContext([])
    const listSpy = jest.spyOn(utils, 'findMatchingEntityIdsWithQueryEngine').mockResolvedValue([])
    await buildDealListFilters(listQuery as unknown as DealListQuery, listCtx)

    // Both surfaces resolve the same canonical status set.
    expect((kanbanFilters.status as { $in: string[] }).$in.sort()).toEqual(['win', 'won'])
    const listCalled = (listSpy.mock.calls[0][0] as { filters: Record<string, unknown> }).filters
    const treeWhere = extractTreeWhere(listCalled)
    expect((treeWhere.status as { $in: string[] }).$in).toEqual(
      expect.arrayContaining(['win', 'won']),
    )
    kanbanSpy.mockRestore()
    listSpy.mockRestore()
  })

  it('applies $eq when a single status is provided', async () => {
    const parsed = dealListQuerySchema.parse({ status: ['open'] })
    const filters = await buildDealListFilters(parsed)
    expect(filters.status).toEqual({ $eq: 'open' })
  })

  it('applies $in for multiple pipelineIds', async () => {
    const p1 = '11111111-1111-4111-8111-111111111111'
    const p2 = '22222222-2222-4222-8222-222222222222'
    const parsed = dealListQuerySchema.parse({ pipelineId: [p1, p2] })
    const filters = await buildDealListFilters(parsed)
    expect(filters.pipeline_id).toEqual({ $in: [p1, p2] })
  })

  it('applies $in for multiple ownerUserIds and dedupes by UUID', async () => {
    const o1 = '11111111-1111-4111-8111-111111111111'
    const o2 = '22222222-2222-4222-8222-222222222222'
    const parsed = dealListQuerySchema.parse({ ownerUserId: [o1, o2, o1] })
    const filters = await buildDealListFilters(parsed)
    expect(filters.owner_user_id).toEqual({ $in: [o1, o2] })
  })

  it('applies date range filter when expectedCloseAtFrom/To are provided', async () => {
    const parsed = dealListQuerySchema.parse({
      expectedCloseAtFrom: '2026-01-01',
      expectedCloseAtTo: new Date(Date.now() + 180 * 86_400_000).toISOString().slice(0, 10),
    })
    const filters = await buildDealListFilters(parsed)
    expect(filters.expected_close_at).toMatchObject({
      $gte: expect.any(Date),
      $lte: expect.any(Date),
    })
  })

  it('isOverdue=true narrows to open status with expected_close_at < today', async () => {
    const parsed = dealListQuerySchema.parse({ isOverdue: 'true' })
    const filters = await buildDealListFilters(parsed)
    expect(filters.status).toEqual({ $eq: 'open' })
    expect(filters.expected_close_at).toMatchObject({ $lt: expect.any(Date) })
  })

  it('isOverdue=true preserves caller-supplied status filter (does not overwrite)', async () => {
    const parsed = dealListQuerySchema.parse({ isOverdue: 'true', status: ['open', 'won'] })
    const filters = await buildDealListFilters(parsed)
    // Caller-supplied status wins; we only inject status=open when none was provided.
    // 'won' expands to win+won so the filter covers both spellings stored in the DB.
    expect(filters.status).toEqual({ $in: ['open', 'win', 'won'] })
    expect(filters.expected_close_at).toMatchObject({ $lt: expect.any(Date) })
  })

  it('isStuck without auth context is silently skipped (no throw, no filter)', async () => {
    const parsed = dealListQuerySchema.parse({ isStuck: 'true' })
    const filters = await buildDealListFilters(parsed)
    expect(filters.id).toBeUndefined()
  })

  it('applies stuck filtering across the tenant when no organization is selected', async () => {
    const stuckDeal = '66666666-6666-4666-8666-666666666666'
    const { ctx, execute } = createDealFilterContext([])
    ctx.auth = { ...ctx.auth!, orgId: null }
    ctx.selectedOrganizationId = null
    ctx.organizationIds = null
    ctx.organizationScope = { selectedId: null, filterIds: null, allowedIds: null, tenantId }
    execute.mockResolvedValueOnce([{ id: stuckDeal }])

    const filters = await buildDealListFilters(dealListQuerySchema.parse({ isStuck: 'true' }), ctx)

    expect(filters.id).toEqual({ $in: [stuckDeal] })
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('GROUP BY deal_id, organization_id'),
      [tenantId, tenantId, expect.any(String)],
    )
    expect(execute.mock.calls[0][0]).not.toContain('organization_id IN')
  })

  it('intersects attention and association matches within the allowed organizations', async () => {
    const personId = '33333333-3333-4333-8333-333333333333'
    const companyId = '44444444-4444-4444-8444-444444444444'
    const otherOrganizationId = '55555555-5555-4555-8555-555555555555'
    const attentionDeal = '66666666-6666-4666-8666-666666666666'
    const unrelatedDeal = '77777777-7777-4777-8777-777777777777'
    const { ctx, execute } = createDealFilterContext([])
    ctx.auth = { ...ctx.auth!, orgId: null }
    ctx.selectedOrganizationId = null
    ctx.organizationIds = [organizationId, otherOrganizationId]
    execute
      .mockResolvedValueOnce([{ id: attentionDeal }, { id: unrelatedDeal }])
      .mockResolvedValueOnce([{ id: attentionDeal }])

    const filters = await buildDealListFilters(
      dealListQuerySchema.parse({ needsAttention: 'true', personId, companyId }),
      ctx,
    )

    expect(filters.id).toEqual({ $in: [attentionDeal] })
    expect(execute).toHaveBeenCalledTimes(2)
    expect(execute).toHaveBeenNthCalledWith(1, expect.stringContaining('expected_close_at < CURRENT_DATE'), [
      tenantId, organizationId, otherOrganizationId, expect.any(String),
    ])
    expect(execute).toHaveBeenNthCalledWith(2, expect.stringContaining('customer_deal_companies'), [
      organizationId, otherOrganizationId, tenantId, personId, companyId,
    ])
  })

  it('matches no deals when organization access is empty', async () => {
    const { ctx, execute } = createDealFilterContext([])
    ctx.organizationIds = []

    const filters = await buildDealListFilters(dealListQuerySchema.parse({ isStuck: 'true' }), ctx)

    expect(filters.id).toEqual({ $eq: '00000000-0000-0000-0000-000000000000' })
    expect(execute).not.toHaveBeenCalled()
  })

  it('does one timing lookup and gives needsAttention precedence over stuck and overdue', async () => {
    const overdueDeal = '66666666-6666-4666-8666-666666666666'
    const openStuckDeal = '77777777-7777-4777-8777-777777777777'
    const { ctx, execute } = createDealFilterContext([{ id: overdueDeal }, { id: openStuckDeal }])

    const parsed = dealListQuerySchema.parse({ needsAttention: 'true', isStuck: 'true', isOverdue: 'true' })
    const filters = await buildDealListFilters(parsed, ctx)

    expect(filters.id).toEqual({ $in: [overdueDeal, openStuckDeal] })
    expect(filters.status).toBeUndefined()
    expect(filters.expected_close_at).toBeUndefined()
    expect(execute).toHaveBeenCalledTimes(1)
    const [sql, values] = execute.mock.calls[0]
    expect(sql).toContain('expected_close_at < CURRENT_DATE')
    expect(sql).toContain("status IN ('open', 'in_progress')")
    expect(sql).toContain('MAX(transitioned_at)')
    expect(sql).not.toContain('closure_outcome')
    expect(values).toEqual([tenantId, organizationId, expect.any(String)])
  })

  it('narrows stuck candidates to the requested pipeline, unassigned lane, and owner', async () => {
    const dealId = '66666666-6666-4666-8666-666666666666'
    const pipelineId = '77777777-7777-4777-8777-777777777777'
    const ownerUserId = '88888888-8888-4888-8888-888888888888'
    const { ctx, execute } = createDealFilterContext([{ id: dealId }])

    const filters = await buildDealListFilters(dealListQuerySchema.parse({
      isStuck: true, pipelineId, pipelineStageId: '__unassigned', ownerUserId,
    }), ctx)

    expect(filters).toEqual({
      id: { $in: [dealId] },
      pipeline_id: { $eq: pipelineId },
      pipeline_stage_id: { $eq: null },
      owner_user_id: { $eq: ownerUserId },
    })
    expect(execute).toHaveBeenCalledTimes(1)
    const [sql, values] = execute.mock.calls[0]
    expect(sql).toContain('pipeline_id IN (?)')
    expect(sql).toContain('pipeline_stage_id IS NULL')
    expect(sql).toContain('owner_user_id IN (?)')
    expect(sql).toContain('timing_transition.deal_id = customer_deals.id')
    expect(values).toEqual([tenantId, organizationId, pipelineId, ownerUserId, expect.any(String)])
  })

  it('narrows canonical personId/companyId filters before pagination', async () => {
    const personA = '33333333-3333-4333-8333-333333333333'
    const personB = '44444444-4444-4444-8444-444444444444'
    const companyA = '55555555-5555-4555-8555-555555555555'
    const dealA = '66666666-6666-4666-8666-666666666666'
    const dealB = '77777777-7777-4777-8777-777777777777'
    const { ctx, execute } = createDealFilterContext([{ id: dealA }, { id: dealB }])
    const parsed = dealListQuerySchema.parse({
      personId: `${personA},${personB}`,
      companyId: [companyA],
    })

    const filters = await buildDealListFilters(parsed, ctx)

    expect(filters.id).toEqual({ $in: [dealA, dealB] })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute.mock.calls[0]?.[0]).toContain('FROM customer_deals')
    expect(execute.mock.calls[0]?.[0]).toContain('customer_deal_people')
    expect(execute.mock.calls[0]?.[0]).toContain('customer_deal_companies')
    expect(execute.mock.calls[0]?.[1]).toEqual([
      organizationId,
      tenantId,
      personA,
      personB,
      companyA,
    ])
  })

  it('keeps legacy personEntityId/companyEntityId aliases as pre-pagination filters', async () => {
    const personA = '33333333-3333-4333-8333-333333333333'
    const personB = '44444444-4444-4444-8444-444444444444'
    const companyA = '55555555-5555-4555-8555-555555555555'
    const dealA = '66666666-6666-4666-8666-666666666666'
    const url =
      `https://example.test/api/customers/deals?personEntityId=${personA}` +
      `&personEntityId=${personB}&companyEntityId=${companyA}`
    const { ctx, execute } = createDealFilterContext([{ id: dealA }], url)
    const parsed = dealListQuerySchema.parse({})

    const filters = await buildDealListFilters(parsed, ctx)

    expect(filters.id).toEqual({ $in: [dealA] })
    expect(execute.mock.calls[0]?.[1]).toEqual([
      organizationId,
      tenantId,
      personA,
      personB,
      companyA,
    ])
  })

  it('collapses person/company association filters to no-match before pagination', async () => {
    const personA = '33333333-3333-4333-8333-333333333333'
    const { ctx } = createDealFilterContext([])
    const parsed = dealListQuerySchema.parse({ personId: personA })

    const filters = await buildDealListFilters(parsed, ctx)

    expect(filters.id).toEqual({ $eq: '00000000-0000-0000-0000-000000000000' })
  })
})

it('uses a tenant vocabulary for both plain and advanced status filters', async () => {
  const vocabulary = { won: ['Signed'], lost: ['declined'], closed: ['archived'] }
  const execute = jest.fn().mockResolvedValue([{ status: '  sIgNeD  ' }])
  const ctx = {
    auth: { tenantId, orgId: organizationId },
    container: {
      resolve: (key: string) => key === 'em' ? { getConnection: () => ({ execute }) } : ({
        getRecord: async () => ({ value: vocabulary, source: 'tenant', tenantId, updatedAt: '2026-10-18T00:00:00.000Z' }),
      }),
    },
  } as unknown as CrudCtx
  const plain = await buildDealListFilters(dealListQuerySchema.parse({ status: 'win' }), ctx)
  expect(plain.status).toEqual({ $in: ['Signed', '  sIgNeD  ', 'win', 'won'] })
  const mixed = await buildDealListFilters(dealListQuerySchema.parse({ status: 'win,Custom Review' }), ctx)
  expect(mixed.status).toEqual({ $in: ['Signed', '  sIgNeD  ', 'win', 'won', 'custom review', 'Custom Review'] })
  const { makeRuleTree } = await import('@open-mercato/shared/lib/query/advanced-filter-tree')
  const { serializeTree } = await import('@open-mercato/shared/lib/query/advanced-filter')
  const utils = await import('../../utils')
  const spy = jest.spyOn(utils, 'findMatchingEntityIdsWithQueryEngine').mockResolvedValue([])
  try {
    const tree = makeRuleTree({ field: 'status', operator: 'is', value: 'win' })
    await buildDealListFilters(dealListQuerySchema.parse(serializeTree(tree)), ctx)
    const filters = (spy.mock.calls[0]![0] as { filters: Record<string, unknown> }).filters
    expect(JSON.stringify(filters)).toContain('  sIgNeD  ')
    expect(JSON.stringify(filters)).toContain('won')
    const negative = makeRuleTree({ field: 'status', operator: 'is_not', value: 'win' })
    await buildDealListFilters(dealListQuerySchema.parse(serializeTree(negative)), ctx)
    expect(JSON.stringify(spy.mock.calls[1]![0].filters)).toContain('$nin')
    expect(JSON.stringify(spy.mock.calls[1]![0].filters)).toContain('  sIgNeD  ')
    const callsBeforeTextFilter = execute.mock.calls.length
    const text = makeRuleTree({ field: 'status', operator: 'contains', value: 'Signed' })
    await buildDealListFilters(dealListQuerySchema.parse(serializeTree(text)), ctx)
    expect(execute).toHaveBeenCalledTimes(callsBeforeTextFilter)
  } finally {
    spy.mockRestore()
  }
})

describe('customers deals list hasExpectedCloseAt filter', () => {
  it('maps true to not-null, false to null and leaves absent untouched', async () => {
    expect((await buildDealListFilters(dealListQuerySchema.parse({ hasExpectedCloseAt: 'true' }))).expected_close_at)
      .toEqual({ $ne: null })
    expect((await buildDealListFilters(dealListQuerySchema.parse({ hasExpectedCloseAt: 'false' }))).expected_close_at)
      .toEqual({ $eq: null })
    expect((await buildDealListFilters(dealListQuerySchema.parse({}))).expected_close_at).toBeUndefined()
  })

  it('keeps the range alone when true is combined with a close date range', async () => {
    const filters = await buildDealListFilters(
      dealListQuerySchema.parse({ hasExpectedCloseAt: 'true', expectedCloseAtFrom: '2026-11-01', expectedCloseAtTo: '2026-11-30' }),
    )
    expect(filters.expected_close_at).toEqual({
      $gte: new Date('2026-11-01'),
      $lte: new Date('2026-11-30'),
    })
  })

  it('keeps the overdue bound when true is combined with isOverdue', async () => {
    const filters = await buildDealListFilters(
      dealListQuerySchema.parse({ hasExpectedCloseAt: 'true', isOverdue: 'true' }),
    )
    const range = filters.expected_close_at as Record<string, unknown>
    expect(range.$lt).toBeInstanceOf(Date)
    expect(range.$ne).toBeUndefined()
  })

  it('intersects false with the needsAttention composite', async () => {
    const { ctx } = createDealFilterContext([{ id: '33333333-3333-4333-8333-333333333333' }])
    const filters = await buildDealListFilters(
      dealListQuerySchema.parse({ hasExpectedCloseAt: 'false', needsAttention: 'true', isOverdue: 'true' }),
      ctx,
    )
    expect(filters.expected_close_at).toEqual({ $eq: null })
    expect(filters.id).toEqual({ $in: ['33333333-3333-4333-8333-333333333333'] })
  })
})

describe('customers deals list contradiction check', () => {
  const params = (query: string) => new URLSearchParams(query)

  it('rejects false combined with a close date range', () => {
    expect(findDealListQueryContradiction(params('hasExpectedCloseAt=false&expectedCloseAtFrom=2026-11-01'))).toBe('undated_with_close_date_range')
    expect(findDealListQueryContradiction(params('hasExpectedCloseAt=false&expectedCloseAtTo=2026-11-01'))).toBe('undated_with_close_date_range')
  })

  it('rejects false combined with isOverdue unless needsAttention is set', () => {
    expect(findDealListQueryContradiction(params('hasExpectedCloseAt=false&isOverdue=true'))).toBe('undated_with_overdue')
    expect(findDealListQueryContradiction(params('hasExpectedCloseAt=false&isOverdue=true&needsAttention=true'))).toBeNull()
    expect(findDealListQueryContradiction(params('hasExpectedCloseAt=false&needsAttention=true'))).toBeNull()
  })

  it('rejects false with isOverdue when needsAttention is explicitly false', () => {
    expect(
      findDealListQueryContradiction(params('needsAttention=false&isOverdue=true&hasExpectedCloseAt=false')),
    ).toBe('undated_with_overdue')
  })

  it('ignores close-date params the filter builder cannot parse', () => {
    expect(findDealListQueryContradiction(params('hasExpectedCloseAt=false&expectedCloseAtFrom=garbage'))).toBeNull()
    expect(findDealListQueryContradiction(params('hasExpectedCloseAt=false&expectedCloseAtTo='))).toBeNull()
  })

  it('allows true with ranges and absent values', () => {
    expect(findDealListQueryContradiction(params('hasExpectedCloseAt=true&expectedCloseAtFrom=2026-11-01'))).toBeNull()
    expect(findDealListQueryContradiction(params('isOverdue=true'))).toBeNull()
  })

  it('returns 400 from the list GET handler', async () => {
    const response = await GET(new Request('https://example.test/api/customers/deals?hasExpectedCloseAt=false&isOverdue=true'))
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ code: 'undated_with_overdue', error: expect.any(String) })
  })
})

describe('customers deals list query schema stays extendable', () => {
  it('supports extend and the OpenAPI ids param', () => {
    const extended = dealListQuerySchema.extend({ extra: z.string().optional() })
    expect(extended.parse({ extra: 'x', hasExpectedCloseAt: 'false' })).toMatchObject({ extra: 'x', hasExpectedCloseAt: false })
    const getDoc = openApi.methods?.GET as { query?: unknown } | undefined
    expect(getDoc?.query).toBeInstanceOf(z.ZodObject)
    const shape = (getDoc?.query as z.ZodObject<z.ZodRawShape>).shape
    expect(shape).toHaveProperty('ids')
    expect(shape).toHaveProperty('hasExpectedCloseAt')
  })

  it('documents the contradiction 400 on the list GET', () => {
    const errors = (openApi.methods?.GET as { errors?: Array<{ status: number }> } | undefined)?.errors ?? []
    expect(errors.some((entry) => entry.status === 400)).toBe(true)
    expect(openApi.methods?.POST).toBeDefined()
    expect(openApi.methods?.PUT).toBeDefined()
    expect(openApi.methods?.DELETE).toBeDefined()
  })
})
