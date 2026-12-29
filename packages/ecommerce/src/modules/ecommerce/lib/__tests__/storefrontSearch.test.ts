import type { AwilixContainer } from 'awilix'
import type { EffectiveAssortmentScope } from '@open-mercato/shared/lib/catalog-visibility'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { normalizeFilters, type NormalizedFilter } from '@open-mercato/shared/lib/query/join-utils'
import type { QueryOptions, Where } from '@open-mercato/shared/lib/query/types'
import type { SearchOptions, SearchResult, SearchStrategy } from '@open-mercato/shared/modules/search'
import { ecommerceStoreSettingsSchema } from '../../data/validators'
import { loadStorefrontVisibleCategories, type StorefrontVisibleCategory } from '../storefrontCategories'
import {
  loadStorefrontTranslations,
  resolveStorefrontAvailability,
  storefrontAvailabilityKey,
} from '../storefrontCatalogSupport'
import { resolveStorefrontPrices } from '../storefrontPricing'
import { createRecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'
import type { RowAccessDecision } from '@open-mercato/shared/lib/access/types'
import { CATALOG_PRODUCT_FILTER_JOINS } from '@open-mercato/core/modules/catalog/lib/productFilters'
import { buildStorefrontProductFilterClause } from '../storefrontProducts'
import {
  STOREFRONT_PRODUCT_SEARCH_FIELDS,
  readStorefrontSearchBackendPreference,
  selectStorefrontSearchBackend,
  suggestStorefrontSearch,
  type StorefrontSearchBackendPreference,
} from '../storefrontSearch'
import type { BuyerContext, StoreContext } from '../types'
import { evaluateIndexDocFilter } from './indexDocFilterEvaluator'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: reportErrorMock }),
}))

jest.mock('../storefrontPricing', () => ({ resolveStorefrontPrices: jest.fn() }))

jest.mock('../storefrontCategories', () => ({ loadStorefrontVisibleCategories: jest.fn() }))

jest.mock('../storefrontProducts', () => ({ buildStorefrontProductFilterClause: jest.fn() }))

jest.mock('../storefrontCatalogSupport', () => ({
  ...jest.requireActual('../storefrontCatalogSupport'),
  loadStorefrontTranslations: jest.fn(),
  resolveStorefrontAvailability: jest.fn(),
}))

const reportErrorMock = jest.fn()
const mockedFind = findWithDecryption as jest.Mock
const mockedPrices = resolveStorefrontPrices as jest.Mock
const mockedCategories = loadStorefrontVisibleCategories as jest.Mock
const mockedFilterClause = buildStorefrontProductFilterClause as jest.Mock
const mockedTranslations = loadStorefrontTranslations as jest.Mock
const mockedAvailability = resolveStorefrontAvailability as jest.Mock

const TENANT_ID = 'tenant-1'
const ORGANIZATION_ID = 'org-1'
const PRODUCT_ENTITY = 'catalog:catalog_product'

type ProductFixture = {
  id: string
  title: string
  subtitle?: string | null
  description?: string | null
  sku: string
  handle?: string | null
  hsCode?: string | null
  customFields?: Record<string, string>
  categoryIds: string[]
  score: number
  isActive?: boolean
  tenantId?: string
  hideWhenOutOfStock?: boolean
}

type ProductRow = Record<string, unknown> & { id: string; title: string; sku: string }

let products: ProductFixture[] = []
let categories: StorefrontVisibleCategory[] = []
const counters = { engine: 0, strategy: 0, media: 0 }
let privateMediaProductIds = new Set<string>()
const engineCalls: QueryOptions[] = []
const strategyCalls: SearchOptions[] = []

function scopeKeys(product: ProductFixture): string[] {
  return product.categoryIds.map((id) => `cat:${id}`).sort((left, right) => left.localeCompare(right))
}

function productRow(product: ProductFixture): ProductRow {
  return {
    id: product.id,
    title: product.title,
    subtitle: product.subtitle ?? null,
    description: product.description ?? null,
    sku: product.sku,
    handle: product.handle ?? product.id,
    hs_code: product.hsCode ?? null,
    default_media_id: `media-${product.id}`,
    default_media_url: `https://cdn.example.com/${product.id}.jpg`,
    tenant_id: product.tenantId ?? TENANT_ID,
    organization_id: ORGANIZATION_ID,
    deleted_at: null,
    is_active: product.isActive ?? true,
    scope_keys: scopeKeys(product),
  }
}

function listOf(value: unknown): string[] {
  return Array.isArray(value) ? value.map((entry) => String(entry)) : [String(value)]
}

