"use client"

import * as React from 'react'
import Link from 'next/link'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { FormHeader } from '@open-mercato/ui/backend/forms'
import { ErrorMessage, LoadingMessage, RecordNotFoundState } from '@open-mercato/ui/backend/detail'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { InjectionSpot } from '@open-mercato/ui/backend/injection/InjectionSpot'
import { resolveExtensionPointPattern } from '@open-mercato/shared/modules/widgets/extension-points'
import { extensionPoints } from '@open-mercato/core/modules/sales/extension-points'
import { Card, CardContent, CardHeader, CardTitle } from '@open-mercato/ui/primitives/card'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@open-mercato/ui/primitives/table'
import { formatDisplayDate } from '@open-mercato/ui/primitives/date-format'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { formatPriceWithCurrency } from '../PriceWithCurrency'
import {
  creditMemoDetailSchema,
  invoiceDetailSchema,
  type CreditMemoDetail,
  type InvoiceDetail,
} from '../../lib/billingDocumentSchemas'
import { billingDocumentHref, type BillingDocumentKind } from './billingDocumentRows'

const logger = createLogger('sales').child({ component: 'billing-document-detail' })

type Money = { amount: string; currencyCode: string }

type LoadState<TData> =
  | { status: 'loading' }
  | { status: 'notFound' }
  | { status: 'error' }
  | { status: 'ready'; data: TData }

export type BillingDocumentDetailData =
  | { kind: 'invoice'; detail: InvoiceDetail }
  | { kind: 'credit_memo'; detail: CreditMemoDetail }

export type BillingDocumentExtensionContext = {
  kind: BillingDocumentKind
  documentId: string
  record: InvoiceDetail | CreditMemoDetail
  canManage: boolean
  organizationId: string
  tenantId: string
  reload: () => void
}

function listHref(kind: BillingDocumentKind): string {
  return kind === 'invoice' ? '/backend/sales/invoices' : '/backend/sales/credit-memos'
}

function useBillingDocument(kind: BillingDocumentKind, id: string | undefined) {
  const scopeVersion = useOrganizationScopeVersion()
  const [state, setState] = React.useState<LoadState<BillingDocumentDetailData>>({ status: 'loading' })
  const [reloadToken, setReloadToken] = React.useState(0)
  const reload = React.useCallback(() => setReloadToken((token) => token + 1), [])
  const replaceData = React.useCallback((data: BillingDocumentDetailData) => setState({ status: 'ready', data }), [])

  React.useEffect(() => {
    if (!id) {
      setState({ status: 'notFound' })
      return
    }
    const controller = new AbortController()
    setState((current) => (current.status === 'ready' ? current : { status: 'loading' }))
    const endpoint = kind === 'invoice' ? '/api/sales/invoices' : '/api/sales/credit-memos'
    apiCall<unknown>(`${endpoint}/${encodeURIComponent(id)}`, { signal: controller.signal })
      .then((response) => {
        if (controller.signal.aborted) return
        if (response.status === 404) {
          setState({ status: 'notFound' })
          return
        }
        if (!response.ok) throw new Error(`[internal] billing document request failed with ${response.status}`)
        if (kind === 'invoice') {
          setState({ status: 'ready', data: { kind, detail: invoiceDetailSchema.parse(response.result) } })
        } else {
          setState({ status: 'ready', data: { kind, detail: creditMemoDetailSchema.parse(response.result) } })
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return
        logger.error('Billing document detail failed', { kind, err })
        reportTelemetryError(err, { module: 'sales', code: 'sales.billing_document_detail_failed' })
        setState({ status: 'error' })
      })
    return () => controller.abort()
  }, [id, kind, scopeVersion, reloadToken])

  return { state, reload, replaceData }
}

export function BillingDocumentDetailPage({ kind, id }: { kind: BillingDocumentKind; id: string | undefined }) {
  const t = useT()
  const { state, reload, replaceData } = useBillingDocument(kind, id)
  const backLabel = kind === 'invoice'
    ? t('sales.billing.invoices.detail.back', 'Back to invoices')
    : t('sales.billing.creditMemos.detail.back', 'Back to credit memos')

  let content: React.ReactNode
  if (state.status === 'loading') {
    content = <LoadingMessage label={t('sales.billing.detail.loading', 'Loading document…')} />
  } else if (state.status === 'notFound') {
    content = (
      <RecordNotFoundState
        label={t('sales.billing.errors.notFound', 'Document not found.')}
        backHref={listHref(kind)}
        backLabel={backLabel}
      />
    )
  } else if (state.status === 'error') {
    content = <ErrorMessage label={t('sales.billing.errors.unexpected', 'Something went wrong. Try again.')} />
  } else {
    content = (
      <BillingDocumentDetailView
        data={state.data}
        backLabel={backLabel}
        onDataChange={replaceData}
        onReload={reload}
      />
    )
  }

  return (
    <Page>
      <PageBody>{content}</PageBody>
    </Page>
  )
}

function DetailRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm">{children}</dd>
    </div>
  )
}

