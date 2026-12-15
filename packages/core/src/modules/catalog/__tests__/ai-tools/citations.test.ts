/**
 * Grounded answer sources (spec 2026-12-03-ai-answer-sources-from-record-reads,
 * Phase 2): every catalog read tool listed in spec §7 registers the records
 * it returns as citation candidates through `ctx.citationCandidates`.
 */
const findWithDecryptionMock = jest.fn()
const findOneWithDecryptionMock = jest.fn()
const loadCustomFieldValuesMock = jest.fn()
const loadCustomFieldDefinitionIndexMock = jest.fn()
const runMock = jest.fn()
const createRunnerMock = jest.fn(() => ({ run: runMock }))
const buildProductBundleMock = jest.fn()

jest.mock('@open-mercato/core/modules/directory/utils/aiToolScope', () => ({
  ...jest.requireActual('@open-mercato/core/modules/directory/utils/aiToolScope'),
  resolveAiToolScope: require('./shared').resolveFixtureAiToolScope,
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: (...args: unknown[]) => loadCustomFieldValuesMock(...args),
  loadCustomFieldDefinitionIndex: (...args: unknown[]) => loadCustomFieldDefinitionIndexMock(...args),
}))

jest.mock('@open-mercato/shared/lib/ai/api-operation-runner', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/ai/api-operation-runner'),
  createAiApiOperationRunner: (...args: unknown[]) => createRunnerMock(...args),
}))

jest.mock('../../ai-tools/_shared', () => ({
  ...jest.requireActual('../../ai-tools/_shared'),
  buildProductBundle: (...args: unknown[]) => buildProductBundleMock(...args),
}))

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

import catalogAiTools from '../../ai-tools'
import { makeCtx } from './shared'

const PRODUCT_ID = '11111111-1111-4111-8111-111111111111'
const SECOND_PRODUCT_ID = '22222222-2222-4222-8222-222222222222'
const CATEGORY_ID = '33333333-3333-4333-8333-333333333333'
const VARIANT_ID = '44444444-4444-4444-8444-444444444444'
const OFFER_ID = '55555555-5555-4555-8555-555555555555'

const PRODUCT_CANDIDATE = {
  kind: 'record',
  ref: `catalog:catalog_product:${PRODUCT_ID}`,
  label: 'Oak chair',
  href: `/backend/catalog/products/${PRODUCT_ID}`,
}

const CATEGORY_CANDIDATE = {
  kind: 'record',
  ref: `catalog:catalog_product_category:${CATEGORY_ID}`,
  label: 'Chairs',
  href: `/backend/catalog/categories/${CATEGORY_ID}/edit`,
}

const CITING_TOOLS = [
  'catalog.get_product',
  'catalog.get_product_bundle',
  'catalog.list_selected_products',
  'catalog.list_products',
  'catalog.search_products',
  'catalog.get_category',
  'catalog.get_category_brief',
  'catalog.list_categories',
  'catalog.list_variants',
  'catalog.list_offers',
  'catalog.draft_description_from_attributes',
  'catalog.extract_attributes_from_description',
  'catalog.draft_description_from_media',
  'catalog.suggest_title_variants',
  'catalog.suggest_price_adjustment',
]

const NON_CITING_TOOLS = [
  'catalog.list_prices',
  'catalog.list_product_media',
  'catalog.get_product_media',
  'catalog.list_product_tags',
  'catalog.show_stats',
  'catalog.list_price_kinds',
  'catalog.list_price_kinds_base',
  'catalog.list_option_schemas',
  'catalog.list_unit_conversions',
  'catalog.get_attribute_schema',
]

function findTool(name: string) {
  const tool = catalogAiTools.find((entry) => entry.name === name)
  if (!tool) throw new Error(`tool ${name} missing`)
  return tool
}

function makeCollector() {
  return { register: jest.fn(), declare: jest.fn() }
}

function makeCitingCtx(resolveOverrides: Record<string, unknown> = {}) {
  const base = makeCtx()
  const originalResolve = base.container.resolve.getMockImplementation()!
  base.container.resolve.mockImplementation((name: string) => {
    if (name in resolveOverrides) return resolveOverrides[name]
    if (name === 'catalogPricingService' || name === 'searchService') throw new Error(`no ${name}`)
    return originalResolve(name)
  })
  const citationCandidates = makeCollector()
  return { ctx: { ...base, citationCandidates }, citationCandidates }
}

