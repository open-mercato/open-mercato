import { sql } from 'kysely'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { E as CoreEntities } from '#generated/entities.ids.generated'
import { resolveCurrencyDecimalPlaces } from '@open-mercato/shared/lib/currencyPrecision'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import {
  CurrencyNotResolvedError,
  MAX_MONEY_DECIMAL_PLACES,
  createMoney,
  isNegativeMoney,
  multiplyMoney,
  resolveCurrency,
  restoreMoney,
  roundMoney,
  snapshotMoney,
  type Currency,
  type Money,
} from '@open-mercato/shared/lib/money'
import {
  computeReferenceFingerprint,
  hashSeed,
  loadUpstreamCatalog,
  summarizeLinkedPools,
  type LinkedReferencePool,
  type LinkedReferenceSummary,
  type PerfSeedDb,
  type SeedScope,
} from '@open-mercato/shared/lib/perfSeed'
import type { CurrencySpec } from './profile'
import type {
  LinkedCustomerAddress,
  LinkedCustomerRef,
  LinkedProductRef,
  SalesLinkedPools,
} from './types'

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CURRENCY_CODE_REGEX = /^[A-Z]{3}$/
const IN_CLAUSE_CHUNK = 5_000
const LEGACY_MINOR_ROUNDING = { decimalPlaces: 2, mode: 'halfUp' as const }
const MAX_SAFE_MINOR_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)

export class SalesPerfLinkUsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SalesPerfLinkUsageError'
  }
}

function resolveCustomerEntityId(key: 'customer_entity' | 'customer_person_profile' | 'customer_company_profile' | 'customer_address'): string {
  const customers = (CoreEntities as { customers?: Record<string, string> }).customers
  return customers?.[key] ?? `customers:${key}`
}

const catalogUpstreamSchema = z.object({
  tenantId: z.string().min(1),
  organizationId: z.string().min(1),
  suite: z.literal('catalog'),
  variants: z.object({
    ids: z.array(z.string()).optional(),
    byProduct: z.record(z.string(), z.array(z.string())).optional(),
  }),
}).passthrough()

// Existing customers catalog.json omits `suite`, so allow optional `customers` suite and validate bucket shape directly.
const customersUpstreamSchema = z.object({
  tenantId: z.string().min(1),
  organizationId: z.string().min(1),
  suite: z.literal('customers').optional(),
  people: z.record(z.string(), z.array(z.string())).optional(),
  companies: z.record(z.string(), z.array(z.string())).optional(),
}).passthrough().refine(
  (value) => Boolean(value.people || value.companies),
  { message: 'customers catalog must include people or companies bucket maps' },
)

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function collectValidUuids(sources: readonly (readonly string[] | undefined)[]): string[] {
  const seen = new Set<string>()
  for (const list of sources) {
    if (!list) continue
    for (const raw of list) {
      if (typeof raw !== 'string') continue
      const trimmed = raw.trim().toLowerCase()
      if (UUID_REGEX.test(trimmed)) seen.add(trimmed)
    }
  }
  return Array.from(seen).sort(compareStrings)
}

export function extractCatalogVariantCandidateIds(catalog: z.infer<typeof catalogUpstreamSchema>): string[] {
  const byProductLists = catalog.variants.byProduct ? Object.values(catalog.variants.byProduct) : []
  return collectValidUuids([catalog.variants.ids, ...byProductLists])
}

export function extractCustomersCandidateIds(catalog: z.infer<typeof customersUpstreamSchema>): string[] {
  const companyLists = catalog.companies ? Object.values(catalog.companies) : []
  const peopleLists = catalog.people ? Object.values(catalog.people) : []
  return collectValidUuids([...companyLists, ...peopleLists])
}

