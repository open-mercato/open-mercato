"use client"

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import type { SortingState } from '@tanstack/react-table'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { useUrlSearchState } from '@open-mercato/ui/backend/hooks/useUrlSearchState'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { formatDisplayDate } from '@open-mercato/ui/primitives/date-format'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { extensionPoints } from '@open-mercato/core/modules/sales/extension-points'
import { formatPriceWithCurrency } from '../PriceWithCurrency'
import {
  billingDocumentHref,
  buildBillingListQuery,
  mapBillingDocumentRow,
  type BillingDocumentKind,
  type BillingDocumentRow,
} from './billingDocumentRows'

const logger = createLogger('sales').child({ component: 'billing-documents-table' })

type ListResponse = {
  items?: Array<Record<string, unknown>>
  total?: number
  totalPages?: number
  totalIsCapped?: boolean
}

const FULL_PAGE_SIZE = 25
const EMBEDDED_PAGE_SIZE = 10

export type BillingDocumentsTableProps = {
  kind: BillingDocumentKind
  orderId?: string
  title?: React.ReactNode
  reloadToken?: number
}

export function BillingDocumentsTable({ kind, orderId, title, reloadToken = 0 }: BillingDocumentsTableProps) {
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const scopeVersion = useOrganizationScopeVersion()
  const embedded = Boolean(orderId)
  const pageSize = embedded ? EMBEDDED_PAGE_SIZE : FULL_PAGE_SIZE
  const endpoint = kind === 'invoice' ? '/api/sales/invoices' : '/api/sales/credit-memos'
  const [rows, setRows] = React.useState<BillingDocumentRow[]>([])
  const [page, setPage] = React.useState(1)
  const [total, setTotal] = React.useState(0)
  const [totalPages, setTotalPages] = React.useState(1)
  const [totalIsCapped, setTotalIsCapped] = React.useState(false)
  const [sorting, setSorting] = React.useState<SortingState>([{ id: 'issueDate', desc: true }])
  const [urlSearch, setUrlSearch] = useUrlSearchState()
  const [localSearch, setLocalSearch] = React.useState('')
  const search = embedded ? localSearch : urlSearch
  const setSearch = embedded ? setLocalSearch : setUrlSearch
  const [filterValues, setFilterValues] = React.useState<FilterValues>({})
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [isLoading, setLoading] = React.useState(true)
  const [refreshToken, setRefreshToken] = React.useState(0)

  const loadErrorMessage = kind === 'invoice'
    ? t('sales.billing.invoices.errors.load', 'Failed to load invoices.')
    : t('sales.billing.creditMemos.errors.load', 'Failed to load credit memos.')

  const load = React.useCallback(async (signal: AbortSignal) => {
    setLoading(true)
    try {
      const query = buildBillingListQuery({ page, pageSize, sorting, search, filterValues, orderId })
      const payload = await readApiResultOrThrow<ListResponse>(`${endpoint}?${query}`, { signal }, { errorMessage: loadErrorMessage })
      if (signal.aborted) return
      const items = Array.isArray(payload.items) ? payload.items : []
      setLoadError(null)
      setRows(items.map((item) => mapBillingDocumentRow(kind, item)))
      setTotal(typeof payload.total === 'number' ? payload.total : items.length)
      setTotalPages(typeof payload.totalPages === 'number' ? payload.totalPages : 1)
      setTotalIsCapped(payload.totalIsCapped === true)
    } catch (err) {
      if (signal.aborted) return
      logger.error('Billing documents list failed', { kind, err })
      reportTelemetryError(err, { module: 'sales', code: 'sales.billing_documents_list_failed' })
      setLoadError(loadErrorMessage)
      flash(loadErrorMessage, 'error')
    } finally {
      if (!signal.aborted) setLoading(false)
    }
  }, [endpoint, filterValues, kind, loadErrorMessage, orderId, page, pageSize, search, sorting])

  React.useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load, scopeVersion, refreshToken, reloadToken])

  const formatMoney = React.useCallback(
    (amount: string | null, currency: string | null) => formatPriceWithCurrency(amount, currency, '—', locale),
    [locale],
  )

  const columns = React.useMemo<ColumnDef<BillingDocumentRow>[]>(() => {
    const dash = <span className="text-xs text-muted-foreground">—</span>
    const numberColumn: ColumnDef<BillingDocumentRow> = {
      id: kind === 'invoice' ? 'invoiceNumber' : 'creditMemoNumber',
      accessorKey: 'number',
      header: kind === 'invoice'
        ? t('sales.billing.invoices.table.number', 'Invoice')
        : t('sales.billing.creditMemos.table.number', 'Credit memo'),
      cell: ({ row }) => (
        <Link href={billingDocumentHref(kind, row.original.id)} className="font-medium hover:underline" onClick={(event) => event.stopPropagation()}>
          {row.original.number}
        </Link>
      ),
      meta: { sticky: true },
    }
    const invoiceColumn: ColumnDef<BillingDocumentRow> = {
      id: 'invoice',
      accessorKey: 'invoiceNumber',
      enableSorting: false,
      header: t('sales.billing.creditMemos.table.invoice', 'Invoice'),
      cell: ({ row }) => row.original.invoiceId && row.original.invoiceNumber ? (
        <Link href={billingDocumentHref('invoice', row.original.invoiceId)} className="hover:underline" onClick={(event) => event.stopPropagation()}>
          {row.original.invoiceNumber}
        </Link>
      ) : dash,
    }
    const orderColumns: ColumnDef<BillingDocumentRow>[] = embedded ? [] : [
      {
        id: 'order',
        accessorKey: 'orderNumber',
        enableSorting: false,
        header: t('sales.billing.table.order', 'Order'),
        cell: ({ row }) => row.original.orderId && row.original.orderNumber ? (
          <Link href={`/backend/sales/orders/${encodeURIComponent(row.original.orderId)}`} className="hover:underline" onClick={(event) => event.stopPropagation()}>
            {row.original.orderNumber}
          </Link>
        ) : dash,
      },
      {
        id: 'customer',
        accessorKey: 'customerName',
        enableSorting: false,
        header: t('sales.billing.table.customer', 'Customer'),
        cell: ({ row }) => row.original.customerName ?? dash,
      },
    ]
    const commonColumns: ColumnDef<BillingDocumentRow>[] = [
      {
        id: 'issueDate',
        accessorKey: 'issueDate',
        header: t('sales.billing.table.issueDate', 'Issue date'),
        cell: ({ row }) => row.original.issueDate ? formatDisplayDate(row.original.issueDate, locale) ?? '—' : '—',
      },
      {
        id: 'status',
        accessorKey: 'status',
        header: t('sales.billing.table.status', 'Status'),
        cell: ({ row }) => row.original.status ?? dash,
      },
      {
        id: 'grandTotalGrossAmount',
        accessorKey: 'total',
        header: t('sales.billing.table.total', 'Total'),
        cell: ({ row }) => formatMoney(row.original.total, row.original.currencyCode),
      },
    ]
    const invoiceMoneyColumns: ColumnDef<BillingDocumentRow>[] = kind === 'invoice' ? [
      {
        id: 'credited',
        accessorKey: 'credited',
        enableSorting: false,
        header: t('sales.billing.invoices.table.credited', 'Credited'),
        cell: ({ row }) => formatMoney(row.original.credited?.amount ?? null, row.original.credited?.currencyCode ?? row.original.currencyCode),
      },
      {
        id: 'outstanding',
        accessorKey: 'outstanding',
        enableSorting: false,
        header: t('sales.billing.invoices.table.outstanding', 'Outstanding'),
        cell: ({ row }) => formatMoney(row.original.outstanding, row.original.currencyCode),
      },
    ] : []
    return [
      numberColumn,
      ...(kind === 'credit_memo' ? [invoiceColumn] : []),
      ...orderColumns,
      ...commonColumns,
      ...invoiceMoneyColumns,
    ]
  }, [embedded, formatMoney, kind, locale, t])

  const filters = React.useMemo<FilterDef[]>(() => [
    { id: 'status', label: t('sales.billing.filters.status', 'Status'), type: 'text' },
    { id: 'issueDate', label: t('sales.billing.filters.issueDate', 'Issue date'), type: 'dateRange' },
  ], [t])

  const defaultTitle = kind === 'invoice'
    ? t('sales.billing.invoices.title', 'Invoices')
    : t('sales.billing.creditMemos.title', 'Credit memos')

  return (
    <DataTable<BillingDocumentRow>
      extensionTableId={kind === 'invoice'
        ? extensionPoints.hosts.invoicesTable.tableId
        : extensionPoints.hosts.creditMemosTable.tableId}
      title={title ?? defaultTitle}
      columns={columns}
      data={rows}
      sorting={sorting}
      onSortingChange={setSorting}
      isLoading={isLoading}
      error={loadError}
      searchValue={search}
      onSearchChange={(value) => {
        setSearch(value)
        setPage(1)
      }}
      searchPlaceholder={kind === 'invoice'
        ? t('sales.billing.invoices.search', 'Search by invoice or order number…')
        : t('sales.billing.creditMemos.search', 'Search by credit memo or order number…')}
      filters={filters}
      filterValues={filterValues}
      onFiltersApply={(values) => {
        setFilterValues(values)
        setPage(1)
      }}
      onFiltersClear={() => {
        setFilterValues({})
        setPage(1)
      }}
      pagination={{ page, pageSize, total, totalPages, totalIsCapped, onPageChange: setPage }}
      refreshButton={{
        label: t('sales.billing.table.refresh', 'Refresh'),
        onRefresh: () => setRefreshToken((token) => token + 1),
        isRefreshing: isLoading,
      }}
      onRowClick={(row) => router.push(billingDocumentHref(kind, row.id))}
      emptyState={(
        <div className="py-10 text-center text-sm text-muted-foreground">
          {kind === 'invoice'
            ? t('sales.billing.invoices.empty', 'No invoices yet.')
            : t('sales.billing.creditMemos.empty', 'No credit memos yet.')}
        </div>
      )}
    />
  )
}
