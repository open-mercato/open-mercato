import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import {
  CatalogOffer,
  CatalogProduct,
  CatalogProductPrice,
  CatalogProductVariant,
  CatalogService,
} from '@open-mercato/core/modules/catalog/data/entities'
import {
  countByColumnValues,
  countScopedRows,
  selectRowsByIds,
  type PerfSeedDb,
  type TableSchemaInfo,
} from '@open-mercato/shared/lib/perfSeed'
import { buildProductBundle, buildServiceRow, ENCRYPTION_ENTITY_BY_TABLE } from './generator'
import { perfCategorySlugs, perfOptionSchemaCodes, perfPriceKindCodes, perfTagSlugs } from './setup'
import {
  MANIFEST_COUNT_KEYS,
  MANIFEST_TABLE_BY_KEY,
  type CatalogSeedTable,
  type GeneratorContext,
  type ManifestCountKey,
  type ManifestCounts,
  type SqlRow,
} from './types'

export type VerifyResult = {
  ok: boolean
  failures: string[]
  checked: { counts: number; rows: number }
}

export const VERIFY_PRODUCT_SAMPLE_SIZE = 100
export const VERIFY_SERVICE_SAMPLE_SIZE = 50

export function sampleIndices(totalCount: number, size: number): number[] {
  const indices = new Set<number>()
  const total = Math.min(size, totalCount)
  for (let position = 0; position < total; position += 1) {
    indices.add(Math.floor((position * totalCount) / total))
  }
  return Array.from(indices)
}

export type CountComparison = { key: ManifestCountKey; table: string; expected: number; actual: number }

export type SetupKeyCounts = {
  categories: number
  tags: number
  priceKinds: number
  optionSchemas: number
}

export function compareCounts(
  expected: ManifestCounts,
  baseline: ManifestCounts,
  current: ManifestCounts,
  setupCounts: SetupKeyCounts,
): CountComparison[] {
  return MANIFEST_COUNT_KEYS.map((key) => {
    let actual: number
    if (key === 'categories') actual = setupCounts.categories
    else if (key === 'tags') actual = setupCounts.tags
    else if (key === 'optionSchemas') actual = setupCounts.optionSchemas
    else actual = current[key] - baseline[key]
    return {
      key,
      table: MANIFEST_TABLE_BY_KEY[key],
      expected: expected[key],
      actual,
    }
  })
}

export async function captureTableCounts(
  db: PerfSeedDb,
  ctx: Pick<GeneratorContext, 'scope'>,
  schema?: TableSchemaInfo | null,
): Promise<ManifestCounts> {
  const counts = {} as ManifestCounts
  const queryOptions = schema ? { schema } : undefined
  for (const key of MANIFEST_COUNT_KEYS) {
    counts[key] = await countScopedRows(db, MANIFEST_TABLE_BY_KEY[key], ctx.scope, queryOptions)
  }
  return counts
}

function sameValue(expected: unknown, actual: unknown): boolean {
  if (expected === null || expected === undefined) return actual === null || actual === undefined
  if (expected instanceof Date) return actual instanceof Date && actual.getTime() === expected.getTime()
  return String(expected) === String(actual)
}

function compareFields(
  label: string,
  expectedRow: SqlRow,
  actual: Record<string, unknown> | undefined,
  mapping: Record<string, string>,
  failures: string[],
): void {
  if (!actual) {
    failures.push(`${label}: row missing`)
    return
  }
  for (const [column, property] of Object.entries(mapping)) {
    if (!sameValue(expectedRow[column], actual[property])) {
      failures.push(`${label}: ${column} decrypted value does not match generated plaintext`)
    }
  }
}