export function fallbackSkuForVariant(variantId: string, rawSku: string | null | undefined): string {
  if (typeof rawSku === 'string' && rawSku.trim().length > 0) {
    return rawSku.trim()
  }
  return `SKU-${variantId.slice(0, 8)}`
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function asNullableNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

export function moneyToLegacyMinorUnits(money: Money): number {
  if (isNegativeMoney(money)) {
    throw new RangeError(
      `Cannot convert negative money (${money.amount.toFixed()} ${money.currency.code}) to legacy minor units`,
    )
  }
  const rounded = roundMoney(money, LEGACY_MINOR_ROUNDING)
  const scaled = multiplyMoney(rounded, 100)
  const asBigInt = BigInt(scaled.amount.toFixed(0))
  if (asBigInt < 0n || asBigInt > MAX_SAFE_MINOR_BIGINT) {
    throw new RangeError(
      `Money amount ${money.amount.toFixed()} ${money.currency.code} exceeds safe integer range for legacy minor units`,
    )
  }
  return Number(asBigInt)
}

async function resolveCatalogPriceCurrency(input: {
  code: string
  scope: SeedScope
  container?: AppContainer
  profileCurrencies?: readonly CurrencySpec[]
  cache: Map<string, Currency>
}): Promise<Currency | null> {
  const normalized = input.code.trim().toUpperCase()
  if (!CURRENCY_CODE_REGEX.test(normalized)) return null
  const cached = input.cache.get(normalized)
  if (cached) return cached

  if (input.container) {
    try {
      const resolved = await resolveCurrency(input.container, {
        code: normalized,
        tenantId: input.scope.tenantId,
        organizationId: input.scope.organizationId,
      })
      input.cache.set(normalized, resolved)
      return resolved
    } catch (error) {
      if (!(error instanceof CurrencyNotResolvedError)) throw error
    }
    const configured = await resolveCurrencyDecimalPlaces(input.container, {
      code: normalized,
      tenantId: input.scope.tenantId,
      organizationId: input.scope.organizationId,
    })
    if (
      typeof configured === 'number' &&
      Number.isInteger(configured) &&
      configured >= 0 &&
      configured <= MAX_MONEY_DECIMAL_PLACES
    ) {
      const restored = restoreMoney({
        amount: '0',
        currencyCode: normalized,
        currencyDecimalPlaces: configured,
      }).currency
      input.cache.set(normalized, restored)
      return restored
    }
  }

  const profilePlaces = input.profileCurrencies?.find((entry) => entry.code === normalized)?.decimalPlaces
  const decimalPlaces =
    typeof profilePlaces === 'number' &&
    Number.isInteger(profilePlaces) &&
    profilePlaces >= 0 &&
    profilePlaces <= MAX_MONEY_DECIMAL_PLACES
      ? profilePlaces
      : 2
  const fallback = restoreMoney({
    amount: '0',
    currencyCode: normalized,
    currencyDecimalPlaces: decimalPlaces,
  }).currency
  input.cache.set(normalized, fallback)
  return fallback
}

function parseCatalogPriceMoney(value: unknown, currency: Currency): Money | null {
  if (value === null || value === undefined) return null
  const raw =
    typeof value === 'string'
      ? value.trim()
      : typeof value === 'number'
        ? Number.isFinite(value)
          ? String(value)
          : ''
        : ''
  if (!raw) return null
  try {
    const money = createMoney(raw, currency)
    if (isNegativeMoney(money)) return null
    return money
  } catch {
    return null
  }
}

function fallbackPriceMinor(variantId: string): number {
  return 1_000 + (hashSeed(variantId) % 90_000)
}

function assertRowUnsealed(entityId: string, row: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(row)) {
    if (typeof value === 'string' && isEncryptedPayloadShape(value)) {
      throw new Error(
        `[internal] perfSeed: tenant data encryption left ${entityId}.${key} sealed during --link-existing customer decryption`,
      )
    }
  }
}

async function decryptRowsIfEnabled<TRow extends Record<string, unknown>>(input: {
  entityId: string
  rows: TRow[]
  scope: SeedScope
  encryptionService: TenantDataEncryptionService | null
  em?: EntityManager
}): Promise<TRow[]> {
  if (!input.rows.length || !isTenantDataEncryptionEnabled()) return input.rows
  const service = input.encryptionService
  if (!service) {
    throw new Error(
      '[internal] perfSeed: tenant data encryption is enabled but TenantDataEncryptionService is unavailable for --link-existing customer decryption',
    )
  }
  const output: TRow[] = []
  if (typeof service.createFieldDecryptor === 'function') {
    const decryptor = await service.createFieldDecryptor(
      input.entityId,
      input.scope.tenantId,
      input.scope.organizationId,
      { em: input.em },
    )
    for (const row of input.rows) {
      const outcome = decryptor.decrypt({ ...row })
      const decrypted = outcome.needsSlowPath ? await outcome.finish() : outcome.payload
      assertRowUnsealed(input.entityId, decrypted)
      output.push(decrypted as TRow)
    }
    return output
  }
  if (typeof service.decryptEntityPayload !== 'function') {
    throw new Error(
      '[internal] perfSeed: TenantDataEncryptionService.decryptEntityPayload is unavailable for --link-existing customer decryption',
    )
  }
  for (const row of input.rows) {
    const decrypted = await service.decryptEntityPayload(
      input.entityId,
      { ...row },
      input.scope.tenantId,
      input.scope.organizationId,
      { em: input.em },
    )
    assertRowUnsealed(input.entityId, decrypted)
    output.push(decrypted as TRow)
  }
  return output
}