export type BillingDocumentDetailViewProps = {
  data: BillingDocumentDetailData
  backLabel: string
  onDataChange?: (data: BillingDocumentDetailData) => void
  onReload?: () => void
}

export function BillingDocumentDetailView({ data, backLabel, onDataChange, onReload }: BillingDocumentDetailViewProps) {
  const t = useT()
  const locale = useLocale()
  const formatMoney = (money: Money | null | undefined) =>
    money ? formatPriceWithCurrency(money.amount, money.currencyCode, '—', locale) : '—'
  const formatDate = (value: string | null | undefined) => (value ? formatDisplayDate(value, locale) ?? '—' : '—')
  const dash = <span className="text-muted-foreground">—</span>

  const { kind } = data
  const header = data.kind === 'invoice' ? data.detail.invoice : data.detail.creditMemo
  const number = data.kind === 'invoice' ? data.detail.invoice.invoiceNumber : data.detail.creditMemo.creditMemoNumber
  const { order, recurringPeriod, lines } = data.detail

  const totals: Array<{ id: string; label: string; value: Money }> = data.kind === 'invoice'
    ? [
        { id: 'subtotalNet', label: t('sales.billing.detail.totals.subtotalNet', 'Subtotal (net)'), value: data.detail.totals.subtotalNet },
        { id: 'discount', label: t('sales.billing.detail.totals.discount', 'Discount'), value: data.detail.totals.discount },
        { id: 'tax', label: t('sales.billing.detail.totals.tax', 'Tax'), value: data.detail.totals.tax },
        { id: 'grandTotalGross', label: t('sales.billing.detail.totals.grandTotalGross', 'Total'), value: data.detail.totals.grandTotalGross },
        { id: 'credited', label: t('sales.billing.detail.totals.credited', 'Credited'), value: data.detail.totals.credited },
        { id: 'paid', label: t('sales.billing.detail.totals.paid', 'Paid'), value: data.detail.totals.paid },
        { id: 'outstanding', label: t('sales.billing.detail.totals.outstanding', 'Outstanding'), value: data.detail.totals.outstanding },
      ]
    : [
        { id: 'subtotalNet', label: t('sales.billing.detail.totals.subtotalNet', 'Subtotal (net)'), value: data.detail.totals.subtotalNet },
        { id: 'tax', label: t('sales.billing.detail.totals.tax', 'Tax'), value: data.detail.totals.tax },
        { id: 'grandTotalGross', label: t('sales.billing.detail.totals.grandTotalGross', 'Total'), value: data.detail.totals.grandTotalGross },
      ]

  return (
    <div className="flex flex-col gap-6">
      <FormHeader
        mode="detail"
        backHref={listHref(kind)}
        backLabel={backLabel}
        entityTypeLabel={kind === 'invoice'
          ? t('sales.billing.invoices.detail.entity', 'Invoice')
          : t('sales.billing.creditMemos.detail.entity', 'Credit memo')}
        title={number}
        statusBadge={(
          <div className="flex flex-wrap items-center gap-2">
            {header.status ? <StatusBadge variant="neutral">{header.status}</StatusBadge> : null}
            {recurringPeriod ? (
              <StatusBadge variant="info">
                {t('sales.billing.detail.recurringPeriod', 'Billing period {index}: {start} – {end}', {
                  index: recurringPeriod.periodIndex + 1,
                  start: formatDate(recurringPeriod.periodStart),
                  end: formatDate(recurringPeriod.periodEnd),
                })}
              </StatusBadge>
            ) : null}
          </div>
        )}
      />

      <BillingDocumentHeaderSpot data={data} onDataChange={onDataChange} onReload={onReload} />

      <Card>
        <CardHeader>
          <CardTitle>{t('sales.billing.detail.summary', 'Summary')}</CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <DetailRow label={t('sales.billing.table.order', 'Order')}>
              {order ? (
                <Link href={`/backend/sales/orders/${encodeURIComponent(order.id)}`} className="hover:underline">
                  {order.orderNumber}
                </Link>
              ) : dash}
            </DetailRow>
            <DetailRow label={t('sales.billing.table.customer', 'Customer')}>
              {order?.customerName ?? dash}
            </DetailRow>
            <DetailRow label={t('sales.billing.table.issueDate', 'Issue date')}>
              {formatDate(header.issueDate)}
            </DetailRow>
            {data.kind === 'invoice' ? (
              <DetailRow label={t('sales.billing.detail.dueDate', 'Due date')}>
                {formatDate(data.detail.invoice.dueDate)}
              </DetailRow>
            ) : (
              <DetailRow label={t('sales.billing.creditMemos.table.invoice', 'Invoice')}>
                {data.detail.invoice ? (
                  <Link href={billingDocumentHref('invoice', data.detail.invoice.id)} className="hover:underline">
                    {data.detail.invoice.invoiceNumber}
                  </Link>
                ) : dash}
              </DetailRow>
            )}
            {data.kind === 'credit_memo' ? (
              <DetailRow label={t('sales.billing.detail.reason', 'Reason')}>
                {data.detail.creditMemo.reason ?? dash}
              </DetailRow>
            ) : null}
          </dl>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t('sales.billing.detail.lines', 'Lines')}</CardTitle>
        </CardHeader>
        <CardContent>
          {lines.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('sales.billing.detail.noLines', 'No lines.')}</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('sales.billing.detail.lineColumns.item', 'Item')}</TableHead>
                  <TableHead className="text-right">{t('sales.billing.detail.lineColumns.quantity', 'Quantity')}</TableHead>
                  <TableHead className="text-right">{t('sales.billing.detail.lineColumns.unitPrice', 'Unit price (net)')}</TableHead>
                  <TableHead className="text-right">{t('sales.billing.detail.lineColumns.taxRate', 'Tax rate')}</TableHead>
                  <TableHead className="text-right">{t('sales.billing.detail.lineColumns.totalGross', 'Total (gross)')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {lines.map((line) => (
                  <TableRow key={line.id}>
                    <TableCell>
                      <div className="flex flex-col">
                        <span className="font-medium">{line.name ?? line.description ?? line.kind}</span>
                        {line.sku ? <span className="text-xs text-muted-foreground">{line.sku}</span> : null}
                      </div>
                    </TableCell>
                    <TableCell className="text-right">
                      {line.quantity}{line.quantityUnit ? ` ${line.quantityUnit}` : ''}
                    </TableCell>
                    <TableCell className="text-right">{formatMoney(line.unitPriceNet)}</TableCell>
                    <TableCell className="text-right">{`${line.taxRate}%`}</TableCell>
                    <TableCell className="text-right">{formatMoney(line.totalGross)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>{t('sales.billing.detail.totals.title', 'Totals')}</CardTitle>
          </CardHeader>
          <CardContent>
            <dl className="flex flex-col gap-2">
              {totals.map((row) => (
                <div key={row.id} className="flex items-center justify-between gap-4 text-sm" data-testid={`billing-total-${row.id}`}>
                  <dt className="text-muted-foreground">{row.label}</dt>
                  <dd className="font-medium">{formatMoney(row.value)}</dd>
                </div>
              ))}
            </dl>
          </CardContent>
        </Card>

        {data.kind === 'invoice' ? (
          <Card>
            <CardHeader>
              <CardTitle>{t('sales.billing.creditMemos.title', 'Credit memos')}</CardTitle>
            </CardHeader>
            <CardContent>
              {data.detail.creditMemos.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t('sales.billing.creditMemos.empty', 'No credit memos yet.')}</p>
              ) : (
                <ul className="flex flex-col gap-2">
                  {data.detail.creditMemos.map((memo) => (
                    <li key={memo.id} className="flex items-center justify-between gap-4 text-sm">
                      <Link href={billingDocumentHref('credit_memo', memo.id)} className="font-medium hover:underline">
                        {memo.creditMemoNumber}
                      </Link>
                      <span className="text-muted-foreground">{formatDate(memo.issueDate)}</span>
                      <span>{formatMoney(memo.total)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        ) : null}
      </div>
    </div>
  )
}

const noop = () => undefined

function BillingDocumentHeaderSpot({
  data,
  onDataChange,
  onReload,
}: Pick<BillingDocumentDetailViewProps, 'data' | 'onDataChange' | 'onReload'>) {
  const header = data.kind === 'invoice' ? data.detail.invoice : data.detail.creditMemo
  const reload = onReload ?? noop
  const context = React.useMemo<BillingDocumentExtensionContext>(() => ({
    kind: data.kind,
    documentId: header.id,
    record: data.detail,
    canManage: data.detail.canManage,
    organizationId: header.organizationId,
    tenantId: header.tenantId,
    reload,
  }), [data, header, reload])
  const handleDataChange = React.useCallback((next: InvoiceDetail | CreditMemoDetail) => {
    if (!onDataChange) return
    if (data.kind === 'invoice') onDataChange({ kind: 'invoice', detail: next as InvoiceDetail })
    else onDataChange({ kind: 'credit_memo', detail: next as CreditMemoDetail })
  }, [data.kind, onDataChange])

  return (
    <InjectionSpot<BillingDocumentExtensionContext, InvoiceDetail | CreditMemoDetail>
      spotId={resolveExtensionPointPattern(extensionPoints.hosts.billingDocumentHeader.pattern, { kind: data.kind })}
      context={context}
      data={data.detail}
      onDataChange={handleDataChange}
    />
  )
}