function evaluateLeaf(row: ProductRow, filter: NormalizedFilter): boolean {
  const actual = row[filter.field]
  switch (filter.op) {
    case 'eq':
      return filter.value === null ? actual === null || actual === undefined : actual === filter.value
    case 'in':
      return listOf(filter.value).includes(String(actual))
    case 'nin':
      return !listOf(filter.value).includes(String(actual))
    case 'exists':
      return filter.value ? actual !== undefined && actual !== null : actual === undefined || actual === null
    case 'overlap':
      return Array.isArray(actual) && actual.some((entry) => listOf(filter.value).includes(String(entry)))
    case 'noverlap':
      return Array.isArray(actual) && !actual.some((entry) => listOf(filter.value).includes(String(entry)))
    default:
      throw new Error(`[internal] fake query engine does not support ${filter.op}`)
  }
}

function rowMatches(row: ProductRow, filters: Where): boolean {
  const normalized = normalizeFilters(filters)
  if (!normalized.filter((filter) => !filter.orGroup).every((filter) => evaluateLeaf(row, filter))) return false
  const groups = new Map<string, NormalizedFilter[]>()
  for (const filter of normalized) {
    if (!filter.orGroup) continue
    groups.set(filter.orGroup, [...(groups.get(filter.orGroup) ?? []), filter])
  }
  if (groups.size === 0) return true
  return Array.from(groups.values()).some((group) => group.every((filter) => evaluateLeaf(row, filter)))
}

const queryEngine = {
  async query(_entity: string, options: QueryOptions = {}) {
    counters.engine += 1
    engineCalls.push(options)
    const rows = products
      .map(productRow)
      .filter(
        (row) =>
          row.tenant_id === options.tenantId &&
          row.organization_id === options.organizationId &&
          rowMatches(row, (options.filters ?? {}) as Where),
      )
      .sort((left, right) => left.title.localeCompare(right.title))
    const pageSize = options.page?.pageSize ?? 20
    return { items: rows.slice(0, pageSize), total: rows.length, page: 1, pageSize }
  },
}

type FakeStrategyOptions = {
  id: string
  supportsIndexDocFilter?: boolean
  supportsFieldFilter?: boolean
  ignoreFilter?: boolean
  ignoreTenant?: boolean
  fail?: boolean
  partialMatch?: boolean
  partialIds?: string[]
  tokenMatchMode?: boolean
}

function indexedFieldsFor(product: ProductFixture): Record<string, string> {
  const fields: Record<string, string> = {
    title: product.title,
    sku: product.sku,
    handle: product.handle ?? product.id,
  }
  if (product.subtitle) fields.subtitle = product.subtitle
  if (product.description) fields.description = product.description
  if (product.hsCode) fields.hs_code = product.hsCode
  for (const [key, value] of Object.entries(product.customFields ?? {})) {
    fields[`cf:${key}`] = value
  }
  return fields
}

function tokenizeWords(value: string): string[] {
  return value.toLowerCase().split(/[^a-z0-9]+/i).filter((word) => word.length >= 3)
}

function fakeStrategy(options: FakeStrategyOptions): SearchStrategy {
  const supportsFieldFilter = options.supportsFieldFilter ?? (options.id === 'tokens' && options.supportsIndexDocFilter === true)
  return {
    id: options.id,
    name: options.id,
    priority: 1,
    supportsIndexDocFilter: options.supportsIndexDocFilter,
    supportsFieldFilter,
    isAvailable: async () => true,
    ensureReady: async () => {},
    index: async () => {},
    delete: async () => {},
    async search(query: string, searchOptions: SearchOptions): Promise<SearchResult[]> {
      counters.strategy += 1
      strategyCalls.push(searchOptions)
      if (options.fail) throw new Error('[internal] search backend down')
      if (searchOptions.fields !== undefined && (!supportsFieldFilter || searchOptions.fields.length === 0)) return []
      const filter = options.ignoreFilter ? undefined : searchOptions.indexDocFilter
      if (options.tokenMatchMode) {
        const queryWords = Array.from(new Set(tokenizeWords(query)))
        if (queryWords.length === 0) return []
        const allowedFields = searchOptions.fields ? new Set(searchOptions.fields) : null
        return products
          .filter((product) => options.ignoreTenant || (product.tenantId ?? TENANT_ID) === searchOptions.tenantId)
          .filter((product) => {
            if (!filter) return true
            const row = productRow(product)
            return evaluateIndexDocFilter({ id: product.id, doc: { is_active: row.is_active, scope_keys: row.scope_keys } }, filter)
          })
          .map((product) => {
            const indexedTokens = new Set<string>()
            for (const [field, value] of Object.entries(indexedFieldsFor(product))) {
              if (allowedFields && !allowedFields.has(field)) continue
              for (const word of tokenizeWords(value)) {
                for (let len = 3; len <= word.length; len += 1) {
                  indexedTokens.add(word.slice(0, len))
                }
              }
            }
            const matchCount = queryWords.filter((word) => indexedTokens.has(word)).length
            return { product, matchCount }
          })
          .filter((entry) => entry.matchCount > 0)
          .sort((left, right) => right.matchCount - left.matchCount || right.product.score - left.product.score || left.product.id.localeCompare(right.product.id))
          .slice(0, searchOptions.limit ?? 50)
          .map(({ product, matchCount }) => ({
            entityId: PRODUCT_ENTITY,
            recordId: product.id,
            score: matchCount / queryWords.length,
            source: options.id,
            ...(matchCount < queryWords.length ? { partialMatch: true } : {}),
          }))
      }
      const needle = query.toLowerCase()
      return products
        .filter((product) => options.ignoreTenant || (product.tenantId ?? TENANT_ID) === searchOptions.tenantId)
        .filter((product) => product.title.toLowerCase().includes(needle))
        .filter((product) => {
          if (!filter) return true
          const row = productRow(product)
          return evaluateIndexDocFilter({ id: product.id, doc: { is_active: row.is_active, scope_keys: row.scope_keys } }, filter)
        })
        .sort((left, right) => right.score - left.score || left.id.localeCompare(right.id))
        .slice(0, searchOptions.limit ?? 50)
        .map((product) => ({
          entityId: PRODUCT_ENTITY,
          recordId: product.id,
          score: product.score,
          source: options.id,
          ...(options.partialMatch || options.partialIds?.includes(product.id) ? { partialMatch: true } : {}),
        }))
    },
  }
}