function buildFallbackAddress(displayName: string, companyName: string | null): LinkedCustomerAddress {
  return {
    name: displayName,
    companyName,
    addressLine1: '1 Main St',
    addressLine2: null,
    city: 'Austin',
    region: 'TX',
    postalCode: '78701',
    country: 'US',
    latitude: null,
    longitude: null,
  }
}

function mapAddressRow(
  row: Record<string, unknown> | undefined,
  displayName: string,
  companyName: string | null,
): LinkedCustomerAddress {
  if (!row) return buildFallbackAddress(displayName, companyName)
  return {
    name: asNonEmptyString(row.recipient_name) ?? asNonEmptyString(row.name) ?? displayName,
    companyName: asNonEmptyString(row.company_name) ?? companyName,
    addressLine1: asNonEmptyString(row.address_line1) ?? '1 Main St',
    addressLine2: asNonEmptyString(row.address_line2),
    city: asNonEmptyString(row.city) ?? '',
    region: asNonEmptyString(row.region) ?? '',
    postalCode: asNonEmptyString(row.postal_code) ?? '',
    country: asNonEmptyString(row.country) ?? 'US',
    latitude: asNullableNumber(row.latitude),
    longitude: asNullableNumber(row.longitude),
  }
}

async function queryByEntityIds(
  db: PerfSeedDb,
  table: string,
  columns: readonly string[],
  scope: SeedScope,
  entityIds: readonly string[],
  orderBy: string,
): Promise<Array<Record<string, unknown>>> {
  if (!entityIds.length) return []
  const rows: Array<Record<string, unknown>> = []
  const selected = sql.join(columns.map((column) => sql.ref(column)))
  const orderSql = sql.raw(orderBy)
  for (let offset = 0; offset < entityIds.length; offset += IN_CLAUSE_CHUNK) {
    const chunk = entityIds.slice(offset, offset + IN_CLAUSE_CHUNK)
    const result = await sql<Record<string, unknown>>`
      select ${selected}
      from ${sql.table(table)}
      where tenant_id = ${scope.tenantId}
        and organization_id = ${scope.organizationId}
        and entity_id in (${sql.join(chunk)})
      order by ${orderSql}
    `.execute(db)
    rows.push(...result.rows)
  }
  return rows
}

async function queryScopedCustomerEntities(
  db: PerfSeedDb,
  scope: SeedScope,
  candidateIds: readonly string[] | null,
): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = []
  if (candidateIds !== null) {
    if (candidateIds.length === 0) return []
    for (let offset = 0; offset < candidateIds.length; offset += IN_CLAUSE_CHUNK) {
      const chunk = candidateIds.slice(offset, offset + IN_CLAUSE_CHUNK)
      const result = await sql<Record<string, unknown>>`
        select id, kind, display_name, primary_email, primary_phone
        from customer_entities
        where tenant_id = ${scope.tenantId}
          and organization_id = ${scope.organizationId}
          and is_active = true
          and deleted_at is null
          and id in (${sql.join(chunk)})
        order by id asc
      `.execute(db)
      rows.push(...result.rows)
    }
    rows.sort((left, right) => compareStrings(String(left.id), String(right.id)))
    return rows
  }

  const result = await sql<Record<string, unknown>>`
    select id, kind, display_name, primary_email, primary_phone
    from customer_entities
    where tenant_id = ${scope.tenantId}
      and organization_id = ${scope.organizationId}
      and is_active = true
      and deleted_at is null
    order by id asc
  `.execute(db)
  return result.rows
}

