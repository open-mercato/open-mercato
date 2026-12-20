import { createHash } from 'node:crypto'
import {
  formatAnchorDate,
  offerIdsForProduct,
  planProduct,
  serviceIdForIndex,
  variantIdsForProduct,
  variantSku,
} from './generator'
import { createRng, type Rng } from './prng'
import {
  NO_MATCH_TERMS,
  PRODUCT_BRANDS,
  PRODUCT_NOUNS,
  UNIQUE_TOKEN_PREFIX,
  type ProductBucket,
} from './profile'
import type { GeneratorContext, ManifestCounts } from './types'

export type UniqueSearchTerm = {
  term: string
  productId: string
}

export type PerfCatalog = {
  version: 1
  suite: 'catalog'
  profile: string
  tier: string
  seed: number
  anchor: string
  scale: number
  tenantId: string
  organizationId: string
  products: Record<ProductBucket, string[]> & {
    hot: string[]
    recent: string[]
  }
  variants: {
    ids: string[]
    byProduct: Record<string, string[]>
    skus: string[]
  }
  categories: {
    ids: string[]
    rootIds: string[]
    leafIds: string[]
    slugs: string[]
  }
  tags: Array<{ id: string; slug: string; label: string }>
  priceKinds: Array<{ id: string; code: string; currencyCode: string }>
  optionSchemas: Array<{ id: string; code: string }>
  offers: { ids: string[] }
  services: { ids: string[] }
  searchTerms: {
    unique: UniqueSearchTerm[]
    prefix: string[]
    common: string[]
    sku: string[]
    noMatch: string[]
  }
}

export type PerfManifest = {
  version: 1
  suite: 'catalog'
  profile: string
  tier: string
  seed: number
  anchor: string
  scale: number
  tenantId: string
  organizationId: string
  checksum: string
  counts: ManifestCounts
  startedAt: string
  finishedAt: string
  durationMs: number
}

const UNIQUE_TERM_LIMIT = 50
const PREFIX_TERM_LIMIT = 15
const COMMON_TERM_LIMIT = 20
const SEARCH_SKU_LIMIT = 500

function createReservoirCollector<T>(cap: number, rng: Rng): {
  add: (value: T) => void
  values: T[]
} {
  const values: T[] = []
  let seen = 0
  return {
    values,
    add(value: T) {
      if (cap <= 0) return
      seen += 1
      if (values.length < cap) {
        values.push(value)
        return
      }
      const slot = rng.int(0, seen - 1)
      if (slot < cap) values[slot] = value
    },
  }
}

function increment(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1)
}

