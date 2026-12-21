"use client"

import * as React from 'react'
import Link from 'next/link'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall, apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { SectionHeader } from '@open-mercato/ui/backend/SectionHeader'
import { CrudForm, type CrudField } from '@open-mercato/ui/backend/CrudForm'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { Button } from '@open-mercato/ui/primitives/button'
import { StatusBadge, type StatusMap } from '@open-mercato/ui/primitives/status-badge'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from '@open-mercato/ui/primitives/dialog'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { useDialogKeyHandler } from '@open-mercato/ui/hooks/useDialogKeyHandler'
import { emitSalesDocumentDataRefresh, subscribeSalesDocumentDataRefresh } from '../../../lib/frontend/documentDataEvents'
import { formatPriceWithCurrency } from '../../../components/PriceWithCurrency'
import { useSalesDocumentMutation } from '../../../components/documents/useSalesDocumentMutation'
import type { SalesOrderRecurrenceStatus } from '../../../lib/recurrence'
import { formatRecurrenceDate, formatRecurrenceSchedule } from '../../../lib/recurrenceLabel'
import {
  RecurrenceFields,
  createRecurrenceDraft,
  resolveRecurrenceDraft,
  type RecurrenceDraft,
  type RecurrenceValue,
} from '../../../components/documents/RecurrenceFields'
import { CancelRecurrenceDialog } from './CancelRecurrenceDialog'
import { billingDocumentHref } from '../../../components/billing/billingDocumentRows'
import {
  formatPeriodRange,
  isLiveRecurrenceStatus,
  lastServedDay,
  readErrorDetails,
  resolveBilledState,
  resolveBillingEndsOn,
  translateRecurringError,
  type RecurrenceDetail,
  type RecurringPeriodRow,
} from './recurrenceDetail'

type RecurrenceRecord = RecurrenceValue & {
  endsOn: string | null
  nextInvoiceOn: string | null
  status: SalesOrderRecurrenceStatus | null
  locked: boolean
}

type DocumentRecord = {
  id: string
  updatedAt?: string | null
  recurrence?: RecurrenceRecord | null
  canManageRecurrence?: boolean
}

type WidgetContext = { kind?: 'order' | 'quote' }

type FormValues = { id: string; updatedAt: string | null; recurrence: RecurrenceDraft }

const STATUS_VARIANTS: StatusMap<SalesOrderRecurrenceStatus> = {
  scheduled: 'info',
  active: 'success',
  cancelling: 'warning',
  completed: 'neutral',
  cancelled: 'neutral',
}

const STATUS_FALLBACKS: Record<SalesOrderRecurrenceStatus, string> = {
  scheduled: 'Scheduled',
  active: 'Active',
  cancelling: 'Cancelling',
  completed: 'Completed',
  cancelled: 'Cancelled',
}

const COLLAPSED_PERIOD_COUNT = 6

type DetailState = { detail: RecurrenceDetail | null; loading: boolean; error: string | null }

function useRecurrenceDetail(orderId: string | null, enabled: boolean) {
  const t = useT()
  const [state, setState] = React.useState<DetailState>({ detail: null, loading: false, error: null })
  const requestRef = React.useRef(0)

  const load = React.useCallback(async () => {
    const requestId = ++requestRef.current
    if (!orderId || !enabled) {
      setState({ detail: null, loading: false, error: null })
      return
    }
    setState((previous) => ({ ...previous, loading: true, error: null }))
    try {
      const call = await apiCall<RecurrenceDetail>(`/api/sales/orders/${encodeURIComponent(orderId)}/recurrence`)
      if (requestId !== requestRef.current) return
      if (call.ok && call.result) {
        setState({ detail: call.result, loading: false, error: null })
      } else if (call.status === 404) {
        setState({ detail: null, loading: false, error: null })
      } else {
        const error = translateRecurringError(readErrorDetails(call.result, call.status), t)
        setState((previous) => ({ ...previous, loading: false, error }))
      }
    } catch (failure) {
      if (requestId !== requestRef.current) return
      const error = translateRecurringError(readErrorDetails(failure), t)
      setState((previous) => ({ ...previous, loading: false, error }))
    }
  }, [enabled, orderId, t])

  React.useEffect(() => {
    void load()
  }, [load])

  React.useEffect(() => {
    if (!orderId || !enabled) return
    return subscribeSalesDocumentDataRefresh((detail) => {
      if (detail.documentId === orderId) void load()
    })
  }, [enabled, load, orderId])

  return { ...state, reload: load }
}

