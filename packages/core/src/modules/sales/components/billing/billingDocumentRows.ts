import type { SortingState } from '@tanstack/react-table'
import { withDataTableNamespaces } from '@open-mercato/ui/backend/DataTable'
import type { FilterValues } from '@open-mercato/ui/backend/FilterBar'

export type BillingDocumentKind = 'invoice' | 'credit_memo'

type MoneyValue = { amount: string; currencyCode: string } | null

export type BillingDocumentRow = {
  id: string
  kind: BillingDocumentKind
  number: string
  orderId: string | null
  orderNumber: string | null
  customerName: string | null
  invoiceId: string | null
  invoiceNumber: string | null
  status: string | null
  issueDate: string | null
  currencyCode: string | null
  total: string | null
  credited: MoneyValue
  outstanding: string | null
}

export function billingDocumentHref(kind: BillingDocumentKind, id: string): string {
  return kind === 'invoice'
    ? `/backend/sales/invoices/${encodeURIComponent(id)}`
    : `/backend/sales/credit-memos/${encodeURIComponent(id)}`
}

function readString(item: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = item[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return null
}

function readMoney(value: unknown): MoneyValue {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  return typeof record.amount === 'string' && typeof record.currencyCode === 'string'
    ? { amount: record.amount, currencyCode: record.currencyCode }
    : null
}

export function mapBillingDocumentRow(kind: BillingDocumentKind, item: Record<string, unknown>): BillingDocumentRow {
  const id = readString(item, 'id') ?? ''
  return withDataTableNamespaces({
    id,
    kind,
    number: readString(item, kind === 'invoice' ? 'invoice_number' : 'credit_memo_number', kind === 'invoice' ? 'invoiceNumber' : 'creditMemoNumber') ?? id,
    orderId: readString(item, 'order_id', 'orderId'),
    orderNumber: readString(item, 'order_number', 'orderNumber'),
    customerName: readString(item, 'customer_name', 'customerName'),
    invoiceId: kind === 'credit_memo' ? readString(item, 'invoice_id', 'invoiceId') : null,
    invoiceNumber: kind === 'credit_memo' ? readString(item, 'invoice_number', 'invoiceNumber') : null,
    status: readString(item, 'status'),
    issueDate: readString(item, 'issue_date', 'issueDate'),
    currencyCode: readString(item, 'currency_code', 'currencyCode'),
    total: readString(item, 'grand_total_gross_amount', 'grandTotalGrossAmount'),
    credited: kind === 'invoice' ? readMoney(item.credited) : null,
    outstanding: kind === 'invoice' ? readString(item, 'outstanding_amount', 'outstandingAmount') : null,
  }, item)
}

export function buildBillingListQuery(params: {
  page: number
  pageSize: number
  sorting: SortingState
  search: string
  filterValues: FilterValues
  orderId?: string
}): string {
  const query = new URLSearchParams({ page: String(params.page), pageSize: String(params.pageSize) })
  const sort = params.sorting[0]
  if (sort?.id) {
    query.set('sortField', sort.id)
    query.set('sortDir', sort.desc ? 'desc' : 'asc')
  }
  if (params.search.trim()) query.set('search', params.search.trim())
  if (params.orderId) query.set('orderId', params.orderId)
  const status = params.filterValues.status
  if (typeof status === 'string' && status.trim()) query.set('status', status.trim())
  const issueDate = params.filterValues.issueDate
  if (issueDate && typeof issueDate === 'object' && !Array.isArray(issueDate)) {
    const range = issueDate as { from?: string; to?: string }
    if (range.from) query.set('issueDateFrom', range.from)
    if (range.to) query.set('issueDateTo', range.to)
  }
  return query.toString()
}