function topTerms(map: Map<string, number>, limit: number): string[] {
  return Array.from(map.entries())
    .sort((left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : 1))
    .slice(0, limit)
    .map(([term]) => term)
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

export function manifestChecksum(input: {
  suite: string
  profile: string
  tier: string
  seed: number
  anchor: string
  scale: number
  counts: ManifestCounts
}): string {
  return createHash('sha256')
    .update(
      canonicalJson({
        suite: input.suite,
        profile: input.profile,
        tier: input.tier,
        seed: input.seed,
        anchor: input.anchor,
        scale: input.scale,
        counts: input.counts,
      }),
    )
    .digest('hex')
}

export function buildManifest(
  ctx: GeneratorContext,
  counts: ManifestCounts,
  timing: { startedAt: string; finishedAt: Date },
): PerfManifest {
  const anchor = formatAnchorDate(ctx.anchor)
  const startedMs = Date.parse(timing.startedAt)
  return {
    version: 1,
    suite: 'catalog',
    profile: ctx.profile.id,
    tier: ctx.tier,
    seed: ctx.seed,
    anchor,
    scale: ctx.scale,
    tenantId: ctx.scope.tenantId,
    organizationId: ctx.scope.organizationId,
    checksum: manifestChecksum({
      suite: 'catalog',
      profile: ctx.profile.id,
      tier: ctx.tier,
      seed: ctx.seed,
      anchor,
      scale: ctx.scale,
      counts,
    }),
    counts,
    startedAt: timing.startedAt,
    finishedAt: timing.finishedAt.toISOString(),
    durationMs: Number.isFinite(startedMs) ? Math.max(0, timing.finishedAt.getTime() - startedMs) : 0,
  }
}

export function buildCatalog(ctx: GeneratorContext): PerfCatalog {
  const cap = ctx.profile.catalogCap
  const rng = createRng(`catalog|${ctx.seed}|catalog-json|${ctx.profile.id}|${ctx.tier}|${ctx.scale}`)

  const bucketCollectors: Record<ProductBucket, ReturnType<typeof createReservoirCollector<string>>> = {
    light: createReservoirCollector<string>(cap, rng),
    medium: createReservoirCollector<string>(cap, rng),
    heavy: createReservoirCollector<string>(cap, rng),
    extreme: createReservoirCollector<string>(cap, rng),
  }
  const hotCollector = createReservoirCollector<string>(ctx.profile.hotProductCount, rng)
  const hotFallbackCollector = createReservoirCollector<string>(ctx.profile.hotProductCount, rng)
  const recentCollector = createReservoirCollector<string>(cap, rng)
  const variantIdCollector = createReservoirCollector<string>(cap, rng)
  const variantSkuCollector = createReservoirCollector<string>(cap, rng)
  const searchSkuCollector = createReservoirCollector<string>(SEARCH_SKU_LIMIT, rng)
  const offerIdCollector = createReservoirCollector<string>(cap, rng)
  const serviceIdCollector = createReservoirCollector<string>(cap, rng)
  const uniqueTermCollector = createReservoirCollector<UniqueSearchTerm>(UNIQUE_TERM_LIMIT, rng)
  const byProductSampleCollector = createReservoirCollector<number>(ctx.profile.variantByProductCap, rng)

  const commonCounts = new Map<string, number>()
  const brandCounts = new Map<string, number>()
  let newestProductId: string | null = null
  let newestTimestamp = -Infinity
  let firstUnique: UniqueSearchTerm | null = null

  for (let index = 0; index < ctx.productCount; index += 1) {
    const plan = planProduct(ctx, index)
    bucketCollectors[plan.bucket].add(plan.id)
    if (plan.bucket === 'medium' || plan.bucket === 'heavy') {
      hotCollector.add(plan.id)
    } else {
      hotFallbackCollector.add(plan.id)
    }
    if (plan.isRecent) {
      recentCollector.add(plan.id)
    }
    if (plan.updatedAt.getTime() > newestTimestamp) {
      newestTimestamp = plan.updatedAt.getTime()
      newestProductId = plan.id
    }
    byProductSampleCollector.add(index)
    increment(commonCounts, plan.noun)
    increment(commonCounts, plan.brand)
    increment(brandCounts, plan.brand)

    if (plan.uniqueToken) {
      const entry: UniqueSearchTerm = { term: plan.uniqueToken, productId: plan.id }
      if (!firstUnique) firstUnique = entry
      else uniqueTermCollector.add(entry)
    }

    const variantIds = variantIdsForProduct(ctx, plan)
    for (let ordinal = 0; ordinal < variantIds.length; ordinal += 1) {
      variantIdCollector.add(variantIds[ordinal])
      const sku = variantSku(plan.index, ordinal)
      variantSkuCollector.add(sku)
      searchSkuCollector.add(sku)
    }

    const offerIds = offerIdsForProduct(ctx, plan)
    for (const offerId of offerIds) offerIdCollector.add(offerId)
  }

  for (let serviceIndex = 0; serviceIndex < ctx.serviceCount; serviceIndex += 1) {
    serviceIdCollector.add(serviceIdForIndex(ctx, serviceIndex))
  }

  const hotProducts = hotCollector.values.length > 0 ? hotCollector.values : hotFallbackCollector.values
  const recentProducts =
    recentCollector.values.length > 0 ? recentCollector.values : newestProductId ? [newestProductId] : []

  // Build variants.byProduct for sampled products (always including hot products)
  const byProduct: Record<string, string[]> = {}
  const hotSet = new Set(hotProducts)
  for (const index of byProductSampleCollector.values) {
    const plan = planProduct(ctx, index)
    byProduct[plan.id] = variantIdsForProduct(ctx, plan)
  }
  if (hotSet.size > 0) {
    let missingHot = 0
    for (const id of hotSet) {
      if (!(id in byProduct)) missingHot += 1
    }
    if (missingHot > 0) {
      for (let index = 0; index < ctx.productCount && missingHot > 0; index += 1) {
        const plan = planProduct(ctx, index)
        if (hotSet.has(plan.id) && !(plan.id in byProduct)) {
          byProduct[plan.id] = variantIdsForProduct(ctx, plan)
          missingHot -= 1
        }
      }
    }
  }

  const uniqueTerms: UniqueSearchTerm[] = firstUnique
    ? [firstUnique, ...uniqueTermCollector.values.slice(0, UNIQUE_TERM_LIMIT - 1)]
    : uniqueTermCollector.values

  const prefixSet = new Set<string>()
  const uniquePrefixLower = UNIQUE_TOKEN_PREFIX.toLowerCase()
  const prefixCandidates = [...PRODUCT_BRANDS, ...PRODUCT_NOUNS]
  for (const word of prefixCandidates) {
    if (prefixSet.size >= PREFIX_TERM_LIMIT) break
    if (brandCounts.size > 0 && !commonCounts.has(word)) continue
    const prefix = word.slice(0, 4)
    const lower = prefix.toLowerCase()
    if (lower.startsWith(uniquePrefixLower.slice(0, 4)) || uniquePrefixLower.startsWith(lower)) continue
    prefixSet.add(prefix)
  }

  return {
    version: 1,
    suite: 'catalog',
    profile: ctx.profile.id,
    tier: ctx.tier,
    seed: ctx.seed,
    anchor: formatAnchorDate(ctx.anchor),
    scale: ctx.scale,
    tenantId: ctx.scope.tenantId,
    organizationId: ctx.scope.organizationId,
    products: {
      light: bucketCollectors.light.values,
      medium: bucketCollectors.medium.values,
      heavy: bucketCollectors.heavy.values,
      extreme: bucketCollectors.extreme.values,
      hot: hotProducts,
      recent: recentProducts,
    },
    variants: {
      ids: variantIdCollector.values,
      byProduct,
      skus: variantSkuCollector.values,
    },
    categories: {
      ids: ctx.refs.categories.map((category) => category.id).slice(0, cap),
      rootIds: ctx.refs.rootCategoryIds.slice(0, cap),
      leafIds: ctx.refs.leafCategoryIds.slice(0, cap),
      slugs: ctx.refs.categories.map((category) => category.slug).slice(0, cap),
    },
    tags: ctx.refs.tags.slice(0, cap).map((tag) => ({
      id: tag.id,
      slug: tag.slug,
      label: tag.label,
    })),
    priceKinds: ctx.refs.priceKinds.slice(0, cap).map((kind) => ({
      id: kind.id,
      code: kind.code,
      currencyCode: kind.currencyCode,
    })),
    optionSchemas: ctx.refs.optionSchemas.slice(0, cap).map((schema) => ({
      id: schema.id,
      code: schema.code,
    })),
    offers: {
      ids: offerIdCollector.values,
    },
    services: {
      ids: serviceIdCollector.values,
    },
    searchTerms: {
      unique: uniqueTerms,
      prefix: Array.from(prefixSet),
      common: topTerms(commonCounts, COMMON_TERM_LIMIT),
      sku: searchSkuCollector.values,
      noMatch: [...NO_MATCH_TERMS],
    },
  }
}
