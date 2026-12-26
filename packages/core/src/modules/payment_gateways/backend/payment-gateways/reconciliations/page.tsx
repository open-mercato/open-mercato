'use client'

import * as React from 'react'
import Link from 'next/link'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { isDecimalInput, toDecimal } from '@open-mercato/shared/lib/decimal'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { hasFeature } from '@open-mercato/shared/security/features'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { Page, PageBody, PageHeader } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import type { LegacyColumnDef } from '@tanstack/react-table/legacy'
import { CrudForm, type CrudField } from '@open-mercato/ui/backend/CrudForm'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { createCrud } from '@open-mercato/ui/backend/utils/crud'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { Button } from '@open-mercato/ui/primitives/button'
import type { ReconciliationRecord } from '../../../data/validators'

type Row = { id: string; transactionId: string; paymentId: string; providerKey: string; providerSessionId: string | null; gatewayPaymentId: string | null; parentDeleted: boolean; updatedAt: string; reconciliation: ReconciliationRecord }
type ResponseBody = { items: Row[]; total: number; totalPages: number; totalIsCapped?: boolean }
type FeatureCheckBody = { ok?: boolean; granted?: string[] }

export function normalizeReconciliationAmountInput(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const compact = value.trim().replace(/[\s\u00A0\u202F]+/g, '')
  if (/^[+-]?\d+,\d+$/.test(compact)) {
    return compact.replace(',', '.')
  }
  return compact
}

const RECONCILIATION_SERVER_FIELD_MAP: Record<string, string> = {
  'refund.amount': 'refundAmount',
  'refund.currencyCode': 'currencyCode',
  refundReference: 'refundReference',
  confirmedAt: 'confirmedAt',
  confirmed: 'confirmed',
}

function mapReconciliationSubmitError(err: unknown): unknown {
  if (!err || typeof err !== 'object') return err
  const record = err as {
    fieldErrors?: Record<string, unknown>
    status?: unknown
    code?: unknown
  }
  if (record.code === 'optimistic_lock_conflict') return err
  const rawFieldErrors = record.fieldErrors
  if (!rawFieldErrors || typeof rawFieldErrors !== 'object') return err
  const mappedFieldErrors: Record<string, string> = {}
  for (const [key, value] of Object.entries(rawFieldErrors)) {
    const firstMessage = typeof value === 'string'
      ? value
      : Array.isArray(value) && typeof value[0] === 'string'
        ? value[0]
        : null
    if (!firstMessage?.trim()) continue
    const formFieldId = RECONCILIATION_SERVER_FIELD_MAP[key] ?? key
    mappedFieldErrors[formFieldId] = firstMessage
  }
  if (!Object.keys(mappedFieldErrors).length) return err
  const message = err instanceof Error && err.message.trim()
    ? err.message
    : Object.values(mappedFieldErrors)[0]
  return createCrudFormError(message, mappedFieldErrors, {
    status: typeof record.status === 'number' ? record.status : undefined,
  })
}