function productRow(overrides: Record<string, unknown> = {}) {
  return {
    id: PRODUCT_ID,
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    title: 'Oak chair',
    sku: 'OAK-1',
    handle: 'oak-chair',
    productType: 'simple',
    isActive: true,
    isConfigurable: false,
    ...overrides,
  }
}

function bundleFor(product: Record<string, unknown>) {
  return {
    found: true,
    id: product.id,
    product: {
      id: product.id,
      title: product.title,
      subtitle: null,
      sku: product.sku ?? null,
      handle: product.handle ?? null,
      productType: 'simple',
      statusEntryId: null,
      primaryCurrencyCode: 'EUR',
      defaultMediaId: null,
      defaultMediaUrl: null,
      imageUrl: null,
      isActive: true,
      isConfigurable: false,
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      createdAt: null,
      updatedAt: null,
      description: 'A sturdy chair',
    },
    categories: [],
    tags: [],
    variants: [],
    prices: { all: [], best: null },
    media: [],
    customFields: {},
    attributeSchema: { fields: [], resolvedFor: {} },
    translations: null,
  }
}

function registered(collector: ReturnType<typeof makeCollector>) {
  return collector.register.mock.calls.flatMap((call) => call[0])
}

beforeEach(() => {
  findWithDecryptionMock.mockReset()
  findWithDecryptionMock.mockResolvedValue([])
  findOneWithDecryptionMock.mockReset()
  loadCustomFieldValuesMock.mockReset()
  loadCustomFieldValuesMock.mockResolvedValue({})
  loadCustomFieldDefinitionIndexMock.mockReset()
  loadCustomFieldDefinitionIndexMock.mockResolvedValue(new Map())
  runMock.mockReset()
  createRunnerMock.mockClear()
  buildProductBundleMock.mockReset()
})

describe('catalog citation tags', () => {
  it.each(CITING_TOOLS)('%s is tagged as a citing tool', (name) => {
    expect(findTool(name).tags).toContain('citations')
  })

  it.each(NON_CITING_TOOLS)('%s is not a citation candidate source (spec §7)', (name) => {
    expect(findTool(name).tags ?? []).not.toContain('citations')
  })

  it('never tags a mutation tool', () => {
    for (const tool of catalogAiTools) {
      if (tool.isMutation) expect(tool.tags ?? []).not.toContain('citations')
    }
  })
})

