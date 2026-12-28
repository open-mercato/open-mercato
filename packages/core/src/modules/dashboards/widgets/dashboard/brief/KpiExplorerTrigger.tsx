"use client"

import * as React from 'react'
import type { AnalyticsRecordsLink } from '@open-mercato/shared/modules/analytics'
import { format } from 'date-fns/format'
import type { DashboardWidgetRenderContext } from '@open-mercato/shared/modules/dashboard/widgets'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { resolveDateRange, type DateRangePreset } from '@open-mercato/ui/backend/date-range'
import { Button } from '@open-mercato/ui/primitives/button'
import type { KpiKey } from '../../../lib/kpiRequests'
import { MetricExplorerDialog, type MetricExplorerRange } from './MetricExplorerDialog'

export type KpiExplorerTriggerProps = {
  metricKey: KpiKey
  title: string
  context: DashboardWidgetRenderContext
  /** Whether the tile follows the dashboard range or its own preset. */
  dateRangeMode: 'global' | 'custom'
  preset: DateRangePreset
  /** Keeps the tile inert, e.g. while it loads. */
  disabled?: boolean
  /** The list behind the metric, declared by the module that owns the tile. */
  records?: AnalyticsRecordsLink | null
  children: React.ReactNode
}

/**
 * Makes a KPI tile open the metric explorer. The tile shows it is clickable with an arrow in its header
 * (rendered by the widget) and a lifted card on hover. The click target is a transparent button laid over the tile,
 * so controls the tile renders itself can stay above it (give them `relative z-10`) and nothing nests
 * inside a button. Inert while the dashboard is being edited, where a click selects the card instead.
 */
export function KpiExplorerTrigger({ metricKey, title, context, dateRangeMode, preset, disabled = false, records, children }: KpiExplorerTriggerProps) {
  const t = useT()
  const [open, setOpen] = React.useState(false)
  const dashboardRange = context.dateRange
  const range = React.useMemo<MetricExplorerRange>(() => {
    if (dateRangeMode === 'global' && dashboardRange) {
      return { from: dashboardRange.from, to: dashboardRange.to, compare: dashboardRange.compare, preset: dashboardRange.preset }
    }
    const resolved = resolveDateRange(preset)
    return { from: format(resolved.start, 'yyyy-MM-dd'), to: format(resolved.end, 'yyyy-MM-dd'), compare: dashboardRange?.compare ?? 'previous_period', preset: null }
  }, [dashboardRange, dateRangeMode, preset])

  if (context.editing) return <>{children}</>
  const label = t('dashboards.explorer.open', { metric: title })
  return (
    <div className="group/explorer relative h-full" data-slot="kpi-explorer-trigger">
      {children}
      <Button
        type="button"
        variant="ghost"
        disabled={disabled}
        aria-label={label}
        title={label}
        onClick={() => setOpen(true)}
        className="absolute inset-0 size-full cursor-pointer rounded-xl p-0 hover:bg-transparent dark:hover:bg-transparent"
      />
      <MetricExplorerDialog metricKey={open ? metricKey : null} title={title} range={range} onOpenChange={setOpen} records={records} />
    </div>
  )
}

export default KpiExplorerTrigger
