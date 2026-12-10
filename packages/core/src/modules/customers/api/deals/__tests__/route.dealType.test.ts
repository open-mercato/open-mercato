import { asValue, createContainer } from 'awilix'
import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { buildQueryParams } from '@open-mercato/shared/lib/crud/query-params'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { serializeTree, type FilterOperator } from '@open-mercato/shared/lib/query/advanced-filter'
import { normalizeFilters } from '@open-mercato/shared/lib/query/join-utils'
import type { FilterGroup, FilterRule } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import { parseDealTypeFilterValues } from '../../../lib/dealTypeConstants'
import { GET, POST, PUT, buildDealListFilters, dealListQuerySchema, openApi } from '../route'

jest.mock('@open-mercato/shared/lib/crud/factory', () => {
  const factory = jest.requireActual<typeof import('@open-mercato/shared/lib/crud/factory')>('@open-mercato/shared/lib/crud/factory')
  return { ...factory, makeCrudRoute: jest.fn(factory.makeCrudRoute) }
})
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: async () => ctx.container }))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ctx.auth,
  getAuthFromCookies: async () => ctx.auth,
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => null,
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback?: string) => key.startsWith('customers.') || key.startsWith('errors.')
      ? `translation(${key})` : fallback ?? key,
  }),
}))

const route = jest.mocked(makeCrudRoute).mock.calls[0][0]
const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const dealId = '33333333-3333-4333-8333-333333333333'
const fetchIds = jest.fn()
const executeCommand = jest.fn()
const ctx: CrudCtx = {
  container: createContainer().register({
    em: asValue({ find: async () => [] }),
    commandBus: asValue({ execute: executeCommand }),
    queryEngine: asValue({ query: fetchIds }),
  }),
  auth: { sub: 'reader', tenantId, orgId: organizationId },
  selectedOrganizationId: organizationId,
  organizationScope: null,
  organizationIds: [organizationId],
}

function rule(operator: FilterOperator, value: unknown, field = 'deal_type'): FilterRule {
  return { id: crypto.randomUUID(), type: 'rule', field, operator, value }
}

function group(combinator: FilterGroup['combinator'], ...children: FilterGroup['children']): FilterGroup {
  return { id: crypto.randomUUID(), type: 'group', combinator, children }
}

function filterTree(root: FilterGroup, scalar: Record<string, unknown> = {}) {
  return buildDealListFilters(dealListQuerySchema.parse({ ...serializeTree({ root }), ...scalar }), ctx)
}

type SampleDeal = Record<string, string | null>

function matchesCompiled(filter: Record<string, unknown>, record: SampleDeal): boolean {
  return Object.entries(filter).every(([key, condition]) => {
    if (key === '$and') return (condition as Record<string, unknown>[]).every((child) => matchesCompiled(child, record))
    if (key === '$or') return (condition as Record<string, unknown>[]).some((child) => matchesCompiled(child, record))
    const actual = record[key] ?? null
    return Object.entries(condition as Record<string, unknown>).every(([operator, expected]) => {
      switch (operator) {
        case '$eq': return actual !== null && actual === expected
        case '$ne': return actual !== null && actual !== expected
        case '$in': return actual !== null && (expected as unknown[]).includes(actual)
        case '$nin': return actual !== null && !(expected as unknown[]).includes(actual)
        case '$exists': return (actual !== null) === expected
        default: throw new Error(`[internal] Unsupported operator ${operator}`)
      }
    })
  })
}

function matchesUntypedInclusive(node: FilterGroup | FilterRule, record: SampleDeal): boolean {
  if (node.type === 'group') {
    return node.combinator === 'and'
      ? node.children.every((child) => matchesUntypedInclusive(child, record))
      : node.children.some((child) => matchesUntypedInclusive(child, record))
  }
  const actual = record[node.field] ?? null
  const values = Array.isArray(node.value) ? node.value : [node.value]
  switch (node.operator) {
    case 'is': return actual === node.value
    case 'is_any_of': return values.includes(actual)
    case 'is_not': return actual !== node.value
    case 'is_none_of': return !values.includes(actual)
    default: throw new Error(`[internal] Unsupported operator ${node.operator}`)
  }
}

beforeEach(() => {
  executeCommand.mockReset().mockResolvedValue({ result: { dealId }, logEntry: null })
  fetchIds.mockReset().mockResolvedValue({ items: [{ id: dealId }] })
  jest.mocked(findWithDecryption).mockReset().mockResolvedValue([])
})

