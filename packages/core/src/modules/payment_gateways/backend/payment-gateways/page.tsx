"use client"
import * as React from 'react'
import Link from 'next/link'
import type { CaptureResult } from '@open-mercato/shared/modules/payment_gateways/types'
import { useUrlSearchState } from '@open-mercato/ui/backend/hooks/useUrlSearchState'
import { extensionPoints } from '@open-mercato/core/modules/payment_gateways/extension-points'
import { useSearchParams } from 'next/navigation'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import type { SortingState } from '@tanstack/react-table'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { Page, PageHeader, PageBody } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { JsonDisplay } from '@open-mercato/ui/backend/JsonDisplay'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { InjectionSpot } from '@open-mercato/ui/backend/injection/InjectionSpot'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { apiCall, apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import type { MoneyInput } from '@open-mercato/shared/lib/money'
import { formatLocaleDecimalInput } from '@open-mercato/shared/lib/number'
import { hasFeature } from '@open-mercato/shared/security/features'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Button } from '@open-mercato/ui/primitives/button'
import { Card, CardContent, CardHeader, CardTitle } from '@open-mercato/ui/primitives/card'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { LogList, type LogListEntry } from '@open-mercato/ui/backend/LogList'
import { CreditCard, HandCoins, RefreshCw, Webhook } from 'lucide-react'
import { MANUAL_RESULT_NOT_APPLIED_CODE } from '@open-mercato/core/modules/payment_gateways/lib/log-codes'

type TransactionRow = {
  id: string
  paymentId: string
  providerKey: string
  providerSessionId?: string | null
  gatewayPaymentId?: string | null
  gatewayRefundId?: string | null
  unifiedStatus: string
  gatewayStatus?: string | null
  amount: string
  currencyCode: string
  redirectUrl?: string | null
  lastWebhookAt?: string | null
  lastPolledAt?: string | null
  createdAt: string | null
  updatedAt: string | null
}

type TransactionLogEntry = {
  id: string
  integrationId: string
  runId?: string | null
  scopeEntityType?: string | null
  scopeEntityId?: string | null
  level: 'info' | 'warn' | 'error'
  message: string
  code?: string | null
  payload?: Record<string, unknown> | null
  createdAt: string | null
}

type PaymentReconciliationOperation = {
  operationId: string
  action: string
  settledStatus: string | null
  resultStatus: string | null
  updatedAt: string | null
}

type TransactionDetail = {
  transaction: {
    id: string
    paymentId: string
    providerKey: string
    providerSessionId?: string | null
    gatewayPaymentId?: string | null
    gatewayRefundId?: string | null
    unifiedStatus: string
    gatewayStatus?: string | null
    redirectUrl?: string | null
    amount: string
    currencyCode: string
    captured?: MoneyInput | null
    refundable?: MoneyInput | null
    gatewayMetadata?: Record<string, unknown> | null
    webhookLog?: Array<{
      eventType: string
      receivedAt: string
      idempotencyKey: string
      unifiedStatus: string
      processed: boolean
    }> | null
    lastWebhookAt?: string | null
    lastPolledAt?: string | null
    expiresAt?: string | null
    createdAt: string | null
    updatedAt: string | null
  }
  logs: TransactionLogEntry[]
  reconciliationOperations?: PaymentReconciliationOperation[]
}

type TransactionsResponse = {
  items: TransactionRow[]
  total: number
  page: number
  pageSize: number
  totalPages: number
  totalIsCapped?: boolean
}

const STATUS_STYLES: Record<string, string> = {
  pending: 'bg-slate-100 text-slate-800',
  authorized: 'bg-blue-100 text-blue-800',
  captured: 'bg-green-100 text-green-800',
  partially_captured: 'bg-emerald-100 text-emerald-800',
  refunded: 'bg-amber-100 text-amber-800',
  partially_refunded: 'bg-orange-100 text-orange-800',
  cancelled: 'bg-zinc-200 text-zinc-900',
  failed: 'bg-red-100 text-red-800',
  expired: 'bg-neutral-200 text-neutral-900',
  unknown: 'bg-purple-100 text-purple-800',
}

function formatDateTime(value: string | null | undefined, locale: string): string {
  if (!value) return '—'
  return formatDisplayDateTime(value, locale) ?? value
}

