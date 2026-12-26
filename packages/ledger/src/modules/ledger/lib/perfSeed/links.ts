import { sql } from 'kysely'
import { z } from 'zod'
import {
  computeReferenceFingerprint,
  extractCatalogReferencePool,
  inspectTableSchemas,
  loadScopedReferenceRows,
  loadUpstreamCatalog,
  type LinkedReferencePool,
  type PerfSeedDb,
  type SeedScope,
} from '@open-mercato/shared/lib/perfSeed'
import type {
  LedgerLinkedRefs,
  LinkedSalesInvoiceRef,
  LinkedSalesOrderRef,
} from './types'

export class LinkedSalesUsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LinkedSalesUsageError'
  }
}

const IN_CLAUSE_CHUNK_SIZE = 2_000

const salesCatalogSchema = z
  .object({
    suite: z.literal('sales'),
    tenantId: z.string().uuid(),
    organizationId: z.string().uuid(),
    invoices: z
      .object({
        ids: z.array(z.string().uuid()),
      })
      .optional(),
    orders: z
      .object({
        hot: z.array(z.string().uuid()).optional(),
        recent: z.array(z.string().uuid()).optional(),
        light: z.array(z.string().uuid()).optional(),
        medium: z.array(z.string().uuid()).optional(),
        heavy: z.array(z.string().uuid()).optional(),
        extreme: z.array(z.string().uuid()).optional(),
      })
      .optional(),
  })
  .passthrough()

type SalesCatalogPayload = z.infer<typeof salesCatalogSchema>

type RawSalesInvoiceRow = {
  id: string
  invoice_number: string
  order_id: string | null
  currency_code: string
  subtotal_net_amount: string
  tax_total_amount: string
  grand_total_gross_amount: string
  issue_date: Date | string | null
}

type RawSalesInvoiceLineRow = {
  id: string
  invoice_id: string
}

type RawSalesOrderRow = {
  id: string
  order_number: string
  customer_entity_id: string | null
}

function toIsoDateOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  return String(value).slice(0, 10)
}

function collectCatalogOrderIds(catalog: SalesCatalogPayload): string[] {
  const orders = catalog.orders
  if (!orders) return []
  return [
    ...(orders.hot ?? []),
    ...(orders.recent ?? []),
    ...(orders.light ?? []),
    ...(orders.medium ?? []),
    ...(orders.heavy ?? []),
    ...(orders.extreme ?? []),
  ]
}

async function loadScopedRowsWithOptionalIds<TRow extends Record<string, unknown>>(
  db: PerfSeedDb,
  input: {
    table: string
    key: string
    scope: SeedScope
    schema: Awaited<ReturnType<typeof inspectTableSchemas>>
    columns: readonly string[]
    filterColumn?: string
    filterIds?: readonly string[] | null
    minCount?: number
  },
): Promise<LinkedReferencePool<TRow>> {
  const filterIds = input.filterIds
  if (!filterIds || filterIds.length <= IN_CLAUSE_CHUNK_SIZE) {
    const filterColumn = input.filterColumn ?? 'id'
    const pool = await loadScopedReferenceRows<TRow>(db, {
      table: input.table,
      key: input.key,
      scope: input.scope,
      schema: input.schema,
      columns: input.columns,
      where: filterIds ? sql`${sql.ref(filterColumn)} in (${sql.join([...filterIds])})` : undefined,
    })
    if (input.minCount !== undefined && pool.count < input.minCount) {
      throw new LinkedSalesUsageError(
        `--link-existing expected at least ${input.minCount} existing rows in ${input.table} for linking, found ${pool.count}. Seed sales first or omit --link-existing.`,
      )
    }
    return pool
  }

  const filterColumn = input.filterColumn ?? 'id'
  const mergedRows: TRow[] = []
  for (let offset = 0; offset < filterIds.length; offset += IN_CLAUSE_CHUNK_SIZE) {
    const chunk = filterIds.slice(offset, offset + IN_CLAUSE_CHUNK_SIZE)
    const part = await loadScopedReferenceRows<TRow>(db, {
      table: input.table,
      key: input.key,
      scope: input.scope,
      schema: input.schema,
      columns: input.columns,
      where: sql`${sql.ref(filterColumn)} in (${sql.join([...chunk])})`,
    })
    mergedRows.push(...part.rows)
  }

  mergedRows.sort((left, right) => {
    const leftId = String(left.id ?? '')
    const rightId = String(right.id ?? '')
    return leftId < rightId ? -1 : leftId > rightId ? 1 : 0
  })

  if (input.minCount !== undefined && mergedRows.length < input.minCount) {
    throw new LinkedSalesUsageError(
      `--link-existing expected at least ${input.minCount} existing rows in ${input.table} for linking, found ${mergedRows.length}. Seed sales first or omit --link-existing.`,
    )
  }

  const ids = mergedRows
    .map((row) => row.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)

  return {
    key: input.key,
    source: 'database',
    table: input.table,
    ids,
    rows: mergedRows,
    count: mergedRows.length,
    fingerprint: computeReferenceFingerprint(ids),
  }
}

export type LoadLedgerLinkedRefsOptions = {
  linkExisting: boolean
  salesCatalog: string | null
  cwd?: string
}

