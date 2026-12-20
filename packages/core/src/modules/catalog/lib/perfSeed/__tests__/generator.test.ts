import type { CatalogProductCategory } from '../../../data/entities'
import { computeHierarchyForCategories } from '../../categoryHierarchy'
import {
  buildProductBatch,
  buildProductBundle,
  buildServiceBatch,
  planProduct,
  resolveProductCount,
  resolveServiceCount,
} from '../generator'
import { PERF_V1 } from '../profile'
import { buildTestContext } from './fixtures'

describe('catalog perf seed generator determinism', () => {
  it('produces identical output for identical inputs and different output for another seed', () => {
    const ctx = buildTestContext()
    const first = buildProductBundle(ctx, 0)
    const second = buildProductBundle(ctx, 0)
    expect(first).toEqual(second)
    expect(first.plan.uniqueToken).toBeTruthy()
    expect(first.plan.title).toContain(first.plan.uniqueToken!)
    expect(String(first.rows.catalog_products[0].description)).toContain(first.plan.uniqueToken!)

    const otherSeed = buildProductBundle(buildTestContext({ seed: 7 }), 12)
    expect(otherSeed.plan.title).not.toBe(buildProductBundle(ctx, 12).plan.title)
  })

  it('namespaces record ids by tenant and organization while keeping deterministic text', () => {
    const ctx = buildTestContext()
    const other = {
      ...ctx,
      scope: { tenantId: '33333333-3333-4333-8333-333333333333', organizationId: ctx.scope.organizationId },
    }
    expect(planProduct(other, 5).id).not.toBe(planProduct(ctx, 5).id)
    expect(planProduct(other, 5).title).toBe(planProduct(ctx, 5).title)
  })

  it('resolves tier volumes and scales proportionally', () => {
    expect(resolveProductCount(PERF_V1, 'XS', 1)).toBe(500)
    expect(resolveProductCount(PERF_V1, 'S', 1)).toBe(10_000)
    expect(resolveProductCount(PERF_V1, 'M', 1)).toBe(50_000)
    expect(resolveProductCount(PERF_V1, 'L', 1)).toBe(250_000)
    expect(resolveProductCount(PERF_V1, 'L', 0.04)).toBe(10_000)
    expect(resolveServiceCount(PERF_V1, 500)).toBe(25)
    expect(resolveServiceCount(PERF_V1, 10_000)).toBe(500)
  })
})

