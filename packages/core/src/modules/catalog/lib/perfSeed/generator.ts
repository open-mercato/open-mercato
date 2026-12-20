import { E as CoreEntities } from '#generated/entities.ids.generated'
import type { CatalogProductType } from '../../data/types'
import { createRng, deterministicUuid, zipfWeights, type Rng } from './prng'
import {
  DESCRIPTION_CLAUSES,
  PRODUCT_ADJECTIVES,
  PRODUCT_BRANDS,
  PRODUCT_NOUNS,
  PRODUCT_SERIES,
  SERVICE_SCOPES,
  SERVICE_VERBS,
  UNIQUE_TOKEN_PREFIX,
  UNIQUE_TOKEN_SYLLABLES,
  UNIQUE_TOKEN_WIDTH,
  UNIT_FAMILIES,
  type PerfProfile,
  type PerfTier,
  type ProductBucketSpec,
} from './profile'
import {
  emptyProductTableRows,
  type CatalogSeedTable,
  type GeneratorContext,
  type PriceKindRef,
  type ProductBundle,
  type ProductPlan,
  type ProductTableRows,
  type SqlRow,
} from './types'

const DAY_MS = 24 * 60 * 60 * 1000

const COUNTRIES_OF_ORIGIN = ['PL', 'DE', 'US', 'NL', 'CZ', 'SE', 'FR', 'IT'] as const
const SERVICE_CURRENCIES = ['USD', 'EUR', 'PLN'] as const

export function resolveProductCount(profile: PerfProfile, tier: PerfTier, scale: number): number {
  return Math.max(1, Math.round(profile.tierProducts[tier] * scale))
}

export function resolveServiceCount(profile: PerfProfile, productCount: number): number {
  return Math.max(1, Math.round(productCount * profile.serviceRatio))
}

export function parseAnchorDate(value: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) throw new Error(`[internal] Invalid anchor date: ${value}`)
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new Error(`[internal] Invalid anchor date: ${value}`)
  }
  return date
}

export function formatAnchorDate(date: Date): string {
  return date.toISOString().slice(0, 10)
}

export function idNamespace(ctx: Pick<GeneratorContext, 'profile' | 'seed' | 'scope'>): string {
  return `catalog|${ctx.profile.id}|${ctx.seed}|${ctx.scope.tenantId}|${ctx.scope.organizationId}`
}

export function seedRecordId(ctx: Pick<GeneratorContext, 'profile' | 'seed' | 'scope'>, ...parts: Array<string | number>): string {
  return deterministicUuid(idNamespace(ctx), ...parts)
}

function rngFor(ctx: Pick<GeneratorContext, 'profile' | 'seed'>, ...parts: Array<string | number>): Rng {
  return createRng(`catalog|${ctx.profile.id}|${ctx.seed}|${parts.join('|')}`)
}

function daysBefore(anchor: Date, days: number): Date {
  return new Date(anchor.getTime() - days * DAY_MS)
}

function daysAfter(anchor: Date, days: number): Date {
  return new Date(anchor.getTime() + days * DAY_MS)
}

function between(rng: Rng, from: Date, to: Date): Date {
  const start = from.getTime()
  const end = Math.max(start, to.getTime())
  return new Date(Math.floor(start + rng.next() * (end - start)))
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0')
}

function slugToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

function scopeColumns(ctx: GeneratorContext): { organization_id: string; tenant_id: string } {
  return { organization_id: ctx.scope.organizationId, tenant_id: ctx.scope.tenantId }
}

function formatMinorUnits(minorUnits: number): string {
  const safe = Math.max(0, Math.round(minorUnits))
  const major = Math.floor(safe / 100)
  const minor = safe % 100
  return `${major}.${String(minor).padStart(2, '0')}`
}

function computeTaxSplit(baseNetMinor: number, taxRateStr: string): { net: string; tax: string; gross: string } {
  const ratePct = Number(taxRateStr)
  const netMinor = Math.max(100, Math.round(baseNetMinor))
  const taxMinor = ratePct > 0 ? Math.round((netMinor * ratePct) / 100) : 0
  const grossMinor = netMinor + taxMinor
  return {
    net: formatMinorUnits(netMinor),
    tax: formatMinorUnits(taxMinor),
    gross: formatMinorUnits(grossMinor),
  }
}

