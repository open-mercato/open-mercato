import { z } from 'zod'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import { getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { SortDir, type QueryEngine, type Where } from '@open-mercato/shared/lib/query/types'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { Translate } from './accounts'

/**
 * Read access to `sales` invoices and invoice lines for the posting screens.
 *
 * This module never imports the `sales` ORM entities: invoices and lines are
 * read through the query engine by entity id (`sales:sales_invoice`,
 * `sales:sales_invoice_line`), resolved at runtime with `getEntityIds()` so a
 * deployment without `sales` gets a 503 instead of a crash (packages/core
 * AGENTS.md, "Decoupling Rules" 3–4 and "Cross-Module Coupling"). Every query is
 * scoped to exactly one tenant and one organization (no child organizations).
 */

export type InvoiceReadScope = { tenantId: string; organizationId: string }

export type InvoiceSortDirection = 'asc' | 'desc'

export type SalesInvoiceSummary = {
  id: string
  invoiceNumber: string
  status: string | null
  issueDate: string | null
  dueDate: string | null
  currencyCode: string
  grandTotalNetAmount: string
  taxTotalAmount: string
  grandTotalGrossAmount: string
}

export type SalesInvoiceLineView = {
  id: string
  invoiceId: string
  lineNumber: number
  kind: string
  name: string | null
  description: string | null
  quantity: string
  quantityUnit: string | null
  totalNetAmount: string
  taxAmount: string
  totalGrossAmount: string
}

export type InvoicePage = {
  items: SalesInvoiceSummary[]
  total: number
}

/** Largest page the query engine is asked for when a caller needs every row of a set. */
export const INVOICE_READ_BATCH_SIZE = 100

/** Upper bound of line pages read for one set of invoices (100 lines per page). */
const MAX_LINE_PAGES = 100

const INVOICE_FIELDS = [
  'id',
  'invoice_number',
  'status',
  'issue_date',
  'due_date',
  'currency_code',
  'grand_total_net_amount',
  'tax_total_amount',
  'grand_total_gross_amount',
]

const LINE_FIELDS = [
  'id',
  'invoice_id',
  'line_number',
  'kind',
  'name',
  'description',
  'quantity',
  'quantity_unit',
  'total_net_amount',
  'tax_amount',
  'total_gross_amount',
]

const decimalValue = z.union([z.string(), z.number()]).transform((value) => String(value))
const optionalDecimalValue = z
  .union([z.string(), z.number(), z.null(), z.undefined()])
  .transform((value) => (value === null || value === undefined ? '0' : String(value)))
const dateValue = z
  .union([z.string(), z.date(), z.null(), z.undefined()])
  .transform((value) => toIsoString(value))
const optionalText = z
  .union([z.string(), z.null(), z.undefined()])
  .transform((value) => (typeof value === 'string' ? value : null))

const invoiceRowSchema = z.object({
  id: z.string(),
  invoice_number: z.string(),
  status: optionalText,
  issue_date: dateValue,
  due_date: dateValue,
  currency_code: z.string(),
  grand_total_net_amount: optionalDecimalValue,
  tax_total_amount: optionalDecimalValue,
  grand_total_gross_amount: decimalValue,
})

const lineRowSchema = z.object({
  id: z.string(),
  invoice_id: z.string(),
  line_number: z.union([z.number(), z.string()]).transform((value) => Number(value)),
  kind: z.string(),
  name: optionalText,
  description: optionalText,
  quantity: optionalDecimalValue,
  quantity_unit: optionalText,
  total_net_amount: decimalValue,
  tax_amount: decimalValue,
  total_gross_amount: optionalDecimalValue,
})

function toIsoString(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isFinite(date.getTime()) ? date.toISOString() : null
}

export function toInvoiceSummary(row: unknown): SalesInvoiceSummary {
  const parsed = invoiceRowSchema.parse(row)
  return {
    id: parsed.id,
    invoiceNumber: parsed.invoice_number,
    status: parsed.status,
    issueDate: parsed.issue_date,
    dueDate: parsed.due_date,
    currencyCode: parsed.currency_code,
    grandTotalNetAmount: parsed.grand_total_net_amount,
    taxTotalAmount: parsed.tax_total_amount,
    grandTotalGrossAmount: parsed.grand_total_gross_amount,
  }
}

export function toInvoiceLine(row: unknown): SalesInvoiceLineView {
  const parsed = lineRowSchema.parse(row)
  return {
    id: parsed.id,
    invoiceId: parsed.invoice_id,
    lineNumber: parsed.line_number,
    kind: parsed.kind,
    name: parsed.name,
    description: parsed.description,
    quantity: parsed.quantity,
    quantityUnit: parsed.quantity_unit,
    totalNetAmount: parsed.total_net_amount,
    taxAmount: parsed.tax_amount,
    totalGrossAmount: parsed.total_gross_amount,
  }
}

export type SalesEntityIds = { invoice: EntityId; line: EntityId }

/**
 * Resolves the `sales` invoice entity ids at runtime. Answers 503
 * `SALES_MODULE_UNAVAILABLE` when the `sales` module is not registered.
 */
export function resolveSalesEntityIds(translate: Translate): SalesEntityIds {
  const ids = getEntityIds(false) as Record<string, Record<string, string> | undefined>
  const invoice = ids.sales?.sales_invoice
  const line = ids.sales?.sales_invoice_line
  if (!invoice || !line) {
    throw new CrudHttpError(503, {
      error: translate(
        'sales_invoices_gl_posting.errors.salesModuleUnavailable',
        'Sales invoices are not available because the sales module is not enabled.',
      ),
      code: 'SALES_MODULE_UNAVAILABLE',
    })
  }
  return { invoice: invoice as EntityId, line: line as EntityId }
}

function scopeOptions(scope: InvoiceReadScope) {
  return {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    organizationIds: [scope.organizationId],
  }
}

export type InvoiceIdFilter = { in?: readonly string[]; notIn?: readonly string[] }

function invoiceIdWhere(filter: InvoiceIdFilter | undefined): Where {
  const where: Where = {}
  if (!filter) return where
  const ops: Record<string, string[]> = {}
  if (filter.in) ops.$in = [...filter.in]
  if (filter.notIn && filter.notIn.length > 0) ops.$nin = [...filter.notIn]
  if (Object.keys(ops).length > 0) where.id = ops
  return where
}

/**
 * Reads one page of the organization's invoices, ordered by issue date (then
 * id, so the order is stable for invoices issued at the same moment).
 * `ids.in` with no ids returns an empty page without querying.
 */
export async function listInvoicePage(
  queryEngine: QueryEngine,
  entityIds: SalesEntityIds,
  scope: InvoiceReadScope,
  options: { page: number; pageSize: number; sortDir: InvoiceSortDirection; ids?: InvoiceIdFilter },
): Promise<InvoicePage> {
  if (options.ids?.in && options.ids.in.length === 0) return { items: [], total: 0 }
  const dir = options.sortDir === 'asc' ? SortDir.Asc : SortDir.Desc
  const result = await queryEngine.query(entityIds.invoice, {
    ...scopeOptions(scope),
    fields: INVOICE_FIELDS,
    filters: invoiceIdWhere(options.ids),
    sort: [
      { field: 'issue_date', dir },
      { field: 'id', dir },
    ],
    page: { page: options.page, pageSize: options.pageSize },
  })
  return { items: (result.items ?? []).map(toInvoiceSummary), total: Number(result.total ?? 0) }
}

/** Reads one invoice of the organization, or `null` when it does not exist there or is deleted. */
export async function findInvoice(
  queryEngine: QueryEngine,
  entityIds: SalesEntityIds,
  scope: InvoiceReadScope,
  invoiceId: string,
): Promise<SalesInvoiceSummary | null> {
  const result = await queryEngine.query(entityIds.invoice, {
    ...scopeOptions(scope),
    fields: INVOICE_FIELDS,
    filters: { id: { $eq: invoiceId } },
    page: { page: 1, pageSize: 1 },
  })
  const row = (result.items ?? [])[0]
  return row ? toInvoiceSummary(row) : null
}

/**
 * Reads every line of the given invoices of the organization, ordered by
 * invoice, line number and id. Fails closed (500) past `MAX_LINE_PAGES`
 * pages instead of returning a partial set the readiness check would misjudge.
 */
export async function listInvoiceLines(
  queryEngine: QueryEngine,
  entityIds: SalesEntityIds,
  scope: InvoiceReadScope,
  invoiceIds: readonly string[],
): Promise<SalesInvoiceLineView[]> {
  if (invoiceIds.length === 0) return []
  const lines: SalesInvoiceLineView[] = []
  for (let page = 1; ; page += 1) {
    const result = await queryEngine.query(entityIds.line, {
      ...scopeOptions(scope),
      fields: LINE_FIELDS,
      filters: { invoice_id: { $in: [...invoiceIds] } },
      sort: [
        { field: 'invoice_id', dir: SortDir.Asc },
        { field: 'line_number', dir: SortDir.Asc },
        { field: 'id', dir: SortDir.Asc },
      ],
      page: { page, pageSize: INVOICE_READ_BATCH_SIZE },
    })
    const items = result.items ?? []
    for (const item of items) lines.push(toInvoiceLine(item))
    if (items.length < INVOICE_READ_BATCH_SIZE) break
    if (page >= MAX_LINE_PAGES) {
      throw new Error(`[internal] invoice line read exceeded ${MAX_LINE_PAGES} pages; refusing to return a partial line set`)
    }
  }
  return lines
}

/** Groups lines by invoice id, keeping their order. */
export function groupLinesByInvoice(lines: readonly SalesInvoiceLineView[]): Map<string, SalesInvoiceLineView[]> {
  const grouped = new Map<string, SalesInvoiceLineView[]>()
  for (const line of lines) {
    const bucket = grouped.get(line.invoiceId)
    if (bucket) bucket.push(line)
    else grouped.set(line.invoiceId, [line])
  }
  return grouped
}