type RegistryOptions = { strategies: SearchStrategy[]; unavailable?: string[]; throwing?: string[] }

function searchRegistry(options: RegistryOptions) {
  return {
    getStrategy: (id: string) => options.strategies.find((strategy) => strategy.id === id),
    isStrategyAvailable: async (id: string) => {
      if (options.throwing?.includes(id)) throw new Error('[internal] probe failed')
      return options.strategies.some((strategy) => strategy.id === id) && !options.unavailable?.includes(id)
    },
  }
}

const mediaKysely: Record<string, unknown> = {}
for (const method of ['selectFrom', 'innerJoinLateral', 'select', 'where']) {
  mediaKysely[method] = () => mediaKysely
}
mediaKysely.execute = async () => {
  counters.media += 1
  return products
    .filter((product) => !privateMediaProductIds.has(product.id))
    .map((product) => ({ id: `media-${product.id}`, mime_type: 'image/jpeg' }))
}

function makeContainer(searchService: unknown = null, extra: Record<string, unknown> = {}): AwilixContainer {
  return {
    resolve: (name: string, options?: { allowUnregistered?: boolean }) => {
      if (name in extra) return extra[name]
      if (name === 'em') return { getKysely: () => mediaKysely }
      if (name === 'queryEngine') return queryEngine
      if (name === 'searchService' && searchService) return searchService
      if (options?.allowUnregistered) return undefined
      throw new Error(`[internal] ${name} is not registered`)
    },
  } as unknown as AwilixContainer
}

const baseBuyer: BuyerContext = {
  customerUserId: null,
  customerId: null,
  companyId: null,
  customerIds: [],
  customerGroupIds: [],
  isAuthenticated: false,
  taxMode: 'gross',
  priceKindId: null,
  allowPurchaseOnAccount: false,
  approvalRequiredAbove: null,
  assortmentScope: null,
  assortmentScopeHash: 'aaaaaaaaaaaaaaaa',
  priceScopeKey: 'bbbbbbbbbbbbbbbb',
  customerOverlayId: null,
}

function makeContext(assortmentScope: EffectiveAssortmentScope = null, effectiveLocale = 'en'): StoreContext {
  return {
    store: {
      id: 'store-1',
      code: 'main',
      name: 'Main store',
      slug: 'main',
      status: 'active',
      defaultLocale: 'en',
      supportedLocales: ['en', 'pl'],
      defaultCurrencyCode: 'EUR',
      settings: ecommerceStoreSettingsSchema.parse({}),
    },
    tenantId: TENANT_ID,
    organizationId: ORGANIZATION_ID,
    channel: { channelBindingId: 'binding-1', salesChannelId: 'channel-1', priceKindId: null, priceSortFallback: 'approximate' },
    buyer: { ...baseBuyer, assortmentScope },
    effectiveLocale,
    requestedLocale: null,
    currencyCode: 'EUR',
    digest: 'digest-1',
  }
}

function category(id: string, name: string): StorefrontVisibleCategory {
  return { id, name, slug: id, description: null, depth: 0, parentId: null, isActive: true, ancestorIds: [], descendantIds: [] }
}

function suggest(
  container: AwilixContainer,
  ctx: StoreContext,
  q: string,
  limit = 8,
  backendPreference: StorefrontSearchBackendPreference = 'auto',
) {
  return suggestStorefrontSearch(container, ctx, { q, limit }, { backendPreference })
}

