"use client"

import * as React from 'react'
import dynamic from 'next/dynamic'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { EmptyState } from '../../primitives/empty-state'
import { EmptyStateIllustration } from '../../primitives/empty-state-illustration'
import type { ChartReferenceLine, ChartSeriesStyle } from './ChartUtils'

export type BarChartDataItem = Record<string, string | number | null | undefined>

export type BarChartProps = {
  title?: string
  data: BarChartDataItem[]
  index: string
  categories: string[]
  loading?: boolean
  error?: string | null
  colors?: string[]
  layout?: 'vertical' | 'horizontal'
  valueFormatter?: (value: number) => string
  /** Shorter formatter for the value axis (e.g. compact numbers); tooltips and bar labels keep `valueFormatter`. */
  axisValueFormatter?: (value: number) => string
  showLegend?: boolean
  showGridLines?: boolean
  /** Emphasize one bar (single-series only): the largest value or the last item. */
  highlight?: 'max' | 'last'
  className?: string
  emptyMessage?: string
  categoryLabels?: Record<string, string>
  /** Render only the plot (no card border, padding or title) so a host card can own the chrome. */
  bare?: boolean
  /** Height utility for the plot area in bare mode; defaults to `h-52`. */
  heightClassName?: string
  /** Recharts draw-in animation; pass false for charts that re-render on interaction. */
  animate?: boolean
  /** Recharts keyboard/focus layer; pass false for decorative charts so the plot never takes focus. */
  accessibilityLayer?: boolean
  /** Per-series style keyed by category: `dashed` draws outlined bars, `muted` a neutral baseline. */
  seriesStyles?: Record<string, ChartSeriesStyle>
  /** Reference marks; `axis` is the visual axis, so a target is `'y'` in the default layout and `'x'` in `layout="horizontal"`. */
  referenceLines?: ChartReferenceLine[]
}

function defaultValueFormatter(value: number): string {
  if (Math.abs(value) >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1)}M`
  }
  if (Math.abs(value) >= 1_000) {
    return `${(value / 1_000).toFixed(1)}K`
  }
  return value.toLocaleString(undefined, { maximumFractionDigits: 2 })
}

const BarChartImpl = dynamic(() => import('./BarChartImpl'), {
  ssr: false,
  loading: () => (
    <div className="flex h-40 sm:h-48 items-center justify-center">
      <Spinner className="h-6 w-6 text-muted-foreground" />
    </div>
  ),
})

export function BarChart({
  title,
  data,
  index,
  categories,
  loading,
  error,
  colors,
  layout = 'vertical',
  valueFormatter = defaultValueFormatter,
  axisValueFormatter,
  showLegend = true,
  showGridLines = true,
  className = '',
  emptyMessage = 'No data available',
  categoryLabels,
  bare = false,
  heightClassName = 'h-52',
  animate = true,
  accessibilityLayer = true,
  highlight,
  seriesStyles,
  referenceLines,
}: BarChartProps) {
  const hasWrapper = !!title && !bare
  const wrapperClass = hasWrapper ? `rounded-lg border bg-card p-4 ${className}` : className
  const stateClassName = bare ? `flex items-center justify-center ${heightClassName}` : 'flex h-40 sm:h-48 items-center justify-center'

  if (error) {
    return (
      <div className={wrapperClass}>
        {title && !bare && <h3 className="mb-4 text-base font-medium text-card-foreground">{title}</h3>}
        <div className={stateClassName}>
          <p className="text-sm text-destructive">{error}</p>
        </div>
      </div>
    )
  }

  if (loading) {
    return (
      <div className={wrapperClass}>
        {title && !bare && <h3 className="mb-4 text-base font-medium text-card-foreground">{title}</h3>}
        <div className={stateClassName}>
          <Spinner className="h-6 w-6 text-muted-foreground" />
        </div>
      </div>
    )
  }

  if (!data || data.length === 0) {
    return (
      <div className={wrapperClass}>
        {title && !bare && <h3 className="mb-4 text-base font-medium text-card-foreground">{title}</h3>}
        <div className={stateClassName}>
          <EmptyState variant="subtle" size="sm" illustration={<EmptyStateIllustration kind="mercato-records" className="size-24" />} title={emptyMessage} />
        </div>
      </div>
    )
  }

  return (
    <div className={wrapperClass}>
      {title && !bare && <h3 className="mb-4 text-base font-medium text-card-foreground">{title}</h3>}
      <div className={bare ? `${heightClassName} w-full` : undefined}>
        <BarChartImpl
          data={data}
          index={index}
          categories={categories}
          colors={colors}
          layout={layout}
          valueFormatter={valueFormatter}
          axisValueFormatter={axisValueFormatter}
          showLegend={showLegend}
          showGridLines={showGridLines}
          categoryLabels={categoryLabels}
          highlight={highlight}
          animate={animate}
          accessibilityLayer={accessibilityLayer}
          seriesStyles={seriesStyles}
          referenceLines={referenceLines}
          fillHeight={bare}
        />
      </div>
    </div>
  )
}

export default BarChart
