import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  decimalToString,
  maxDecimal,
  minDecimal,
  parseDecimal,
  toDecimal,
  type DecimalValue,
} from '@open-mercato/shared/lib/decimal'
import {
  SalesCreditMemo,
  SalesInvoice,
  SalesRecurringPeriod,
  type SalesOrder,
} from '../data/entities'

type Scope = { tenantId: string; organizationId: string }

export const APPLIED_TO_INVOICE_OUTSTANDING_KEY = 'appliedToInvoiceOutstanding'

function decimalOf(value: unknown): DecimalValue {
  return parseDecimal(value) ?? toDecimal(0)
}

function refId(ref: unknown): string | null {
  if (typeof ref === 'string') return ref.length ? ref : null
  if (ref && typeof ref === 'object' && typeof (ref as { id?: unknown }).id === 'string') return (ref as { id: string }).id
  return null
}

/** Ids of the order's invoices issued by its recurrence (ledger rows with an invoice). */
export async function loadRecurringInvoiceIds(em: EntityManager, order: Pick<SalesOrder, 'id'> & Scope): Promise<string[]> {
  const scope = { tenantId: order.tenantId, organizationId: order.organizationId }
  const periods = await findWithDecryption(
    em,
    SalesRecurringPeriod,
    { order: order.id, ...scope, invoice: { $ne: null } },
    { fields: ['id', 'invoice'] },
    scope,
  )
  return periods.map((period) => refId(period.invoice)).filter((id): id is string => id !== null)
}

export async function isRecurringLedgerInvoice(em: EntityManager, invoiceId: string, scope: Scope): Promise<boolean> {
  const rows = await findWithDecryption(
    em,
    SalesRecurringPeriod,
    { invoice: invoiceId, ...scope },
    { limit: 1, fields: ['id'] },
    scope,
  )
  return rows.length > 0
}

export async function isRecurringLedgerCreditMemo(em: EntityManager, creditMemoId: string, scope: Scope): Promise<boolean> {
  const rows = await findWithDecryption(
    em,
    SalesRecurringPeriod,
    { creditMemo: creditMemoId, ...scope },
    { limit: 1, fields: ['id'] },
    scope,
  )
  return rows.length > 0
}

export type RecurringAllocationInput = {
  invoiceId: string | null
  amount: DecimalValue
}

export type RecurringInvoiceMoneyInput = {
  id: string
  invoiceNumber: string
  issueDate: Date | null
  grandTotalGross: DecimalValue
  creditedGross: DecimalValue
}

export type RecurringInvoiceMoney = {
  id: string
  paid: DecimalValue
  outstanding: DecimalValue
}

/**
 * Applies the order's payments to its recurring invoices (R8, R12). Allocations that name an
 * invoice count toward it; everything else the customer paid, less refunds, is applied to the
 * invoices oldest first (issue date, then invoice number). What is left after every invoice is
 * paid stays on the order as credit the customer is owed. Pure — no persistence.
 */
export function applyPaymentsToRecurringInvoices(input: {
  invoices: RecurringInvoiceMoneyInput[]
  allocations: RecurringAllocationInput[]
  paidTotal: DecimalValue
  refundedTotal: DecimalValue
}): { invoices: RecurringInvoiceMoney[]; outstanding: DecimalValue; remainingCredit: DecimalValue } {
  const zero = toDecimal(0)
  const ids = new Set(input.invoices.map((invoice) => invoice.id))
  const explicitByInvoice = new Map<string, DecimalValue>()
  let explicitTotal = zero
  for (const allocation of input.allocations) {
    if (!allocation.invoiceId || !ids.has(allocation.invoiceId)) continue
    explicitByInvoice.set(allocation.invoiceId, (explicitByInvoice.get(allocation.invoiceId) ?? zero).plus(allocation.amount))
    explicitTotal = explicitTotal.plus(allocation.amount)
  }
  let pool = maxDecimal(input.paidTotal.minus(explicitTotal).minus(input.refundedTotal), zero)
  const ordered = [...input.invoices].sort((left, right) => {
    const leftTime = left.issueDate ? left.issueDate.getTime() : 0
    const rightTime = right.issueDate ? right.issueDate.getTime() : 0
    if (leftTime !== rightTime) return leftTime - rightTime
    return left.invoiceNumber.localeCompare(right.invoiceNumber)
  })
  let outstanding = zero
  const invoices = ordered.map((invoice) => {
    const due = maxDecimal(invoice.grandTotalGross.minus(invoice.creditedGross), zero)
    const explicit = explicitByInvoice.get(invoice.id) ?? zero
    const open = maxDecimal(due.minus(explicit), zero)
    const applied = minDecimal(pool, open)
    pool = pool.minus(applied)
    const paid = explicit.plus(applied)
    const invoiceOutstanding = maxDecimal(due.minus(paid), zero)
    outstanding = outstanding.plus(invoiceOutstanding)
    return { id: invoice.id, paid, outstanding: invoiceOutstanding }
  })
  return { invoices, outstanding, remainingCredit: pool }
}