beforeEach(() => {
  products = []
  categories = []
  counters.engine = 0
  counters.strategy = 0
  engineCalls.length = 0
  strategyCalls.length = 0
  reportErrorMock.mockReset()
  mockedFind.mockReset()
  mockedFind.mockImplementation(async (_em: unknown, _entity: unknown, where: { product: { $in: string[] } }) =>
    where.product.$in.map((productId) => ({ id: `${productId}-v1`, product: productId })),
  )
  mockedPrices.mockReset()
  mockedPrices.mockImplementation(async (_container: unknown, _ctx: unknown, items: Array<{ productId: string }>) =>
    new Map(
      items.map((item) => [
        item.productId,
        { productId: item.productId, price: { formatted: `€${item.productId.length}.00` }, priceRange: null },
      ]),
    ),
  )
  mockedCategories.mockReset()
  mockedCategories.mockImplementation(async () => new Map(categories.map((entry) => [entry.id, entry])))
  mockedFilterClause.mockReset()
  mockedFilterClause.mockImplementation(async (_container: unknown, _ctx: unknown, query: { search: string }) => {
    const needle = query.search.toLowerCase()
    const ids = products
      .filter((product) => product.title.toLowerCase().includes(needle) || product.sku.toLowerCase().includes(needle))
      .map((product) => product.id)
    return { id: { $in: ids.length ? ids : ['00000000-0000-0000-0000-000000000000'] } }
  })
  mockedTranslations.mockReset()
  mockedTranslations.mockResolvedValue(new Map())
  mockedAvailability.mockReset()
  mockedAvailability.mockImplementation(async (_container: unknown, _ctx: unknown, _em: unknown, targets: Array<{ productId: string }>) =>
    new Map(
      targets.map((target) => {
        const hidden = products.find((product) => product.id === target.productId)?.hideWhenOutOfStock === true
        return [
          storefrontAvailabilityKey({ productId: target.productId, variantId: null }),
          {
            result: hidden ? { state: 'out_of_stock', canFulfil: false, leadTimeDays: null, releaseAt: null } : null,
            policy: hidden ? { hideWhenOutOfStock: { value: true } } : null,
          },
        ]
      }),
    ),
  )
})

describe('readStorefrontSearchBackendPreference', () => {
  it('accepts the three explicit backends and defaults everything else to auto', () => {
    expect(readStorefrontSearchBackendPreference('tokens')).toBe('tokens')
    expect(readStorefrontSearchBackendPreference(' Vector ')).toBe('vector')
    expect(readStorefrontSearchBackendPreference('ILIKE')).toBe('ilike')
    expect(readStorefrontSearchBackendPreference('fulltext')).toBe('auto')
    expect(readStorefrontSearchBackendPreference(undefined)).toBe('auto')
  })
})

describe('selectStorefrontSearchBackend (§8.2, D19)', () => {
  const tokens = fakeStrategy({ id: 'tokens', supportsIndexDocFilter: true, supportsFieldFilter: true })
  const pgvectorWithFields = fakeStrategy({ id: 'vector', supportsIndexDocFilter: true, supportsFieldFilter: true })
  const pgvectorNoFields = fakeStrategy({ id: 'vector', supportsIndexDocFilter: true, supportsFieldFilter: false })
  const qdrant = fakeStrategy({ id: 'vector', supportsFieldFilter: true })
  const meilisearch = fakeStrategy({ id: 'fulltext', supportsFieldFilter: true })

  it('falls back to ILIKE when the search module is absent', async () => {
    expect(await selectStorefrontSearchBackend(makeContainer(), 'dress', 'auto')).toEqual({ backend: 'ilike' })
  })

  it('prefers tokens, then field-filter-capable vector, under auto', async () => {
    const both = makeContainer(searchRegistry({ strategies: [pgvectorWithFields, tokens] }))
    expect((await selectStorefrontSearchBackend(both, 'dress', 'auto')).backend).toBe('tokens')
    const vectorOnly = makeContainer(searchRegistry({ strategies: [tokens, pgvectorWithFields], unavailable: ['tokens'] }))
    expect((await selectStorefrontSearchBackend(vectorOnly, 'dress', 'auto')).backend).toBe('vector')
  })

  it('never selects strategies that lack indexDocFilter or field-filter support (#13949)', async () => {
    const excluded = makeContainer(searchRegistry({ strategies: [meilisearch, qdrant, pgvectorNoFields] }))
    expect(await selectStorefrontSearchBackend(excluded, 'dress', 'auto')).toEqual({ backend: 'ilike' })
    expect(await selectStorefrontSearchBackend(excluded, 'dress', 'vector')).toEqual({ backend: 'ilike' })

    const tokensWithoutFieldFilter = fakeStrategy({ id: 'tokens', supportsIndexDocFilter: true, supportsFieldFilter: false })
    const noFieldTokens = makeContainer(searchRegistry({ strategies: [tokensWithoutFieldFilter] }))
    expect(await selectStorefrontSearchBackend(noFieldTokens, 'dress', 'auto')).toEqual({ backend: 'ilike' })
    expect(await selectStorefrontSearchBackend(noFieldTokens, 'dress', 'tokens')).toEqual({ backend: 'ilike' })
  })

  it('skips tokens for a term too short to tokenize and falls back to ILIKE when vector cannot filter fields', async () => {
    const fieldAware = makeContainer(searchRegistry({ strategies: [tokens, pgvectorWithFields] }))
    expect((await selectStorefrontSearchBackend(fieldAware, 'dr', 'auto')).backend).toBe('vector')
    expect((await selectStorefrontSearchBackend(fieldAware, 'dr', 'tokens')).backend).toBe('ilike')

    const realVector = makeContainer(searchRegistry({ strategies: [tokens, pgvectorNoFields] }))
    expect((await selectStorefrontSearchBackend(realVector, 'dr', 'auto')).backend).toBe('ilike')
  })

  it('honours an explicit preference and falls back to ILIKE, never to the other strategy', async () => {
    const container = makeContainer(searchRegistry({ strategies: [tokens, pgvectorWithFields], unavailable: ['vector'] }))
    expect((await selectStorefrontSearchBackend(container, 'dress', 'vector')).backend).toBe('ilike')
    expect((await selectStorefrontSearchBackend(container, 'dress', 'ilike')).backend).toBe('ilike')
  })

  it('treats a failing availability probe as unavailable', async () => {
    const container = makeContainer(searchRegistry({ strategies: [tokens], throwing: ['tokens'] }))
    expect((await selectStorefrontSearchBackend(container, 'dress', 'auto')).backend).toBe('ilike')
  })
})