describe('product reads register product candidates', () => {
  it('catalog.get_product registers the fetched product only', async () => {
    findOneWithDecryptionMock.mockResolvedValue(productRow())
    const { ctx, citationCandidates } = makeCitingCtx()
    await findTool('catalog.get_product').handler({ productId: PRODUCT_ID }, ctx as never)
    expect(registered(citationCandidates)).toEqual([PRODUCT_CANDIDATE])
  })

  it('catalog.get_product registers nothing when the product is out of scope', async () => {
    findOneWithDecryptionMock.mockResolvedValue(null)
    const { ctx, citationCandidates } = makeCitingCtx()
    await findTool('catalog.get_product').handler({ productId: PRODUCT_ID }, ctx as never)
    expect(citationCandidates.register).not.toHaveBeenCalled()
  })

  it('catalog.get_product falls back to the SKU when the title is empty', async () => {
    findOneWithDecryptionMock.mockResolvedValue(productRow({ title: '' }))
    const { ctx, citationCandidates } = makeCitingCtx()
    await findTool('catalog.get_product').handler({ productId: PRODUCT_ID }, ctx as never)
    expect(registered(citationCandidates)).toEqual([{ ...PRODUCT_CANDIDATE, label: 'OAK-1' }])
  })

  it('catalog.list_products registers every returned row in order', async () => {
    runMock.mockResolvedValue({
      success: true,
      statusCode: 200,
      data: {
        items: [
          { id: PRODUCT_ID, title: 'Oak chair', sku: 'OAK-1' },
          { id: SECOND_PRODUCT_ID, title: null, sku: 'PINE-1' },
        ],
        total: 2,
      },
    })
    const { ctx, citationCandidates } = makeCitingCtx()
    await findTool('catalog.list_products').handler({}, ctx as never)
    expect(registered(citationCandidates)).toEqual([
      PRODUCT_CANDIDATE,
      {
        kind: 'record',
        ref: `catalog:catalog_product:${SECOND_PRODUCT_ID}`,
        label: 'PINE-1',
        href: `/backend/catalog/products/${SECOND_PRODUCT_ID}`,
      },
    ])
  })

  it('catalog.search_products registers the hydrated products', async () => {
    const { ctx, citationCandidates } = makeCitingCtx()
    ctx.queryEngine.query.mockResolvedValue({ items: [{ id: PRODUCT_ID }], total: 1 })
    findWithDecryptionMock.mockResolvedValue([productRow()])
    await findTool('catalog.search_products').handler({}, ctx as never)
    expect(registered(citationCandidates)).toEqual([PRODUCT_CANDIDATE])
  })

  it('catalog.get_product_bundle registers the bundled product', async () => {
    buildProductBundleMock.mockResolvedValue(bundleFor(productRow()))
    const { ctx, citationCandidates } = makeCitingCtx()
    await findTool('catalog.get_product_bundle').handler({ productId: PRODUCT_ID }, ctx as never)
    expect(registered(citationCandidates)).toEqual([PRODUCT_CANDIDATE])
  })

  it('catalog.get_product_bundle registers nothing on a miss', async () => {
    buildProductBundleMock.mockResolvedValue({ found: false, productId: PRODUCT_ID })
    const { ctx, citationCandidates } = makeCitingCtx()
    await findTool('catalog.get_product_bundle').handler({ productId: PRODUCT_ID }, ctx as never)
    expect(citationCandidates.register).not.toHaveBeenCalled()
  })

  it('catalog.list_selected_products registers found products and skips missing ids', async () => {
    buildProductBundleMock.mockImplementation(async (_em: unknown, _ctx: unknown, _scope: unknown, id: string) =>
      id === PRODUCT_ID ? bundleFor(productRow()) : { found: false, productId: id },
    )
    const { ctx, citationCandidates } = makeCitingCtx()
    await findTool('catalog.list_selected_products').handler(
      { productIds: [PRODUCT_ID, SECOND_PRODUCT_ID] },
      ctx as never,
    )
    expect(registered(citationCandidates)).toEqual([PRODUCT_CANDIDATE])
  })
})

describe('authoring helpers register the product they loaded', () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['catalog.draft_description_from_attributes', { productId: PRODUCT_ID }],
    ['catalog.extract_attributes_from_description', { productId: PRODUCT_ID }],
    ['catalog.draft_description_from_media', { productId: PRODUCT_ID }],
    ['catalog.suggest_title_variants', { productId: PRODUCT_ID, targetStyle: 'short' }],
    ['catalog.suggest_price_adjustment', { productId: PRODUCT_ID, intent: 'raise price by 10%' }],
  ]

  it.each(cases)('%s', async (name, input) => {
    buildProductBundleMock.mockResolvedValue(bundleFor(productRow()))
    const { ctx, citationCandidates } = makeCitingCtx()
    await findTool(name).handler(input, ctx as never)
    expect(registered(citationCandidates)).toEqual([PRODUCT_CANDIDATE])
  })

  it.each(cases)('%s registers nothing when the product is missing', async (name, input) => {
    buildProductBundleMock.mockResolvedValue({ found: false, productId: PRODUCT_ID })
    const { ctx, citationCandidates } = makeCitingCtx()
    await findTool(name).handler(input, ctx as never)
    expect(citationCandidates.register).not.toHaveBeenCalled()
  })
})