function selectVariantPriceKinds(
  priceKinds: readonly PriceKindRef[],
  primaryCurrencyCode: string,
  count: number,
  rng: Rng,
): PriceKindRef[] {
  if (count <= 0 || priceKinds.length === 0) return []
  const primary =
    priceKinds.find((kind) => kind.kind === 'regular' && kind.currencyCode === primaryCurrencyCode) ?? priceKinds[0]
  const selected: PriceKindRef[] = [primary]
  if (count === 1 || priceKinds.length === 1) return selected
  const remaining = priceKinds.filter((kind) => kind.id !== primary.id)
  const picks = Math.min(count - 1, remaining.length)
  for (let i = 0; i < picks; i += 1) {
    const swapIdx = rng.int(i, remaining.length - 1)
    const chosen = remaining[swapIdx]
    remaining[swapIdx] = remaining[i]
    remaining[i] = chosen
    selected.push(chosen)
  }
  return selected
}

function buildPriceHistoryTimestamps(
  rng: Rng,
  createdAt: Date,
  anchor: Date,
  historyWindowDays: number,
  historyCount: number,
): Date[] {
  const windowEndMs = anchor.getTime()
  const historyFloorMs = daysBefore(anchor, historyWindowDays).getTime()
  const windowStartMs = Math.min(windowEndMs, Math.max(createdAt.getTime(), historyFloorMs))
  const latestFloorMs = Math.max(windowStartMs, daysBefore(anchor, 5).getTime())

  if (historyCount <= 1) {
    const ms = Math.floor(latestFloorMs + rng.next() * (windowEndMs - latestFloorMs))
    return [new Date(ms)]
  }

  const span = windowEndMs - windowStartMs
  if (span <= 0) {
    return Array.from({ length: historyCount }, () => new Date(windowEndMs))
  }

  const windows: Array<[number, number]> = []
  if (windowStartMs < latestFloorMs) {
    const earlierCount = historyCount - 1
    const step = (latestFloorMs - windowStartMs) / earlierCount
    for (let i = 0; i < earlierCount; i += 1) {
      windows.push([windowStartMs + step * i, windowStartMs + step * (i + 1)])
    }
    windows.push([latestFloorMs, windowEndMs])
  } else {
    const step = span / historyCount
    for (let i = 0; i < historyCount; i += 1) {
      windows.push([windowStartMs + step * i, windowStartMs + step * (i + 1)])
    }
  }

  const timestamps: Date[] = []
  let prevMs: number | null = null
  for (const [segStart, segEnd] of windows) {
    const low = prevMs === null ? segStart : Math.min(segEnd, Math.max(segStart, prevMs + 1))
    const raw = Math.floor(low + rng.next() * (segEnd - low))
    const clamped: number = prevMs === null ? raw : Math.max(prevMs, Math.min(windowEndMs, raw))
    timestamps.push(new Date(clamped))
    prevMs = clamped
  }
  return timestamps
}

export function encodeUniqueToken(index: number): string {
  let remaining = index
  const syllables: string[] = []
  for (let position = 0; position < UNIQUE_TOKEN_WIDTH; position += 1) {
    syllables.push(UNIQUE_TOKEN_SYLLABLES[remaining % UNIQUE_TOKEN_SYLLABLES.length])
    remaining = Math.floor(remaining / UNIQUE_TOKEN_SYLLABLES.length)
  }
  return `${UNIQUE_TOKEN_PREFIX}${syllables.reverse().join('')}`
}

export function productSku(index: number): string {
  return `SKU-${pad(index + 1, 6)}`
}

export function variantSku(productIndex: number, variantOrdinal: number): string {
  return `SKU-${pad(productIndex + 1, 6)}-V${pad(variantOrdinal + 1, 2)}`
}

export function computeEan13(productIndex: number, variantOrdinal: number): string {
  const serial = productIndex * 100 + variantOrdinal
  const body = `20${String(serial).padStart(10, '0').slice(-10)}`
  let sum = 0
  for (let position = 0; position < 12; position += 1) {
    const digit = body.charCodeAt(position) - 48
    sum += position % 2 === 0 ? digit : digit * 3
  }
  const check = (10 - (sum % 10)) % 10
  return `${body}${check}`
}