describe('suggestStorefrontSearch — scope inside the ranking query (R14)', () => {
  function starvationFixture() {
    products = [
      ...Array.from({ length: 50 }, (_, index) => ({
        id: `out-${String(index).padStart(2, '0')}`,
        title: `Silk dress ${String(index).padStart(2, '0')}`,
        sku: `OUT-${index}`,
        categoryIds: ['c-hidden'],
        score: 0.9,
      })),
      ...Array.from({ length: 10 }, (_, index) => ({
        id: `in-${String(index).padStart(2, '0')}`,
        title: `Linen dress ${String(index).padStart(2, '0')}`,
        sku: `IN-${index}`,
        categoryIds: ['c-visible'],
        score: 0.5,
      })),
    ]
  }

  it('returns a full page of in-assortment products although the unrestricted top-k is all out of scope', async () => {
    starvationFixture()
    const container = makeContainer(searchRegistry({ strategies: [fakeStrategy({ id: 'tokens', supportsIndexDocFilter: true })] }))

    const response = await suggest(container, makeContext([{ categoryIds: ['c-visible'] }]), 'dress', 8)

    expect(response.products).toHaveLength(8)
    expect(response.products.every((product) => product.id.startsWith('in-'))).toBe(true)
    expect(counters.strategy).toBe(1)
    expect(strategyCalls[0]).toMatchObject({
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      entityTypes: [PRODUCT_ENTITY],
      fields: STOREFRONT_PRODUCT_SEARCH_FIELDS,
      limit: 8,
    })
    expect(strategyCalls[0].indexDocFilter).toEqual({
      anyOf: [
        [
          { op: 'eq', key: 'is_active', value: true },
          { op: 'exists', key: 'scope_keys' },
          { op: 'overlap', key: 'scope_keys', values: ['cat:c-visible'] },
        ],
      ],
    })
  })

  it('would starve to nothing if the backend retrieved top-k first and the scope only post-filtered it', async () => {
    starvationFixture()
    const container = makeContainer(
      searchRegistry({ strategies: [fakeStrategy({ id: 'tokens', supportsIndexDocFilter: true, ignoreFilter: true })] }),
    )

    const response = await suggest(container, makeContext([{ categoryIds: ['c-visible'] }]), 'dress', 8)

    expect(response.products).toEqual([])
  })

  it('applies the same scope and public field allowlist on a field-filter-capable vector backend', async () => {
    starvationFixture()
    const container = makeContainer(
      searchRegistry({ strategies: [fakeStrategy({ id: 'vector', supportsIndexDocFilter: true, supportsFieldFilter: true })] }),
    )

    const response = await suggest(container, makeContext([{ categoryIds: ['c-visible'] }]), 'dress', 8, 'vector')

    expect(response.products.map((product) => product.id)).toHaveLength(8)
    expect(strategyCalls[0].indexDocFilter?.anyOf).toHaveLength(1)
    expect(strategyCalls[0].fields).toEqual(STOREFRONT_PRODUCT_SEARCH_FIELDS)
  })
})

