import type { EntityManager } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import { z } from 'zod'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import {
  computeReferenceFingerprint,
  extractCatalogReferencePool,
  linkedPoolsFingerprint,
  loadScopedReferenceRows,
  loadUpstreamCatalog,
  summarizeLinkedPools,
  type LinkedReferencePool,
  type PerfSeedDb,
  type SeedScope,
} from '@open-mercato/shared/lib/perfSeed'
import type {
  LinkedCustomerRecord,
  LinkedOrderLineRecord,
  LinkedOrderRecord,
  LinkedUpstreamData,
} from './types'

const CUSTOMER_ENTITY_ID = 'customers:customer_entity'
const MAX_LINKED_ORDERS = 2_500
const MAX_LINKED_CUSTOMERS = 2_500
const MAX_LINKED_ORDER_LINES = 10_000

const upstreamCatalogBaseSchema = z
  .object({
    tenantId: z.string().min(1).optional(),
    organizationId: z.string().min(1).optional(),
    suite: z.string().min(1).optional(),
  })
  .passthrough()

type RawCustomerRow = {
  id: string
  display_name: unknown
  primary_email: unknown
}

type RawOrderRow = {
  id: string
  order_number: unknown
  customer_entity_id: unknown
  currency_code: unknown
  placed_at: unknown
  created_at: unknown
}

type RawOrderLineRow = {
  id: string
  order_id: unknown
  product_id: unknown
  product_variant_id: unknown
  name: unknown
  catalog_snapshot: unknown
  unit_price_gross: unknown
  quantity: unknown
}

export function createSyntheticUpstreamData(): LinkedUpstreamData {
  return {
    mode: 'synthetic',
    orders: [],
    customers: [],
    customersById: new Map(),
    pools: [],
    fingerprint: 'synthetic',
    summaries: {},
  }
}

function readString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function readDateIso(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (typeof value === 'string') {
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
  }
  return null
}