export function sampleVariantCount(rng: Rng, profile: PerfProfile): { bucketIndex: number; spec: ProductBucketSpec; count: number } {
  const bucketIndex = rng.weighted(profile.productBuckets.map((entry) => entry.weight))
  const spec = profile.productBuckets[bucketIndex]
  if (spec.minVariants === spec.maxVariants) {
    return { bucketIndex, spec, count: spec.minVariants }
  }
  const shaped = Math.pow(rng.next(), profile.variantSkew)
  const raw = Math.floor(spec.minVariants + shaped * (spec.maxVariants - spec.minVariants + 1))
  return {
    bucketIndex,
    spec,
    count: Math.min(spec.maxVariants, Math.max(spec.minVariants, raw)),
  }
}

function pickDistinctZipf(rng: Rng, size: number, exponent: number, count: number): number[] {
  if (size <= 0 || count <= 0) return []
  const target = Math.min(size, count)
  const weights = zipfWeights(size, exponent)
  const picked: number[] = []
  let attempts = 0
  while (picked.length < target && attempts < target * 25) {
    const candidate = rng.weighted(weights)
    if (!picked.includes(candidate)) picked.push(candidate)
    attempts += 1
  }
  for (let fallback = 0; picked.length < target && fallback < size; fallback += 1) {
    if (!picked.includes(fallback)) picked.push(fallback)
  }
  return picked
}

export function planProduct(ctx: GeneratorContext, index: number): ProductPlan {
  const { profile, anchor } = ctx
  const rng = rngFor(ctx, 'product-plan', index)
  const { spec, count: variantCount } = sampleVariantCount(rng, profile)
  const isConfigurable = spec.bucket !== 'light'
  let productType: CatalogProductType = isConfigurable ? 'configurable' : 'simple'
  if (!isConfigurable) {
    const roll = rng.next()
    if (roll < 0.05) productType = 'virtual'
    else if (roll < 0.08) productType = 'downloadable'
  }
  const brand = rng.pick(PRODUCT_BRANDS)
  const adjective = rng.pick(PRODUCT_ADJECTIVES)
  const noun = rng.pick(PRODUCT_NOUNS)
  const series = rng.pick(PRODUCT_SERIES)
  const hasUniqueToken = index === 0 || rng.chance(profile.uniqueTokenRate)
  const uniqueToken = hasUniqueToken ? encodeUniqueToken(index) : null
  const modelNumber = 100 + (index % 900)
  const title = uniqueToken
    ? `${brand} ${adjective} ${noun} ${series} ${uniqueToken}`
    : `${brand} ${adjective} ${noun} ${series} ${modelNumber}`
  const subtitle = `${series} series ${noun.toLowerCase()} by ${brand}`
  const sku = productSku(index)
  const handle = `perf-${slugToken(brand)}-${slugToken(noun)}-${pad(index + 1, 6)}`
  const optionSchemaIndex =
    isConfigurable && ctx.refs.optionSchemas.length > 0
      ? rng.int(0, ctx.refs.optionSchemas.length - 1)
      : null
  const unitFamilyIndex = rng.int(0, UNIT_FAMILIES.length - 1)
  const defaultUnit = UNIT_FAMILIES[unitFamilyIndex].baseUnit
  const primaryCurrencyCode = rng.pick(['USD', 'EUR', 'PLN'] as const)
  const hasOffer = rng.chance(profile.offerRate)
  const offerCount = hasOffer ? (rng.chance(profile.twoOfferRate) && ctx.refs.channelIds.length > 1 ? 2 : 1) : 0

  const recentRoll = rng.chance(0.08)
  const createdAt = recentRoll
    ? daysBefore(anchor, rng.between(0, profile.recentWindowDays))
    : daysBefore(anchor, rng.between(profile.recentWindowDays + 1, profile.productHistoryDays))
  const updatedAt = recentRoll
    ? between(rng, createdAt, anchor)
    : between(rng, createdAt, daysBefore(anchor, profile.recentWindowDays + 1))
  const isRecent = updatedAt.getTime() >= daysBefore(anchor, profile.recentWindowDays).getTime()

  return {
    index,
    id: seedRecordId(ctx, 'product', index),
    bucket: spec.bucket,
    productType,
    isConfigurable,
    brand,
    adjective,
    noun,
    series,
    title,
    subtitle,
    sku,
    handle,
    uniqueToken,
    variantCount,
    offerCount,
    optionSchemaIndex,
    defaultUnit,
    unitFamilyIndex,
    primaryCurrencyCode,
    createdAt,
    updatedAt,
    isRecent,
  }
}