describe('deal type list filters', () => {
  it('preserves case, literal commas and first-seen order and enforces the raw bounds', () => {
    expect(parseDealTypeFilterValues([' Upsell ', '', 'upsell', 'Upsell', 'a,b'])).toEqual({
      ok: true, tokens: ['Upsell', 'upsell', 'a,b'],
    })
    const longest = 'a'.repeat(150)
    expect(parseDealTypeFilterValues(longest)).toEqual({ ok: true, tokens: [longest] })
    expect(parseDealTypeFilterValues(Array(32).fill('a'))).toEqual({ ok: true, tokens: ['a'] })
    for (const invalid of [Array(33).fill('a'), longest + 'b', 'a\u0000b', ['a', 1], 3, null, {}]) {
      expect(parseDealTypeFilterValues(invalid)).toMatchObject({ ok: false })
    }
  })

  it.each([
    ['dealType=upsell&dealType=renewal', { $in: ['upsell', 'renewal'] }],
    ['dealType=a,b', { $in: ['a,b'] }],
    ['dealTypeEmpty=true', { $eq: null }],
    ['dealTypeEmpty=false', { $ne: null }],
    ['dealType=renewal&dealTypeEmpty=false', { $in: ['renewal'] }],
    ['dealType=%20&dealTypeEmpty=true', { $eq: null }],
  ])('applies %s before pagination', async (params, expected) => {
    const query = buildQueryParams(new URLSearchParams(String(params)))
    expect(await buildDealListFilters(dealListQuerySchema.parse(query), ctx)).toEqual({ deal_type: expected })
    expect(fetchIds).not.toHaveBeenCalled()
  })

  it('honors interceptor rewrites for both token selection and contradictions', async () => {
    const request = new Request('https://example.test/api/customers/deals?dealType=original&dealTypeEmpty=true')
    const raw = buildQueryParams(new URL(request.url).searchParams)
    const effective = dealListQuerySchema.parse({ ...raw, dealType: ' Rewritten ', dealTypeEmpty: false })
    expect(await buildDealListFilters(effective, { ...ctx, request })).toEqual({ deal_type: { $in: ['Rewritten'] } })
    expect(await buildDealListFilters(dealListQuerySchema.parse({}), { ...ctx, request })).toEqual({})
    await expect(buildDealListFilters({ ...effective, dealTypeEmpty: true }, ctx)).rejects.toMatchObject({
      status: 400,
      body: { code: 'deal_type_empty_with_tokens', error: 'translation(customers.deals.filters.dealTypeEmptyWithTokens)' },
    })
  })

  it.each([Array(33).fill('x'), ['a\u0000b'], ['a'.repeat(151)]].map((dealType) => [dealType]))(
    'rejects invalid scalar query values', async (dealType) => {
      await expect(buildDealListFilters(dealListQuerySchema.parse({ dealType }), ctx)).rejects.toMatchObject({ status: 400 })
    },
  )

  it('lifts a single valueless rule and every top-level positive AND rule', async () => {
    expect(await filterTree(group('and', rule('is_empty', null)))).toEqual({ deal_type: { $eq: null } })
    expect(await filterTree(group('and', rule('is_not_empty', null)))).toEqual({ deal_type: { $ne: null } })
    expect(await filterTree(group('and',
      rule('equals', ' Upsell '), rule('is_any_of', ['Upsell', 'a,b']),
    ), { pipelineStage: 'marketing_qualified_lead' })).toMatchObject({
      $and: [
        { $or: expect.any(Array) },
        { deal_type: { $in: ['Upsell'] } },
        { deal_type: { $in: ['Upsell', 'a,b'] } },
      ],
    })
    expect(fetchIds).not.toHaveBeenCalled()
  })

  it.each([
    ['is_not', ' upsell ', { $ne: 'upsell' }],
    ['not_equals', ' upsell ', { $ne: 'upsell' }],
    ['is_none_of', ['Upsell', 'Upsell', 'a,b'], { $nin: ['Upsell', 'a,b'] }],
  ] as const)('includes untyped deals for %s', async (operator, value, predicate) => {
    expect(await filterTree(group('and', rule(operator, value)))).toEqual({ id: { $in: [dealId] } })
    expect(fetchIds).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      filters: { $or: [{ deal_type: predicate }, { deal_type: { $exists: false } }] },
    }))
  })

  it.each(['["renewal"]', '{}'])('keeps the single-value token %s literal in the list and the current-view export', async (literal) => {
    expect(await filterTree(group('and', rule('is', literal)))).toEqual({ deal_type: { $in: [literal] } })
    await filterTree(group('and', rule('not_equals', literal)))
    expect(fetchIds).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      filters: { $or: [{ deal_type: { $ne: literal } }, { deal_type: { $exists: false } }] },
    }))
    fetchIds.mockReset().mockResolvedValue({ items: [{ id: dealId, deal_type: literal }], total: 1 })
    const params = new URLSearchParams(serializeTree({ root: group('and', rule('is', literal)) }))
    const response = await GET(new Request(`https://example.test/api/customers/deals?${params}&format=csv&exportScope=current`))
    expect(response.status).toBe(200)
    expect(fetchIds).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      filters: { deal_type: { $in: [literal] } },
    }))
  })

  it('merges ANDed exclusions into one untyped-inclusive branch and adds a single untyped alternative to an OR', async () => {
    const exclusions = Array.from({ length: 10 }, (_, index) => index % 2
      ? rule('is_not', `type ${index}`)
      : rule('is_none_of', [`type ${index}`, 'shared']))
    await filterTree(group('and', rule('is_any_of', ['kept']), group('and', ...exclusions)))
    const excluded = ['type 0', 'shared', 'type 1', 'type 2', 'type 3', 'type 4', 'type 5', 'type 6', 'type 7', 'type 8', 'type 9']
    expect(fetchIds).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      filters: { $and: [
        { deal_type: { $in: ['kept'] } },
        { $or: [{ deal_type: { $nin: excluded } }, { deal_type: { $exists: false } }] },
      ] },
    }))
    await filterTree(group('or', rule('is_not', 'a'), rule('is_none_of', ['b'])))
    expect(fetchIds).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      filters: { $or: [{ deal_type: { $ne: 'a' } }, { deal_type: { $nin: ['b'] } }, { deal_type: { $exists: false } }] },
    }))
  })

  it('inlines nested AND groups so separately grouped exclusions stay within the query branch limit', async () => {
    const nested = Array.from({ length: 10 }, (_, index) => index === 9
      ? group('or', group('and', rule('is_not', `type ${index}`)))
      : group('and', rule('is_not', `type ${index}`)))
    await filterTree(group('and', rule('is_any_of', ['kept']), ...nested))
    const filters = fetchIds.mock.lastCall?.[1]?.filters
    expect(filters).toEqual({ $and: [
      { deal_type: { $in: ['kept'] } },
      { $or: [{ deal_type: { $nin: nested.map((_, index) => `type ${index}`) } }, { deal_type: { $exists: false } }] },
    ] })
    expect(normalizeFilters(filters)).toHaveLength(3)
  })

  it('keeps exclusions inside ANDed OR groups within the query branch limit', async () => {
    const groups = Array.from({ length: 7 }, (_, index) => group('or', rule('is_not', `T${index}`), rule('is', `X${index}`, 'title')))
    await filterTree(group('and', ...groups))
    const filters = fetchIds.mock.lastCall?.[1]?.filters
    expect(() => normalizeFilters(filters)).not.toThrow()
    expect(new Set(normalizeFilters(filters).map((clause) => clause.orGroup)).size).toBe(129)
  })

  it.each([
    ['ANDed OR groups', group('and', ...Array.from({ length: 3 }, (_, index) => group('or', rule('is_not', `T${index}`), rule('is', `X${index}`, 'title'))))],
    ['an OR of a typed and an untyped branch', group('or', group('and', rule('is_not', 'T0'), rule('is', 'X0', 'title')), rule('is', 'X1', 'title'))],
    ['mixed exclusions beside other conditions', group('and',
      rule('is_none_of', ['T0', 'T1']), group('or', rule('is_not', 'T2'), rule('is', 'X0', 'title')), rule('is', 'X1', 'title'),
    )],
    ['an exclusion beside a positive branch under OR', group('or', rule('is_not', 'T0'), group('and', rule('is_any_of', ['T1']), rule('is', 'X0', 'title')))],
  ])('matches exactly the deals an untyped-inclusive reading of %s selects', async (_label, tree) => {
    await filterTree(tree)
    const filters = fetchIds.mock.lastCall?.[1]?.filters as Record<string, unknown>
    for (const dealType of [null, 'T0', 'T1', 'T2', 'other']) {
      for (const title of [null, 'X0', 'X1', 'X2', 'other']) {
        const record = { deal_type: dealType, title }
        expect([record, matchesCompiled(filters, record)]).toEqual([record, matchesUntypedInclusive(tree, record)])
      }
    }
  })

  it('keeps OR branches in the tree and only lifts direct positive AND children', async () => {
    const branches = group('or', rule('is', ' A '), rule('is_empty', null))
    await filterTree(branches)
    const nested = { $or: [{ deal_type: { $eq: 'A' } }, { deal_type: { $exists: false } }] }
    expect(fetchIds).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ filters: nested }))
    const filters = await filterTree(group('and', rule('is_not_empty', null), branches))
    expect(filters).toEqual({ deal_type: { $ne: null }, id: { $in: [dealId] } })
    expect(fetchIds).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      filters: { $and: [{ deal_type: { $ne: null } }, nested] },
    }))
  })

  it.each([
    [{ dealType: 'A' }, { $in: ['A'] }],
    [{ dealTypeEmpty: false }, { $ne: null }],
  ])('keeps the tree with a scalar and returns no rows when the ID intersection is empty', async (scalar, base) => {
    fetchIds.mockResolvedValue({ items: [] })
    expect(await filterTree(group('and', rule('equals', ' B ')), scalar)).toEqual({
      deal_type: base, id: { $eq: '00000000-0000-0000-0000-000000000000' },
    })
    expect(fetchIds).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      filters: { $and: [{ deal_type: base }, { deal_type: { $eq: 'B' } }] },
    }))
  })

  it.each([
    ['contains', 'a'], ['has_any_of', ['a']], ['is', ' '], ['is_any_of', [' ']],
    ['is', null], ['is_not', 'a'.repeat(151)], ['is_none_of', ['a', 3]], ['is_any_of', Array(33).fill('a')],
  ] as const)('rejects malformed or unsupported nested %s rules before looking up IDs', async (operator, value) => {
    await expect(filterTree(group('or', rule('is', 'other'), group('and', rule(operator, value))))).rejects.toMatchObject({
      status: 400, body: { error: 'customers.deals.filters.invalidDealType' },
    })
    expect(fetchIds).not.toHaveBeenCalled()
  })

  it('rejects an unrecognized operator that the generic deserializer would otherwise discard', async () => {
    const query = serializeTree({ root: group('and', rule('is', 'a')) })
    query['filter[root][children][0][op]'] = 'unrecognized'
    await expect(buildDealListFilters(dealListQuerySchema.parse(query), ctx)).rejects.toMatchObject({ status: 400 })
  })

  it('rejects a deal_type rule hidden behind a repeated field key', async () => {
    const params = new URLSearchParams(serializeTree({ root: group('and', rule('is', 'a')) }))
    params.set('filter[root][children][0][op]', 'unrecognized')
    params.append('filter[root][children][0][field]', 'title')
    const response = await GET(new Request(`https://example.test/api/customers/deals?${params}`))
    expect(response.status).toBe(400)
  })

  it('returns a translated 400 from both the list and the current-view export', async () => {
    const params = new URLSearchParams(serializeTree({ root: group('and', rule('is_any_of', [])) }))
    for (const suffix of ['', '&format=csv']) {
      const response = await GET(new Request(`https://example.test/api/customers/deals?${params}${suffix}`))
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ error: 'translation(customers.deals.filters.invalidDealType)' })
    }
  })

  it('propagates ID lookup failures', async () => {
    fetchIds.mockRejectedValue(new Error('[internal] ID lookup failed'))
    await expect(filterTree(group('or', rule('is', 'a')))).rejects.toThrow('ID lookup failed')
  })
})