function formatAmount(value: string, currencyCode: string): string {
  const amount = Number(value)
  if (Number.isNaN(amount)) return `${value} ${currencyCode}`
  try {
    return new Intl.NumberFormat(undefined, {
      style: 'currency',
      currency: currencyCode,
    }).format(amount)
  } catch {
    return `${amount.toFixed(2)} ${currencyCode}`
  }
}

function formatRecordedAmount(money: MoneyInput | null | undefined, locale: string | undefined, unavailable: string): string {
  return money ? `${formatLocaleDecimalInput(money.amount, locale)} ${money.currencyCode}` : unavailable
}

function formatTypeLabel(value: string): string {
  return value
    .split('_')
    .filter(Boolean)
    .map((part) => part[0]?.toUpperCase() + part.slice(1))
    .join(' ')
}

function formatLogDetailLabel(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .split(' ')
    .filter(Boolean)
    .map((part) => part[0]?.toUpperCase() + part.slice(1))
    .join(' ')
}

function isPrimitiveLogValue(value: unknown): value is string | number | boolean | null {
  return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

function splitLogPayload(payload: Record<string, unknown> | null | undefined) {
  if (!payload) {
    return {
      inlineEntries: [] as Array<[string, string | number | boolean | null]>,
      nestedEntries: [] as Array<[string, unknown]>,
    }
  }

  const inlineEntries: Array<[string, string | number | boolean | null]> = []
  const nestedEntries: Array<[string, unknown]> = []
  Object.entries(payload).forEach(([key, value]) => {
    if (isPrimitiveLogValue(value)) {
      inlineEntries.push([key, value])
      return
    }
    nestedEntries.push([key, value])
  })
  return { inlineEntries, nestedEntries }
}

function DetailStat({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="rounded-lg border bg-muted/30 px-4 py-3">
      <div className="text-overline font-medium uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className="mt-1 text-sm font-medium">{value}</div>
    </div>
  )
}

export default function PaymentTransactionsPage() {
  const t = useT()
  const locale = useLocale()
  const { payload: chromePayload } = useBackendChrome()
  const canManagePayments = hasFeature(chromePayload?.grantedFeatures, 'payment_gateways.manage')
  const canCapturePayments = hasFeature(chromePayload?.grantedFeatures, 'payment_gateways.capture')
  const searchParams = useSearchParams()
  const scopeVersion = useOrganizationScopeVersion()
  const [rows, setRows] = React.useState<TransactionRow[]>([])
  const [page, setPage] = React.useState(1)
  const [total, setTotal] = React.useState(0)
  const [totalPages, setTotalPages] = React.useState(1)
  const [totalIsCapped, setTotalIsCapped] = React.useState(false)
  const [search, setSearch] = useUrlSearchState()
  const [filterValues, setFilterValues] = React.useState<FilterValues>({})
  const [sorting, setSorting] = React.useState<SortingState>([])
  const [isLoading, setIsLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [selectedId, setSelectedId] = React.useState<string | null>(null)
  const [detail, setDetail] = React.useState<TransactionDetail | null>(null)
  const [isLoadingDetail, setIsLoadingDetail] = React.useState(false)
  const [detailError, setDetailError] = React.useState<string | null>(null)
  const [isRefreshingStatus, setIsRefreshingStatus] = React.useState(false)
  const [isCapturing, setIsCapturing] = React.useState(false)
  const { runMutation } = useGuardedMutation<{
    entityType: string
    entityId?: string
  }>({
    contextId: 'payment_gateways:transactions-detail',
  })
  const noneLabel = t('common.none', 'None')
  const unavailableAmount = t('payment_gateways.transactions.detail.summary.amountUnavailable', 'Unavailable')
  const requestedTransactionId = React.useMemo(() => {
    const raw = searchParams.get('transactionId')
    return raw && raw.trim().length > 0 ? raw.trim() : null
  }, [searchParams])

  const formatLogPrimitiveValue = React.useCallback((value: string | number | boolean | null): string => {
    if (value === null) return noneLabel
    if (typeof value === 'boolean') return value ? t('common.yes', 'Yes') : t('common.no', 'No')
    return String(value)
  }, [noneLabel, t])

  const loadRows = React.useCallback(async () => {
    setIsLoading(true)
    const params = new URLSearchParams({
      page: String(page),
      pageSize: '20',
    })
    const selectedSort = sorting[0]
    if (selectedSort) {
      params.set('sortField', selectedSort.id)
      params.set('sortDir', selectedSort.desc ? 'desc' : 'asc')
    }
    if (search.trim()) params.set('search', search.trim())
    if (typeof filterValues.providerKey === 'string' && filterValues.providerKey) {
      params.set('providerKey', filterValues.providerKey)
    }
    if (typeof filterValues.status === 'string' && filterValues.status) {
      params.set('status', filterValues.status)
    }
    const fallback: TransactionsResponse = { items: [], total: 0, page, pageSize: 20, totalPages: 1 }
    const call = await apiCall<TransactionsResponse>(`/api/payment_gateways/transactions?${params.toString()}`, undefined, { fallback })
    if (call.ok && call.result) {
      setLoadError(null)
      setRows(Array.isArray(call.result.items) ? call.result.items : [])
      setTotal(call.result.total ?? 0)
      setTotalPages(call.result.totalPages ?? 1)
      setTotalIsCapped(call.result?.totalIsCapped === true)
    } else {
      const message = t('payment_gateways.transactions.error.load', 'Failed to load payment transactions')
      flash(message, 'error')
      setLoadError(message)
      setRows([])
      setTotal(0)
      setTotalPages(1)
    }
    setIsLoading(false)
  }, [filterValues.providerKey, filterValues.status, page, search, sorting, t])

  const loadDetail = React.useCallback(async (transactionId: string) => {
    setIsLoadingDetail(true)
    setDetailError(null)
    const call = await apiCall<TransactionDetail>(`/api/payment_gateways/transactions/${encodeURIComponent(transactionId)}`, undefined, { fallback: null })
    if (call.ok && call.result) {
      setDetail(call.result)
    } else {
      setDetail(null)
      setDetailError(t('payment_gateways.transactions.error.loadDetail', 'Failed to load transaction details'))
    }
    setIsLoadingDetail(false)
  }, [t])

  React.useEffect(() => {
    void loadRows()
  }, [loadRows, scopeVersion])

  React.useEffect(() => {
    if (!selectedId) {
      setDetail(null)
      setDetailError(null)
      return
    }
    void loadDetail(selectedId)
  }, [loadDetail, selectedId])

  React.useEffect(() => {
    setSelectedId((current) => (current && rows.some((row) => row.id === current) ? current : null))
  }, [rows])

  React.useEffect(() => {
    if (!requestedTransactionId) return
    if (!rows.some((row) => row.id === requestedTransactionId)) return
    setSelectedId(requestedTransactionId)
  }, [requestedTransactionId, rows])

  const handleFiltersApply = React.useCallback((values: FilterValues) => {
    const next: FilterValues = {}
    Object.entries(values).forEach(([key, value]) => {
      if (typeof value === 'string' && value.trim()) next[key] = value
    })
    setFilterValues(next)
    setPage(1)
  }, [])

  const handleFiltersClear = React.useCallback(() => {
    setFilterValues({})
    setPage(1)
  }, [])

  const handleRefreshStatus = React.useCallback(async () => {
    if (!selectedId) return
    setIsRefreshingStatus(true)
    try {
      await runMutation({
        operation: async () => {
          await apiCallOrThrow('/api/payment_gateways/status', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ transactionId: selectedId }),
          })
        },
        context: {
          entityType: 'payment_gateways:gateway_transaction',
          entityId: selectedId,
        },
        mutationPayload: { transactionId: selectedId },
      })
      await Promise.all([
        loadRows(),
        loadDetail(selectedId),
      ])
      flash(t('payment_gateways.transactions.success.refreshStatus', 'Transaction status refreshed'), 'success')
    } catch (error) {
      const message = error instanceof Error && error.message
        ? error.message
        : t('payment_gateways.transactions.error.refreshStatus', 'Failed to refresh transaction status')
      flash(message, 'error')
    } finally {
      setIsRefreshingStatus(false)
    }
  }, [loadDetail, loadRows, runMutation, selectedId, t])

  const handleCapturePayment = React.useCallback(async () => {
    if (!selectedId) return
    setIsCapturing(true)
    let reconciliationRequired = false
    try {
      await runMutation({
        operation: async () => {
          const completion = await apiCallOrThrow<CaptureResult>('/api/payment_gateways/capture', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ transactionId: selectedId }),
          })
          reconciliationRequired = Boolean(completion.result?.reconciliation)
        },
        context: {
          entityType: 'payment_gateways:gateway_transaction',
          entityId: selectedId,
        },
        mutationPayload: { transactionId: selectedId },
      })
      await Promise.all([
        loadRows(),
        loadDetail(selectedId),
      ])
      if (reconciliationRequired) {
        flash(t('payment_gateways.reconciliation.actionRequired'), 'warning')
      } else {
        flash(t('payment_gateways.transactions.success.capture', 'Payment captured'), 'success')
      }
    } catch (error) {
      const message = error instanceof Error && error.message
        ? error.message
        : t('payment_gateways.transactions.error.capture', 'Failed to capture payment')
      flash(message, 'error')
    } finally {
      setIsCapturing(false)
    }
  }, [loadDetail, loadRows, runMutation, selectedId, t])

  const providerOptions = React.useMemo(() => {
    const values = Array.from(new Set(rows.map((row) => row.providerKey).filter(Boolean))).sort((a, b) => a.localeCompare(b))
    return values.map((value) => ({
      label: formatTypeLabel(value),
      value,
    }))
  }, [rows])

  const filters = React.useMemo<FilterDef[]>(() => [
    {
      id: 'providerKey',
      type: 'select',
      label: t('payment_gateways.transactions.filters.provider', 'Provider'),
      options: [
        { label: t('payment_gateways.transactions.filters.allProviders', 'All providers'), value: '' },
        ...providerOptions,
      ],
    },
    {
      id: 'status',
      type: 'select',
      label: t('payment_gateways.transactions.filters.status', 'Status'),
      options: [
        { label: t('payment_gateways.transactions.filters.allStatuses', 'All statuses'), value: '' },
        { label: t('payment_gateways.status.pending', 'Pending'), value: 'pending' },
        { label: t('payment_gateways.status.authorized', 'Authorized'), value: 'authorized' },
        { label: t('payment_gateways.status.captured', 'Captured'), value: 'captured' },
        { label: t('payment_gateways.status.partially_captured', 'Partially Captured'), value: 'partially_captured' },
        { label: t('payment_gateways.status.refunded', 'Refunded'), value: 'refunded' },
        { label: t('payment_gateways.status.partially_refunded', 'Partially Refunded'), value: 'partially_refunded' },
        { label: t('payment_gateways.status.cancelled', 'Cancelled'), value: 'cancelled' },
        { label: t('payment_gateways.status.failed', 'Failed'), value: 'failed' },
        { label: t('payment_gateways.status.expired', 'Expired'), value: 'expired' },
        { label: t('payment_gateways.status.unknown', 'Unknown'), value: 'unknown' },
      ],
    },
  ], [providerOptions, t])

  const columns = React.useMemo<ColumnDef<TransactionRow>[]>(() => [
    {
      accessorKey: 'paymentId',
      enableSorting: false,
      header: t('payment_gateways.transactions.columns.paymentId', 'Payment'),
      cell: ({ row }) => (
        <div className="space-y-1">
          <div className="font-medium">{row.original.paymentId}</div>
          <div className="text-xs text-muted-foreground">{row.original.id}</div>
        </div>
      ),
      meta: { maxWidth: '20rem' },
    },
    {
      accessorKey: 'providerKey',
      enableSorting: true,
      header: t('payment_gateways.transactions.columns.provider', 'Provider'),
      cell: ({ row }) => (
        <div className="flex items-center gap-2">
          <CreditCard className="h-4 w-4 text-muted-foreground" />
          <span>{formatTypeLabel(row.original.providerKey)}</span>
        </div>
      ),
    },
    {
      accessorKey: 'unifiedStatus',
      enableSorting: true,
      header: t('payment_gateways.transactions.columns.status', 'Status'),
      cell: ({ row }) => (
        <Badge variant="secondary" className={STATUS_STYLES[row.original.unifiedStatus] ?? ''}>
          {t(`payment_gateways.status.${row.original.unifiedStatus}`, formatTypeLabel(row.original.unifiedStatus))}
        </Badge>
      ),
    },
    {
      accessorKey: 'amount',
      enableSorting: true,
      header: t('payment_gateways.transactions.columns.amount', 'Amount'),
      cell: ({ row }) => formatAmount(row.original.amount, row.original.currencyCode),
    },
    {
      accessorKey: 'providerSessionId',
      enableSorting: false,
      header: t('payment_gateways.transactions.columns.session', 'Session'),
      cell: ({ row }) => (
        <span className="font-mono text-xs text-muted-foreground">
          {row.original.providerSessionId ?? '—'}
        </span>
      ),
      meta: { maxWidth: '18rem', truncate: true },
    },
    {
      accessorKey: 'updatedAt',
      enableSorting: true,
      header: t('payment_gateways.transactions.columns.updatedAt', 'Updated'),
      cell: ({ row }) => formatDateTime(row.original.updatedAt, locale),
    },
  ], [locale, t])

  const selectedSummary = React.useMemo(
    () => rows.find((row) => row.id === selectedId) ?? null,
    [rows, selectedId],
  )
  const canCaptureSelected = React.useMemo(() => {
    const status = detail?.transaction.unifiedStatus ?? selectedSummary?.unifiedStatus ?? null
    return status === 'authorized'
  }, [detail?.transaction.unifiedStatus, selectedSummary?.unifiedStatus])

  return (
    <Page>
      <PageHeader
        title={t('payment_gateways.transactions.title', 'Payment Transactions')}
        description={t('payment_gateways.transactions.description', 'Track all payment-gateway transactions, inspect webhook activity, and review provider logs from one place.')}
      />
      <PageBody className="space-y-6">
        <Link href="/backend/payment-gateways/reconciliations" className="text-sm underline">{t('payment_gateways.reconciliation.title')}</Link>
        <DataTable
          stickyActionsColumn
          title={t('payment_gateways.transactions.tableTitle', 'Transactions')}
          titleHeadingLevel={2}
          columns={columns}
          data={rows}
          sortable
          manualSorting
          sorting={sorting}
          onSortingChange={(nextSorting) => { setSorting(nextSorting.slice(0, 1)); setPage(1) }}
          filters={filters}
          filterValues={filterValues}
          onFiltersApply={handleFiltersApply}
          onFiltersClear={handleFiltersClear}
          searchValue={search}
          onSearchChange={(value) => { setSearch(value); setPage(1) }}
          searchPlaceholder={t('payment_gateways.transactions.searchPlaceholder', 'Search by payment, transaction, session, or gateway id')}
          perspective={{ tableId: extensionPoints.hosts.transactionsTable.tableId }}
          pagination={{ page, pageSize: 20, total, totalPages, totalIsCapped, onPageChange: setPage }}
          isLoading={isLoading}
          error={loadError}
          onRowClick={(row) => setSelectedId((current) => current === row.id ? null : row.id)}
          rowActions={(row) => (
            <RowActions items={[
              {
                id: 'details',
                label: selectedId === row.id
                  ? t('payment_gateways.transactions.actions.hideDetails', 'Hide details')
                  : t('payment_gateways.transactions.actions.showDetails', 'Show details'),
                onSelect: () => setSelectedId((current) => current === row.id ? null : row.id),
              },
            ]} />
          )}
        />

        {selectedId ? (
          <Card>
            <CardHeader className="gap-4 sm:flex-row sm:items-start sm:justify-between">
              <div className="space-y-1">
                <CardTitle>{t('payment_gateways.transactions.detail.title', 'Transaction details')}</CardTitle>
                {selectedSummary ? (
                  <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                    <span>{selectedSummary.paymentId}</span>
                    <span>•</span>
                    <span>{formatTypeLabel(selectedSummary.providerKey)}</span>
                    <Badge variant="secondary" className={STATUS_STYLES[selectedSummary.unifiedStatus] ?? ''}>
                      {t(`payment_gateways.status.${selectedSummary.unifiedStatus}`, formatTypeLabel(selectedSummary.unifiedStatus))}
                    </Badge>
                  </div>
                ) : null}
              </div>
              {canManagePayments ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void handleRefreshStatus()}
                  disabled={isRefreshingStatus || isLoadingDetail || isCapturing}
                >
                  {isRefreshingStatus ? <Spinner className="mr-2 h-4 w-4" /> : <RefreshCw className="mr-2 h-4 w-4" />}
                  {t('payment_gateways.transactions.actions.refreshStatus', 'Refresh status')}
                </Button>
              ) : null}
              {canCapturePayments && canCaptureSelected ? (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void handleCapturePayment()}
                  disabled={isRefreshingStatus || isLoadingDetail || isCapturing}
                >
                  {isCapturing ? <Spinner className="mr-2 h-4 w-4" /> : <HandCoins className="mr-2 h-4 w-4" />}
                  {t('payment_gateways.transactions.actions.capture', 'Capture payment')}
                </Button>
              ) : null}
            </CardHeader>
            <CardContent className="space-y-6">
              {isLoadingDetail ? <LoadingMessage label={t('payment_gateways.transactions.detail.loading', 'Loading transaction details')} /> : null}
              {!isLoadingDetail && detailError ? <ErrorMessage label={detailError} /> : null}
              {!isLoadingDetail && !detailError && detail ? (
                <>
                  {detail.reconciliationOperations && detail.reconciliationOperations.length > 0 ? (
                    <Alert status="warning" style="lighter" size="default" data-testid="reconciliation-alert">
                      <AlertTitle>
                        {t('payment_gateways.transactions.detail.reconciliation.title', 'Reconciliation required')}
                      </AlertTitle>
                      <AlertDescription className="space-y-2">
                        <p>
                          {t(
                            'payment_gateways.transactions.detail.reconciliation.description',
                            'A manual provider operation completed after this transaction moved to an incompatible status. Review the provider dashboard and reconcile the transaction.',
                          )}
                        </p>
                        <ul className="list-disc space-y-1 pl-5">
                          {detail.reconciliationOperations.map((operation) => {
                            const actionLabel = operation.action === 'capture'
                              ? t('payment_gateways.transactions.operationAction.capture', 'Capture')
                              : operation.action === 'refund'
                                ? t('payment_gateways.transactions.operationAction.refund', 'Refund')
                                : operation.action === 'cancel'
                                  ? t('payment_gateways.transactions.operationAction.cancel', 'Cancel')
                                  : formatTypeLabel(operation.action)
                            const resultStatusLabel = operation.resultStatus
                              ? t(`payment_gateways.status.${operation.resultStatus}`, formatTypeLabel(operation.resultStatus))
                              : noneLabel
                            const settledStatusLabel = operation.settledStatus
                              ? t(`payment_gateways.status.${operation.settledStatus}`, formatTypeLabel(operation.settledStatus))
                              : noneLabel
                            return (
                              <li key={operation.operationId} className="break-all">
                                {t(
                                  'payment_gateways.transactions.detail.reconciliation.item',
                                  'Operation {operationId} ({action}): provider returned {resultStatus} while transaction status was {settledStatus}',
                                  {
                                    operationId: operation.operationId,
                                    action: actionLabel,
                                    resultStatus: resultStatusLabel,
                                    settledStatus: settledStatusLabel,
                                  },
                                )}
                              </li>
                            )
                          })}
                        </ul>
                      </AlertDescription>
                    </Alert>
                  ) : null}

                  <div className="grid gap-4 lg:grid-cols-4">
                    <DetailStat
                      label={t('payment_gateways.transactions.detail.summary.status', 'Status')}
                      value={(
                        <Badge variant="secondary" className={STATUS_STYLES[detail.transaction.unifiedStatus] ?? ''}>
                          {t(`payment_gateways.status.${detail.transaction.unifiedStatus}`, formatTypeLabel(detail.transaction.unifiedStatus))}
                        </Badge>
                      )}
                    />
                    <DetailStat
                      label={t('payment_gateways.transactions.detail.summary.gatewayStatus', 'Gateway status')}
                      value={detail.transaction.gatewayStatus ?? noneLabel}
                    />
                    <DetailStat
                      label={t('payment_gateways.transactions.detail.summary.amount', 'Amount')}
                      value={formatAmount(detail.transaction.amount, detail.transaction.currencyCode)}
                    />
                    <DetailStat
                      label={t('payment_gateways.transactions.detail.summary.captured', 'Captured amount')}
                      value={formatRecordedAmount(detail.transaction.captured, locale, unavailableAmount)}
                    />
                    <DetailStat
                      label={t('payment_gateways.transactions.detail.summary.refundable', 'Refundable amount')}
                      value={formatRecordedAmount(detail.transaction.refundable, locale, unavailableAmount)}
                    />
                    <DetailStat
                      label={t('payment_gateways.transactions.detail.summary.provider', 'Provider')}
                      value={formatTypeLabel(detail.transaction.providerKey)}
                    />
                  </div>

                  <div className="grid gap-6 xl:grid-cols-[minmax(0,1.2fr)_minmax(0,0.8fr)]">
                    <div className="space-y-6">
                      <section className="space-y-3">
                        <h3 className="text-sm font-semibold">{t('payment_gateways.transactions.detail.identifiers', 'Identifiers')}</h3>
                        <dl className="grid gap-3 md:grid-cols-2">
                          {[
                            [t('payment_gateways.transactions.columns.transactionId', 'Transaction ID'), detail.transaction.id],
                            [t('payment_gateways.transactions.columns.paymentId', 'Payment ID'), detail.transaction.paymentId],
                            [t('payment_gateways.transactions.columns.session', 'Session ID'), detail.transaction.providerSessionId ?? '—'],
                            [t('payment_gateways.transactions.columns.gatewayPaymentId', 'Gateway payment ID'), detail.transaction.gatewayPaymentId ?? '—'],
                            [t('payment_gateways.transactions.columns.gatewayRefundId', 'Gateway refund ID'), detail.transaction.gatewayRefundId ?? '—'],
                            [t('payment_gateways.transactions.columns.redirectUrl', 'Redirect URL'), detail.transaction.redirectUrl ?? '—'],
                            [t('payment_gateways.transactions.columns.createdAt', 'Created at'), formatDateTime(detail.transaction.createdAt, locale)],
                            [t('payment_gateways.transactions.columns.updatedAt', 'Updated at'), formatDateTime(detail.transaction.updatedAt, locale)],
                            [t('payment_gateways.transactions.columns.lastWebhookAt', 'Last webhook'), formatDateTime(detail.transaction.lastWebhookAt, locale)],
                            [t('payment_gateways.transactions.columns.lastPolledAt', 'Last poll'), formatDateTime(detail.transaction.lastPolledAt, locale)],
                          ].map(([label, value]) => (
                            <div key={label} className="rounded-lg border bg-muted/30 px-4 py-3">
                              <dt className="text-overline font-medium uppercase tracking-wide text-muted-foreground">{label}</dt>
                              <dd className="mt-1 break-all text-sm">{value}</dd>
                            </div>
                          ))}
                        </dl>
                      </section>

                      <section className="space-y-3">
                        <div className="flex items-center gap-2">
                          <Webhook className="h-4 w-4 text-muted-foreground" />
                          <h3 className="text-sm font-semibold">{t('payment_gateways.transactions.detail.webhooks', 'Webhook activity')}</h3>
                        </div>
                        {detail.transaction.webhookLog && detail.transaction.webhookLog.length > 0 ? (
                          <div className="overflow-hidden rounded-lg border">
                            <table className="w-full text-sm">
                              <thead>
                                <tr className="border-b bg-muted/50">
                                  <th className="px-4 py-2 text-left font-medium">{t('payment_gateways.transactions.columns.eventType', 'Event')}</th>
                                  <th className="px-4 py-2 text-left font-medium">{t('payment_gateways.transactions.columns.status', 'Status')}</th>
                                  <th className="px-4 py-2 text-left font-medium">{t('payment_gateways.transactions.columns.processed', 'Processed')}</th>
                                  <th className="px-4 py-2 text-left font-medium">{t('payment_gateways.transactions.columns.receivedAt', 'Received')}</th>
                                </tr>
                              </thead>
                              <tbody>
                                {detail.transaction.webhookLog.map((entry) => (
                                  <tr key={`${entry.idempotencyKey}:${entry.receivedAt}`} className="border-b last:border-0">
                                    <td className="px-4 py-2 font-medium">{entry.eventType}</td>
                                    <td className="px-4 py-2">
                                      <Badge variant="secondary" className={STATUS_STYLES[entry.unifiedStatus] ?? ''}>
                                        {t(`payment_gateways.status.${entry.unifiedStatus}`, formatTypeLabel(entry.unifiedStatus))}
                                      </Badge>
                                    </td>
                                    <td className="px-4 py-2">{entry.processed ? t('common.yes', 'Yes') : t('common.no', 'No')}</td>
                                    <td className="px-4 py-2 text-muted-foreground">{formatDateTime(entry.receivedAt, locale)}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        ) : (
                          <p className="text-sm text-muted-foreground">{t('payment_gateways.transactions.detail.webhooksEmpty', 'No webhook events have been recorded for this transaction yet.')}</p>
                        )}
                      </section>

                      <section className="space-y-3">
                        <h3 className="text-sm font-semibold">{t('payment_gateways.transactions.detail.logs', 'Gateway logs')}</h3>
                        <LogList
                          entries={detail.logs.map<LogListEntry>((log) => {
                            const metadataEntries = [
                              [t('payment_gateways.transactions.log.time', 'Time'), formatDateTime(log.createdAt, locale)],
                              [t('payment_gateways.transactions.log.level', 'Level'), t(`payment_gateways.transactions.level.${log.level}`, log.level)],
                              [t('payment_gateways.transactions.log.code', 'Code'), log.code ?? null],
                              [t('payment_gateways.transactions.log.runId', 'Run ID'), log.runId ?? null],
                              [t('payment_gateways.transactions.log.entityType', 'Entity Type'), log.scopeEntityType ?? null],
                              [t('payment_gateways.transactions.log.entityId', 'Entity ID'), log.scopeEntityId ?? null],
                            ].filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].trim().length > 0)
                            const { inlineEntries, nestedEntries } = splitLogPayload(log.payload)
                            const localizedMessage = log.code === MANUAL_RESULT_NOT_APPLIED_CODE
                              ? t('payment_gateways.transactions.log.manualResultNotApplied', 'Provider payment operation completed. Reconciliation required.')
                              : log.message

                            return {
                              id: log.id,
                              time: formatDateTime(log.createdAt, locale),
                              level: log.level,
                              levelLabel: t(`payment_gateways.transactions.level.${log.level}`, log.level),
                              message: localizedMessage,
                              body: (
                                <div className="space-y-4">
                                  {metadataEntries.length > 0 ? (
                                    <dl className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                                      {metadataEntries.map(([label, value]) => (
                                        <div key={label} className="rounded-md border bg-muted/30 px-3 py-2">
                                          <dt className="text-overline font-medium uppercase tracking-wide text-muted-foreground">{label}</dt>
                                          <dd className="mt-1 break-all text-sm">{value}</dd>
                                        </div>
                                      ))}
                                    </dl>
                                  ) : null}
                                  {inlineEntries.length > 0 ? (
                                    <dl className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                                      {inlineEntries.map(([key, value]) => (
                                        <div key={key} className="rounded-md border bg-muted/30 px-3 py-2">
                                          <dt className="text-overline font-medium uppercase tracking-wide text-muted-foreground">{formatLogDetailLabel(key)}</dt>
                                          <dd className="mt-1 break-words text-sm">{formatLogPrimitiveValue(value)}</dd>
                                        </div>
                                      ))}
                                    </dl>
                                  ) : null}
                                  {nestedEntries.map(([key, value]) => (
                                    <JsonDisplay
                                      key={key}
                                      data={value}
                                      title={formatLogDetailLabel(key)}
                                      defaultExpanded
                                      maxInitialDepth={1}
                                      theme="dark"
                                      maxHeight="16rem"
                                      className="p-4"
                                    />
                                  ))}
                                </div>
                              ),
                            }
                          })}
                          emptyMessage={t('payment_gateways.transactions.detail.logsEmpty', 'No transaction-scoped logs are available yet.')}
                        />
                      </section>
                    </div>

                    <div className="space-y-4">
                      <JsonDisplay
                        data={detail.transaction.gatewayMetadata ?? {}}
                        title={t('payment_gateways.transactions.detail.gatewayMetadata', 'Gateway metadata')}
                        defaultExpanded
                        maxInitialDepth={1}
                        theme="dark"
                        maxHeight="24rem"
                        className="p-4"
                      />
                      <InjectionSpot
                        spotId={extensionPoints.hosts.transactionsAfter.spotId}
                        context={{ selectedPaymentId: detail.transaction.paymentId }}
                      />
                    </div>
                  </div>
                </>
              ) : null}
            </CardContent>
          </Card>
        ) : null}
      </PageBody>
    </Page>
  )
}