async function queryScopedVariants(
  db: PerfSeedDb,
  scope: SeedScope,
  candidateIds: readonly string[] | null,
): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = []
  if (candidateIds !== null) {
    if (candidateIds.length === 0) return []
    for (let offset = 0; offset < candidateIds.length; offset += IN_CLAUSE_CHUNK) {
      const chunk = candidateIds.slice(offset, offset + IN_CLAUSE_CHUNK)
      const result = await sql<Record<string, unknown>>`
        select
          v.id as variant_id,
          v.product_id as product_id,
          v.sku as variant_sku,
          v.name as variant_name,
          p.sku as product_sku,
          p.title as product_title,
          p.description as product_description,
          p.default_sales_unit as default_sales_unit,
          p.default_unit as default_unit
        from catalog_product_variants v
        join catalog_products p
          on p.id = v.product_id
         and p.tenant_id = v.tenant_id
         and p.organization_id = v.organization_id
         and p.is_active = true
         and p.deleted_at is null
        where v.tenant_id = ${scope.tenantId}
          and v.organization_id = ${scope.organizationId}
          and v.is_active = true
          and v.deleted_at is null
          and v.id in (${sql.join(chunk)})
        order by v.id asc
      `.execute(db)
      rows.push(...result.rows)
    }
    rows.sort((left, right) => compareStrings(String(left.variant_id), String(right.variant_id)))
    return rows
  }

  const result = await sql<Record<string, unknown>>`
    select
      v.id as variant_id,
      v.product_id as product_id,
      v.sku as variant_sku,
      v.name as variant_name,
      p.sku as product_sku,
      p.title as product_title,
      p.description as product_description,
      p.default_sales_unit as default_sales_unit,
      p.default_unit as default_unit
    from catalog_product_variants v
    join catalog_products p
      on p.id = v.product_id
     and p.tenant_id = v.tenant_id
     and p.organization_id = v.organization_id
     and p.is_active = true
     and p.deleted_at is null
    where v.tenant_id = ${scope.tenantId}
      and v.organization_id = ${scope.organizationId}
      and v.is_active = true
      and v.deleted_at is null
    order by v.id asc
  `.execute(db)
  return result.rows
}

async function queryVariantPrices(
  db: PerfSeedDb,
  scope: SeedScope,
  variantIds: readonly string[],
  productIds: readonly string[],
  options: {
    container?: AppContainer
    profileCurrencies?: readonly CurrencySpec[]
  } = {},
): Promise<{
  byVariant: Map<string, Record<string, Money>>
  byProduct: Map<string, Record<string, Money>>
}> {
  const byVariant = new Map<string, Record<string, Money>>()
  const byProduct = new Map<string, Record<string, Money>>()
  const currencyCache = new Map<string, Currency>()
  const uniqueVariants = Array.from(new Set(variantIds))
  const uniqueProducts = Array.from(new Set(productIds))

  const recordPrice = (
    target: Map<string, Record<string, Money>>,
    key: string,
    currencyCode: string,
    money: Money,
  ) => {
    const entry = target.get(key) ?? {}
    if (entry[currencyCode] === undefined) {
      entry[currencyCode] = money
      target.set(key, entry)
    }
  }

  for (let offset = 0; offset < uniqueVariants.length; offset += IN_CLAUSE_CHUNK) {
    const chunk = uniqueVariants.slice(offset, offset + IN_CLAUSE_CHUNK)
    const result = await sql<Record<string, unknown>>`
      select variant_id, product_id, currency_code, unit_price_net, unit_price_gross
      from catalog_product_variant_prices
      where tenant_id = ${scope.tenantId}
        and organization_id = ${scope.organizationId}
        and variant_id in (${sql.join(chunk)})
        and offer_id is null
        and customer_id is null
        and customer_group_id is null
        and channel_id is null
        and user_id is null
        and user_group_id is null
        and min_quantity <= 1
      order by
        case when kind = 'regular' then 0 else 1 end asc,
        case when starts_at is null and ends_at is null then 0 else 1 end asc,
        id asc
    `.execute(db)
    for (const row of result.rows) {
      const currencyCode = asNonEmptyString(row.currency_code)?.toUpperCase()
      if (!currencyCode) continue
      const currency = await resolveCatalogPriceCurrency({
        code: currencyCode,
        scope,
        container: options.container,
        profileCurrencies: options.profileCurrencies,
        cache: currencyCache,
      })
      if (!currency) continue
      const price =
        parseCatalogPriceMoney(row.unit_price_net, currency) ??
        parseCatalogPriceMoney(row.unit_price_gross, currency)
      if (!price) continue
      const variantId = asNonEmptyString(row.variant_id)?.toLowerCase()
      if (variantId) recordPrice(byVariant, variantId, currency.code, price)
    }
  }

  for (let offset = 0; offset < uniqueProducts.length; offset += IN_CLAUSE_CHUNK) {
    const chunk = uniqueProducts.slice(offset, offset + IN_CLAUSE_CHUNK)
    const result = await sql<Record<string, unknown>>`
      select product_id, currency_code, unit_price_net, unit_price_gross
      from catalog_product_variant_prices
      where tenant_id = ${scope.tenantId}
        and organization_id = ${scope.organizationId}
        and variant_id is null
        and product_id in (${sql.join(chunk)})
        and offer_id is null
        and customer_id is null
        and customer_group_id is null
        and channel_id is null
        and user_id is null
        and user_group_id is null
        and min_quantity <= 1
      order by
        case when kind = 'regular' then 0 else 1 end asc,
        case when starts_at is null and ends_at is null then 0 else 1 end asc,
        id asc
    `.execute(db)
    for (const row of result.rows) {
      const currencyCode = asNonEmptyString(row.currency_code)?.toUpperCase()
      if (!currencyCode) continue
      const currency = await resolveCatalogPriceCurrency({
        code: currencyCode,
        scope,
        container: options.container,
        profileCurrencies: options.profileCurrencies,
        cache: currencyCache,
      })
      if (!currency) continue
      const price =
        parseCatalogPriceMoney(row.unit_price_net, currency) ??
        parseCatalogPriceMoney(row.unit_price_gross, currency)
      if (!price) continue
      const productId = asNonEmptyString(row.product_id)?.toLowerCase()
      if (productId) recordPrice(byProduct, productId, currency.code, price)
    }
  }

  return { byVariant, byProduct }
}

