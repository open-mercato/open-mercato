import { z } from 'zod'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { InvoiceReadScope, SalesEntityIds } from './invoiceReadModel'

/** Header amounts the journal entry is built from; settlement amounts (paid, outstanding) stay editable. */
export const GUARDED_AMOUNT_FIELDS = [
  'subtotalNetAmount',
  'subtotalGrossAmount',
  'discountTotalAmount',
  'taxTotalAmount',
  'grandTotalNetAmount',
  'grandTotalGrossAmount',
] as const

export type GuardedAmountField = (typeof GUARDED_AMOUNT_FIELDS)[number]

/** The stored values of a posted invoice that the posted-invoice guard compares a write with. */
export type GuardedInvoiceSnapshot = {
  invoiceNumber: string
  currencyCode: string
  issueDate: string | null
  orderId: string | null
} & Record<GuardedAmountField, string>

const SNAPSHOT_FIELDS = [
  'id',
  'invoice_number',
  'currency_code',
  'issue_date',
  'order_id',
  'subtotal_net_amount',
  'subtotal_gross_amount',
  'discount_total_amount',
  'tax_total_amount',
  'grand_total_net_amount',
  'grand_total_gross_amount',
]

const amount = z.union([z.string(), z.number()]).transform((value) => String(value))

const snapshotRowSchema = z.object({
  invoice_number: z.string(),
  currency_code: z.string(),
  issue_date: z
    .union([z.string(), z.date(), z.null(), z.undefined()])
    .transform((value) => {
      if (value === null || value === undefined) return null
      const date = value instanceof Date ? value : new Date(value)
      return Number.isFinite(date.getTime()) ? date.toISOString() : null
    }),
  order_id: z
    .union([z.string(), z.null(), z.undefined()])
    .transform((value) => (typeof value === 'string' && value.length > 0 ? value : null)),
  subtotal_net_amount: amount,
  subtotal_gross_amount: amount,
  discount_total_amount: amount,
  tax_total_amount: amount,
  grand_total_net_amount: amount,
  grand_total_gross_amount: amount,
})

export function toGuardedInvoiceSnapshot(row: unknown): GuardedInvoiceSnapshot {
  const parsed = snapshotRowSchema.parse(row)
  return {
    invoiceNumber: parsed.invoice_number,
    currencyCode: parsed.currency_code,
    issueDate: parsed.issue_date,
    orderId: parsed.order_id,
    subtotalNetAmount: parsed.subtotal_net_amount,
    subtotalGrossAmount: parsed.subtotal_gross_amount,
    discountTotalAmount: parsed.discount_total_amount,
    taxTotalAmount: parsed.tax_total_amount,
    grandTotalNetAmount: parsed.grand_total_net_amount,
    grandTotalGrossAmount: parsed.grand_total_gross_amount,
  }
}

/**
 * Reads the guarded values of one invoice through the query engine (no `sales`
 * ORM import). Soft-deleted invoices are included, so a write to a deleted
 * posted invoice is still compared with what was posted.
 */
export async function findGuardedInvoiceSnapshot(
  queryEngine: QueryEngine,
  entityIds: SalesEntityIds,
  scope: InvoiceReadScope,
  invoiceId: string,
): Promise<GuardedInvoiceSnapshot | null> {
  const result = await queryEngine.query(entityIds.invoice, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    organizationIds: [scope.organizationId],
    fields: SNAPSHOT_FIELDS,
    filters: { id: { $eq: invoiceId } },
    page: { page: 1, pageSize: 1 },
    withDeleted: true,
  })
  const row = (result.items ?? [])[0]
  return row ? toGuardedInvoiceSnapshot(row) : null
}
