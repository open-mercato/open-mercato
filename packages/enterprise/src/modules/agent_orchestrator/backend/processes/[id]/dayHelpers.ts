import type { useT } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDate, todayInZone, type DisplaySettings } from '@open-mercato/ui/primitives/date-format'

const FLOATING_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?$/

/** Calendar-day key used for the timeline's day dividers. */
export function dayKeyOf(iso: string | null, timeZone?: string | null): string {
  if (!iso) return ''
  const trimmed = iso.trim()
  if (!trimmed) return ''
  if (FLOATING_DATE_RE.test(trimmed)) return trimmed.slice(0, 10)
  const parsed = new Date(trimmed)
  if (Number.isNaN(parsed.getTime())) return trimmed.slice(0, 10)
  return todayInZone(timeZone, parsed)
}

export function previousCalendarDay(dayKey: string): string {
  const [year, month, day] = dayKey.split('-').map(Number)
  if (!year || !month || !day) return ''
  return new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10)
}

export function dayLabelOf(
  dayKey: string,
  t: ReturnType<typeof useT>,
  locale: string,
  settings: DisplaySettings,
  now?: Date,
): string {
  const today = todayInZone(settings.timeZone, now)
  const yesterday = previousCalendarDay(today)
  if (dayKey === today) return t('agent_orchestrator.process.today')
  if (dayKey === yesterday) return t('agent_orchestrator.process.yesterday')
  return formatDisplayDate(dayKey, locale, settings) ?? dayKey
}