export default function RecurrenceSectionWidget({
  context,
  data,
}: InjectionWidgetComponentProps<WidgetContext, DocumentRecord>) {
  const t = useT()
  const locale = useLocale()
  const [dialogOpen, setDialogOpen] = React.useState(false)
  const [draftEnabled, setDraftEnabled] = React.useState(Boolean(data?.recurrence))
  const confirmingRemovalRef = React.useRef(false)
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const dialogContentRef = React.useRef<HTMLDivElement | null>(null)
  const dialogTitleRef = React.useRef<HTMLHeadingElement | null>(null)
  const kind = context?.kind === 'quote' ? 'quote' : 'order'
  const recurrence = data?.recurrence ?? null
  const locked = recurrence?.locked === true
  const canEditSchedule = data?.canManageRecurrence === true && !locked
  const runDocumentMutation = useSalesDocumentMutation(kind, data?.id)
  const [cancelOpen, setCancelOpen] = React.useState(false)
  const [showAllPeriods, setShowAllPeriods] = React.useState(false)
  const recurrenceDetail = useRecurrenceDetail(data?.id ?? null, kind === 'order' && Boolean(recurrence))
  const detail = recurrenceDetail.detail
  const status = detail?.recurrence.status ?? recurrence?.status ?? null
  const nextInvoiceOn = detail ? detail.recurrence.nextInvoiceOn : recurrence?.nextInvoiceOn ?? null
  const showNextInvoice = Boolean(nextInvoiceOn) && (status === null || isLiveRecurrenceStatus(status))
  const billingEndsOn = status === 'cancelling' ? lastServedDay(detail?.recurrence.cancelEffectiveOn) : null
  const endsOn = resolveBillingEndsOn(status, recurrence?.endsOn, detail?.recurrence.cancelEffectiveOn)
  const showSchedulerBanner = Boolean(detail)
    && isLiveRecurrenceStatus(status)
    && (detail?.schedulerAvailable === false || detail?.scheduleActive === false)
  const canCancelRecurrence = Boolean(detail?.canCancel) && isLiveRecurrenceStatus(status)

  const handleCancelled = React.useCallback(() => {
    setCancelOpen(false)
    if (data?.id) emitSalesDocumentDataRefresh({ documentId: data.id, kind })
  }, [data?.id, kind])

  const handleDialogOpenChange = React.useCallback(
    (nextOpen: boolean) => {
      if (nextOpen) {
        setDraftEnabled(Boolean(recurrence))
      }
      setDialogOpen(nextOpen)
    },
    [recurrence],
  )

  const fields = React.useMemo<CrudField[]>(
    () => [
      {
        id: 'recurrence',
        label: '',
        type: 'custom',
        component: ({ value, setValue, error }) => {
          const draft = (value as RecurrenceDraft | undefined) ?? createRecurrenceDraft()
          const resolved = error ? resolveRecurrenceDraft(draft) : null
          return (
            <RecurrenceFields
              value={draft}
              onChange={async (next) => {
                if (recurrence && draft.enabled && !next.enabled) {
                  if (confirmingRemovalRef.current) return
                  confirmingRemovalRef.current = true
                  try {
                    const confirmed = await confirm({
                      title: t('sales.recurring.section.confirmRemoval', 'Remove the recurring schedule?'),
                      description: t('sales.recurring.section.removalDescription', 'Saving will remove the schedule and switch to one-time billing.'),
                      confirmText: t('sales.recurring.section.remove', 'Remove schedule'),
                      variant: 'destructive',
                    })
                    if (!confirmed) return
                  } finally {
                    confirmingRemovalRef.current = false
                  }
                }
                setDraftEnabled(next.enabled)
                setValue(next)
              }}
              errors={resolved && !resolved.ok ? resolved.fieldErrors : undefined}
            />
          )
        },
      },
    ],
    [confirm, recurrence, t],
  )

  const initialValues = React.useMemo<FormValues | null>(
    () =>
      data?.id
        ? { id: data.id, updatedAt: data.updatedAt ?? null, recurrence: createRecurrenceDraft(recurrence) }
        : null,
    [data?.id, data?.updatedAt, recurrence],
  )

  const handleSubmit = React.useCallback(
    async (values: Record<string, unknown>) => {
      if (!data?.id || !canEditSchedule) return
      const resolved = resolveRecurrenceDraft(values.recurrence as RecurrenceDraft | undefined)
      if (!resolved.ok) {
        const firstError = Object.values(resolved.fieldErrors)[0] ?? 'sales.recurring.errors.invalid'
        const message = t(firstError, t('sales.recurring.errors.invalid', 'Check the recurring schedule.'))
        throw createCrudFormError(message, { recurrence: message })
      }
      const payload = { id: data.id, recurrence: resolved.recurrence }
      await runDocumentMutation(
        () =>
          apiCallOrThrow(
            kind === 'order' ? '/api/sales/orders' : '/api/sales/quotes',
            {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            },
            { errorMessage: t('sales.recurring.section.saveError', 'Failed to save the recurring schedule.') },
          ),
        payload,
      )
      flash(t('sales.recurring.section.saved', 'Recurring schedule saved.'), 'success')
      setDialogOpen(false)
      emitSalesDocumentDataRefresh({ documentId: data.id, kind })
    },
    [canEditSchedule, data?.id, kind, runDocumentMutation, t],
  )

  const submitForm = React.useCallback(() => dialogContentRef.current?.querySelector('form')?.requestSubmit(), [])
  const handleKeyDown = useDialogKeyHandler({ onConfirm: submitForm })

  if (!data?.id) return null

  return (
    <div className="space-y-3 rounded-lg border bg-card p-4 shadow-sm" data-testid="sales-recurrence-section">
      <SectionHeader title={t('sales.recurring.section.title', 'Recurring billing')} />
      {recurrence ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium" data-testid="sales-recurrence-schedule">
              {formatRecurrenceSchedule(recurrence, t, locale)}
            </span>
            {status ? (
              <span data-testid="sales-recurrence-status">
                <StatusBadge variant={STATUS_VARIANTS[status]} dot>
                  {billingEndsOn
                    ? t('sales.recurring.status.cancellingUntil', 'Cancelling — billing ends {date}', { date: formatRecurrenceDate(billingEndsOn, locale) })
                    : t(`sales.recurring.status.${status}`, STATUS_FALLBACKS[status])}
                </StatusBadge>
              </span>
            ) : null}
          </div>
          {showSchedulerBanner ? (
            <Alert status="warning" data-testid="sales-recurrence-scheduler-banner">
              <AlertDescription>
                {t('sales.recurring.section.schedulerInactive', 'Automatic invoicing is not active. Until the schedule is active, invoices are issued only by running the mercato sales run-recurring-invoicing command.')}
              </AlertDescription>
            </Alert>
          ) : null}
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
            {showNextInvoice && nextInvoiceOn ? (
              <>
                <dt className="text-muted-foreground">{t('sales.recurring.section.nextInvoice', 'Next invoice')}</dt>
                <dd data-testid="sales-recurrence-next-invoice">{formatRecurrenceDate(nextInvoiceOn, locale)}</dd>
              </>
            ) : null}
            <dt className="text-muted-foreground">{t('sales.recurring.section.endsOn', 'Ends on')}</dt>
            <dd data-testid="sales-recurrence-ends-on">
              {endsOn
                ? formatRecurrenceDate(endsOn, locale)
                : t('sales.recurring.form.noEnd', 'No end date')}
            </dd>
            {detail ? (
              <>
                <dt className="text-muted-foreground">{t('sales.recurring.section.outstanding', 'Outstanding across invoices')}</dt>
                <dd data-testid="sales-recurrence-outstanding">
                  {formatPriceWithCurrency(detail.outstanding.amount, detail.outstanding.currencyCode, '—', locale)}
                </dd>
              </>
            ) : null}
          </dl>
          {recurrenceDetail.loading && !detail ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground" data-testid="sales-recurrence-detail-loading">
              <Spinner size="sm" />
              <span>{t('sales.recurring.section.loadingDetail', 'Loading billing periods…')}</span>
            </div>
          ) : null}
          {recurrenceDetail.error ? (
            <Alert status="error" data-testid="sales-recurrence-detail-error">
              <AlertDescription>{recurrenceDetail.error}</AlertDescription>
            </Alert>
          ) : null}
          {detail ? (
            <RecurringPeriodsList
              periods={detail.periods}
              canViewInvoices={detail.canViewInvoices === true}
              canViewCreditMemos={detail.canViewCreditMemos === true}
              showAll={showAllPeriods}
              onToggleShowAll={() => setShowAllPeriods((value) => !value)}
            />
          ) : null}
          {locked ? (
            <p className="text-sm text-muted-foreground">
              {t('sales.recurring.section.locked', 'Invoices have been issued, so this schedule can no longer change.')}
            </p>
          ) : null}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          {kind === 'order'
            ? t('sales.recurring.section.emptyOrder', 'This order is billed once.')
            : t('sales.recurring.section.emptyQuote', 'This quote is billed once.')}
        </p>
      )}
      {canEditSchedule ? (
        <Dialog open={dialogOpen} onOpenChange={handleDialogOpenChange}>
          <DialogTrigger asChild>
            <Button type="button" variant="outline" data-testid="sales-recurrence-edit">
              {recurrence
                ? t('sales.recurring.section.edit', 'Edit schedule')
                : t('sales.recurring.section.setUp', 'Set up recurring billing')}
            </Button>
          </DialogTrigger>
          <DialogContent
            className="sm:max-w-2xl"
            onKeyDown={(event) => {
              if (confirmingRemovalRef.current) return
              handleKeyDown(event)
            }}
            onEscapeKeyDown={(event) => {
              if (confirmingRemovalRef.current) {
                event.preventDefault()
              }
            }}
            onInteractOutside={(event) => {
              const target = event.detail.originalEvent.target as HTMLElement | null
              if (
                confirmingRemovalRef.current
                || target?.closest('dialog')
                || target?.closest('[data-radix-popper-content-wrapper]')
              ) {
                event.preventDefault()
              }
            }}
            onOpenAutoFocus={(event) => {
              if (!dialogTitleRef.current) return
              event.preventDefault()
              dialogTitleRef.current.focus()
            }}
            ref={dialogContentRef}
          >
            <DialogHeader>
              <DialogTitle ref={dialogTitleRef} tabIndex={-1}>
                {t('sales.recurring.section.dialogTitle', 'Recurring schedule')}
              </DialogTitle>
            </DialogHeader>
            {initialValues ? (
              <CrudForm<FormValues>
                embedded
                disableInitialFocus
                fields={fields}
                initialValues={initialValues}
                submitLabel={
                  recurrence && !draftEnabled
                    ? t('sales.recurring.section.remove', 'Remove schedule')
                    : t('sales.recurring.section.save', 'Save schedule')
                }
                onSubmit={handleSubmit}
              />
            ) : null}
          </DialogContent>
        </Dialog>
      ) : null}
      {canCancelRecurrence && detail && data.id ? (
        <>
          <Button
            type="button"
            variant="destructive"
            onClick={() => setCancelOpen(true)}
            data-testid="sales-recurrence-cancel"
          >
            {t('sales.recurring.cancel.open', 'Cancel recurring order')}
          </Button>
          <CancelRecurrenceDialog
            open={cancelOpen}
            onOpenChange={setCancelOpen}
            orderId={data.id}
            detail={detail}
            runDocumentMutation={runDocumentMutation}
            onCancelled={handleCancelled}
            onStale={recurrenceDetail.reload}
          />
        </>
      ) : null}
      {ConfirmDialogElement}
    </div>
  )
}

