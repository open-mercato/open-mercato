import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'

type Translate = TranslateFn

/** Date and time in the schedule's own zone, with the zone named, like the Cadence column. */
export function formatScheduleTime(value: string | null | undefined, timezone: string | null | undefined, locale: string): string | null {
  if (!value) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  const timeZone = timezone || 'UTC'
  try {
    const text = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(date)
    return `${text} (${timeZone})`
  } catch {
    return date.toLocaleString(locale)
  }
}


/** Outcome of the latest run, e.g. "Delivered" or "Failed: the owner can no longer run the report". */
export function describeLastRunOutcome(row: { lastRunStatus?: string | null; lastErrorCode?: string | null }, t: Translate): string | null {
  switch (row.lastRunStatus) {
    case 'completed':
      return t('reports.schedules.list.lastRun.completed', 'Delivered')
    case 'skipped':
      return t('reports.schedules.list.lastRun.skipped', 'Condition not met, not sent')
    case 'running':
    case 'pending':
      return t('reports.schedules.list.lastRun.running', 'Running')
    case 'failed':
    case 'cancelled':
      return row.lastErrorCode
        ? t('reports.schedules.list.lastRun.failed', 'Failed: {reason}', {
            reason: t(`reports.notifications.schedule_failed.reasons.${row.lastErrorCode}`, row.lastErrorCode),
          })
        : t('reports.schedules.list.lastRun.failedNoReason', 'Failed')
    default:
      return null
  }
}

/** Why a schedule is off or retrying after failures; null when it is healthy. */
export function describeFailureState(row: { enabled: boolean; failureCount: number | null | undefined }, t: Translate): string | null {
  const count = row.failureCount ?? 0
  if (count <= 0) return null
  if (!row.enabled) {
    return count === 1
      ? t('reports.schedules.list.disabledAfterFailure', 'Disabled after a failed run')
      : t('reports.schedules.list.disabledAfterFailures', 'Disabled after {count} failed runs in a row', { count: String(count) })
  }
  return t('reports.schedules.list.retrying', '{count} failed in a row, retrying', { count: String(count) })
}

/** Codes PUT answers when a schedule cannot be enabled, with their English fallback text. */
export const ENABLE_ERROR_CODES: Record<string, string> = {
  REPORT_SCHEDULE_OWNER_CANNOT_RUN: 'The schedule owner can no longer run this report. Give them access to it before enabling the schedule.',
  REPORT_SCHEDULE_OWNER_NOT_ADMIN: 'The schedule owner is no longer a reports administrator, which "Send as owner" requires.',
  REPORT_SCHEDULE_OWNER_MISSING: 'The schedule has no owner.',
  REPORT_SCHEDULE_REPORT_MISSING: 'The report of this schedule was deleted.',
}