export async function loadSalesLinkedPools(input: {
  db: PerfSeedDb
  scope: SeedScope
  customersCatalog: string | null
  catalogCatalog: string | null
  encryptionService: TenantDataEncryptionService | null
  em?: EntityManager
  container?: AppContainer
  profileCurrencies?: readonly CurrencySpec[]
}): Promise<SalesLinkedPools> {
  let customerCandidateIds: string[] | null = null
  let customerCatalogPath: string | undefined
  if (input.customersCatalog) {
    try {
      const loaded = await loadUpstreamCatalog(input.customersCatalog, {
        schema: customersUpstreamSchema,
        expectedScope: input.scope,
      })
      customerCatalogPath = loaded.catalogPath
      customerCandidateIds = extractCustomersCandidateIds(loaded.catalog)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new SalesPerfLinkUsageError(`invalid --customers-catalog: ${detail}`)
    }
  }

  let variantCandidateIds: string[] | null = null
  let productCatalogPath: string | undefined
  if (input.catalogCatalog) {
    try {
      const loaded = await loadUpstreamCatalog(input.catalogCatalog, {
        schema: catalogUpstreamSchema,
        expectedSuite: 'catalog',
        expectedScope: input.scope,
      })
      productCatalogPath = loaded.catalogPath
      variantCandidateIds = extractCatalogVariantCandidateIds(loaded.catalog)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new SalesPerfLinkUsageError(`invalid --catalog-catalog: ${detail}`)
    }
  }

  const rawCustomerEntities = await queryScopedCustomerEntities(input.db, input.scope, customerCandidateIds)
  if (rawCustomerEntities.length === 0) {
    const sourceHint = customerCatalogPath ? ` matching ${customerCatalogPath}` : ''
    throw new SalesPerfLinkUsageError(
      `--link-existing requires at least one active customer in customer_entities${sourceHint} for tenant ${input.scope.tenantId} / org ${input.scope.organizationId}. Seed customers first or omit --link-existing.`,
    )
  }

  const customerIds = rawCustomerEntities.map((row) => String(row.id).toLowerCase())
  const [rawPeople, rawCompanies, rawAddresses] = await Promise.all([
    queryByEntityIds(
      input.db,
      'customer_people',
      ['id', 'entity_id', 'first_name', 'last_name'],
      input.scope,
      customerIds,
      'id asc',
    ),
    queryByEntityIds(
      input.db,
      'customer_companies',
      ['id', 'entity_id', 'legal_name', 'brand_name'],
      input.scope,
      customerIds,
      'id asc',
    ),
    queryByEntityIds(
      input.db,
      'customer_addresses',
      [
        'id',
        'entity_id',
        'name',
        'recipient_name',
        'company_name',
        'purpose',
        'address_line1',
        'address_line2',
        'city',
        'region',
        'postal_code',
        'country',
        'latitude',
        'longitude',
        'is_primary',
      ],
      input.scope,
      customerIds,
      'is_primary desc, id asc',
    ),
  ])

  const [customerEntities, peopleRows, companyRows, addressRows] = await Promise.all([
    decryptRowsIfEnabled({
      entityId: resolveCustomerEntityId('customer_entity'),
      rows: rawCustomerEntities,
      scope: input.scope,
      encryptionService: input.encryptionService,
      em: input.em,
    }),
    decryptRowsIfEnabled({
      entityId: resolveCustomerEntityId('customer_person_profile'),
      rows: rawPeople,
      scope: input.scope,
      encryptionService: input.encryptionService,
      em: input.em,
    }),
    decryptRowsIfEnabled({
      entityId: resolveCustomerEntityId('customer_company_profile'),
      rows: rawCompanies,
      scope: input.scope,
      encryptionService: input.encryptionService,
      em: input.em,
    }),
    decryptRowsIfEnabled({
      entityId: resolveCustomerEntityId('customer_address'),
      rows: rawAddresses,
      scope: input.scope,
      encryptionService: input.encryptionService,
      em: input.em,
    }),
  ])

  const peopleByEntity = new Map<string, Record<string, unknown>>()
  for (const row of peopleRows) {
    const entityId = asNonEmptyString(row.entity_id)?.toLowerCase()
    if (entityId && !peopleByEntity.has(entityId)) peopleByEntity.set(entityId, row)
  }
  const companiesByEntity = new Map<string, Record<string, unknown>>()
  for (const row of companyRows) {
    const entityId = asNonEmptyString(row.entity_id)?.toLowerCase()
    if (entityId && !companiesByEntity.has(entityId)) companiesByEntity.set(entityId, row)
  }
  const addressesByEntity = new Map<string, Array<Record<string, unknown>>>()
  for (const row of addressRows) {
    const entityId = asNonEmptyString(row.entity_id)?.toLowerCase()
    if (!entityId) continue
    const list = addressesByEntity.get(entityId) ?? []
    list.push(row)
    addressesByEntity.set(entityId, list)
  }

  const linkedCustomers: LinkedCustomerRef[] = customerEntities.map((entity) => {
    const id = String(entity.id).toLowerCase()
    const kind: 'company' | 'person' = entity.kind === 'company' ? 'company' : 'person'
    const person = peopleByEntity.get(id)
    const company = companiesByEntity.get(id)
    const firstName = asNonEmptyString(person?.first_name) ?? ''
    const lastName = asNonEmptyString(person?.last_name) ?? ''
    const companyName = kind === 'company'
      ? asNonEmptyString(company?.legal_name) ?? asNonEmptyString(company?.brand_name) ?? asNonEmptyString(entity.display_name)
      : null
    const displayName =
      asNonEmptyString(entity.display_name)
      ?? companyName
      ?? ([firstName, lastName].filter(Boolean).join(' ') || `Customer ${id.slice(0, 8)}`)
    const addresses = addressesByEntity.get(id) ?? []
    const billingRow = addresses.find((entry) => entry.purpose === 'billing') ?? addresses[0]
    const shippingRow = addresses.find((entry) => entry.purpose === 'shipping') ?? billingRow
    const contactId = asNonEmptyString(person?.id)?.toLowerCase() ?? null

    return {
      id,
      contactId,
      kind,
      displayName,
      companyName,
      firstName,
      lastName,
      primaryEmail: asNonEmptyString(entity.primary_email) ?? '',
      primaryPhone: asNonEmptyString(entity.primary_phone) ?? '',
      billingAddress: mapAddressRow(billingRow, displayName, companyName),
      shippingAddress: mapAddressRow(shippingRow, displayName, companyName),
    }
  })

  const rawVariants = await queryScopedVariants(input.db, input.scope, variantCandidateIds)
  if (rawVariants.length === 0) {
    const sourceHint = productCatalogPath ? ` matching ${productCatalogPath}` : ''
    throw new SalesPerfLinkUsageError(
      `--link-existing requires at least one active catalog product variant in catalog_product_variants${sourceHint} for tenant ${input.scope.tenantId} / org ${input.scope.organizationId}. Seed catalog first or omit --link-existing.`,
    )
  }

  const variantIds = rawVariants.map((row) => String(row.variant_id).toLowerCase())
  const productIds = rawVariants.map((row) => String(row.product_id).toLowerCase())
  const { byVariant, byProduct } = await queryVariantPrices(input.db, input.scope, variantIds, productIds, {
    container: input.container,
    profileCurrencies: input.profileCurrencies,
  })

  const linkedProducts: LinkedProductRef[] = rawVariants.map((row) => {
    const variantId = String(row.variant_id).toLowerCase()
    const productId = String(row.product_id).toLowerCase()
    const sku = fallbackSkuForVariant(variantId, asNonEmptyString(row.variant_sku) ?? asNonEmptyString(row.product_sku))
    const productTitle = asNonEmptyString(row.product_title) ?? sku
    const variantName = asNonEmptyString(row.variant_name)
    const name = variantName && variantName !== productTitle ? `${productTitle} - ${variantName}` : productTitle
    const description = asNonEmptyString(row.product_description) ?? name
    const quantityUnit = asNonEmptyString(row.default_sales_unit) ?? asNonEmptyString(row.default_unit) ?? 'pcs'

    const mergedPrices: Record<string, Money> = {
      ...(byProduct.get(productId) ?? {}),
      ...(byVariant.get(variantId) ?? {}),
    }
    const priceValues = Object.values(mergedPrices)
    const primaryPrice = mergedPrices.USD ?? mergedPrices.EUR ?? priceValues[0]
    const unitPriceMinor = primaryPrice ? moneyToLegacyMinorUnits(primaryPrice) : fallbackPriceMinor(variantId)

    return {
      productId,
      variantId,
      sku,
      name,
      description,
      unitPriceMinor,
      pricesByCurrency: Object.keys(mergedPrices).length > 0 ? mergedPrices : undefined,
      quantityUnit,
    }
  })

  const customersPool: LinkedReferencePool<LinkedCustomerRef> = {
    key: 'customers',
    source: customerCatalogPath ? 'catalog' : 'database',
    table: 'customer_entities',
    ...(customerCatalogPath ? { catalogPath: customerCatalogPath } : {}),
    ids: customerIds,
    rows: linkedCustomers,
    count: linkedCustomers.length,
    fingerprint: computeReferenceFingerprint(customerIds, {
      customers: linkedCustomers,
    }),
  }

  const fingerprintProducts = linkedProducts.map((product) => ({
    ...product,
    pricesByCurrency: product.pricesByCurrency
      ? Object.fromEntries(
          Object.entries(product.pricesByCurrency).map(([code, money]) => [code, snapshotMoney(money)]),
        )
      : undefined,
  }))

  const productsPool: LinkedReferencePool<LinkedProductRef> = {
    key: 'catalogProducts',
    source: productCatalogPath ? 'catalog' : 'database',
    table: 'catalog_product_variants',
    ...(productCatalogPath ? { catalogPath: productCatalogPath } : {}),
    ids: variantIds,
    rows: linkedProducts,
    count: linkedProducts.length,
    fingerprint: computeReferenceFingerprint(variantIds, {
      products: fingerprintProducts,
    }),
  }

  return {
    customers: customersPool,
    products: productsPool,
  }
}

export function sanitizeLinkedReferences(
  pools: readonly LinkedReferencePool<unknown>[],
): Record<string, LinkedReferenceSummary> {
  const summaries = summarizeLinkedPools(pools)
  const sanitized: Record<string, LinkedReferenceSummary> = {}
  for (const [key, summary] of Object.entries(summaries)) {
    sanitized[key] = {
      source: summary.source,
      ...(summary.table !== undefined ? { table: summary.table } : {}),
      count: summary.count,
      fingerprint: summary.fingerprint,
    }
  }
  return sanitized
}