describe('suggestStorefrontSearch — public product field allowlist (#13949)', () => {
  beforeEach(() => {
    products = [
      {
        id: 'p-1',
        title: 'Merino Sweater',
        subtitle: 'Winter Edition',
        description: 'Warm wool knitwear',
        sku: 'MRN-100',
        handle: 'merino-sweater',
        hsCode: '85176200',
        customFields: { internal_note: 'secretbatch99' },
        categoryIds: ['c-1'],
        score: 1,
      },
    ]
  })

  it('produces identical responses and partialMatch for a real hidden hs_code prefix and a bogus token', async () => {
    const tokenStrategy = fakeStrategy({
      id: 'tokens',
      supportsIndexDocFilter: true,
      supportsFieldFilter: true,
      tokenMatchMode: true,
    })
    const container = makeContainer(searchRegistry({ strategies: [tokenStrategy] }))
    const ctx = makeContext()

    const withRealHsPrefix = await suggest(container, ctx, 'Merino 8517')
    const withBogusToken = await suggest(container, ctx, 'Merino zzzz')
    const withHiddenCustomField = await suggest(container, ctx, 'Merino secretbatch')
    const hsCodeOnly = await suggest(container, ctx, '85176200')

    expect(strategyCalls[0].fields).toEqual(['title', 'subtitle', 'description', 'sku', 'handle'])
    expect(withRealHsPrefix.products.map((product) => product.id)).toEqual(['p-1'])
    expect(withRealHsPrefix.partialMatch).toBe(true)
    expect(withRealHsPrefix).toEqual(withBogusToken)
    expect(withHiddenCustomField).toEqual(withBogusToken)
    expect(hsCodeOnly.products).toEqual([])
    expect(hsCodeOnly.partialMatch).toBe(false)
  })

  it('still matches public product fields with partialMatch: false', async () => {
    const tokenStrategy = fakeStrategy({
      id: 'tokens',
      supportsIndexDocFilter: true,
      supportsFieldFilter: true,
      tokenMatchMode: true,
    })
    const container = makeContainer(searchRegistry({ strategies: [tokenStrategy] }))
    const ctx = makeContext()

    for (const query of ['Merino Winter', 'Merino MRN', 'Merino knitwear', 'Merino sweater']) {
      const response = await suggest(container, ctx, query)
      expect(response.products.map((product) => product.id)).toEqual(['p-1'])
      expect(response.partialMatch).toBe(false)
    }
  })
})

describe('suggestStorefrontSearch — record access (S2)', () => {
  const ownerTerms: RowAccessDecision = {
    kind: 'terms',
    terms: [{ op: 'eq', column: 'is_public', value: true }],
    fingerprint: 'fp-public',
  }
  const metadataEm = {
    getKysely: () => mediaKysely,
    getMetadata: () => ({
      find: (name: string) => (name === 'CatalogProduct' ? { tableName: 'catalog_products' } : undefined),
    }),
  }

  beforeEach(() => {
    products = [{ id: 'p-1', title: 'Linen dress', sku: 'L-1', categoryIds: ['c-1'], score: 1 }]
  })

  it('decides for a storefront system subject and passes the terms to a capable strategy', async () => {
    const fixture = createRecordAccessFixture({ decisions: { [PRODUCT_ENTITY]: ownerTerms } })
    const strategy = { ...fakeStrategy({ id: 'tokens', supportsIndexDocFilter: true }), supportsAccessTerms: true }
    const container = makeContainer(searchRegistry({ strategies: [strategy] }), { accessScopeQueryHook: fixture.queryHook, em: metadataEm })

    await suggest(container, makeContext(), 'dress', 8)

    expect(fixture.decideCalls[0].subject).toEqual({ kind: 'system', tenantId: TENANT_ID, reason: 'storefront' })
    expect(strategyCalls[0].accessSubject).toEqual({ kind: 'system', tenantId: TENANT_ID, reason: 'storefront' })
    expect(strategyCalls[0].accessRestrictions).toEqual([
      { kind: 'terms', entityId: PRODUCT_ENTITY, table: 'catalog_products', terms: ownerTerms.kind === 'terms' ? ownerTerms.terms : [], fingerprint: 'fp-public' },
    ])
  })

  it('never hands restricted products to a strategy without access-term support', async () => {
    const fixture = createRecordAccessFixture({ decisions: { [PRODUCT_ENTITY]: ownerTerms } })
    const container = makeContainer(
      searchRegistry({ strategies: [fakeStrategy({ id: 'tokens', supportsIndexDocFilter: true })] }),
      { accessScopeQueryHook: fixture.queryHook, em: metadataEm },
    )

    await suggest(container, makeContext(), 'dress', 8)

    expect(strategyCalls.some((call) => call.accessRestrictions !== undefined)).toBe(false)
    expect(counters.strategy).toBe(0)
  })
})