function RecurringPeriodsList({
  periods,
  canViewInvoices,
  canViewCreditMemos,
  showAll,
  onToggleShowAll,
}: {
  periods: RecurringPeriodRow[]
  canViewInvoices: boolean
  canViewCreditMemos: boolean
  showAll: boolean
  onToggleShowAll: () => void
}) {
  const t = useT()
  const locale = useLocale()
  const sorted = React.useMemo(() => [...periods].sort((left, right) => right.periodIndex - left.periodIndex), [periods])
  const visible = showAll ? sorted : sorted.slice(0, COLLAPSED_PERIOD_COUNT)

  return (
    <div className="space-y-2">
      <h4 className="text-sm font-medium">{t('sales.recurring.periods.title', 'Billing periods')}</h4>
      {sorted.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('sales.recurring.periods.empty', 'No invoices issued yet.')}</p>
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border text-sm" data-testid="sales-recurrence-periods">
          {visible.map((period) => {
            const billed = resolveBilledState(period.billedFactor)
            return (
              <li
                key={period.periodIndex}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                data-testid={`sales-recurrence-period-${period.periodIndex}`}
              >
                <span>{formatPeriodRange(period.periodStart, period.periodEnd, t, locale)}</span>
                <span className="flex flex-wrap items-center gap-2">
                  {billed === 'skipped' ? (
                    <StatusBadge variant="neutral">{t('sales.recurring.periods.skipped', 'Skipped')}</StatusBadge>
                  ) : (
                    canViewInvoices && period.invoiceId && period.invoiceNumber ? (
                      <Link
                        href={billingDocumentHref('invoice', period.invoiceId)}
                        className="font-medium hover:underline"
                        data-testid={`sales-recurrence-period-${period.periodIndex}-invoice`}
                      >
                        {period.invoiceNumber}
                      </Link>
                    ) : (
                      <span className="font-medium">
                        {period.invoiceNumber ?? t('sales.recurring.periods.invoiceFallback', 'the issued invoice')}
                      </span>
                    )
                  )}
                  {billed === 'prorated' ? (
                    <StatusBadge variant="info">{t('sales.recurring.periods.prorated', 'Prorated')}</StatusBadge>
                  ) : null}
                  {period.creditMemoId ? (
                    canViewCreditMemos && period.creditMemoNumber ? (
                      <Link
                        href={billingDocumentHref('credit_memo', period.creditMemoId)}
                        className="text-muted-foreground hover:underline"
                        data-testid={`sales-recurrence-period-${period.periodIndex}-credit-memo`}
                      >
                        {t('sales.recurring.periods.credited', 'Credited by {number}', { number: period.creditMemoNumber })}
                      </Link>
                    ) : (
                      <span className="text-muted-foreground">
                        {t('sales.recurring.periods.credited', 'Credited by {number}', {
                          number: period.creditMemoNumber ?? t('sales.recurring.periods.creditMemoFallback', 'a credit memo'),
                        })}
                      </span>
                    )
                  ) : null}
                </span>
              </li>
            )
          })}
        </ul>
      )}
      {sorted.length > COLLAPSED_PERIOD_COUNT ? (
        <Button type="button" variant="ghost" size="sm" onClick={onToggleShowAll} data-testid="sales-recurrence-periods-toggle">
          {showAll
            ? t('sales.recurring.periods.showFewer', 'Show fewer')
            : t('sales.recurring.periods.showAll', 'Show all {count}', { count: sorted.length })}
        </Button>
      ) : null}
    </div>
  )
}
