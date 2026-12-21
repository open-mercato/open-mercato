import { dashboardRangeDays, isoDateToUtcMs, MAX_DASHBOARD_DATE_RANGE_DAYS } from '@open-mercato/shared/modules/dashboard/dateRange'
import { format } from 'date-fns/format'
import { resolveWeekStartsOn } from '@open-mercato/ui/primitives/date-locale-settings'
import {
  DATE_RANGE_OPTIONS,
  resolveDateRange,
  type DateRangePreset,
} from '../../date-range/dateRanges'
import type {
  DashboardDateRangeCompare,
  DashboardDateRangePreset,
  DashboardGlobalDateRange,
} from '@open-mercato/shared/modules/dashboard/widgets'

export type {
  DashboardDateRangeCompare,
  DashboardDateRangePreset,
  DashboardGlobalDateRange,
} from '@open-mercato/shared/modules/dashboard/widgets'

type ResolvedRange = { from: string; to: string }

function toIsoDate(date: Date): string {
  return format(date, 'yyyy-MM-dd')
}

export function canApplyCustomRange(from: string, to: string): boolean {
  const start = isoDateToUtcMs(from)
  const end = isoDateToUtcMs(to)
  return start !== null && end !== null && start <= end && dashboardRangeDays(start, end) <= MAX_DASHBOARD_DATE_RANGE_DAYS
}

function assertCustomRange(from?: string, to?: string): ResolvedRange {
  if (!from || !to || !canApplyCustomRange(from, to)) {
    throw new Error('[internal] Invalid custom dashboard date range')
  }
  return { from, to }
}

export function resolveGlobalDateRange(
  preset: DashboardDateRangePreset,
  from?: string,
  to?: string,
): ResolvedRange {
  if (preset === 'custom') return assertCustomRange(from, to)
  const range = resolveDateRange(preset as DateRangePreset, new Date(), { weekStartsOn: resolveWeekStartsOn() })
  return {
    from: toIsoDate(range.start),
    to: toIsoDate(range.end),
  }
}

// Resolved at CALL time, not module load — a tab kept open past midnight must not
// keep hydrating defaults with yesterday's window.
export function defaultGlobalRange(): DashboardGlobalDateRange {
  const resolved = resolveGlobalDateRange('last_30_days')
  return {
    preset: 'last_30_days',
    from: resolved.from,
    to: resolved.to,
    compare: 'previous_period',
  }
}

export const GLOBAL_RANGE_PRESETS: DashboardDateRangePreset[] = [
  ...DATE_RANGE_OPTIONS.map((option) => option.value as DashboardDateRangePreset),
  'custom',
]

export const GLOBAL_RANGE_COMPARE_OPTIONS: DashboardDateRangeCompare[] = [
  'previous_period',
  'previous_year',
  'none',
]

/** Resolve stored presets at display time in both dashboard renderers. */
export function normalizeDateRange(raw?: Partial<DashboardGlobalDateRange> | null): DashboardGlobalDateRange {
  const preset = raw?.preset && GLOBAL_RANGE_PRESETS.includes(raw.preset) ? raw.preset : 'last_30_days'
  const compare = raw?.compare && GLOBAL_RANGE_COMPARE_OPTIONS.includes(raw.compare) ? raw.compare : 'previous_period'
  try {
    return { preset, ...resolveGlobalDateRange(preset, raw?.from, raw?.to), compare }
  } catch {
    return defaultGlobalRange()
  }
}