describe('suggestStorefrontSearch — one response shape for every backend (§8.3)', () => {
  beforeEach(() => {
    products = [
      { id: 'p-1', title: 'Boot', sku: 'B-1', categoryIds: ['c-1'], score: 1 },
      { id: 'p-2', title: 'Winter boot', sku: 'B-2', categoryIds: ['c-1'], score: 1 },
      { id: 'p-3', title: 'Bootcut jeans', sku: 'J-1', categoryIds: ['c-1'], score: 1 },
      { id: 'p-4', title: 'Sandal', sku: 'S-1', categoryIds: ['c-1'], score: 1 },
      { id: 'p-5', title: 'Hidden boot', sku: 'H-1', categoryIds: ['c-1'], score: 1, isActive: false },
    ]
    categories = [category('c-1', 'Boots'), category('c-2', 'Rain boots'), category('c-3', 'Sandals')]
  })

  it('nulls a suggestion image whose default media is not in a public partition, in one batched query', async () => {
    privateMediaProductIds = new Set(['p-3'])
    counters.media = 0
    try {
      const response = await suggest(makeContainer(), makeContext(), 'boot')
      expect(Object.fromEntries(response.products.map((product) => [product.id, product.defaultMediaUrl]))).toEqual({
        'p-1': 'https://cdn.example.com/p-1.jpg',
        'p-2': 'https://cdn.example.com/p-2.jpg',
        'p-3': null,
      })
      expect(counters.media).toBe(1)
    } finally {
      privateMediaProductIds = new Set()
    }
  })

  it('reports partialMatch when the tokens strategy fell back to partial matches (#11484)', async () => {
    const ctx = makeContext()
    const partial = await suggest(
      makeContainer(searchRegistry({ strategies: [fakeStrategy({ id: 'tokens', supportsIndexDocFilter: true, partialMatch: true })] })),
      ctx,
      'boot',
    )
    const full = await suggest(
      makeContainer(searchRegistry({ strategies: [fakeStrategy({ id: 'tokens', supportsIndexDocFilter: true })] })),
      ctx,
      'boot',
    )

    expect(partial.products.length).toBeGreaterThan(0)
    expect(partial.partialMatch).toBe(true)
    expect(full.partialMatch).toBe(false)
    expect({ ...partial, partialMatch: false }).toEqual(full)
  })

  it('returns identical payloads from ILIKE and tokens for the same fixture', async () => {
    const ctx = makeContext()
    const viaIlike = await suggest(makeContainer(), ctx, 'boot')
    const viaTokens = await suggest(
      makeContainer(searchRegistry({ strategies: [fakeStrategy({ id: 'tokens', supportsIndexDocFilter: true })] })),
      ctx,
      'boot',
    )

    expect(viaTokens).toEqual(viaIlike)
    expect(viaIlike).toEqual({
      products: [
        { id: 'p-1', handle: 'p-1', title: 'Boot', defaultMediaUrl: 'https://cdn.example.com/p-1.jpg', formattedPrice: '€3.00' },
        { id: 'p-3', handle: 'p-3', title: 'Bootcut jeans', defaultMediaUrl: 'https://cdn.example.com/p-3.jpg', formattedPrice: '€3.00' },
        { id: 'p-2', handle: 'p-2', title: 'Winter boot', defaultMediaUrl: 'https://cdn.example.com/p-2.jpg', formattedPrice: '€3.00' },
      ],
      categories: [
        { id: 'c-1', name: 'Boots', slug: 'c-1' },
        { id: 'c-2', name: 'Rain boots', slug: 'c-2' },
      ],
      suggestions: [],
      effectiveLocale: 'en',
      partialMatch: false,
    })
  })

  it('ranks by the backend score first and breaks ties by relevance, title and id', async () => {
    products[2].score = 3
    const response = await suggest(
      makeContainer(searchRegistry({ strategies: [fakeStrategy({ id: 'tokens', supportsIndexDocFilter: true })] })),
      makeContext(),
      'boot',
    )
    expect(response.products.map((product) => product.id)).toEqual(['p-3', 'p-1', 'p-2'])
  })

  it('costs one ranking query and one product re-read on a search backend, two engine queries on ILIKE', async () => {
    await suggest(
      makeContainer(searchRegistry({ strategies: [fakeStrategy({ id: 'tokens', supportsIndexDocFilter: true })] })),
      makeContext(),
      'boot',
    )
    expect(counters.strategy).toBe(1)
    expect(counters.engine).toBe(1)
    expect(mockedFilterClause).not.toHaveBeenCalled()

    counters.engine = 0
    engineCalls.length = 0
    await suggest(makeContainer(), makeContext(), 'boot')
    expect(counters.engine).toBe(2)
    expect(engineCalls[0].page?.pageSize).toBe(100)
    expect(engineCalls[0].joins).toEqual(CATALOG_PRODUCT_FILTER_JOINS)
    expect(mockedFilterClause).toHaveBeenCalledTimes(1)
    expect(mockedFind).toHaveBeenCalledTimes(2)
    expect(mockedCategories).toHaveBeenCalledTimes(2)
    expect(mockedTranslations).toHaveBeenCalledTimes(2)
  })

  it('falls back to ILIKE and reports the error when the search backend fails', async () => {
    const response = await suggest(
      makeContainer(searchRegistry({ strategies: [fakeStrategy({ id: 'tokens', supportsIndexDocFilter: true, fail: true })] })),
      makeContext(),
      'boot',
    )
    expect(response.products.map((product) => product.id)).toEqual(['p-1', 'p-3', 'p-2'])
    expect(reportErrorMock).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ code: 'ecommerce.storefront_search_backend_failed' }),
    )
  })

  it('caps products and categories at limit', async () => {
    const response = await suggest(makeContainer(), makeContext(), 'boot', 1)
    expect(response.products.map((product) => product.id)).toEqual(['p-1'])
    expect(response.categories.map((entry) => entry.id)).toEqual(['c-1'])
  })
})