export function variantIdsForProduct(ctx: GeneratorContext, plan: ProductPlan): string[] {
  return Array.from({ length: plan.variantCount }, (_, ordinal) => seedRecordId(ctx, 'variant', plan.index, ordinal))
}

export function offerIdsForProduct(ctx: GeneratorContext, plan: ProductPlan): string[] {
  return Array.from({ length: plan.offerCount }, (_, ordinal) => seedRecordId(ctx, 'offer', plan.index, ordinal))
}

export function serviceIdForIndex(ctx: Pick<GeneratorContext, 'profile' | 'seed' | 'scope'>, serviceIndex: number): string {
  return seedRecordId(ctx, 'service', serviceIndex)
}

export function buildProductBundle(ctx: GeneratorContext, index: number): ProductBundle {
  const { profile, anchor, refs } = ctx
  const plan = planProduct(ctx, index)
  const rng = rngFor(ctx, 'product-bundle', index)
  const rows: ProductTableRows = emptyProductTableRows()
  const scope = scopeColumns(ctx)
  const bucketSpec = profile.productBuckets.find((entry) => entry.bucket === plan.bucket) ?? profile.productBuckets[0]

  const clauseA = rng.pick(DESCRIPTION_CLAUSES)
  const clauseB = rng.pick(DESCRIPTION_CLAUSES)
  const description = plan.uniqueToken
    ? `${plan.title} is ${clauseA} and ${clauseB}. Reference token ${plan.uniqueToken}.`
    : `${plan.title} is ${clauseA} and ${clauseB}.`
  const optionSchema = plan.optionSchemaIndex !== null ? refs.optionSchemas[plan.optionSchemaIndex] : null
  const requiresShipping = plan.productType !== 'virtual' && plan.productType !== 'downloadable'
  const weightGrams = requiresShipping ? rng.int(120, 24000) : null
  const weightValue = weightGrams !== null ? (weightGrams / 1000).toFixed(4) : null
  const productTaxRate = plan.primaryCurrencyCode === 'PLN' ? '23.0000' : plan.primaryCurrencyCode === 'EUR' ? '19.0000' : '0.0000'

  rows.catalog_products.push({
    id: plan.id,
    ...scope,
    title: plan.title,
    subtitle: plan.subtitle,
    description,
    sku: plan.sku,
    handle: plan.handle,
    tax_rate_id: null,
    tax_rate: productTaxRate,
    product_type: plan.productType,
    status_entry_id: null,
    primary_currency_code: plan.primaryCurrencyCode,
    default_unit: plan.defaultUnit,
    default_sales_unit: plan.defaultUnit,
    default_sales_unit_quantity: '1.000000',
    uom_rounding_scale: 4,
    uom_rounding_mode: 'half_up',
    unit_price_enabled: false,
    unit_price_reference_unit: null,
    unit_price_base_quantity: null,
    default_media_id: null,
    default_media_url: null,
    weight_value: weightValue,
    weight_unit: requiresShipping ? 'kg' : null,
    dimensions: requiresShipping
      ? JSON.stringify({
          width: rng.int(10, 90),
          height: rng.int(5, 60),
          depth: rng.int(8, 80),
          unit: 'cm',
        })
      : null,
    country_of_origin_code: rng.pick(COUNTRIES_OF_ORIGIN),
    pkwiu_code: null,
    cn_code: null,
    hs_code: null,
    tax_classification_code: null,
    gtu_codes: null,
    age_min: null,
    is_excise_good: false,
    excise_category: null,
    requires_prescription: false,
    hazmat_class: null,
    un_number: null,
    hazmat_packing_group: null,
    contains_lithium_battery: false,
    launch_at: null,
    end_of_life_at: null,
    available_from: null,
    available_until: null,
    min_order_qty: 1,
    max_order_qty: null,
    order_qty_increment: 1,
    requires_shipping: requiresShipping,
    is_quote_only: false,
    omnibus_exempt: false,
    first_listed_at: plan.createdAt,
    seo_title: plan.title,
    seo_description: plan.subtitle,
    canonical_url: null,
    metadata: null,
    custom_fieldset_code: null,
    option_schema_id: optionSchema ? optionSchema.id : null,
    is_configurable: plan.isConfigurable,
    is_active: true,
    created_at: plan.createdAt,
    updated_at: plan.updatedAt,
    deleted_at: null,
  })

  // Category assignments (primarily leaf categories, Zipf distributed)
  const leafPool = refs.leafCategoryIds.length ? refs.leafCategoryIds : refs.categories.map((entry) => entry.id)
  const categoryCount = Math.min(leafPool.length, Math.max(1, rng.weighted(profile.categoryAssignmentWeights)))
  const pickedCategories = pickDistinctZipf(rng, leafPool.length, profile.categoryZipfExponent, categoryCount)
  pickedCategories.forEach((catPos, position) => {
    rows.catalog_product_category_assignments.push({
      id: seedRecordId(ctx, 'cat-assignment', plan.index, catPos),
      product_id: plan.id,
      category_id: leafPool[catPos],
      ...scope,
      position,
      created_at: plan.createdAt,
      updated_at: plan.createdAt,
    })
  })

  // Tag assignments (Zipf distributed)
  const tagCount = Math.min(refs.tags.length, rng.weighted(profile.tagAssignmentWeights))
  const pickedTags = pickDistinctZipf(rng, refs.tags.length, profile.tagZipfExponent, tagCount)
  pickedTags.forEach((tagPos) => {
    rows.catalog_product_tag_assignments.push({
      id: seedRecordId(ctx, 'tag-assignment', plan.index, tagPos),
      product_id: plan.id,
      tag_id: refs.tags[tagPos].id,
      ...scope,
      created_at: plan.createdAt,
      updated_at: plan.createdAt,
    })
  })

  // Unit conversions
  const unitFamily = UNIT_FAMILIES[plan.unitFamilyIndex]
  if (rng.chance(profile.unitConversionRate) && unitFamily.conversions.length > 0) {
    const convCount = rng.chance(profile.twoUnitConversionRate) && unitFamily.conversions.length > 1 ? 2 : 1
    for (let ordinal = 0; ordinal < convCount; ordinal += 1) {
      const conv = unitFamily.conversions[ordinal]
      rows.catalog_product_unit_conversions.push({
        id: seedRecordId(ctx, 'unit-conversion', plan.index, ordinal),
        product_id: plan.id,
        ...scope,
        unit_code: conv.unitCode,
        to_base_factor: conv.toBaseFactor,
        sort_order: ordinal,
        is_active: true,
        metadata: null,
        created_at: plan.createdAt,
        updated_at: plan.createdAt,
        deleted_at: null,
      })
    }
  }

  // Channel offers
  const offerEntries: Array<{ id: string; channelId: string }> = []
  if (plan.offerCount > 0 && refs.channelIds.length > 0) {
    const startChannel = rng.int(0, refs.channelIds.length - 1)
    for (let ordinal = 0; ordinal < plan.offerCount; ordinal += 1) {
      const channelId = refs.channelIds[(startChannel + ordinal) % refs.channelIds.length]
      const offerId = seedRecordId(ctx, 'offer', plan.index, ordinal)
      offerEntries.push({ id: offerId, channelId })
      rows.catalog_product_offers.push({
        id: offerId,
        product_id: plan.id,
        ...scope,
        channel_id: channelId,
        title: `${plan.title} Offer ${ordinal + 1}`,
        description: `Channel listing ${ordinal + 1} for ${plan.title}.`,
        default_media_id: null,
        default_media_url: null,
        metadata: null,
        is_active: true,
        created_at: plan.createdAt,
        updated_at: plan.updatedAt,
        deleted_at: null,
      })
    }
  }

  // Variants, prices, and Omnibus price history
  const baseProductPriceMinor = rng.int(1200, 145000)
  const firstOption = optionSchema?.options[0] ?? null
  const secondOption = optionSchema?.options[1] ?? null

  for (let variantOrdinal = 0; variantOrdinal < plan.variantCount; variantOrdinal += 1) {
    const variantId = seedRecordId(ctx, 'variant', plan.index, variantOrdinal)
    const sku = variantSku(plan.index, variantOrdinal)
    let optionValues: Record<string, string> | null = null
    let variantLabel = 'Default'
    if (firstOption && secondOption && firstOption.choices.length > 0 && secondOption.choices.length > 0) {
      const firstChoice = firstOption.choices[variantOrdinal % firstOption.choices.length]
      const secondChoice = secondOption.choices[Math.floor(variantOrdinal / firstOption.choices.length) % secondOption.choices.length]
      optionValues = {
        [firstOption.code]: firstChoice,
        [secondOption.code]: secondChoice,
      }
      variantLabel = `${firstChoice} / ${secondChoice}`
    } else if (plan.variantCount > 1) {
      variantLabel = `Variant ${variantOrdinal + 1}`
    }

    rows.catalog_product_variants.push({
      id: variantId,
      product_id: plan.id,
      ...scope,
      name: `${plan.brand} ${plan.noun} ${variantLabel}`,
      sku,
      barcode: computeEan13(plan.index, variantOrdinal),
      gtin_type: 'ean13',
      hs_code: null,
      status_entry_id: null,
      is_default: variantOrdinal === 0,
      is_active: true,
      omnibus_exempt: null,
      weight_value: weightValue,
      weight_unit: requiresShipping ? 'kg' : null,
      dimensions: null,
      metadata: null,
      tax_rate_id: null,
      tax_rate: productTaxRate,
      option_values: optionValues ? JSON.stringify(optionValues) : null,
      default_media_id: null,
      default_media_url: null,
      custom_fieldset_code: null,
      created_at: plan.createdAt,
      updated_at: plan.updatedAt,
      deleted_at: null,
    })

    // Prices for this variant
    const priceCount = Math.min(
      refs.priceKinds.length,
      rng.int(bucketSpec.minPricesPerVariant, bucketSpec.maxPricesPerVariant),
    )
    const selectedPriceKinds = selectVariantPriceKinds(refs.priceKinds, plan.primaryCurrencyCode, priceCount, rng)
    const variantMultiplier = 1 + (variantOrdinal % 10) * 0.04

    for (let priceOrdinal = 0; priceOrdinal < selectedPriceKinds.length; priceOrdinal += 1) {
      const priceKind = selectedPriceKinds[priceOrdinal]
      const priceId = seedRecordId(ctx, 'price', plan.index, variantOrdinal, priceOrdinal)
      const netMinor = Math.round(baseProductPriceMinor * variantMultiplier * priceKind.priceMultiplier)
      const split = computeTaxSplit(netMinor, priceKind.taxRate)
      const attachedOffer = priceKind.isPromotion && offerEntries.length > 0 ? offerEntries[0] : null
      const startsAt = priceKind.isPromotion ? daysBefore(anchor, 7) : null
      const endsAt = priceKind.isPromotion ? daysAfter(anchor, 21) : null

      rows.catalog_product_variant_prices.push({
        id: priceId,
        variant_id: variantId,
        product_id: plan.id,
        offer_id: attachedOffer ? attachedOffer.id : null,
        price_kind_id: priceKind.id,
        ...scope,
        currency_code: priceKind.currencyCode,
        kind: priceKind.kind,
        min_quantity: priceKind.minQuantity,
        max_quantity: null,
        unit_price_net: split.net,
        unit_price_gross: split.gross,
        tax_rate: priceKind.taxRate,
        tax_amount: split.tax,
        channel_id: attachedOffer ? attachedOffer.channelId : null,
        user_id: null,
        user_group_id: null,
        customer_id: null,
        customer_group_id: null,
        metadata: null,
        starts_at: startsAt,
        ends_at: endsAt,
        created_at: plan.createdAt,
        updated_at: plan.updatedAt,
      })

      // Omnibus price history entries (1..3 historical points for retail & promo prices)
      if (priceKind.kind === 'regular' || priceKind.isPromotion) {
        const historyCount = Math.max(1, rng.weighted(profile.priceHistoryCountWeights))
        const recordedTimestamps = buildPriceHistoryTimestamps(
          rng,
          plan.createdAt,
          anchor,
          profile.priceHistoryWindowDays,
          historyCount,
        )
        for (let histOrdinal = 0; histOrdinal < historyCount; histOrdinal += 1) {
          const histId = seedRecordId(ctx, 'price-history', plan.index, variantOrdinal, priceOrdinal, histOrdinal)
          const isLatest = histOrdinal === historyCount - 1
          const recordedAt = recordedTimestamps[histOrdinal]
          const histFactor = isLatest ? 1 : 1 + (historyCount - 1 - histOrdinal) * 0.08
          const histSplit = computeTaxSplit(Math.round(netMinor * histFactor), priceKind.taxRate)

          rows.catalog_price_history_entries.push({
            id: histId,
            ...scope,
            price_id: priceId,
            product_id: plan.id,
            variant_id: variantId,
            offer_id: attachedOffer ? attachedOffer.id : null,
            channel_id: attachedOffer ? attachedOffer.channelId : null,
            price_kind_id: priceKind.id,
            price_kind_code: priceKind.code,
            currency_code: priceKind.currencyCode,
            unit_price_net: histSplit.net,
            unit_price_gross: histSplit.gross,
            tax_rate: priceKind.taxRate,
            tax_amount: histSplit.tax,
            min_quantity: priceKind.minQuantity,
            max_quantity: null,
            starts_at: startsAt,
            ends_at: endsAt,
            recorded_at: recordedAt,
            change_type: histOrdinal === 0 ? 'create' : 'update',
            source: 'system',
            is_announced: priceKind.isPromotion && isLatest ? true : null,
            idempotency_key: `perf-ph:${plan.index}:${variantOrdinal}:${priceOrdinal}:${histOrdinal}`,
            metadata: null,
          })
        }
      }
    }
  }

  return { plan, rows }
}