describe('catalog perf seed generator integrity and distributions', () => {
  const ctx = buildTestContext({ productCount: 1000, serviceCount: 50 })
  const batch = buildProductBatch(ctx, 0, 1000)
  const services = buildServiceBatch(ctx, 0, 50)

  it('builds a valid 3-level category tree matching computeHierarchyForCategories', () => {
    const depths = new Set(ctx.refs.categories.map((entry) => entry.depth))
    expect(Array.from(depths).sort()).toEqual([0, 1, 2])
    expect(ctx.refs.rootCategoryIds.length).toBeGreaterThanOrEqual(4)
    expect(ctx.refs.leafCategoryIds.length).toBeGreaterThanOrEqual(24)

    const fakeEntities = ctx.refs.categories.map((entry) => ({
      id: entry.id,
      tenantId: ctx.scope.tenantId,
      organizationId: ctx.scope.organizationId,
      name: entry.name,
      parentId: entry.parentId,
      isActive: true,
    })) as unknown as CatalogProductCategory[]
    const computed = computeHierarchyForCategories(fakeEntities)
    for (const ref of ctx.refs.categories) {
      const node = computed.map.get(ref.id)
      expect(node).toBeDefined()
      expect(ref.depth).toBe(node!.depth)
      expect(ref.rootId).toBe(node!.rootId)
      expect(ref.treePath).toBe(node!.treePath)
      expect(ref.ancestorIds).toEqual(node!.ancestorIds)
      expect(ref.childIds).toEqual(node!.childIds)
      expect(ref.descendantIds).toEqual(node!.descendantIds)
    }
  })

  it('generates unique primary keys and respects all unique constraints', () => {
    const ids = new Set<string>()
    let total = 0
    for (const rows of Object.values(batch.rows)) {
      for (const row of rows) {
        ids.add(String(row.id))
        total += 1
      }
    }
    for (const row of services) {
      ids.add(String(row.id))
      total += 1
    }
    expect(ids.size).toBe(total)

    const productSkus = new Set(batch.rows.catalog_products.map((row) => String(row.sku)))
    expect(productSkus.size).toBe(batch.rows.catalog_products.length)

    const productHandles = new Set(batch.rows.catalog_products.map((row) => String(row.handle)))
    expect(productHandles.size).toBe(batch.rows.catalog_products.length)

    const variantSkus = new Set(batch.rows.catalog_product_variants.map((row) => String(row.sku)))
    expect(variantSkus.size).toBe(batch.rows.catalog_product_variants.length)

    const variantBarcodes = new Set(batch.rows.catalog_product_variants.map((row) => String(row.barcode)))
    expect(variantBarcodes.size).toBe(batch.rows.catalog_product_variants.length)

    const offerPairs = new Set(batch.rows.catalog_product_offers.map((row) => `${row.product_id}|${row.channel_id}`))
    expect(offerPairs.size).toBe(batch.rows.catalog_product_offers.length)

    const categoryPairs = new Set(
      batch.rows.catalog_product_category_assignments.map((row) => `${row.product_id}|${row.category_id}`),
    )
    expect(categoryPairs.size).toBe(batch.rows.catalog_product_category_assignments.length)

    const tagPairs = new Set(batch.rows.catalog_product_tag_assignments.map((row) => `${row.product_id}|${row.tag_id}`))
    expect(tagPairs.size).toBe(batch.rows.catalog_product_tag_assignments.length)

    const convPairs = new Set(
      batch.rows.catalog_product_unit_conversions.map((row) => `${row.product_id}|${row.unit_code}`),
    )
    expect(convPairs.size).toBe(batch.rows.catalog_product_unit_conversions.length)

    const historyKeys = new Set(batch.rows.catalog_price_history_entries.map((row) => String(row.idempotency_key)))
    expect(historyKeys.size).toBe(batch.rows.catalog_price_history_entries.length)
  })

  it('produces realistic bucketed variant counts including extreme fanout, multi-currency prices, and Omnibus history', () => {
    const byBucket = { light: 0, medium: 0, heavy: 0, extreme: 0 }
    let maxExtremeVariants = 0
    for (const plan of batch.plans) {
      byBucket[plan.bucket] += 1
      if (plan.bucket === 'extreme') {
        expect(plan.variantCount).toBeGreaterThanOrEqual(25)
        expect(plan.variantCount).toBeLessThanOrEqual(60)
        maxExtremeVariants = Math.max(maxExtremeVariants, plan.variantCount)
      }
    }
    expect(byBucket.light).toBeGreaterThan(450)
    expect(byBucket.medium).toBeGreaterThan(220)
    expect(byBucket.heavy).toBeGreaterThan(80)
    expect(byBucket.extreme).toBeGreaterThan(5)
    expect(maxExtremeVariants).toBeGreaterThanOrEqual(30)

    const currencies = new Set(batch.rows.catalog_product_variant_prices.map((row) => String(row.currency_code)))
    expect(Array.from(currencies).sort()).toEqual(['EUR', 'PLN', 'USD'])

    const kinds = new Set(batch.rows.catalog_product_variant_prices.map((row) => String(row.kind)))
    expect(Array.from(kinds).sort()).toEqual(['promotion', 'regular', 'tier'])

    expect(batch.rows.catalog_price_history_entries.length).toBeGreaterThan(batch.rows.catalog_product_variants.length)
    expect(batch.rows.catalog_product_offers.length).toBeGreaterThan(200)
    expect(batch.rows.catalog_product_unit_conversions.length).toBeGreaterThan(200)
    expect(services).toHaveLength(50)
  })
})
