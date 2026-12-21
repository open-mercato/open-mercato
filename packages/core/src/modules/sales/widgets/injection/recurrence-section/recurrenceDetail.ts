import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import {
  addDays,
  compareIsoDates,
  isIsoDate,
  periodBounds,
  type SalesOrderRecurrenceStatus,
  type SalesRecurrenceFrequency,
  type SalesRecurringCancelSettlement,
} from '../../../lib/recurrence'
import { formatRecurrenceDate } from '../../../lib/recurrenceLabel'

export type RecurringMoney = { amount: string; currencyCode: string }

export type RecurringPeriodRow = {
  periodIndex: number
  periodStart: string
  periodEnd: string
  billedFactor: string
  invoiceId: string | null
  invoiceNumber: string | null
  creditMemoId: string | null
  creditMemoNumber: string | null
}

export type RecurrenceDetail = {
  recurrence: {
    frequency: SalesRecurrenceFrequency
    startsOn: string
    anchorDay: number | null
    periodCount: number | null
    endsOn: string | null
    nextInvoiceOn: string | null
    status: SalesOrderRecurrenceStatus
    scheduleVersion: number
    nextPeriodIndex: number
    cancelEffectiveOn: string | null
    cancelSettlement: SalesRecurringCancelSettlement | null
    cancelRequestedAt: string | null
    creditMemoIds: string[]
  }
  periods: RecurringPeriodRow[]
  outstanding: RecurringMoney
  canCancel: boolean
  canViewInvoices?: boolean
  canViewCreditMemos?: boolean
  defaultCancelSettlement?: SalesRecurringCancelSettlement
  schedulerAvailable: boolean
  scheduleActive: boolean
}

export type CancelPreview = {
  effectiveOn: string
  settlement: SalesRecurringCancelSettlement
  finalPeriod: {
    periodIndex: number
    periodStart: string
    periodEnd: string
    daysUsed: number
    daysInPeriod: number
    factor: string | number
  } | null
  creditMemos: Array<{
    invoiceId: string
    invoiceNumber: string | null
    periodIndex: number
    factor: string | number
    total: RecurringMoney
  }>
  prorateNextInvoice: { periodIndex: number; factor: string | number } | null
  skipPeriods: number[]
  resultingStatus: 'cancelling' | 'cancelled'
  scheduleVersion: number
}

export const LIVE_RECURRENCE_STATUSES: readonly SalesOrderRecurrenceStatus[] = ['scheduled', 'active', 'cancelling']

export function isLiveRecurrenceStatus(status: SalesOrderRecurrenceStatus | null | undefined): boolean {
  return status != null && LIVE_RECURRENCE_STATUSES.includes(status)
}

export function lastServedDay(effectiveOn: string | null | undefined): string | null {
  if (!effectiveOn || !isIsoDate(effectiveOn)) return null
  return addDays(effectiveOn, -1)
}

export function resolveBillingEndsOn(
  status: SalesOrderRecurrenceStatus | null | undefined,
  scheduleEndsOn: string | null | undefined,
  cancelEffectiveOn: string | null | undefined,
): string | null {
  const scheduleEnd = scheduleEndsOn && isIsoDate(scheduleEndsOn) ? scheduleEndsOn : null
  const cancelEnd = status === 'cancelling' || status === 'cancelled' ? lastServedDay(cancelEffectiveOn) : null
  if (!cancelEnd) return scheduleEnd
  if (!scheduleEnd) return cancelEnd
  return compareIsoDates(cancelEnd, scheduleEnd) < 0 ? cancelEnd : scheduleEnd
}

export function formatPeriodRange(start: string, end: string, t: TranslateWithFallbackFn, locale?: string): string {
  return t('sales.recurring.periods.range', '{start} – {end}', {
    start: formatRecurrenceDate(start, locale),
    end: formatRecurrenceDate(end, locale),
  })
}

export function resolvePeriodBounds(
  detail: RecurrenceDetail,
  periodIndex: number,
  preview?: CancelPreview | null,
): { start: string; end: string } | null {
  const ledgerRow = detail.periods.find((period) => period.periodIndex === periodIndex)
  if (ledgerRow) return { start: ledgerRow.periodStart, end: ledgerRow.periodEnd }
  if (preview?.finalPeriod && preview.finalPeriod.periodIndex === periodIndex) {
    return { start: preview.finalPeriod.periodStart, end: preview.finalPeriod.periodEnd }
  }
  try {
    return periodBounds(
      {
        frequency: detail.recurrence.frequency,
        startsOn: detail.recurrence.startsOn,
        anchorDay: detail.recurrence.anchorDay,
        periodCount: detail.recurrence.periodCount,
      },
      periodIndex,
    )
  } catch {
    return null
  }
}

export type BilledState = 'skipped' | 'prorated' | 'full'

export function resolveBilledState(billedFactor: string): BilledState {
  const factor = Number(billedFactor)
  if (!Number.isFinite(factor) || factor <= 0) return 'skipped'
  if (factor < 1) return 'prorated'
  return 'full'
}

type ErrorDetails = { status: number | null; code: string | null; message: string | null }

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

export function readErrorDetails(value: unknown, status?: number | null): ErrorDetails {
  const record = readRecord(value)
  const rawStatus = status ?? record?.status
  return {
    status: typeof rawStatus === 'number' ? rawStatus : null,
    code: typeof record?.code === 'string' ? record.code : null,
    message: typeof record?.error === 'string' && record.error.trim().length
      ? record.error
      : value instanceof Error && value.message && !value.message.startsWith('[internal]')
        ? value.message
        : null,
  }
}

const ERROR_MESSAGES: Record<string, [string, string]> = {
  recurring_order_stale: ['sales.recurring.errors.recurring_order_stale', 'The recurring schedule changed since you opened it. Refresh and try again.'],
  recurring_order_cancel_later: ['sales.recurring.errors.recurring_order_cancel_later', 'A cancellation is already pending. You can only move it to an earlier date.'],
  recurring_order_already_cancelled: ['sales.recurring.errors.recurring_order_already_cancelled', 'This recurring order is already cancelled.'],
  recurring_order_finished: ['sales.recurring.errors.recurring_order_finished', 'This recurring order has no remaining billing to cancel.'],
}

export function translateRecurringError(details: ErrorDetails, t: TranslateWithFallbackFn): string {
  const known = details.code ? ERROR_MESSAGES[details.code] : undefined
  if (known) return t(known[0], known[1])
  if (details.status === 422) return t('sales.recurring.errors.invalidEffectiveOn', 'Enter a valid effective date.')
  if (details.message) return details.message
  if (details.status === 400) return t('sales.recurring.errors.invalidRequest', 'The request is not valid.')
  return t('sales.recurring.errors.unexpected', 'Something went wrong. Try again.')
}