export type GeneratedProductBatch = {
  rows: ProductTableRows
  plans: ProductPlan[]
}

export function buildProductBatch(ctx: GeneratorContext, start: number, end: number): GeneratedProductBatch {
  const rows = emptyProductTableRows()
  const plans: ProductPlan[] = []
  const tables = Object.keys(rows) as Array<keyof ProductTableRows>
  for (let index = start; index < Math.min(end, ctx.productCount); index += 1) {
    const bundle = buildProductBundle(ctx, index)
    for (const table of tables) {
      const target = rows[table]
      for (const row of bundle.rows[table]) target.push(row)
    }
    plans.push(bundle.plan)
  }
  return { rows, plans }
}

export function buildServiceRow(ctx: GeneratorContext, serviceIndex: number): SqlRow {
  const rng = rngFor(ctx, 'service', serviceIndex)
  const verb = rng.pick(SERVICE_VERBS)
  const noun = rng.pick(PRODUCT_NOUNS)
  const series = rng.pick(PRODUCT_SERIES)
  const scopeLabel = rng.pick(SERVICE_SCOPES)
  const currency = rng.pick(SERVICE_CURRENCIES)
  const amountMinor = rng.int(4500, 180000)
  const createdAt = daysBefore(ctx.anchor, rng.between(1, ctx.profile.productHistoryDays))
  const updatedAt = between(rng, createdAt, ctx.anchor)
  const categoryId = ctx.refs.categories.length
    ? ctx.refs.categories[serviceIndex % ctx.refs.categories.length].id
    : null

  return {
    id: serviceIdForIndex(ctx, serviceIndex),
    ...scopeColumns(ctx),
    title: `${verb} — ${series} ${noun} #${pad(serviceIndex + 1, 5)}`,
    description: `${verb} package for ${series} ${noun.toLowerCase()} installations (${scopeLabel}).`,
    scope: scopeLabel,
    category_id: categoryId,
    default_price_amount: formatMinorUnits(amountMinor),
    default_price_currency_code: currency,
    default_media_id: null,
    default_media_url: null,
    metadata: null,
    is_active: true,
    created_at: createdAt,
    updated_at: updatedAt,
    deleted_at: null,
  }
}