function extractSkuFromCatalogSnapshot(snapshot: unknown): string | null {
  if (!snapshot) return null
  let parsed: unknown = snapshot
  if (typeof snapshot === 'string') {
    try {
      parsed = JSON.parse(snapshot)
    } catch {
      return null
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  const direct = readString(record.sku) ?? readString(record.variantSku) ?? readString(record.variant_sku)
  if (direct) return direct
  const variant = record.variant
  if (variant && typeof variant === 'object' && !Array.isArray(variant)) {
    const variantSku = readString((variant as Record<string, unknown>).sku)
    if (variantSku) return variantSku
  }
  const product = record.product
  if (product && typeof product === 'object' && !Array.isArray(product)) {
    return readString((product as Record<string, unknown>).sku)
  }
  return null
}

function collectUuidStrings(value: unknown, output: Set<string>): void {
  if (typeof value === 'string') {
    if (value.trim().length > 0) output.add(value.trim())
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectUuidStrings(item, output)
    return
  }
  if (value && typeof value === 'object') {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      collectUuidStrings(entry, output)
    }
  }
}

export function extractSalesOrderIdsFromCatalog(catalog: Record<string, unknown>): string[] {
  const ids = new Set<string>()
  const orders = catalog.orders
  if (orders && typeof orders === 'object' && !Array.isArray(orders)) {
    const record = orders as Record<string, unknown>
    for (const key of ['light', 'medium', 'heavy', 'extreme', 'hot', 'recent'] as const) {
      collectUuidStrings(record[key], ids)
    }
    if (record.byStatus) collectUuidStrings(record.byStatus, ids)
  }
  return Array.from(ids).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

export function extractCustomerIdsFromCatalog(catalog: Record<string, unknown>): string[] {
  const ids = new Set<string>()
  if (catalog.people) collectUuidStrings(catalog.people, ids)
  if (catalog.companies) collectUuidStrings(catalog.companies, ids)
  if (catalog.hotSet) collectUuidStrings(catalog.hotSet, ids)
  if (catalog.customers) collectUuidStrings(catalog.customers, ids)
  return Array.from(ids).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

/**
 * Decrypts upstream `customer_entities` PII via `TenantDataEncryptionService` BEFORE snapshotting
 * into `warranty_claims.customer_name` / `warranty_claims.contact_email` so `createRowEncryptor`
 * seals clean plaintext rather than double-encrypting ciphertext. Fails closed if decryption fails
 * or leaves ciphertext payloads unopened.
 */
export async function decryptUpstreamCustomerRows(input: {
  rows: readonly RawCustomerRow[]
  scope: SeedScope
  encryptionService: TenantDataEncryptionService | null
  em?: EntityManager
}): Promise<LinkedCustomerRecord[]> {
  const encryptionEnabled = isTenantDataEncryptionEnabled()
  if (encryptionEnabled && !input.encryptionService) {
    throw new Error(
      '[internal] warranty_claims seed-perf: tenant data encryption is enabled but TenantDataEncryptionService is unavailable for decrypting upstream customer_entities',
    )
  }

  const decryptedRows: LinkedCustomerRecord[] = []
  for (const row of input.rows) {
    let resolved: Record<string, unknown> = { ...row }
    if (encryptionEnabled && input.encryptionService) {
      resolved = await input.encryptionService.decryptEntityPayload(
        CUSTOMER_ENTITY_ID,
        { ...row },
        input.scope.tenantId,
        input.scope.organizationId,
        { em: input.em },
      )
    }

    const displayNameRaw = readString(resolved.display_name ?? resolved.displayName)
    const primaryEmailRaw = readString(resolved.primary_email ?? resolved.primaryEmail)

    if (displayNameRaw && isEncryptedPayloadShape(displayNameRaw)) {
      throw new Error(
        `[internal] warranty_claims seed-perf: failed to decrypt upstream customer_entities.display_name for customer ${row.id}; refusing to snapshot ciphertext`,
      )
    }
    if (primaryEmailRaw && isEncryptedPayloadShape(primaryEmailRaw)) {
      throw new Error(
        `[internal] warranty_claims seed-perf: failed to decrypt upstream customer_entities.primary_email for customer ${row.id}; refusing to snapshot ciphertext`,
      )
    }

    decryptedRows.push({
      id: row.id,
      displayName: displayNameRaw ?? `Customer ${row.id.slice(0, 8)}`,
      primaryEmail: primaryEmailRaw,
    })
  }

  return decryptedRows
}

export class LinkedUpstreamUsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LinkedUpstreamUsageError'
  }
}

export async function loadLinkedUpstreamData(input: {
  db: PerfSeedDb
  em: EntityManager
  scope: SeedScope
  encryptionService: TenantDataEncryptionService | null
  salesCatalogPath?: string | null
  customersCatalogPath?: string | null
  cwd?: string
}): Promise<LinkedUpstreamData> {
  const pools: LinkedReferencePool<unknown>[] = []
  let allowedOrderIds: string[] | null = null
  let allowedCustomerIds: string[] | null = null

  if (input.salesCatalogPath) {
    try {
      const loaded = await loadUpstreamCatalog(input.salesCatalogPath, {
        cwd: input.cwd,
        schema: upstreamCatalogBaseSchema,
        expectedScope: input.scope,
        expectedSuite: 'sales',
      })
      const pool = extractCatalogReferencePool({
        key: 'sales_catalog',
        catalogPath: loaded.catalogPath,
        catalog: loaded.catalog,
        extractIds: (catalog) => extractSalesOrderIdsFromCatalog(catalog as Record<string, unknown>),
        minCount: 1,
      })
      pools.push(pool)
      allowedOrderIds = [...pool.ids]
    } catch (error) {
      throw new LinkedUpstreamUsageError(error instanceof Error ? error.message : String(error))
    }
  }

  if (input.customersCatalogPath) {
    try {
      const loaded = await loadUpstreamCatalog(input.customersCatalogPath, {
        cwd: input.cwd,
        schema: upstreamCatalogBaseSchema,
        expectedScope: input.scope,
      })
      const pool = extractCatalogReferencePool({
        key: 'customers_catalog',
        catalogPath: loaded.catalogPath,
        catalog: loaded.catalog,
        extractIds: (catalog) => extractCustomerIdsFromCatalog(catalog as Record<string, unknown>),
        minCount: 1,
      })
      pools.push(pool)
      allowedCustomerIds = [...pool.ids]
    } catch (error) {
      throw new LinkedUpstreamUsageError(error instanceof Error ? error.message : String(error))
    }
  }

  const orderPool = await loadScopedReferenceRows<RawOrderRow>(input.db, {
    table: 'sales_orders',
    key: 'sales_orders',
    scope: input.scope,
    columns: ['id', 'order_number', 'customer_entity_id', 'currency_code', 'placed_at', 'created_at'],
    where: allowedOrderIds ? sql`id in (${sql.join(allowedOrderIds)})` : undefined,
    limit: MAX_LINKED_ORDERS,
    minCount: 0,
  })
  if (orderPool.rows.length < 1) {
    throw new LinkedUpstreamUsageError(
      `--link-existing expected at least 1 existing rows in sales_orders for tenant=${input.scope.tenantId} org=${input.scope.organizationId}; seed sales first or omit --link-existing.`,
    )
  }
  const orderCustomerIds = Array.from(
    new Set(
      orderPool.rows
        .map((row) => readString(row.customer_entity_id))
        .filter((id): id is string => Boolean(id)),
    ),
  ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

  const customerRowById = new Map<string, RawCustomerRow>()
  if (orderCustomerIds.length > 0) {
    const orderCustomerPool = await loadScopedReferenceRows<RawCustomerRow>(input.db, {
      table: 'customer_entities',
      key: 'customer_entities',
      scope: input.scope,
      columns: ['id', 'display_name', 'primary_email'],
      where: sql`id in (${sql.join(orderCustomerIds)})`,
      limit: Math.max(MAX_LINKED_CUSTOMERS, orderCustomerIds.length),
      minCount: 0,
    })
    for (const row of orderCustomerPool.rows) {
      customerRowById.set(row.id, row)
    }
  }

  const remainingCustomerSlots = Math.max(0, MAX_LINKED_CUSTOMERS - customerRowById.size)
  const hasOrderWithoutCustomer = orderPool.rows.some((row) => !readString(row.customer_entity_id))
  if (remainingCustomerSlots > 0) {
    if (allowedCustomerIds) {
      const extraAllowedCustomerIds = allowedCustomerIds.filter((id) => !customerRowById.has(id))
      if (extraAllowedCustomerIds.length > 0) {
        const extraPool = await loadScopedReferenceRows<RawCustomerRow>(input.db, {
          table: 'customer_entities',
          key: 'customer_entities',
          scope: input.scope,
          columns: ['id', 'display_name', 'primary_email'],
          where: sql`id in (${sql.join(extraAllowedCustomerIds)})`,
          limit: remainingCustomerSlots,
          minCount: 0,
        })
        for (const row of extraPool.rows) {
          customerRowById.set(row.id, row)
        }
      }
    } else if (hasOrderWithoutCustomer || customerRowById.size === 0) {
      const extraPool = await loadScopedReferenceRows<RawCustomerRow>(input.db, {
        table: 'customer_entities',
        key: 'customer_entities',
        scope: input.scope,
        columns: ['id', 'display_name', 'primary_email'],
        limit: remainingCustomerSlots,
        minCount: 0,
      })
      for (const row of extraPool.rows) {
        customerRowById.set(row.id, row)
      }
    }
  }

  const customerRows = Array.from(customerRowById.values()).sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  if (customerRows.length < 1) {
    throw new LinkedUpstreamUsageError(
      `--link-existing expected at least 1 existing rows in customer_entities for tenant=${input.scope.tenantId} org=${input.scope.organizationId}; seed customers first or omit --link-existing.`,
    )
  }
  const customerIds = customerRows.map((row) => row.id)
  const customerPool: LinkedReferencePool<RawCustomerRow> = {
    key: 'customer_entities',
    source: 'database',
    table: 'customer_entities',
    ids: customerIds,
    rows: customerRows,
    count: customerRows.length,
    fingerprint: computeReferenceFingerprint(customerIds),
  }

  const customers = await decryptUpstreamCustomerRows({
    rows: customerPool.rows,
    scope: input.scope,
    encryptionService: input.encryptionService,
    em: input.em,
  })
  const customersById = new Map<string, LinkedCustomerRecord>(customers.map((customer) => [customer.id, customer]))

  const eligibleOrderRows = orderPool.rows.filter((row) => {
    const orderCustomerId = readString(row.customer_entity_id)
    return !orderCustomerId || customersById.has(orderCustomerId)
  })
  if (eligibleOrderRows.length < 1) {
    throw new LinkedUpstreamUsageError(
      `--link-existing found ${orderPool.rows.length} sales_orders for tenant=${input.scope.tenantId} org=${input.scope.organizationId}, but none reference an active scoped row in customer_entities.`,
    )
  }
  const eligibleOrderIds = eligibleOrderRows.map((row) => row.id)
  const filteredOrderPool: LinkedReferencePool<RawOrderRow> = {
    key: 'sales_orders',
    source: 'database',
    table: 'sales_orders',
    ids: eligibleOrderIds,
    rows: eligibleOrderRows,
    count: eligibleOrderRows.length,
    fingerprint: computeReferenceFingerprint(eligibleOrderIds),
  }
  pools.push(filteredOrderPool)
  pools.push(customerPool)

  const orderIds = [...filteredOrderPool.ids]
  let orderLinesByOrderId = new Map<string, LinkedOrderLineRecord[]>()
  if (orderIds.length > 0) {
    const orderLinesPool = await loadScopedReferenceRows<RawOrderLineRow>(input.db, {
      table: 'sales_order_lines',
      key: 'sales_order_lines',
      scope: input.scope,
      columns: ['id', 'order_id', 'product_id', 'product_variant_id', 'name', 'catalog_snapshot', 'unit_price_gross', 'quantity'],
      where: sql`order_id in (${sql.join(orderIds)})`,
      limit: MAX_LINKED_ORDER_LINES,
      minCount: 0,
    })
    pools.push(orderLinesPool)
    orderLinesByOrderId = new Map()
    for (const row of orderLinesPool.rows) {
      const orderId = readString(row.order_id)
      if (!orderId) continue
      const list = orderLinesByOrderId.get(orderId) ?? []
      list.push({
        id: row.id,
        orderId,
        productId: readString(row.product_id),
        variantId: readString(row.product_variant_id),
        sku: extractSkuFromCatalogSnapshot(row.catalog_snapshot),
        productName: readString(row.name),
        unitPriceGross: row.unit_price_gross != null ? String(row.unit_price_gross) : null,
        quantity: row.quantity != null ? String(row.quantity) : null,
      })
      orderLinesByOrderId.set(orderId, list)
    }
  }

  const orders: LinkedOrderRecord[] = filteredOrderPool.rows.map((row) => {
    const id = row.id
    return {
      id,
      orderNumber: readString(row.order_number) ?? `ORD-${id.slice(0, 8)}`,
      customerId: readString(row.customer_entity_id),
      currencyCode: readString(row.currency_code)?.toUpperCase() ?? null,
      placedAt: readDateIso(row.placed_at) ?? readDateIso(row.created_at),
      lines: orderLinesByOrderId.get(id) ?? [],
    }
  })

  return {
    mode: 'linked',
    orders,
    customers,
    customersById,
    pools,
    fingerprint: linkedPoolsFingerprint(pools),
    summaries: summarizeLinkedPools(pools),
  }
}
