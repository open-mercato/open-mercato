import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { parseDecryptedFieldValue, type TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { canonicalJson } from '@open-mercato/shared/lib/perfSeed'
import {
  SalesChannel,
  SalesCreditMemo,
  SalesDocumentAddress,
  SalesInvoice,
  SalesNote,
  SalesOrder,
  SalesOrderLine,
  SalesPayment,
  SalesQuote,
  SalesQuoteLine,
  SalesReturn,
  SalesShipment,
} from '@open-mercato/core/modules/sales/data/entities'
import {
  buildOrderBatch,
  buildQuoteBatch,
  ENCRYPTION_ENTITY_BY_TABLE,
} from './generator'
import {
  countByColumnValues,
  countScopedRows,
  selectRowsByIds,
  type PerfSeedDb,
} from './insert'
import {
  perfChannelCodes,
  perfDeliveryWindowCodes,
  perfPaymentMethodCodes,
  perfShippingMethodCodes,
  perfTagSlugs,
  perfTaxRateCodes,
} from './setup'
import {
  MANIFEST_COUNT_KEYS,
  TABLE_BY_MANIFEST_KEY,
  type GeneratorContext,
  type ManifestCountKey,
  type ManifestCounts,
  type SalesSeedTable,
  type SqlRow,
} from './types'

export type VerifyResult = {
  ok: boolean
  failures: string[]
  checked: { counts: number; rows: number }
}

export const VERIFY_SAMPLE_SIZE = 50

export function sampleIndices(totalCount: number, size: number = VERIFY_SAMPLE_SIZE): number[] {
  const indices = new Set<number>()
  const total = Math.min(size, totalCount)
  for (let position = 0; position < total; position += 1) {
    indices.add(Math.floor((position * totalCount) / total))
  }
  return Array.from(indices)
}

export type CountComparison = { key: ManifestCountKey; expected: number; actual: number }

export type SetupCounts = {
  channels: number
  shippingMethods: number
  deliveryWindows: number
  paymentMethods: number
  taxRates: number
  tags: number
}

const SETUP_KEYS = new Set<ManifestCountKey>([
  'channels',
  'shippingMethods',
  'deliveryWindows',
  'paymentMethods',
  'taxRates',
  'tags',
])

export function compareCounts(
  expected: ManifestCounts,
  baseline: ManifestCounts,
  current: ManifestCounts,
  setupCounts: SetupCounts,
): CountComparison[] {
  return MANIFEST_COUNT_KEYS.map((key) => ({
    key,
    expected: expected[key],
    actual: SETUP_KEYS.has(key) ? setupCounts[key as keyof SetupCounts] : current[key] - baseline[key],
  }))
}

export async function captureTableCounts(db: PerfSeedDb, ctx: Pick<GeneratorContext, 'scope'>): Promise<ManifestCounts> {
  const counts = {} as ManifestCounts
  for (const key of MANIFEST_COUNT_KEYS) {
    counts[key] = await countScopedRows(db, TABLE_BY_MANIFEST_KEY[key], ctx.scope)
  }
  return counts
}

function normalizeComparable(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        return canonicalJson(JSON.parse(trimmed))
      } catch {
        return value
      }
    }
    return value
  }
  if (typeof value === 'object') return canonicalJson(value)
  return String(value)
}

function sameValue(expected: unknown, actual: unknown): boolean {
  if (expected === null || expected === undefined) return actual === null || actual === undefined
  if (expected instanceof Date) return actual instanceof Date && actual.getTime() === expected.getTime()
  const normalizedExpected = normalizeComparable(expected)
  const normalizedActual = normalizeComparable(
    typeof actual === 'string' && normalizedExpected.startsWith('{') ? parseDecryptedFieldValue(actual) : actual,
  )
  return normalizedExpected === normalizedActual
}

function sameNumeric(expected: unknown, actual: unknown): boolean {
  if (expected === null || expected === undefined) return actual === null || actual === undefined
  return Number(expected).toFixed(2) === Number(actual).toFixed(2)
}

function compareFields(
  label: string,
  expectedRow: SqlRow,
  actual: Record<string, unknown> | undefined,
  mapping: Record<string, string>,
  numericColumns: ReadonlySet<string>,
  failures: string[],
): void {
  if (!actual) {
    failures.push(`${label}: row missing`)
    return
  }
  for (const [column, property] of Object.entries(mapping)) {
    const matches = numericColumns.has(column)
      ? sameNumeric(expectedRow[column], actual[property])
      : sameValue(expectedRow[column], actual[property])
    if (!matches) {
      failures.push(`${label}: ${column} decrypted value does not match generated plaintext`)
    }
  }
}