export function buildServiceBatch(ctx: GeneratorContext, start: number, end: number): SqlRow[] {
  const rows: SqlRow[] = []
  for (let index = start; index < Math.min(end, ctx.serviceCount); index += 1) {
    rows.push(buildServiceRow(ctx, index))
  }
  return rows
}

export const ENCRYPTION_ENTITY_BY_TABLE: Record<CatalogSeedTable, string> = {
  catalog_product_option_schemas: CoreEntities.catalog.catalog_option_schema_template,
  catalog_product_categories: CoreEntities.catalog.catalog_product_category,
  catalog_product_tags: CoreEntities.catalog.catalog_product_tag,
  catalog_price_kinds: CoreEntities.catalog.catalog_price_kind,
  catalog_products: CoreEntities.catalog.catalog_product,
  catalog_product_variants: CoreEntities.catalog.catalog_product_variant,
  catalog_product_offers: CoreEntities.catalog.catalog_offer,
  catalog_product_category_assignments: CoreEntities.catalog.catalog_product_category_assignment,
  catalog_product_tag_assignments: CoreEntities.catalog.catalog_product_tag_assignment,
  catalog_product_unit_conversions: CoreEntities.catalog.catalog_product_unit_conversion,
  catalog_product_variant_prices: CoreEntities.catalog.catalog_product_price,
  catalog_price_history_entries: CoreEntities.catalog.catalog_price_history_entry,
  catalog_services: CoreEntities.catalog.catalog_service,
}