describe('deal type list response and writes', () => {
  it('dispatches the round-tripped list field to the update command via PUT', async () => {
    const response = await PUT(new Request('https://example.test/api/customers/deals', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: dealId, deal_type: ' Legacy,Type ' }),
    }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    expect(executeCommand).toHaveBeenCalledWith('customers.deals.update', expect.objectContaining({
      input: expect.objectContaining({ id: dealId, dealType: 'Legacy,Type' }),
    }))
  })

  it.each([
    ['current', { deal_type: { $in: ['a,b'] } }],
    ['full', {}],
  ])('exports deal_type in the %s CSV with the requested scope', async (scope, filters) => {
    fetchIds.mockResolvedValue({ items: [{ id: dealId, deal_type: 'a,b' }], total: 1 })
    const response = await GET(new Request(`https://example.test/api/customers/deals?dealType=a,b&format=csv&exportScope=${scope}`))
    expect(response.status).toBe(200)
    const csv = await response.text()
    expect(csv.split('\n')[0].split(',')).toContain('Deal Type')
    expect(csv).toContain('"a,b"')
    expect(fetchIds).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      fields: expect.arrayContaining(['deal_type']), filters, tenantId, organizationIds: [organizationId],
    }))
  })

  it('selects the field for lists and exports, preserves a token, and defaults a missing type to null', async () => {
    expect(route.list!.fields).toContain('deal_type')
    expect(await route.list!.cacheScope!({}, ctx)).toBe('deal-type-v1')
    const payload = { items: [{ id: dealId, deal_type: 'a,b' }, { id: 'legacy' }], total: 17 }
    await route.hooks!.afterList!(payload, { ...ctx, query: {} })
    expect(payload).toMatchObject({ items: [{ deal_type: 'a,b' }, { deal_type: null }], total: 17 })
  })

  it('documents the type in the list item, query params and contradiction envelope', () => {
    const list = openApi.methods!.GET!
    expect(list.query!.parse({ dealType: ['a,b', 'c'], dealTypeEmpty: 'false' })).toMatchObject({
      dealType: ['a,b', 'c'], dealTypeEmpty: false,
    })
    const contradiction = list.errors!.find(({ status }) => status === 400)!.schema!
    expect(contradiction.safeParse({ code: 'deal_type_empty_with_tokens', error: 'invalid' }).success).toBe(true)
    expect(contradiction.safeParse({ error: 'customers.deals.filters.invalidDealType' }).success).toBe(true)
    const schema = list.responses![0].schema!
    const page = { total: 1, totalPages: 1 }
    expect(schema.safeParse({ ...page, items: [{ id: dealId, title: 'Deal', deal_type: null }] }).success).toBe(true)
    expect(schema.safeParse({ ...page, items: [{ id: dealId, title: 'Deal', deal_type: 1 }] }).success).toBe(false)
  })

  describe.each([
    ['create', { title: 'Deal' }],
    ['update', { id: dealId }],
  ] as const)('%s input', (action, base) => {
    const mapInput = (body: Record<string, unknown>) => route.actions![action]!.mapInput!({ raw: body, parsed: body, ctx })

    it('preserves organization denial semantics for the action', async () => {
      const expected = action === 'update'
        ? { status: 404, body: { error: 'translation(customers.errors.deal_not_found)' } }
        : { status: 403 }
      await expect(mapInput({ ...base, organizationId: '44444444-4444-4444-8444-444444444444' })).rejects.toMatchObject(expected)
    })

    it('preserves omission, nulls and exact case and accepts the longest token', async () => {
      expect(await mapInput(base)).not.toHaveProperty('dealType')
      for (const dealType of [null, '', '  ']) {
        expect(await mapInput({ ...base, dealType })).toMatchObject({ dealType: null })
      }
      for (const dealType of ['Upsell', 'a'.repeat(150)]) {
        expect(await mapInput({ ...base, dealType: ` ${dealType} ` })).toMatchObject({ dealType })
      }
    })

    it('round-trips a snake_case list value through the scoped command parser', async () => {
      expect(await mapInput({ ...base, deal_type: 'Legacy,Type' })).toMatchObject({ dealType: 'Legacy,Type' })
    })

    it('keeps every invalid field in the form error map alongside the type', async () => {
      const method = action === 'create' ? 'POST' : 'PUT'
      const response = await (action === 'create' ? POST : PUT)(new Request('https://example.test/api/customers/deals', {
        method, body: JSON.stringify({ ...base, title: '', dealType: 123 }), headers: { 'content-type': 'application/json' },
      }))
      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.fieldErrors).toMatchObject({ dealType: 'translation(customers.deals.form.dealType.invalid)' })
      expect(Object.keys(body.fieldErrors)).toEqual(expect.arrayContaining(['dealType', 'title']))
    })

    it.each(['a'.repeat(151), 'a\u0000b', 123])('returns a translated field error for invalid values', async (dealType) => {
      const method = action === 'create' ? 'POST' : 'PUT'
      const response = await (action === 'create' ? POST : PUT)(new Request('https://example.test/api/customers/deals', {
        method, body: JSON.stringify({ ...base, dealType }), headers: { 'content-type': 'application/json' },
      }))
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({
        fieldErrors: { dealType: 'translation(customers.deals.form.dealType.invalid)' },
        details: [expect.objectContaining({ path: ['dealType'], message: 'translation(customers.deals.form.dealType.invalid)' })],
      })
    })
  })
})