export default function ReconciliationsPage() {
  const t = useT()
  const scopeVersion = useOrganizationScopeVersion()
  const [page, setPage] = React.useState(1)
  const [status, setStatus] = React.useState<'required' | 'resolved'>('required')
  const [rows, setRows] = React.useState<Row[]>([])
  const [total, setTotal] = React.useState(0)
  const [totalPages, setTotalPages] = React.useState(1)
  const [totalIsCapped, setTotalIsCapped] = React.useState(false)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState(false)
  const [selected, setSelected] = React.useState<Row | null>(null)
  const [canResolve, setCanResolve] = React.useState(false)
  const loadSequence = React.useRef(0)

  React.useEffect(() => {
    let cancelled = false
    async function checkRefundAccess() {
      try {
        const call = await apiCall<FeatureCheckBody>('/api/auth/feature-check', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ features: ['payment_gateways.refund'] }),
        })
        if (cancelled) return
        if (!call.ok) {
          setCanResolve(false)
          return
        }
        const granted = Array.isArray(call.result?.granted) ? call.result.granted : []
        setCanResolve(
          call.result?.ok === true || hasFeature(granted, 'payment_gateways.refund'),
        )
      } catch (err) {
        if (cancelled) return
        setCanResolve(false)
        reportTelemetryError(err, { module: 'payment_gateways', code: 'payment_gateways.reconciliation_feature_check_failed' })
      }
    }
    void checkRefundAccess()
    return () => {
      cancelled = true
    }
  }, [scopeVersion])

  const load = React.useCallback(async () => {
    const sequence = ++loadSequence.current
    setLoading(true)
    try {
      const response = await apiCall<ResponseBody>(`/api/payment_gateways/reconciliations?page=${page}&status=${status}`)
      if (sequence !== loadSequence.current) return
      const nextItems = response.ok ? response.result?.items ?? [] : []
      setError(!response.ok)
      setRows(nextItems)
      setTotal(response.result?.total ?? 0)
      setTotalPages(response.result?.totalPages ?? 1)
      setTotalIsCapped(response.result?.totalIsCapped === true)
      if (response.ok) {
        setSelected((current) => {
          if (!current) return null
          const matching = nextItems.find((item) => item.id === current.id)
          if (!matching) return null
          return matching.updatedAt === current.updatedAt && matching.reconciliation.status === current.reconciliation.status
            ? current
            : matching
        })
      }
    } catch (loadErr) {
      if (sequence !== loadSequence.current) return
      setError(true)
      setRows([])
      reportTelemetryError(loadErr, { module: 'payment_gateways', code: 'payment_gateways.reconciliation_list_failed' })
    } finally {
      if (sequence === loadSequence.current) setLoading(false)
    }
  }, [page, status])
  React.useEffect(() => { void load(); return () => { loadSequence.current += 1 } }, [load, scopeVersion])
  const columns = React.useMemo<LegacyColumnDef<Row>[]>(() => [
    { accessorKey: 'id', header: t('payment_gateways.reconciliation.operation'), meta: { truncate: true, maxWidth: '16rem' } },
    { accessorKey: 'providerKey', header: t('payment_gateways.reconciliation.provider') },
    { accessorKey: 'transactionId', header: t('payment_gateways.reconciliation.transaction'), meta: { truncate: true, maxWidth: '16rem' } },
    { accessorKey: 'providerSessionId', header: t('payment_gateways.reconciliation.providerSession'), meta: { truncate: true, maxWidth: '16rem' } },
    { id: 'amount', header: t('payment_gateways.reconciliation.amount'), cell: ({ row }) => `${row.original.reconciliation.capture.amount} ${row.original.reconciliation.capture.currencyCode}` },
    { id: 'status', header: t('payment_gateways.reconciliation.status'), cell: ({ row }) => t(`payment_gateways.reconciliation.${row.original.reconciliation.status}`) },
  ], [t])
  const fields = React.useMemo<CrudField[]>(() => [
    { id: 'refundReference', type: 'text', required: true, label: t('payment_gateways.reconciliation.refundReference') },
    { id: 'refundAmount', type: 'text', required: true, label: t('payment_gateways.reconciliation.amount') },
    { id: 'currencyCode', type: 'text', required: true, label: t('payment_gateways.reconciliation.currency') },
    { id: 'confirmedAt', type: 'text', required: true, label: t('payment_gateways.reconciliation.confirmedAt') },
    { id: 'confirmed', type: 'checkbox', required: true, label: t('payment_gateways.reconciliation.attestation') },
  ], [t])
  return <Page><PageHeader title={t('payment_gateways.reconciliation.title')} /><PageBody>
    <p className="mb-4 text-sm text-muted-foreground">{t('payment_gateways.reconciliation.description')}</p>
    <div className="mb-4 flex gap-2">
      <Button variant="outline" onClick={() => { setSelected(null); setPage(1); setStatus(status === 'required' ? 'resolved' : 'required') }}>{t(`payment_gateways.reconciliation.show${status === 'required' ? 'Resolved' : 'Required'}`)}</Button>
      <Button variant="outline" onClick={() => void load()}>{t('payment_gateways.reconciliation.refresh')}</Button>
      <Link href="/backend/payment-gateways">{t('payment_gateways.reconciliation.transactions')}</Link>
    </div>
    {loading ? <LoadingMessage label={t('payment_gateways.reconciliation.loading')} /> : error ? <ErrorMessage label={t('payment_gateways.reconciliation.loadError')} /> : <DataTable
      data={rows} columns={columns} entityId="payment_gateways:payment_operation"
      emptyState={t('payment_gateways.reconciliation.empty')}
      extensionTableId="payment_gateways.reconciliations" onRowClick={setSelected}
      pagination={{ page, pageSize: 20, total, totalPages, totalIsCapped, onPageChange: setPage }}
    />}
    {selected ? <section className="mt-6 rounded-lg border border-border p-4">
      <h2 className="mb-2 text-lg font-semibold">{selected.id}</h2>
      <p className="mb-4 text-sm">{selected.reconciliation.capture.amount} {selected.reconciliation.capture.currencyCode}</p>
      <dl className="mb-4 grid gap-2 text-sm">
        {[
          [t('payment_gateways.reconciliation.provider'), selected.providerKey],
          [t('payment_gateways.reconciliation.transaction'), selected.transactionId],
          [t('payment_gateways.reconciliation.payment'), selected.paymentId],
          [t('payment_gateways.reconciliation.providerSession'), selected.providerSessionId],
          [t('payment_gateways.reconciliation.providerPayment'), selected.gatewayPaymentId],
        ].map(([label, value]) => <div key={label}><dt className="text-muted-foreground">{label}</dt><dd className="break-all font-mono">{value ?? t('common.none')}</dd></div>)}
      </dl>
      {selected.parentDeleted ? <p className="mb-4 text-sm text-status-warning-text">{t('payment_gateways.reconciliation.deletedParent')}</p> : <Link href={`/backend/payment-gateways?transactionId=${encodeURIComponent(selected.transactionId)}`}>{t('payment_gateways.reconciliation.inspectTransaction')}</Link>}
      {selected.reconciliation.status === 'resolved' ? (
        <p>{t('payment_gateways.reconciliation.resolved')}: {selected.reconciliation.resolution?.refundReference} ({selected.reconciliation.resolution?.actorUserId})</p>
      ) : !canResolve ? (
        <p className="mt-4 text-sm text-muted-foreground">{t('payment_gateways.reconciliation.errors.forbidden')}</p>
      ) : <CrudForm
        key={selected.id} title={t('payment_gateways.reconciliation.resolve')} fields={fields}
        initialValues={{ updatedAt: selected.updatedAt, refundAmount: selected.reconciliation.capture.amount,
          currencyCode: selected.reconciliation.capture.currencyCode, confirmed: false }}
        submitLabel={t('payment_gateways.reconciliation.resolve')}
        cancelHref="/backend/payment-gateways/reconciliations"
        onSubmit={async (values) => {
          const { refundAmount, currencyCode, ...evidence } = values
          const normalizedAmount = normalizeReconciliationAmountInput(refundAmount)
          if (typeof normalizedAmount !== 'string' || !isDecimalInput(normalizedAmount)) {
            const message = t('payment_gateways.errors.amountInvalid')
            throw createCrudFormError(message, { refundAmount: message })
          }
          if (!toDecimal(normalizedAmount).gt(0)) {
            const message = t('payment_gateways.errors.amountMustBePositive')
            throw createCrudFormError(message, { refundAmount: message })
          }
          const payload = {
            ...evidence,
            refund: { amount: normalizedAmount, currencyCode },
          }
          try {
            await withScopedApiRequestHeaders(buildOptimisticLockHeader(selected.updatedAt), () => createCrud(
              `payment_gateways/reconciliations/${selected.id}/resolve`, payload,
              { errorMessage: t('payment_gateways.reconciliation.resolveError') },
            ))
          } catch (submitErr) {
            throw mapReconciliationSubmitError(submitErr)
          }
          flash(t('payment_gateways.reconciliation.resolved'), 'success')
          setSelected(null)
          await load()
        }}
      />}
    </section> : null}
  </PageBody></Page>
}
