import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import { addDecimals, decimalToString } from '@open-mercato/shared/lib/decimal'
import type { MoneyInput } from '@open-mercato/shared/lib/money'
import { SalesCreditMemo, SalesInvoice, SalesOrder } from '../data/entities'
import { resolveCustomerName } from './messageObjectPreviews'

const ORDER_NUMBER_SEARCH_LIMIT = 100
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

type ScopeFilter = { tenantId: string; organizationId?: string | null | { $in: string[] } }

export type OrderSummary = { orderNumber: string; customerName: string | null }

export function resolveBillingReadScope(ctx: CrudCtx): ScopeFilter | null {
  const tenantId = ctx.auth?.tenantId
  if (!tenantId) return null
  if (ctx.organizationIds) return { tenantId, organizationId: { $in: ctx.organizationIds } }
  if (ctx.organizationScope?.allowedIds === null) return { tenantId }
  return { tenantId, organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null }
}

function decryptionScope(ctx: CrudCtx) {
  return { tenantId: ctx.auth?.tenantId ?? null, organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null }
}

function readText(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return null
}

function readItems(payload: { items?: unknown[] }): Record<string, unknown>[] {
  if (!Array.isArray(payload.items)) return []
  return payload.items.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
}

function uniqueIds(items: Record<string, unknown>[], ...keys: string[]): string[] {
  return Array.from(new Set(items.map((item) => readText(item, ...keys)).filter((id): id is string => id !== null)))
}

export async function findOrderIdsByNumber(ctx: CrudCtx, term: string): Promise<string[]> {
  const scope = resolveBillingReadScope(ctx)
  const trimmed = term.trim()
  if (!scope || !trimmed) return []
  const em = ctx.container.resolve<EntityManager>('em')
  const orders = await findWithDecryption(
    em,
    SalesOrder,
    { ...scope, orderNumber: { $ilike: `%${escapeLikePattern(trimmed)}%` }, deletedAt: null },
    { fields: ['id'], limit: ORDER_NUMBER_SEARCH_LIMIT },
    decryptionScope(ctx),
  )
  return orders.map((order) => order.id)
}

export const billingListFilterSchema = {
  status: z.string().trim().min(1).max(200).optional(),
  issueDateFrom: z.string().regex(ISO_DATE).optional(),
  issueDateTo: z.string().regex(ISO_DATE).optional(),
}

type BillingListQuery = {
  search?: string
  status?: string
  issueDateFrom?: string
  issueDateTo?: string
}

export async function buildBillingListFilters(
  query: BillingListQuery,
  ctx: CrudCtx,
  searchFields: string[],
): Promise<Record<string, unknown>> {
  const filters: Record<string, unknown> = {}
  if (query.status) filters.status = { $eq: query.status }
  if (query.issueDateFrom || query.issueDateTo) {
    const range: Record<string, Date> = {}
    if (query.issueDateFrom) range.$gte = new Date(`${query.issueDateFrom}T00:00:00.000Z`)
    if (query.issueDateTo) range.$lte = new Date(`${query.issueDateTo}T23:59:59.999Z`)
    filters.issue_date = range
  }
  const term = query.search?.trim()
  if (term) {
    const pattern = `%${escapeLikePattern(term)}%`
    const orderIds = await findOrderIdsByNumber(ctx, term)
    filters.$or = [
      ...searchFields.map((field) => ({ [field]: { $ilike: pattern } })),
      ...(orderIds.length ? [{ order_id: { $in: orderIds } }] : []),
    ]
  }
  return filters
}

export async function loadOrderSummaries(
  em: EntityManager,
  orderIds: string[],
  scope: ScopeFilter,
  decryptScope: { tenantId: string | null; organizationId: string | null },
): Promise<Map<string, OrderSummary>> {
  const summaries = new Map<string, OrderSummary>()
  if (!orderIds.length) return summaries
  const orders = await findWithDecryption(
    em,
    SalesOrder,
    { ...scope, id: { $in: orderIds }, deletedAt: null },
    { fields: ['id', 'orderNumber', 'customerSnapshot'] },
    decryptScope,
  )
  for (const order of orders) {
    summaries.set(order.id, {
      orderNumber: order.orderNumber,
      customerName: resolveCustomerName(order.customerSnapshot ?? null),
    })
  }
  return summaries
}

