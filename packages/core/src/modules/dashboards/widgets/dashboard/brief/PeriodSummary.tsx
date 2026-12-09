"use client"

import * as React from 'react'
import type { DashboardDateRangeCompare, DashboardDateRangePreset } from '@open-mercato/shared/modules/dashboard/widgets'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { getComparisonLabelKey } from '@open-mercato/ui/backend/date-range'

const DAY_MS = 86_400_000

/** Presets whose "previous period" is exactly the same number of days just before, so the named comparison is accurate. */
const ROLLING_PRESETS: ReadonlySet<DashboardDateRangePreset> = new Set(['today', 'yesterday', 'last_7_days', 'last_30_days', 'last_90_days'])

function parseDay(value: string): Date | null {
  const date = new Date(`${value}T00:00:00.000Z`)
  return Number.isFinite(date.getTime()) ? date : null
}

/** The period the numbers are compared with: the same number of days just before, or the same days a year earlier. */
export function comparisonRange(from: string, to: string, compare: DashboardDateRangeCompare): { from: string; to: string } | null {
  const start = parseDay(from)
  const end = parseDay(to)
  if (compare === 'none' || !start || !end) return null
  if (compare === 'previous_year') {
    start.setUTCFullYear(start.getUTCFullYear() - 1)
    end.setUTCFullYear(end.getUTCFullYear() - 1)
  } else {
    const span = end.getTime() - start.getTime() + DAY_MS
    start.setTime(start.getTime() - span)
    end.setTime(end.getTime() - span)
  }
  return { from: start.toISOString().slice(0, 10), to: end.toISOString().slice(0, 10) }
}

/** `12 Oct – 10 Nov`; the year appears only when the range leaves the current year. */
export function formatDayRange(from: string, to: string, locale?: string, now: Date = new Date()): string {
  const start = parseDay(from)
  const end = parseDay(to)
  if (!start || !end) return `${from} – ${to}`
  const thisYear = now.getFullYear()
  const withYear = start.getUTCFullYear() !== thisYear || end.getUTCFullYear() !== thisYear
  return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', ...(withYear ? { year: 'numeric' as const } : {}), timeZone: 'UTC' }).formatRange(start, end)
}

/** Names what a period is compared with; the preset's own wording is used only where it is exact. */
export function comparisonLabelFor(compare: DashboardDateRangeCompare, preset: DashboardDateRangePreset | null | undefined, t: (key: string) => string): string {
  if (compare === 'previous_year') return t('dashboards.analytics.comparison.vsLastYear')
  if (preset && preset !== 'custom' && ROLLING_PRESETS.has(preset)) return t(getComparisonLabelKey(preset).key)
  return t('dashboards.analytics.comparison.vsPreviousPeriod')
}

export type PeriodSummaryProps = {
  from: string
  to: string
  compare: DashboardDateRangeCompare
  /** The dashboard preset behind the range, when the range still matches it; names the period in words. */
  preset?: DashboardDateRangePreset | null
  /** How a series over the period is bucketed, e.g. "daily"; shown as a third item when given. */
  granularityLabel?: string | null
  locale?: string
  className?: string
}

/**
 * The period a result covers as labelled facts: the period in words with its dates, what it is compared
 * with and those dates, and optionally how a series is grouped. Each fact sits under its own small label,
 * so the two date ranges cannot be mistaken for one another.
 */
export function PeriodSummary({ from, to, compare, preset, granularityLabel, locale, className }: PeriodSummaryProps) {
  const t = useT()
  const named = preset && preset !== 'custom' ? preset : null
  const previous = comparisonRange(from, to, compare)
  const comparisonLabel = comparisonLabelFor(compare, named, t)
  return (
    <dl className={cn('flex flex-wrap gap-x-8 gap-y-3 text-left', className)} data-slot="period-summary">
      <PeriodItem label={t('dashboards.widgets.ask.period')}>
        {named ? <span>{t(`dashboard.v2.dateRange.preset.${named}`)}</span> : null}
        <span className={cn('tabular-nums', named && 'text-muted-foreground')}>{formatDayRange(from, to, locale)}</span>
      </PeriodItem>
      {previous ? (
        <PeriodItem label={t('dashboards.widgets.ask.comparison')}>
          <span>{comparisonLabel}</span>
          <span className="tabular-nums text-muted-foreground">{formatDayRange(previous.from, previous.to, locale)}</span>
        </PeriodItem>
      ) : null}
      {granularityLabel ? (
        <PeriodItem label={t('dashboards.widgets.ask.granularity')}>
          <span>{granularityLabel}</span>
        </PeriodItem>
      ) : null}
    </dl>
  )
}

/** One labelled fact of the period: a small muted label above its value. */
function PeriodItem({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 space-y-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="flex flex-wrap items-baseline gap-x-2 text-sm text-foreground">{children}</dd>
    </div>
  )
}

export default PeriodSummary