describe('suggestStorefrontSearch — buyer visibility', () => {
  it('returns empty arrays for a term shorter than two characters without touching any backend', async () => {
    products = [{ id: 'p-1', title: 'A', sku: 'A', categoryIds: [], score: 1 }]
    const response = await suggest(makeContainer(), makeContext(), ' a ')
    expect(response).toEqual({ products: [], categories: [], suggestions: [], effectiveLocale: 'en', partialMatch: false })
    expect(counters.engine).toBe(0)
    expect(mockedCategories).not.toHaveBeenCalled()
  })

  it('returns empty arrays for a deny-all assortment (closed require_authentication channel) at zero cost', async () => {
    products = [{ id: 'p-1', title: 'Boot', sku: 'B-1', categoryIds: [], score: 1 }]
    categories = [category('c-1', 'Boots')]
    const container = makeContainer(searchRegistry({ strategies: [fakeStrategy({ id: 'tokens', supportsIndexDocFilter: true })] }))
    const response = await suggest(container, makeContext([]), 'boot')
    expect(response).toEqual({ products: [], categories: [], suggestions: [], effectiveLocale: 'en', partialMatch: false })
    expect(counters.strategy).toBe(0)
    expect(counters.engine).toBe(0)
    expect(mockedCategories).not.toHaveBeenCalled()
  })

  it('omits products whose policy hides them when out of stock', async () => {
    products = [
      { id: 'p-1', title: 'Boot', sku: 'B-1', categoryIds: [], score: 1 },
      { id: 'p-2', title: 'Boot sold out', sku: 'B-2', categoryIds: [], score: 1, hideWhenOutOfStock: true },
    ]
    const response = await suggest(makeContainer(), makeContext(), 'boot')
    expect(response.products.map((product) => product.id)).toEqual(['p-1'])
  })

  it('decides full or partial after hiding sold-out products, so a hidden full match keeps the partial ones (#11484)', async () => {
    products = [
      { id: 'p-1', title: 'Boot sold out', sku: 'B-1', categoryIds: [], score: 2, hideWhenOutOfStock: true },
      { id: 'p-2', title: 'Boot', sku: 'B-2', categoryIds: [], score: 1 },
      { id: 'p-3', title: 'Boots', sku: 'B-3', categoryIds: [], score: 1 },
    ]
    const hiddenFull = fakeStrategy({ id: 'tokens', supportsIndexDocFilter: true, partialIds: ['p-2', 'p-3'] })
    const partialOnly = await suggest(makeContainer(searchRegistry({ strategies: [hiddenFull] })), makeContext(), 'boot')
    expect(partialOnly.products.map((product) => product.id).sort()).toEqual(['p-2', 'p-3'])
    expect(partialOnly.partialMatch).toBe(true)

    const visibleFull = fakeStrategy({ id: 'tokens', supportsIndexDocFilter: true, partialIds: ['p-3'] })
    const fullOnly = await suggest(makeContainer(searchRegistry({ strategies: [visibleFull] })), makeContext(), 'boot')
    expect(fullOnly.products.map((product) => product.id)).toEqual(['p-2'])
    expect(fullOnly.partialMatch).toBe(false)
  })

  it('never returns another tenant\'s product, even when a backend ranks it', async () => {
    products = [
      { id: 'p-1', title: 'Boot', sku: 'B-1', categoryIds: [], score: 1 },
      { id: 'p-foreign', title: 'Boot foreign', sku: 'B-9', categoryIds: [], score: 5, tenantId: 'tenant-2' },
    ]
    const leaky = fakeStrategy({ id: 'tokens', supportsIndexDocFilter: true, ignoreTenant: true })
    const viaBackend = await suggest(makeContainer(searchRegistry({ strategies: [leaky] })), makeContext(), 'boot')
    expect(viaBackend.products.map((product) => product.id)).toEqual(['p-1'])
    const viaIlike = await suggest(makeContainer(), makeContext(), 'boot')
    expect(viaIlike.products.map((product) => product.id)).toEqual(['p-1'])
  })

  it('matches categories on the localized name in the effective locale, accent-insensitively', async () => {
    categories = [category('c-1', 'Shoes'), category('c-2', 'Café')]
    mockedTranslations.mockResolvedValue(
      new Map([['catalog:catalog_product_category', new Map([['c-1', { pl: { name: 'Buty' } }]])]]),
    )
    const polish = await suggest(makeContainer(), makeContext(null, 'pl'), 'but')
    expect(polish.categories).toEqual([{ id: 'c-1', name: 'Buty', slug: 'c-1' }])
    expect(polish.effectiveLocale).toBe('pl')
    const accented = await suggest(makeContainer(), makeContext(), 'cafe')
    expect(accented.categories).toEqual([{ id: 'c-2', name: 'Café', slug: 'c-2' }])
  })
})
