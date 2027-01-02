import type { CatalogProductCategory } from '@open-mercato/core/modules/catalog/data/entities'
import { computeHierarchyForCategories } from '@open-mercato/core/modules/catalog/lib/categoryHierarchy'
import {
  buildProductBatch,
  buildProductBundle,
  buildServiceBatch,
  planProduct,
  resolveProductCount,
  resolveServiceCount,
} from '../generator'
import { PERF_V2 } from '../profile'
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
    expect(resolveProductCount(PERF_V2, 'XS', 1)).toBe(500)
    expect(resolveProductCount(PERF_V2, 'S', 1)).toBe(10_000)
    expect(resolveProductCount(PERF_V2, 'M', 1)).toBe(50_000)
    expect(resolveProductCount(PERF_V2, 'L', 1)).toBe(250_000)
    expect(resolveProductCount(PERF_V2, 'L', 0.04)).toBe(10_000)
    expect(resolveServiceCount(PERF_V2, 500)).toBe(25)
    expect(resolveServiceCount(PERF_V2, 10_000)).toBe(500)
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

  it('computes exact tax_amount=0.00 for 0% rates and satisfies net + tax === gross on all prices and history', () => {
    const toMinor = (value: unknown) => Math.round(Number(value) * 100)
    let zeroTaxPrices = 0
    let zeroTaxHistory = 0

    for (const row of batch.rows.catalog_product_variant_prices) {
      const net = toMinor(row.unit_price_net)
      const tax = toMinor(row.tax_amount)
      const gross = toMinor(row.unit_price_gross)
      expect(net + tax).toBe(gross)
      if (Number(row.tax_rate) === 0) {
        expect(row.tax_amount).toBe('0.00')
        expect(row.unit_price_net).toBe(row.unit_price_gross)
        zeroTaxPrices += 1
      }
    }

    for (const row of batch.rows.catalog_price_history_entries) {
      const net = toMinor(row.unit_price_net)
      const tax = toMinor(row.tax_amount)
      const gross = toMinor(row.unit_price_gross)
      expect(net + tax).toBe(gross)
      if (Number(row.tax_rate) === 0) {
        expect(row.tax_amount).toBe('0.00')
        expect(row.unit_price_net).toBe(row.unit_price_gross)
        zeroTaxHistory += 1
      }
    }

    expect(zeroTaxPrices).toBeGreaterThan(0)
    expect(zeroTaxHistory).toBeGreaterThan(0)
  })

  it('assigns every configured PERF_PRICE_KINDS entry across variants without duplicates per variant', () => {
    const codeById = new Map(ctx.refs.priceKinds.map((kind) => [kind.id, kind.code]))
    const observedCodes = new Set<string>()
    const kindsByVariant = new Map<string, Set<string>>()

    for (const row of batch.rows.catalog_product_variant_prices) {
      const kindId = String(row.price_kind_id)
      const code = codeById.get(kindId)
      expect(code).toBeDefined()
      observedCodes.add(code!)

      const variantId = String(row.variant_id)
      const seen = kindsByVariant.get(variantId) ?? new Set<string>()
      expect(seen.has(kindId)).toBe(false)
      seen.add(kindId)
      kindsByVariant.set(variantId, seen)
    }

    const expectedCodes = PERF_V2.priceKinds.map((kind) => kind.code).sort()
    expect(Array.from(observedCodes).sort()).toEqual(expectedCodes)
  })

  it('emits monotonic Omnibus price history timestamps within [product.createdAt, anchor] with create before update', () => {
    const planById = new Map(batch.plans.map((plan) => [plan.id, plan]))
    const entriesByPrice = new Map<string, Array<{ recordedAt: Date; changeType: string; productId: string }>>()

    for (const row of batch.rows.catalog_price_history_entries) {
      const priceId = String(row.price_id)
      const list = entriesByPrice.get(priceId) ?? []
      list.push({
        recordedAt: row.recorded_at as Date,
        changeType: String(row.change_type),
        productId: String(row.product_id),
      })
      entriesByPrice.set(priceId, list)
    }

    let multiEntryCount = 0
    for (const entries of entriesByPrice.values()) {
      if (entries.length >= 3) multiEntryCount += 1
      const plan = planById.get(entries[0].productId)
      expect(plan).toBeDefined()
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]
        expect(entry.changeType).toBe(i === 0 ? 'create' : 'update')
        expect(entry.recordedAt.getTime()).toBeGreaterThanOrEqual(plan!.createdAt.getTime())
        expect(entry.recordedAt.getTime()).toBeLessThanOrEqual(ctx.anchor.getTime())
        if (i > 0) {
          expect(entry.recordedAt.getTime()).toBeGreaterThanOrEqual(entries[i - 1].recordedAt.getTime())
        }
      }
    }

    expect(multiEntryCount).toBeGreaterThan(0)
  })
})
