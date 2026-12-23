import { buildCatalog, buildManifest, canonicalJson, manifestChecksum } from '../catalog'
import { buildProductBatch, buildServiceBatch, planProduct } from '../generator'
import { NO_MATCH_TERMS, PERF_V1 } from '../profile'
import { emptyManifestCounts, MANIFEST_COUNT_KEYS } from '../types'
import { buildTestContext, TEST_ANCHOR } from './fixtures'

describe('catalog perf seed manifest', () => {
  it('matches the contract shape and checksums the canonical identity', () => {
    const ctx = buildTestContext()
    const counts = { ...emptyManifestCounts(), products: 500, variants: 1800, categories: 136, tags: 50 }
    const manifest = buildManifest(ctx, counts, {
      startedAt: '2026-11-26T10:00:00.000Z',
      finishedAt: new Date('2026-11-26T10:05:00.000Z'),
    })
    expect(manifest).toMatchObject({
      version: 1,
      suite: 'catalog',
      profile: 'perf-v1',
      tier: 'XS',
      seed: 42,
      anchor: TEST_ANCHOR,
      scale: 1,
      tenantId: ctx.scope.tenantId,
      organizationId: ctx.scope.organizationId,
      durationMs: 300000,
    })
    expect(Object.keys(manifest.counts)).toEqual([...MANIFEST_COUNT_KEYS])
    expect(manifest.checksum).toMatch(/^[0-9a-f]{64}$/)
    expect(manifest.checksum).toBe(
      manifestChecksum({ suite: 'catalog', profile: 'perf-v1', tier: 'XS', seed: 42, anchor: TEST_ANCHOR, scale: 1, counts }),
    )
    expect(
      manifestChecksum({
        suite: 'catalog',
        profile: 'perf-v1',
        tier: 'XS',
        seed: 42,
        anchor: TEST_ANCHOR,
        scale: 1,
        counts: { ...counts, products: 501 },
      }),
    ).not.toBe(manifest.checksum)
  })

  it('serializes canonical JSON with sorted keys', () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[2,{"y":2,"z":1}]},"b":1}')
  })
})

describe('catalog perf seed catalog.json', () => {
  const ctx = buildTestContext()
  const catalog = buildCatalog(ctx)

  it('follows the exact contract shape and populates every section', () => {
    expect(catalog).toMatchObject({
      version: 1,
      suite: 'catalog',
      profile: 'perf-v1',
      tier: 'XS',
    })
    expect(Object.keys(catalog.products).sort()).toEqual(['extreme', 'heavy', 'hot', 'light', 'medium', 'recent'])
    expect(Object.keys(catalog.variants).sort()).toEqual(['byProduct', 'ids', 'skus'])
    expect(Object.keys(catalog.categories).sort()).toEqual(['ids', 'leafIds', 'rootIds', 'slugs'])
    expect(Object.keys(catalog.searchTerms).sort()).toEqual(['common', 'noMatch', 'prefix', 'sku', 'unique'])

    expect(catalog.products.hot.length).toBeGreaterThan(0)
    expect(catalog.products.hot.length).toBeLessThanOrEqual(PERF_V1.hotProductCount)
    expect(catalog.products.recent.length).toBeGreaterThan(0)
    expect(catalog.variants.ids.length).toBeGreaterThan(0)
    expect(catalog.variants.skus.every((sku) => sku.startsWith('SKU-'))).toBe(true)
    expect(catalog.categories.rootIds.length).toBe(8)
    expect(catalog.categories.leafIds.length).toBe(96)
    expect(catalog.categories.ids.length).toBe(136)
    expect(catalog.categories.slugs.length).toBe(136)
    expect(catalog.tags).toHaveLength(50)
    expect(catalog.tags[0]).toEqual({ id: expect.any(String), slug: 'perf-tag-01', label: expect.any(String) })
    expect(catalog.priceKinds.length).toBeGreaterThanOrEqual(3)
    expect(new Set(catalog.priceKinds.map((entry) => entry.currencyCode)).size).toBe(3)
    expect(catalog.optionSchemas).toHaveLength(10)
    expect(catalog.offers.ids.length).toBeGreaterThan(0)
    expect(catalog.services.ids.length).toBe(25)
    expect(catalog.searchTerms.noMatch[0]).toBe('zzznomatchperf0001')
    expect(catalog.searchTerms.prefix.length).toBeGreaterThan(0)
    expect(catalog.searchTerms.common.length).toBeGreaterThan(0)
    expect(catalog.searchTerms.sku.length).toBeGreaterThan(0)
  })

  it('guarantees searchTerms.unique tokens match exactly one product title/description and never emits noMatch terms', () => {
    const batch = buildProductBatch(ctx, 0, ctx.productCount)
    const services = buildServiceBatch(ctx, 0, ctx.serviceCount)

    expect(catalog.searchTerms.unique.length).toBeGreaterThan(0)
    const productById = new Map(batch.rows.catalog_products.map((row) => [String(row.id), row]))
    for (const entry of catalog.searchTerms.unique) {
      const target = productById.get(entry.productId)
      expect(target).toBeDefined()
      expect(String(target!.title)).toContain(entry.term)
      expect(String(target!.description)).toContain(entry.term)

      const lower = entry.term.toLowerCase()
      const matches = batch.rows.catalog_products.filter(
        (row) => String(row.title).toLowerCase().includes(lower) || String(row.description).toLowerCase().includes(lower),
      )
      expect(matches).toHaveLength(1)
      expect(String(matches[0].id)).toBe(entry.productId)
    }

    const texts: string[] = []
    for (const rows of Object.values(batch.rows)) {
      for (const row of rows) {
        for (const value of Object.values(row)) if (typeof value === 'string') texts.push(value.toLowerCase())
      }
    }
    for (const row of services) {
      for (const value of Object.values(row)) if (typeof value === 'string') texts.push(value.toLowerCase())
    }
    const corpus = texts.join('\n')
    expect(NO_MATCH_TERMS.filter((term) => corpus.includes(term.toLowerCase()))).toEqual([])
  })

  it('caps reservoir pools and variants.byProduct on large datasets', () => {
    const bigCtx = buildTestContext({
      productCount: 2500,
      serviceCount: 125,
    })
    const cappedCtx = {
      ...bigCtx,
      profile: {
        ...bigCtx.profile,
        catalogCap: 100,
        variantByProductCap: 80,
      },
    }
    const bigCatalog = buildCatalog(cappedCtx)
    expect(bigCatalog.products.light.length).toBeLessThanOrEqual(100)
    expect(bigCatalog.products.medium.length).toBeLessThanOrEqual(100)
    expect(bigCatalog.variants.ids.length).toBeLessThanOrEqual(100)
    expect(bigCatalog.variants.skus.length).toBeLessThanOrEqual(100)
    expect(bigCatalog.offers.ids.length).toBeLessThanOrEqual(100)
    expect(bigCatalog.services.ids.length).toBeLessThanOrEqual(100)
    expect(Object.keys(bigCatalog.variants.byProduct).length).toBeLessThanOrEqual(80 + bigCatalog.products.hot.length)

    // Every hot product must be present in byProduct with its exact variant count
    const planById = new Map(
      Array.from({ length: cappedCtx.productCount }, (_, index) => planProduct(cappedCtx, index)).map((plan) => [plan.id, plan]),
    )
    for (const hotId of bigCatalog.products.hot) {
      expect(bigCatalog.variants.byProduct[hotId]).toBeDefined()
      expect(bigCatalog.variants.byProduct[hotId].length).toBe(planById.get(hotId)!.variantCount)
    }
  })
})
