"use client"

import * as React from 'react'
import dynamic from 'next/dynamic'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { resolveChartColor } from './ChartUtils'

export type FunnelChartDataItem = {
  name: string
  value: number
  /** Share of the first step as a ratio (1 = 100%); computed when omitted, null when the first step is 0. */
  pctOfFirst?: number | null
  /** Share of the previous step as a ratio; computed when omitted, null for the first step or a 0 previous step. */
  pctOfPrevious?: number | null
}

export type FunnelChartStep = {
  name: string
  value: number
  pctOfFirst: number | null
  pctOfPrevious: number | null
}

export type FunnelChartProps = {
  title?: string
  /** Steps in display order (widest first is not required). */
  data: FunnelChartDataItem[]
  loading?: boolean
  error?: string | null
  /** Named DS chart colors or CSS colors, one per step (wraps the default ramp when missing). */
  colors?: string[]
  valueFormatter?: (value: number) => string
  /** Format a ratio (1 = 100%); null means "not computable" and should read as a dash. */
  percentFormatter?: (ratio: number | null) => string
  /** Suffix after the "% of first step" value. */
  ofFirstLabel?: string
  /** Suffix after the "% of previous step" value. */
  ofPreviousLabel?: string
  /** Show a color legend with the step names; the step labels then omit the names. */
  showLegend?: boolean
  showTooltip?: boolean
  /** Plot height in px. */
  height?: number
  /** One-line step labels (value and % of first only) for small hosts. */
  compact?: boolean
  className?: string
  emptyMessage?: string
}

/** Fill in missing step percentages (ratios): of the first step, and of the previous step. */
export function computeFunnelSteps(data: readonly FunnelChartDataItem[]): FunnelChartStep[] {
  const first = data[0]?.value
  return data.map((item, index) => {
    const previous = index > 0 ? data[index - 1].value : undefined
    return {
      name: item.name,
      value: item.value,
      pctOfFirst: item.pctOfFirst !== undefined
        ? item.pctOfFirst
        : typeof first === 'number' && first !== 0 ? item.value / first : null,
      pctOfPrevious: item.pctOfPrevious !== undefined
        ? item.pctOfPrevious
        : typeof previous === 'number' && previous !== 0 ? item.value / previous : null,
    }
  })
}

function defaultValueFormatter(value: number): string {
  return value.toLocaleString(undefined, { maximumFractionDigits: 2 })
}

function defaultPercentFormatter(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return '—'
  return `${(ratio * 100).toLocaleString(undefined, { maximumFractionDigits: 1 })}%`
}

const FunnelChartImpl = dynamic(() => import('./FunnelChartImpl'), {
  ssr: false,
  loading: () => (
    <div className="flex h-full items-center justify-center">
      <Spinner className="size-6 text-muted-foreground" />
    </div>
  ),
})

export function FunnelChart({
  title,
  data,
  loading,
  error,
  colors,
  valueFormatter = defaultValueFormatter,
  percentFormatter = defaultPercentFormatter,
  ofFirstLabel = 'of first',
  ofPreviousLabel = 'of previous',
  showLegend = false,
  showTooltip = true,
  height = 280,
  compact = false,
  className = '',
  emptyMessage = 'No data available',
}: FunnelChartProps) {
  const steps = React.useMemo(() => computeFunnelSteps(data ?? []), [data])
  const fills = React.useMemo(() => steps.map((_, idx) => resolveChartColor(colors?.[idx], idx)), [colors, steps])
  const heading = title ? <h3 className="mb-3 text-sm font-medium text-foreground">{title}</h3> : null

  if (error) {
    return (
      <div className={className}>
        {heading}
        <div className="flex h-40 items-center justify-center">
          <p className="text-sm text-status-error-text">{error}</p>
        </div>
      </div>
    )
  }
  if (loading) {
    return (
      <div className={className}>
        {heading}
        <div className="flex h-40 items-center justify-center">
          <Spinner className="size-6 text-muted-foreground" />
        </div>
      </div>
    )
  }
  if (steps.length === 0) {
    return (
      <div className={className} data-testid="funnel-chart-empty">
        {heading}
        <div className="flex h-40 items-center justify-center">
          <p className="text-sm text-muted-foreground">{emptyMessage}</p>
        </div>
      </div>
    )
  }

  return (
    <div className={className} data-testid="funnel-chart">
      {heading}
      <div className="flex w-full gap-3" style={{ height }}>
        <div className="min-w-0 flex-1">
          <FunnelChartImpl steps={steps} fills={fills} valueFormatter={valueFormatter} showTooltip={showTooltip} />
        </div>
        <ol
          className="grid w-2/5 min-w-0 shrink-0"
          style={{ gridTemplateRows: `repeat(${steps.length}, minmax(0, 1fr))` }}
        >
          {steps.map((step, index) => (
            <li key={`${step.name}-${index}`} className="flex min-w-0 flex-col justify-center" data-testid="funnel-chart-step">
              {compact ? (
                <p className="truncate text-xs text-foreground">
                  {showLegend ? null : <span className="font-medium">{step.name} · </span>}
                  <span className="tabular-nums">{valueFormatter(step.value)}</span>
                  {index > 0 ? (
                    <span className="text-muted-foreground"> · {percentFormatter(step.pctOfFirst)}</span>
                  ) : null}
                </p>
              ) : (
                <>
                  {showLegend ? null : <p className="truncate text-sm font-medium text-foreground">{step.name}</p>}
                  <p className="truncate text-sm tabular-nums text-foreground">{valueFormatter(step.value)}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {percentFormatter(step.pctOfFirst)} {ofFirstLabel}
                    {index > 0 ? ` · ${percentFormatter(step.pctOfPrevious)} ${ofPreviousLabel}` : null}
                  </p>
                </>
              )}
            </li>
          ))}
        </ol>
      </div>
      {showLegend ? (
        <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1" data-testid="funnel-chart-legend">
          {steps.map((step, index) => (
            <li key={`${step.name}-${index}`} className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: fills[index] }} />
              {step.name}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

export default FunnelChart
