import {
  parseIdList,
  buildProductFilters,
  buildPricingContext,
  scoreProductSearchRelevance,
  PUT,
} from '../products/route'
import { offerChangesHeader } from '../../lib/offerChangesProtocol'
import { parseBooleanFlag, sanitizeSearchTerm } from '../helpers'
import { buildCustomFieldFiltersFromQuery } from '@open-mercato/shared/lib/crud/custom-fields'
import { warnOnEncryptedLikeFilter } from '@open-mercato/shared/lib/encryption/likeFilterWarning'
import { PRODUCT_SEARCH_COLUMNS } from '../../lib/productSearch'

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  buildCustomFieldFiltersFromQuery: jest.fn(),
  extractAllCustomFieldEntries: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/likeFilterWarning', () => ({
  warnOnEncryptedLikeFilter: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

describe('catalog products route helpers', () => {
  it('rejects an unsupported offer protocol before reading the mutation body', async () => {
    const request = new Request('http://localhost/api/catalog/products', {
      method: 'PUT',
      headers: { [offerChangesHeader]: 'unsupported-protocol' },
      body: '{',
    })
    const readBody = jest.spyOn(request, 'json')
    const response = await PUT(request)
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'extension_policy_mismatch', code: 'extension_policy_mismatch' })
    expect(readBody).not.toHaveBeenCalled()
  })

  beforeEach(() => {
    ;(warnOnEncryptedLikeFilter as jest.Mock).mockClear()
    ;(buildCustomFieldFiltersFromQuery as jest.Mock).mockResolvedValue({ custom: { $eq: 'value' } })
  })

  it('sanitizes search terms and parses identifiers', () => {
    expect(sanitizeSearchTerm('  shoes_% ')).toBe('shoes')
    expect(parseBooleanFlag('true')).toBe(true)
    expect(parseBooleanFlag('unknown')).toBeUndefined()
    expect(parseIdList('id1,not-a-uuid')).toHaveLength(0)
    expect(parseIdList('11111111-1111-4111-8111-111111111111, 22222222-2222-4222-8222-222222222222')).toEqual([
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
    ])
  })

  it('builds pricing context with sensible defaults and fallbacks', () => {
    const ctx = buildPricingContext({ quantity: 'not-a-number', priceDate: 'invalid', channelId: null } as any, 'channel-fallback')
    expect(ctx.quantity).toBe(1)
    expect(ctx.channelId).toBe('channel-fallback')
    expect(ctx.date).toBeInstanceOf(Date)
  })

  it('builds product filters and merges offer + custom field context without a CatalogProduct prequery (#13726)', async () => {
    const offerRows = [
      { id: 'offer-1', product: 'prod-1' },
      { id: 'offer-2', product: { id: 'prod-2' } },
    ]
    const forkedEm = {
      find: jest.fn(async () => offerRows),
    }
    const em = { fork: () => forkedEm }
    const container = { resolve: jest.fn().mockReturnValue(em) }
    const filters = await buildProductFilters(
      {
        search: '  luxe_% ',
        status: ' status ',
        isActive: 'true',
        configurable: 'false',
        channelIds: '11111111-1111-4111-8111-111111111111',
        customFieldset: ' fashion ',
      } as any,
      { container, auth: { tenantId: 'tenant-1' } } as any,
    )

    expect(forkedEm.find).toHaveBeenCalledTimes(1)
    expect(buildCustomFieldFiltersFromQuery).toHaveBeenCalledWith({
      entityIds: expect.any(Array),
      query: expect.any(Object),
      em,
      tenantId: 'tenant-1',
      fieldset: 'fashion',
    })
    expect(filters.status_entry_id).toEqual({ $eq: 'status' })
    expect(filters.is_active).toBe(true)
    expect(filters.is_configurable).toBe(false)
    expect(filters.$accentSearch).toEqual({
      columns: [...PRODUCT_SEARCH_COLUMNS],
      term: 'luxe',
    })
    expect(filters.id).toEqual({ $in: ['prod-1', 'prod-2'] })
    expect((filters as any).custom).toEqual({ $eq: 'value' })
  })

  it('pushes accent-insensitive product search into QueryEngine via $accentSearch instead of a prequery (issues #6074, #13726)', async () => {
    const forkedEm = {
      find: jest.fn().mockResolvedValue([]),
    }
    const em = { fork: () => forkedEm }
    const container = { resolve: jest.fn().mockReturnValue(em) }
    ;(buildCustomFieldFiltersFromQuery as jest.Mock).mockResolvedValueOnce({})

    const filters = await buildProductFilters(
      { search: 'hustawka' } as any,
      { container, auth: { tenantId: 'tenant-1' } } as any,
    )

    expect(forkedEm.find).not.toHaveBeenCalled()
    expect(filters.id).toBeUndefined()
    expect(filters.$accentSearch).toEqual({
      columns: [...PRODUCT_SEARCH_COLUMNS],
      term: 'hustawka',
    })
  })

  it('passes fullwidth LIKE look-alikes raw to $accentSearch so QueryEngine escapes them after unaccent folds them (issue #6465)', async () => {
    const forkedEm = {
      find: jest.fn().mockResolvedValue([]),
    }
    const em = { fork: () => forkedEm }
    const container = { resolve: jest.fn().mockReturnValue(em) }
    ;(buildCustomFieldFiltersFromQuery as jest.Mock).mockResolvedValueOnce({})

    const filters = await buildProductFilters(
      { search: 'Hu\uFF3Ftawka \uFF05 \uFF3C' } as any,
      { container, auth: { tenantId: 'tenant-1' } } as any,
    )

    expect(forkedEm.find).not.toHaveBeenCalled()
    expect(filters.$accentSearch).toEqual({
      columns: [...PRODUCT_SEARCH_COLUMNS],
      term: 'Hu\uFF3Ftawka \uFF05 \uFF3C',
    })
  })

  it('raises the encrypted-ILIKE diagnostic for the searched columns pushed into $accentSearch (issue #5051)', async () => {
    const forkedEm = {
      find: jest.fn().mockResolvedValue([]),
    }
    const em = { fork: () => forkedEm }
    const container = { resolve: jest.fn().mockReturnValue(em) }
    ;(buildCustomFieldFiltersFromQuery as jest.Mock).mockResolvedValueOnce({})

    await buildProductFilters(
      { search: 'hustawka' } as any,
      { container, auth: { tenantId: 'tenant-1' } } as any,
    )

    const calls = (warnOnEncryptedLikeFilter as jest.Mock).mock.calls.map(([params]) => params) as Array<{
      likeFields?: string[]
      tenantId?: string | null
    }>
    const explicit = calls.filter((params) => params.likeFields)
    expect(explicit).toHaveLength(1)
    expect(explicit[0].likeFields).toEqual(['title', 'subtitle', 'description', 'sku', 'handle'])
    expect(explicit[0].tenantId).toBe('tenant-1')
  })

  it('dispatches independent filter prequeries concurrently and intersects them alongside $accentSearch (issue #3179)', async () => {
    const expectedConcurrent = 3
    let dispatched = 0
    let releaseBarrier: () => void = () => {}
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve
    })

    const rowsForWhere = (where: any) => {
      if (where?.channelId) return [{ id: 'o2', product: 'p2' }, { id: 'o3', product: 'p3' }, { id: 'o4', product: 'p4' }]
      if (where?.category) return [{ id: 'a2', product: 'p2' }, { id: 'a3', product: 'p3' }]
      if (where?.tag) return [{ id: 't3', product: { id: 'p3' } }]
      return []
    }

    // Each query parks on a shared barrier that only releases once every
    // independent prequery has been dispatched. Sequential awaits can never
    // reach that count, so this resolves only when they run concurrently.
    const find = jest.fn().mockImplementation(async (_entity: unknown, where: any) => {
      dispatched += 1
      if (dispatched >= expectedConcurrent) releaseBarrier()
      await barrier
      return rowsForWhere(where)
    })
    const forkedEm = { find }
    const em = { fork: () => forkedEm }
    const container = { resolve: jest.fn().mockReturnValue(em) }
    ;(buildCustomFieldFiltersFromQuery as jest.Mock).mockResolvedValueOnce({})

    let timer: ReturnType<typeof setTimeout> | undefined
    const guard = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('filter prequeries were awaited sequentially, not dispatched concurrently')),
        1000,
      )
    })

    try {
      const filters = await Promise.race([
        buildProductFilters(
          {
            search: 'widget',
            channelIds: '11111111-1111-4111-8111-111111111111',
            categoryIds: '22222222-2222-4222-8222-222222222222',
            tagIds: '33333333-3333-4333-8333-333333333333',
          } as any,
          { container, auth: { tenantId: 'tenant-1' } } as any,
        ),
        guard,
      ])

      expect(find).toHaveBeenCalledTimes(expectedConcurrent)
      // channel {p2,p3,p4} ∩ category {p2,p3} ∩ tag {p3} = {p3}, combined with $accentSearch in QueryEngine
      expect(filters.id).toEqual({ $eq: 'p3' })
      expect(filters.$accentSearch).toEqual({
        columns: [...PRODUCT_SEARCH_COLUMNS],
        term: 'widget',
      })
    } finally {
      if (timer) clearTimeout(timer)
      releaseBarrier()
    }
  })

  it('falls back to sentinel id when restricted products exclude the requested record', async () => {
    const forkedEm = {
      find: jest.fn().mockResolvedValue([{ product: 'prod-allowed' }]),
    }
    const em = { fork: () => forkedEm }
    const container = { resolve: jest.fn().mockReturnValue(em) }
    ;(buildCustomFieldFiltersFromQuery as jest.Mock).mockResolvedValueOnce({})

    const filters = await buildProductFilters(
      {
        id: 'prod-requested',
        channelIds: '11111111-1111-4111-8111-111111111111',
      } as any,
      { container, auth: { tenantId: 'tenant-1' } } as any,
    )

    expect(filters.id).toEqual({ $eq: '00000000-0000-0000-0000-000000000000' })
  })

  describe('prequery organization scope (issue #6466)', () => {
    const runScopedPrequeries = async (ctx: Record<string, unknown>) => {
      const find = jest.fn().mockResolvedValue([])
      const em = { fork: () => ({ find }) }
      const container = { resolve: jest.fn().mockReturnValue(em) }
      ;(buildCustomFieldFiltersFromQuery as jest.Mock).mockResolvedValueOnce({})
      await buildProductFilters(
        {
          search: 'hustawka',
          channelIds: '11111111-1111-4111-8111-111111111111',
          categoryIds: '22222222-2222-4222-8222-222222222222',
          tagIds: '33333333-3333-4333-8333-333333333333',
        } as any,
        { container, ...ctx } as any,
      )
      expect(find).toHaveBeenCalledTimes(3)
      return find.mock.calls.map(([, where]) => where as Record<string, unknown>)
    }

    it('does not restrict by organization when "All organizations" leaves the scope unrestricted', async () => {
      const wheres = await runScopedPrequeries({
        auth: { tenantId: 'tenant-1', orgId: null },
        selectedOrganizationId: null,
        organizationIds: null,
      })
      for (const where of wheres) {
        expect(where).not.toHaveProperty('organizationId')
        expect(where.tenantId).toBe('tenant-1')
      }
    })

    it('matches every organization in a multi-organization scope', async () => {
      const wheres = await runScopedPrequeries({
        auth: { tenantId: 'tenant-1', orgId: null },
        selectedOrganizationId: null,
        organizationIds: ['org-a', 'org-b'],
      })
      for (const where of wheres) {
        expect(where.organizationId).toEqual({ $in: ['org-a', 'org-b'] })
        expect(where.tenantId).toBe('tenant-1')
      }
    })

    it('matches nothing when the organization scope is empty', async () => {
      const wheres = await runScopedPrequeries({
        auth: { tenantId: 'tenant-1', orgId: null },
        selectedOrganizationId: null,
        organizationIds: [],
      })
      for (const where of wheres) {
        expect(where.organizationId).toEqual({ $in: [] })
      }
    })

    it('keeps the selected organization when no organization scope is resolved', async () => {
      const wheres = await runScopedPrequeries({
        auth: { tenantId: 'tenant-1', orgId: 'org-auth' },
        selectedOrganizationId: 'org-selected',
      })
      for (const where of wheres) {
        expect(where.organizationId).toBe('org-selected')
        expect(where.tenantId).toBe('tenant-1')
      }
    })
  })

  it('scores obvious product title and sku matches by relevance', () => {
    expect(scoreProductSearchRelevance('aurora', 'Aurora', 'AU-01')).toBe(0)
    expect(scoreProductSearchRelevance('aurora', 'Northern Lights', 'aurora')).toBe(1)
    expect(scoreProductSearchRelevance('aurora', 'Aurora Borealis', 'AB-01')).toBe(2)
    expect(scoreProductSearchRelevance('aurora', 'Northern Lights', 'AURORA-SKU')).toBe(3)
    expect(scoreProductSearchRelevance('aurora', 'Polar Aurora Light', 'NL-01')).toBe(4)
    expect(scoreProductSearchRelevance('aurora', 'Northern Lights', 'SKU-AURORA-01')).toBe(5)
    expect(scoreProductSearchRelevance('aurora', 'Borealis', 'NL-01')).toBe(6)
  })

  it('supports case-insensitive title matching for issue 1350 scenarios', () => {
    const ranked = [
      { title: 'Alpha', sku: 'SKU-A' },
      { title: 'Aurora', sku: 'AU-01' },
      { title: 'Northern Lights', sku: 'AURORA-SKU' },
      { title: 'Aurora Borealis', sku: 'AB-01' },
    ]
      .map((entry) => ({
        ...entry,
        score: scoreProductSearchRelevance('aurora', entry.title, entry.sku),
      }))
      .sort((left, right) => {
        if (left.score !== right.score) return left.score - right.score
        return left.title.localeCompare(right.title)
      })

    expect(ranked.map((entry) => entry.title)).toEqual([
      'Aurora',
      'Aurora Borealis',
      'Northern Lights',
      'Alpha',
    ])
  })
})