export async function loadLedgerLinkedRefs(
  db: PerfSeedDb,
  scope: SeedScope,
  options: LoadLedgerLinkedRefsOptions,
): Promise<LedgerLinkedRefs> {
  if (!options.linkExisting) {
    return {
      mode: 'synthetic',
      invoices: [],
      orders: [],
      pools: [],
    }
  }

  const upstreamSchema = await inspectTableSchemas(db, [
    'sales_invoices',
    'sales_invoice_lines',
    'sales_orders',
  ])
  if (!upstreamSchema.columns.has('sales_invoices')) {
    throw new LinkedSalesUsageError(
      '--link-existing requires the sales_invoices table in the database, but it was not found. Seed sales first or omit --link-existing.',
    )
  }
  if (!upstreamSchema.columns.has('sales_orders')) {
    throw new LinkedSalesUsageError(
      '--link-existing requires the sales_orders table in the database, but it was not found. Seed sales first or omit --link-existing.',
    )
  }

  const pools: LinkedReferencePool<unknown>[] = []
  let catalogInvoiceIds: readonly string[] | null = null
  let catalogOrderIds: readonly string[] | null = null

  if (options.salesCatalog) {
    try {
      const loadedCatalog = await loadUpstreamCatalog(options.salesCatalog, {
        cwd: options.cwd,
        schema: salesCatalogSchema,
        expectedSuite: 'sales',
        expectedScope: scope,
      })

      const catalogInvoicePool = extractCatalogReferencePool({
        key: 'sales_catalog_invoices',
        catalogPath: loadedCatalog.catalogPath,
        catalog: loadedCatalog.catalog,
        extractIds: (catalog) => catalog.invoices?.ids ?? [],
        minCount: 1,
      })
      const catalogOrderPool = extractCatalogReferencePool({
        key: 'sales_catalog_orders',
        catalogPath: loadedCatalog.catalogPath,
        catalog: loadedCatalog.catalog,
        extractIds: collectCatalogOrderIds,
        minCount: 1,
      })
      pools.push(catalogInvoicePool, catalogOrderPool)
      catalogInvoiceIds = catalogInvoicePool.ids
      catalogOrderIds = catalogOrderPool.ids
    } catch (error) {
      throw new LinkedSalesUsageError(error instanceof Error ? error.message : String(error))
    }
  }

  const invoicePool = await loadScopedRowsWithOptionalIds<RawSalesInvoiceRow>(db, {
    table: 'sales_invoices',
    key: 'sales_invoices',
    scope,
    schema: upstreamSchema,
    columns: [
      'id',
      'invoice_number',
      'order_id',
      'currency_code',
      'subtotal_net_amount',
      'tax_total_amount',
      'grand_total_gross_amount',
      'issue_date',
    ],
    filterIds: catalogInvoiceIds,
    minCount: 1,
  })
  pools.push(invoicePool)

  const orderPool = await loadScopedRowsWithOptionalIds<RawSalesOrderRow>(db, {
    table: 'sales_orders',
    key: 'sales_orders',
    scope,
    schema: upstreamSchema,
    columns: ['id', 'order_number', 'customer_entity_id'],
    filterIds: catalogOrderIds,
    minCount: 1,
  })
  pools.push(orderPool)

  const orderCustomerById = new Map<string, string | null>()
  const orders: LinkedSalesOrderRef[] = orderPool.rows.map((row) => {
    const customerId = typeof row.customer_entity_id === 'string' ? row.customer_entity_id : null
    orderCustomerById.set(row.id, customerId)
    return {
      id: row.id,
      orderNumber: String(row.order_number),
      customerEntityId: customerId,
    }
  })

  const invoiceIdSet = new Set(invoicePool.ids)
  const linesByInvoiceId = new Map<string, string[]>()
  if (upstreamSchema.columns.has('sales_invoice_lines') && invoicePool.ids.length > 0) {
    const linePool = await loadScopedRowsWithOptionalIds<RawSalesInvoiceLineRow>(db, {
      table: 'sales_invoice_lines',
      key: 'sales_invoice_lines',
      scope,
      schema: upstreamSchema,
      columns: ['id', 'invoice_id'],
      filterColumn: 'invoice_id',
      filterIds: catalogInvoiceIds ? invoicePool.ids : null,
    })
    const liveLineRows = linePool.rows.filter((row) => invoiceIdSet.has(row.invoice_id))
    if (liveLineRows.length > 0) {
      const liveLineIds = liveLineRows.map((row) => row.id)
      pools.push({
        key: 'sales_invoice_lines',
        source: 'database',
        table: 'sales_invoice_lines',
        ids: liveLineIds,
        rows: liveLineRows,
        count: liveLineRows.length,
        fingerprint: computeReferenceFingerprint(liveLineIds),
      })
      for (const row of liveLineRows) {
        const list = linesByInvoiceId.get(row.invoice_id) ?? []
        list.push(row.id)
        linesByInvoiceId.set(row.invoice_id, list)
      }
    }
  }

  const invoices: LinkedSalesInvoiceRef[] = invoicePool.rows.map((row) => {
    const orderId = typeof row.order_id === 'string' ? row.order_id : null
    return {
      id: row.id,
      invoiceNumber: String(row.invoice_number),
      orderId,
      currencyCode: String(row.currency_code || 'PLN').toUpperCase(),
      subtotalNetAmount: String(row.subtotal_net_amount ?? '0'),
      taxTotalAmount: String(row.tax_total_amount ?? '0'),
      grandTotalGrossAmount: String(row.grand_total_gross_amount ?? '0'),
      issueDate: toIsoDateOrNull(row.issue_date),
      contractorId: orderId ? (orderCustomerById.get(orderId) ?? null) : null,
      lineIds: linesByInvoiceId.get(row.id) ?? [],
    }
  })

  return {
    mode: 'linked',
    invoices,
    orders,
    pools,
  }
}