async function assertCiphertextAtRest(
  db: PerfSeedDb,
  em: EntityManager,
  service: TenantDataEncryptionService | null,
  ctx: GeneratorContext,
  table: Extract<SalesSeedTable, 'sales_orders' | 'sales_quotes' | 'sales_document_addresses' | 'sales_notes' | 'sales_channels'>,
  expectedRows: SqlRow[],
  failures: string[],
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
  )
  const rawById = new Map(rawRows.map((row) => [String(row.id), row]))
  for (const expected of expectedRows) {
    const raw = rawById.get(String(expected.id))
    if (!raw) continue
    for (const field of fields) {
      const column = field.replace(/([A-Z])/g, '_$1').toLowerCase()
      const plaintext = expected[column]
      if (plaintext === null || plaintext === undefined || plaintext === '') continue
      const stored = raw[column]
      if (stored === null || stored === undefined) {
        failures.push(`${table}.${column}: missing stored value for ${String(expected.id)} while encryption is enabled`)
        continue
      }
      if (typeof stored !== 'string') {
        failures.push(`${table}.${column}: stored as unencrypted JSON for ${String(expected.id)} while encryption is enabled`)
        continue
      }
      if (stored === String(plaintext)) {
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
}): Promise<VerifyResult> {
  const { ctx, db, em, service } = input
  const failures: string[] = []
  const current = await captureTableCounts(db, ctx)
  const setupCounts: SetupCounts = {
    channels: await countByColumnValues(db, 'sales_channels', 'code', ctx.scope, perfChannelCodes(ctx.profile)),
    shippingMethods: await countByColumnValues(db, 'sales_shipping_methods', 'code', ctx.scope, perfShippingMethodCodes(ctx.profile)),
    deliveryWindows: await countByColumnValues(db, 'sales_delivery_windows', 'code', ctx.scope, perfDeliveryWindowCodes(ctx.profile)),
    paymentMethods: await countByColumnValues(db, 'sales_payment_methods', 'code', ctx.scope, perfPaymentMethodCodes(ctx.profile)),
    taxRates: await countByColumnValues(db, 'sales_tax_rates', 'code', ctx.scope, perfTaxRateCodes(ctx.profile)),
    tags: await countByColumnValues(db, 'sales_document_tags', 'slug', ctx.scope, perfTagSlugs(ctx.profile)),
  }
  const comparisons = compareCounts(input.expected, input.baseline, current, setupCounts)
  for (const comparison of comparisons) {
    if (comparison.actual !== comparison.expected) {
      failures.push(`count ${comparison.key}: expected ${comparison.expected}, found ${comparison.actual}`)
    }
  }

  const orderIndices = sampleIndices(ctx.orderCount)
  const orderBatches = orderIndices.map((index) => buildOrderBatch(ctx, index, index + 1))
  const quoteIndices = sampleIndices(ctx.quoteCount, Math.min(VERIFY_SAMPLE_SIZE, ctx.quoteCount))
  const quoteBatches = quoteIndices.map((index) => buildQuoteBatch(ctx, index, index + 1))

  const orderRows = orderBatches.flatMap((batch) => batch.rows.sales_orders)
  const orderLineRows = orderBatches.flatMap((batch) => batch.rows.sales_order_lines.slice(0, 1))
  const shipmentRows = orderBatches.flatMap((batch) => batch.rows.sales_shipments.slice(0, 1))
  const invoiceRows = orderBatches.flatMap((batch) => batch.rows.sales_invoices.slice(0, 1))
  const paymentRows = orderBatches.flatMap((batch) => batch.rows.sales_payments.slice(0, 1))
  const returnRows = orderBatches.flatMap((batch) => batch.rows.sales_returns.slice(0, 1))
  const creditMemoRows = orderBatches.flatMap((batch) => batch.rows.sales_credit_memos.slice(0, 1))
  const addressRows = orderBatches.flatMap((batch) => batch.rows.sales_document_addresses.slice(0, 1))
  const noteRows = orderBatches.flatMap((batch) => batch.rows.sales_notes.slice(0, 1))
  const quoteRows = quoteBatches.flatMap((batch) => batch.rows.sales_quotes)
  const quoteLineRows = quoteBatches.flatMap((batch) => batch.rows.sales_quote_lines.slice(0, 1))

  const baseWhere = { tenantId: ctx.scope.tenantId, organizationId: ctx.scope.organizationId }
  const decScope = { tenantId: ctx.scope.tenantId, organizationId: ctx.scope.organizationId, encryptionService: service }
  const orderNumeric = new Set(['subtotal_net_amount', 'subtotal_gross_amount', 'grand_total_net_amount', 'grand_total_gross_amount', 'paid_total_amount', 'outstanding_amount'])
  const lineNumeric = new Set(['unit_price_net', 'unit_price_gross', 'total_net_amount', 'total_gross_amount'])
  const emptyNumeric = new Set<string>()

  const orders = orderRows.length
    ? await findWithDecryption(em, SalesOrder, { ...baseWhere, id: { $in: orderRows.map((row) => String(row.id)) } }, {}, decScope)
    : []
  const orderById = new Map(orders.map((row) => [row.id, row as unknown as Record<string, unknown>]))
  for (const row of orderRows) {
    compareFields(`sales_orders ${String(row.id)}`, row, orderById.get(String(row.id)), {
      order_number: 'orderNumber',
      status: 'status',
      currency_code: 'currencyCode',
      comments: 'comments',
      internal_notes: 'internalNotes',
      customer_snapshot: 'customerSnapshot',
      subtotal_net_amount: 'subtotalNetAmount',
      grand_total_gross_amount: 'grandTotalGrossAmount',
      paid_total_amount: 'paidTotalAmount',
      outstanding_amount: 'outstandingAmount',
    }, orderNumeric, failures)
  }

  const orderLines = orderLineRows.length
    ? await findWithDecryption(em, SalesOrderLine, { ...baseWhere, id: { $in: orderLineRows.map((row) => String(row.id)) } }, {}, decScope)
    : []
  const orderLineById = new Map(orderLines.map((row) => [row.id, row as unknown as Record<string, unknown>]))
  for (const row of orderLineRows) {
    compareFields(`sales_order_lines ${String(row.id)}`, row, orderLineById.get(String(row.id)), {
      name: 'name',
      currency_code: 'currencyCode',
      unit_price_net: 'unitPriceNet',
      total_gross_amount: 'totalGrossAmount',
    }, lineNumeric, failures)
  }

  const quotes = quoteRows.length
    ? await findWithDecryption(em, SalesQuote, { ...baseWhere, id: { $in: quoteRows.map((row) => String(row.id)) } }, {}, decScope)
    : []
  const quoteById = new Map(quotes.map((row) => [row.id, row as unknown as Record<string, unknown>]))
  for (const row of quoteRows) {
    compareFields(`sales_quotes ${String(row.id)}`, row, quoteById.get(String(row.id)), {
      quote_number: 'quoteNumber',
      status: 'status',
      currency_code: 'currencyCode',
      comments: 'comments',
      customer_snapshot: 'customerSnapshot',
      grand_total_gross_amount: 'grandTotalGrossAmount',
    }, orderNumeric, failures)
  }

  const quoteLines = quoteLineRows.length
    ? await findWithDecryption(em, SalesQuoteLine, { ...baseWhere, id: { $in: quoteLineRows.map((row) => String(row.id)) } }, {}, decScope)
    : []
  const quoteLineById = new Map(quoteLines.map((row) => [row.id, row as unknown as Record<string, unknown>]))
  for (const row of quoteLineRows) {
    compareFields(`sales_quote_lines ${String(row.id)}`, row, quoteLineById.get(String(row.id)), {
      name: 'name',
      currency_code: 'currencyCode',
      total_gross_amount: 'totalGrossAmount',
    }, lineNumeric, failures)
  }

  const addresses = addressRows.length
    ? await findWithDecryption(em, SalesDocumentAddress, { ...baseWhere, id: { $in: addressRows.map((row) => String(row.id)) } }, {}, decScope)
    : []
  const addressById = new Map(addresses.map((row) => [row.id, row as unknown as Record<string, unknown>]))
  for (const row of addressRows) {
    compareFields(`sales_document_addresses ${String(row.id)}`, row, addressById.get(String(row.id)), {
      name: 'name',
      address_line1: 'addressLine1',
      city: 'city',
      country: 'country',
    }, emptyNumeric, failures)
  }

  const notes = noteRows.length
    ? await findWithDecryption(em, SalesNote, { ...baseWhere, id: { $in: noteRows.map((row) => String(row.id)) } }, {}, decScope)
    : []
  const noteById = new Map(notes.map((row) => [row.id, row as unknown as Record<string, unknown>]))
  for (const row of noteRows) {
    compareFields(`sales_notes ${String(row.id)}`, row, noteById.get(String(row.id)), {
      body: 'body',
      context_type: 'contextType',
    }, emptyNumeric, failures)
  }

  const shipments = shipmentRows.length
    ? await findWithDecryption(em, SalesShipment, { ...baseWhere, id: { $in: shipmentRows.map((row) => String(row.id)) } }, {}, decScope)
    : []
  const shipmentById = new Map(shipments.map((row) => [row.id, row as unknown as Record<string, unknown>]))
  for (const row of shipmentRows) {
    compareFields(`sales_shipments ${String(row.id)}`, row, shipmentById.get(String(row.id)), {
      shipment_number: 'shipmentNumber',
      status: 'status',
    }, emptyNumeric, failures)
  }

  const invoices = invoiceRows.length
    ? await findWithDecryption(em, SalesInvoice, { ...baseWhere, id: { $in: invoiceRows.map((row) => String(row.id)) } }, {}, decScope)
    : []
  const invoiceById = new Map(invoices.map((row) => [row.id, row as unknown as Record<string, unknown>]))
  for (const row of invoiceRows) {
    compareFields(`sales_invoices ${String(row.id)}`, row, invoiceById.get(String(row.id)), {
      invoice_number: 'invoiceNumber',
      status: 'status',
      grand_total_gross_amount: 'grandTotalGrossAmount',
    }, orderNumeric, failures)
  }

  const payments = paymentRows.length
    ? await findWithDecryption(em, SalesPayment, { ...baseWhere, id: { $in: paymentRows.map((row) => String(row.id)) } }, {}, decScope)
    : []
  const paymentById = new Map(payments.map((row) => [row.id, row as unknown as Record<string, unknown>]))
  for (const row of paymentRows) {
    compareFields(`sales_payments ${String(row.id)}`, row, paymentById.get(String(row.id)), {
      payment_reference: 'paymentReference',
      status: 'status',
      amount: 'amount',
    }, new Set(['amount']), failures)
  }

  const returns = returnRows.length
    ? await findWithDecryption(em, SalesReturn, { ...baseWhere, id: { $in: returnRows.map((row) => String(row.id)) } }, {}, decScope)
    : []
  const returnById = new Map(returns.map((row) => [row.id, row as unknown as Record<string, unknown>]))
  for (const row of returnRows) {
    compareFields(`sales_returns ${String(row.id)}`, row, returnById.get(String(row.id)), {
      return_number: 'returnNumber',
      status: 'status',
    }, emptyNumeric, failures)
  }

  const creditMemos = creditMemoRows.length
    ? await findWithDecryption(em, SalesCreditMemo, { ...baseWhere, id: { $in: creditMemoRows.map((row) => String(row.id)) } }, {}, decScope)
    : []
  const creditMemoById = new Map(creditMemos.map((row) => [row.id, row as unknown as Record<string, unknown>]))
  for (const row of creditMemoRows) {
    compareFields(`sales_credit_memos ${String(row.id)}`, row, creditMemoById.get(String(row.id)), {
      credit_memo_number: 'creditMemoNumber',
      status: 'status',
    }, emptyNumeric, failures)
  }

  const channelIds = ctx.refs.channels.map((channel) => channel.id)
  const channels = channelIds.length
    ? await findWithDecryption(em, SalesChannel, { ...baseWhere, id: { $in: channelIds } }, {}, decScope)
    : []
  if (channels.length !== channelIds.length) {
    failures.push(`sales_channels: expected ${channelIds.length} decrypted channels, found ${channels.length}`)
  }
  const channelSpecByCode = new Map(ctx.profile.channels.map((spec) => [spec.code, spec]))
  const channelExpectedRows: SqlRow[] = ctx.refs.channels.flatMap((channel) => {
    const spec = channelSpecByCode.get(channel.code)
    if (!spec) return []
    return [{
      id: channel.id,
      contact_email: spec.contactEmail,
      contact_phone: spec.contactPhone,
      address_line1: spec.addressLine1,
      city: spec.city,
      region: spec.region,
      postal_code: spec.postalCode,
      country: spec.country,
    }]
  })

  await assertCiphertextAtRest(db, em, service, ctx, 'sales_orders', orderRows, failures)
  await assertCiphertextAtRest(db, em, service, ctx, 'sales_quotes', quoteRows, failures)
  await assertCiphertextAtRest(db, em, service, ctx, 'sales_document_addresses', addressRows, failures)
  await assertCiphertextAtRest(db, em, service, ctx, 'sales_notes', noteRows, failures)
  await assertCiphertextAtRest(db, em, service, ctx, 'sales_channels', channelExpectedRows, failures)

  const checkedRows =
    orderRows.length
    + orderLineRows.length
    + quoteRows.length
    + quoteLineRows.length
    + addressRows.length
    + noteRows.length
    + shipmentRows.length
    + invoiceRows.length
    + paymentRows.length
    + returnRows.length
    + creditMemoRows.length
    + channelIds.length

  return {
    ok: failures.length === 0,
    failures,
    checked: {
      counts: comparisons.length,
      rows: checkedRows,
    },
  }
}