describe('category reads register category candidates', () => {
  function categoryRow(overrides: Record<string, unknown> = {}) {
    return {
      id: CATEGORY_ID,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      name: 'Chairs',
      slug: 'chairs',
      depth: 0,
      isActive: true,
      ...overrides,
    }
  }

  it('catalog.get_category', async () => {
    findOneWithDecryptionMock.mockResolvedValue(categoryRow())
    const { ctx, citationCandidates } = makeCitingCtx()
    await findTool('catalog.get_category').handler({ categoryId: CATEGORY_ID }, ctx as never)
    expect(registered(citationCandidates)).toEqual([CATEGORY_CANDIDATE])
  })

  it('catalog.get_category_brief', async () => {
    findOneWithDecryptionMock.mockResolvedValue(categoryRow())
    const { ctx, citationCandidates } = makeCitingCtx()
    await findTool('catalog.get_category_brief').handler({ categoryId: CATEGORY_ID }, ctx as never)
    expect(registered(citationCandidates)).toEqual([CATEGORY_CANDIDATE])
  })

  it('catalog.list_categories registers in-scope rows only', async () => {
    findWithDecryptionMock.mockResolvedValue([
      categoryRow(),
      categoryRow({ id: '66666666-6666-4666-8666-666666666666', organizationId: 'org-other', name: 'Hidden' }),
    ])
    const { ctx, citationCandidates } = makeCitingCtx()
    await findTool('catalog.list_categories').handler({}, ctx as never)
    expect(registered(citationCandidates)).toEqual([CATEGORY_CANDIDATE])
  })

  it('catalog.list_categories falls back to the slug label', async () => {
    findWithDecryptionMock.mockResolvedValue([categoryRow({ name: '' })])
    const { ctx, citationCandidates } = makeCitingCtx()
    await findTool('catalog.list_categories').handler({}, ctx as never)
    expect(registered(citationCandidates)).toEqual([{ ...CATEGORY_CANDIDATE, label: 'chairs' }])
  })
})

describe('variant and offer reads', () => {
  it('catalog.list_variants registers variants with their product-scoped URL', async () => {
    runMock.mockResolvedValue({
      success: true,
      statusCode: 200,
      data: { items: [{ id: VARIANT_ID, name: null, sku: 'OAK-1-RED' }], total: 1 },
    })
    const { ctx, citationCandidates } = makeCitingCtx()
    await findTool('catalog.list_variants').handler({ productId: PRODUCT_ID }, ctx as never)
    expect(registered(citationCandidates)).toEqual([
      {
        kind: 'record',
        ref: `catalog:catalog_product_variant:${VARIANT_ID}`,
        label: 'OAK-1-RED',
        href: `/backend/catalog/products/${PRODUCT_ID}/variants/${VARIANT_ID}`,
      },
    ])
  })

  it('catalog.list_offers registers offers linking to their product', async () => {
    runMock.mockResolvedValue({
      success: true,
      statusCode: 200,
      data: { items: [{ id: OFFER_ID, title: 'Web offer', product_id: PRODUCT_ID }], total: 1 },
    })
    const { ctx, citationCandidates } = makeCitingCtx()
    await findTool('catalog.list_offers').handler({}, ctx as never)
    expect(registered(citationCandidates)).toEqual([
      {
        kind: 'record',
        ref: `catalog:catalog_offer:${OFFER_ID}`,
        label: 'Web offer',
        href: `/backend/catalog/products/${PRODUCT_ID}`,
      },
    ])
  })

  it('catalog.list_offers omits the href when the offer has no product', async () => {
    runMock.mockResolvedValue({
      success: true,
      statusCode: 200,
      data: { items: [{ id: OFFER_ID, title: 'Web offer' }], total: 1 },
    })
    const { ctx, citationCandidates } = makeCitingCtx()
    await findTool('catalog.list_offers').handler({}, ctx as never)
    expect(registered(citationCandidates)).toEqual([
      { kind: 'record', ref: `catalog:catalog_offer:${OFFER_ID}`, label: 'Web offer' },
    ])
  })
})

describe('without a candidate collector', () => {
  it('keeps the tool output unchanged and does not throw', async () => {
    findOneWithDecryptionMock.mockResolvedValue(productRow())
    const ctx = makeCtx()
    const result = (await findTool('catalog.get_product').handler({ productId: PRODUCT_ID }, ctx as never)) as {
      found: boolean
      product: { id: string }
    }
    expect(result.found).toBe(true)
    expect(result.product.id).toBe(PRODUCT_ID)
  })
})