async function assertCiphertextAtRest(
  db: PerfSeedDb,
  em: EntityManager,
  service: TenantDataEncryptionService | null,
  ctx: GeneratorContext,
  table: CatalogSeedTable,
  expectedRows: SqlRow[],
  failures: string[],
  schema?: TableSchemaInfo | null,
): Promise<void> {
  if (!isTenantDataEncryptionEnabled() || !expectedRows.length) return
  if (!service) {
    failures.push(`${table}: tenant data encryption is enabled but TenantDataEncryptionService is unavailable`)
    return
  }
  const fields = await service.getEncryptedFieldNames(
    ENCRYPTION_ENTITY_BY_TABLE[table],
    ctx.scope.tenantId,
    ctx.scope.organizationId,
    { ignoreRuntimeHealth: true, em },
  )
  if (!fields.length) return
  const rawRows = await selectRowsByIds(
    db,
    table,
    ctx.scope,
    expectedRows.map((row) => String(row.id)),
    schema ? { schema } : undefined,
  )
  const rawById = new Map(rawRows.map((row) => [String(row.id), row]))
  for (const expected of expectedRows) {
    const raw = rawById.get(String(expected.id))
    if (!raw) continue
    for (const field of fields) {
      const column = field.replace(/([A-Z])/g, '_$1').replace(/__/g, '_').toLowerCase()
      const plaintext = expected[column]
      if (typeof plaintext !== 'string' || !plaintext.length) continue
      const rawValue = raw[column]
      if (
        rawValue === plaintext
        || (rawValue !== null && typeof rawValue === 'object' && JSON.stringify(rawValue) === plaintext)
      ) {
        failures.push(`${table}.${column}: stored as plaintext for ${String(expected.id)} while encryption is enabled`)
      }
    }
  }
}