/**
 * Derives the money of an order with issued recurring periods: each recurring invoice's paid and
 * outstanding, and the order's outstanding across them. Returns `null` when the order has no
 * recurring invoice yet, so the caller keeps the regular order rule. Writes the invoice fields;
 * the caller flushes and sets the order's paid/refunded totals.
 */
export async function deriveRecurringOrderMoney(
  em: EntityManager,
  order: Pick<SalesOrder, 'id'> & Scope,
  input: { allocations: RecurringAllocationInput[]; paidTotal: DecimalValue; refundedTotal: DecimalValue },
): Promise<{ outstanding: DecimalValue } | null> {
  const invoiceIds = await loadRecurringInvoiceIds(em, order)
  if (!invoiceIds.length) return null
  const scope = { tenantId: order.tenantId, organizationId: order.organizationId }
  const [invoices, creditMemos] = await Promise.all([
    findWithDecryption(em, SalesInvoice, { id: { $in: invoiceIds }, ...scope, deletedAt: null }, {}, scope),
    findWithDecryption(
      em,
      SalesCreditMemo,
      { invoice: { $in: invoiceIds }, ...scope, deletedAt: null },
      { fields: ['id', 'invoice', 'grandTotalGrossAmount'] },
      scope,
    ),
  ])
  const creditedByInvoice = new Map<string, DecimalValue>()
  for (const memo of creditMemos) {
    const invoiceId = refId(memo.invoice)
    if (!invoiceId) continue
    creditedByInvoice.set(invoiceId, (creditedByInvoice.get(invoiceId) ?? toDecimal(0)).plus(decimalOf(memo.grandTotalGrossAmount)))
  }
  const result = applyPaymentsToRecurringInvoices({
    invoices: invoices.map((invoice) => ({
      id: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      issueDate: invoice.issueDate ?? null,
      grandTotalGross: decimalOf(invoice.grandTotalGrossAmount),
      creditedGross: creditedByInvoice.get(invoice.id) ?? toDecimal(0),
    })),
    allocations: input.allocations,
    paidTotal: input.paidTotal,
    refundedTotal: input.refundedTotal,
  })
  const byId = new Map(invoices.map((invoice) => [invoice.id, invoice]))
  for (const money of result.invoices) {
    const invoice = byId.get(money.id)
    if (!invoice) continue
    const paid = decimalToString(money.paid)
    const outstanding = decimalToString(money.outstanding)
    if (!decimalOf(invoice.paidTotalAmount).eq(money.paid)) invoice.paidTotalAmount = paid
    if (!decimalOf(invoice.outstandingAmount).eq(money.outstanding)) invoice.outstandingAmount = outstanding
  }
  return { outstanding: result.outstanding }
}

/**
 * The amount a payment for a recurring order must cover: the oldest unpaid recurring invoice's
 * outstanding (R8), or `null` when the order has no recurring invoice yet.
 */
export async function resolveRecurringAmountDue(
  em: EntityManager,
  order: Pick<SalesOrder, 'id'> & Scope,
): Promise<string | null> {
  const invoiceIds = await loadRecurringInvoiceIds(em, order)
  if (!invoiceIds.length) return null
  const scope = { tenantId: order.tenantId, organizationId: order.organizationId }
  const invoices = await findWithDecryption(
    em,
    SalesInvoice,
    { id: { $in: invoiceIds }, ...scope, deletedAt: null },
    { fields: ['id', 'invoiceNumber', 'issueDate', 'outstandingAmount'], orderBy: { issueDate: 'asc', invoiceNumber: 'asc' } },
    scope,
  )
  const unpaid = invoices.find((invoice) => decimalOf(invoice.outstandingAmount).gt(0))
  return unpaid ? decimalToString(decimalOf(unpaid.outstandingAmount)) : '0'
}

/**
 * R13 for invoices outside a recurrence: a credit memo lowers its invoice's outstanding by its
 * gross amount, floored at zero, and records on the memo what it actually took off so a later
 * delete or undo can give exactly that back.
 */
export function applyCreditMemoToInvoiceOutstanding(creditMemo: SalesCreditMemo, invoice: SalesInvoice): void {
  const outstanding = decimalOf(invoice.outstandingAmount)
  const applied = minDecimal(maxDecimal(decimalOf(creditMemo.grandTotalGrossAmount), 0), maxDecimal(outstanding, 0))
  invoice.outstandingAmount = decimalToString(outstanding.minus(applied))
  invoice.updatedAt = new Date()
  creditMemo.metadata = { ...(creditMemo.metadata ?? {}), [APPLIED_TO_INVOICE_OUTSTANDING_KEY]: decimalToString(applied) }
}

/** Gives back what {@link applyCreditMemoToInvoiceOutstanding} took off the invoice. */
export function releaseCreditMemoFromInvoiceOutstanding(
  metadata: Record<string, unknown> | null | undefined,
  invoice: SalesInvoice,
): boolean {
  const recorded = parseDecimal(metadata?.[APPLIED_TO_INVOICE_OUTSTANDING_KEY])
  if (!recorded || !recorded.gt(0)) return false
  invoice.outstandingAmount = decimalToString(decimalOf(invoice.outstandingAmount).plus(recorded))
  invoice.updatedAt = new Date()
  return true
}