export async function loadCreditedTotals(
  em: EntityManager,
  invoices: { id: string; currencyCode: string }[],
  scope: ScopeFilter,
  decryptScope: { tenantId: string | null; organizationId: string | null },
): Promise<Map<string, MoneyInput>> {
  const totals = new Map<string, MoneyInput>()
  for (const invoice of invoices) totals.set(invoice.id, { amount: '0', currencyCode: invoice.currencyCode })
  if (!invoices.length) return totals
  const creditMemos = await findWithDecryption(
    em,
    SalesCreditMemo,
    { ...scope, invoice: { $in: invoices.map((invoice) => invoice.id) }, deletedAt: null },
    { fields: ['id', 'invoice', 'grandTotalGrossAmount'] },
    decryptScope,
  )
  for (const creditMemo of creditMemos) {
    const invoiceId = typeof creditMemo.invoice === 'string' ? creditMemo.invoice : creditMemo.invoice?.id
    const current = invoiceId ? totals.get(invoiceId) : undefined
    if (!invoiceId || !current) continue
    totals.set(invoiceId, {
      amount: decimalToString(addDecimals(current.amount, creditMemo.grandTotalGrossAmount ?? '0')),
      currencyCode: current.currencyCode,
    })
  }
  return totals
}

export async function enrichInvoiceListResponse(payload: { items?: unknown[] }, ctx: CrudCtx): Promise<void> {
  const items = readItems(payload)
  const scope = resolveBillingReadScope(ctx)
  if (!items.length || !scope) return
  const em = ctx.container.resolve<EntityManager>('em')
  const invoices = items
    .map((item) => ({ id: readText(item, 'id'), currencyCode: readText(item, 'currency_code', 'currencyCode') }))
    .filter((invoice): invoice is { id: string; currencyCode: string } => invoice.id !== null && invoice.currencyCode !== null)
  const [orders, credited] = await Promise.all([
    loadOrderSummaries(em, uniqueIds(items, 'order_id', 'orderId'), scope, decryptionScope(ctx)),
    loadCreditedTotals(em, invoices, scope, decryptionScope(ctx)),
  ])
  for (const item of items) {
    const orderId = readText(item, 'order_id', 'orderId')
    const order = orderId ? orders.get(orderId) : undefined
    const id = readText(item, 'id')
    item.order_number = order?.orderNumber ?? null
    item.customer_name = order?.customerName ?? null
    item.credited = (id ? credited.get(id) : undefined) ?? null
  }
}

export async function enrichCreditMemoListResponse(payload: { items?: unknown[] }, ctx: CrudCtx): Promise<void> {
  const items = readItems(payload)
  const scope = resolveBillingReadScope(ctx)
  if (!items.length || !scope) return
  const em = ctx.container.resolve<EntityManager>('em')
  const invoiceIds = uniqueIds(items, 'invoice_id', 'invoiceId')
  const [orders, invoices] = await Promise.all([
    loadOrderSummaries(em, uniqueIds(items, 'order_id', 'orderId'), scope, decryptionScope(ctx)),
    invoiceIds.length
      ? findWithDecryption(
          em,
          SalesInvoice,
          { ...scope, id: { $in: invoiceIds }, deletedAt: null },
          { fields: ['id', 'invoiceNumber'] },
          decryptionScope(ctx),
        )
      : Promise.resolve([]),
  ])
  const invoiceNumbers = new Map(invoices.map((invoice) => [invoice.id, invoice.invoiceNumber]))
  for (const item of items) {
    const orderId = readText(item, 'order_id', 'orderId')
    const invoiceId = readText(item, 'invoice_id', 'invoiceId')
    const order = orderId ? orders.get(orderId) : undefined
    item.order_number = order?.orderNumber ?? null
    item.customer_name = order?.customerName ?? null
    item.invoice_number = (invoiceId ? invoiceNumbers.get(invoiceId) : undefined) ?? null
  }
}