export async function verifySeed(input: {
  ctx: GeneratorContext
  db: PerfSeedDb
  em: EntityManager
  service: TenantDataEncryptionService | null
  expected: ManifestCounts
  baseline: ManifestCounts
  schema?: TableSchemaInfo | null
}): Promise<VerifyResult> {
  const { ctx, db, em, service, schema } = input
  const failures: string[] = []
  const queryOptions = schema ? { schema } : undefined

  const current = await captureTableCounts(db, ctx, schema)
  const setupCounts: SetupKeyCounts = {
    categories: await countByColumnValues(db, 'catalog_product_categories', 'slug', ctx.scope, perfCategorySlugs(ctx.profile), queryOptions),
    tags: await countByColumnValues(db, 'catalog_product_tags', 'slug', ctx.scope, perfTagSlugs(ctx.profile), queryOptions),
    optionSchemas: await countByColumnValues(db, 'catalog_product_option_schemas', 'code', ctx.scope, perfOptionSchemaCodes(ctx.profile), queryOptions),
    priceKinds: await countByColumnValues(db, 'catalog_price_kinds', 'code', ctx.scope, perfPriceKindCodes(ctx.profile), {
      ...queryOptions,
      scopeMode: 'tenant',
    }),
  }

  const comparisons = compareCounts(input.expected, input.baseline, current, setupCounts)
  for (const comparison of comparisons) {
    if (comparison.actual !== comparison.expected) {
      failures.push(`count ${comparison.key} (${comparison.table}): expected ${comparison.expected}, found ${comparison.actual}`)
    }
  }

  const expectedPriceKindCount = ctx.profile.priceKinds.length
  if (setupCounts.priceKinds !== expectedPriceKindCount) {
    failures.push(`count priceKinds (catalog_price_kinds): expected ${expectedPriceKindCount}, found ${setupCounts.priceKinds}`)
  }

  const productBundles = sampleIndices(ctx.productCount, VERIFY_PRODUCT_SAMPLE_SIZE).map((index) => buildProductBundle(ctx, index))
  const serviceRows = sampleIndices(ctx.serviceCount, VERIFY_SERVICE_SAMPLE_SIZE).map((index) => buildServiceRow(ctx, index))

  const scope = { tenantId: ctx.scope.tenantId, organizationId: ctx.scope.organizationId, encryptionService: service }
  const baseWhere = { tenantId: ctx.scope.tenantId, organizationId: ctx.scope.organizationId }

  const productRows = productBundles.flatMap((bundle) => bundle.rows.catalog_products)
  const variantRows = productBundles.flatMap((bundle) => bundle.rows.catalog_product_variants.slice(0, 1))
  const offerRows = productBundles.flatMap((bundle) => bundle.rows.catalog_product_offers.slice(0, 1))
  const priceRows = productBundles.flatMap((bundle) => bundle.rows.catalog_product_variant_prices.slice(0, 1))

  const products = productRows.length
    ? await findWithDecryption(em, CatalogProduct, { ...baseWhere, id: { $in: productRows.map((row) => String(row.id)) } }, {}, scope)
    : []
  const productById = new Map(products.map((entity) => [entity.id, entity as unknown as Record<string, unknown>]))
  for (const row of productRows) {
    compareFields(`catalog_products ${String(row.id)}`, row, productById.get(String(row.id)), {
      title: 'title',
      sku: 'sku',
      handle: 'handle',
      product_type: 'productType',
      description: 'description',
    }, failures)
  }

  const variants = variantRows.length
    ? await findWithDecryption(em, CatalogProductVariant, { ...baseWhere, id: { $in: variantRows.map((row) => String(row.id)) } }, {}, scope)
    : []
  const variantById = new Map(variants.map((entity) => [entity.id, entity as unknown as Record<string, unknown>]))
  for (const row of variantRows) {
    compareFields(`catalog_product_variants ${String(row.id)}`, row, variantById.get(String(row.id)), {
      name: 'name',
      sku: 'sku',
      barcode: 'barcode',
      is_default: 'isDefault',
    }, failures)
  }

  const offers = offerRows.length
    ? await findWithDecryption(em, CatalogOffer, { ...baseWhere, id: { $in: offerRows.map((row) => String(row.id)) } }, {}, scope)
    : []
  const offerById = new Map(offers.map((entity) => [entity.id, entity as unknown as Record<string, unknown>]))
  for (const row of offerRows) {
    compareFields(`catalog_product_offers ${String(row.id)}`, row, offerById.get(String(row.id)), {
      title: 'title',
      channel_id: 'channelId',
    }, failures)
  }

  const prices = priceRows.length
    ? await findWithDecryption(em, CatalogProductPrice, { ...baseWhere, id: { $in: priceRows.map((row) => String(row.id)) } }, {}, scope)
    : []
  const priceById = new Map(prices.map((entity) => [entity.id, entity as unknown as Record<string, unknown>]))
  for (const row of priceRows) {
    compareFields(`catalog_product_variant_prices ${String(row.id)}`, row, priceById.get(String(row.id)), {
      currency_code: 'currencyCode',
      kind: 'kind',
      unit_price_net: 'unitPriceNet',
      unit_price_gross: 'unitPriceGross',
    }, failures)
  }

  const services = serviceRows.length
    ? await findWithDecryption(em, CatalogService, { ...baseWhere, id: { $in: serviceRows.map((row) => String(row.id)) } }, {}, scope)
    : []
  const serviceById = new Map(services.map((entity) => [entity.id, entity as unknown as Record<string, unknown>]))
  for (const row of serviceRows) {
    compareFields(`catalog_services ${String(row.id)}`, row, serviceById.get(String(row.id)), {
      title: 'title',
      scope: 'scope',
      default_price_amount: 'defaultPriceAmount',
      default_price_currency_code: 'defaultPriceCurrencyCode',
    }, failures)
  }

  await assertCiphertextAtRest(db, em, service, ctx, 'catalog_products', productRows, failures, schema)
  await assertCiphertextAtRest(db, em, service, ctx, 'catalog_product_variants', variantRows, failures, schema)
  await assertCiphertextAtRest(db, em, service, ctx, 'catalog_product_offers', offerRows, failures, schema)
  await assertCiphertextAtRest(db, em, service, ctx, 'catalog_product_variant_prices', priceRows, failures, schema)
  await assertCiphertextAtRest(db, em, service, ctx, 'catalog_services', serviceRows, failures, schema)

  return {
    ok: failures.length === 0,
    failures,
    checked: {
      counts: comparisons.length + 1,
      rows: productRows.length + variantRows.length + offerRows.length + priceRows.length + serviceRows.length,
    },
  }
}
