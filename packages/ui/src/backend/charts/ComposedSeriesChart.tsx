"use client"

import * as React from 'react'
import dynamic from 'next/dynamic'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { EmptyState } from '../../primitives/empty-state'
import { EmptyStateIllustration } from '../../primitives/empty-state-illustration'

export type ComposedSeriesDataItem = Record<string, string | number | null | undefined>

export type ComposedSeriesDefinition = {
  key: string
  label?: string
  type: 'area' | 'line'
  color?: string
  yAxisId?: 'left' | 'right'
}

export type ComposedSeriesReferenceLine = {
  y: number
  label?: string
  color?: string
  yAxisId?: 'left' | 'right'
  strokeDasharray?: string
}

export type ComposedSeriesChartProps = {
  title?: string
  data: ComposedSeriesDataItem[]
  index: string
  series: ComposedSeriesDefinition[]
  referenceLines?: ComposedSeriesReferenceLine[]
  loading?: boolean
  error?: string | null
  valueFormatter?: (value: number) => string
  leftAxisFormatter?: (value: number) => string
  rightAxisFormatter?: (value: number) => string
  /** Minimum upper bound for the right Y-axis so small routine counts stay calm near baseline. */
  rightAxisMinMax?: number
  showLegend?: boolean
  showGridLines?: boolean
  curveType?: 'linear' | 'natural' | 'monotone' | 'step'
  connectNulls?: boolean
  className?: string
  emptyMessage?: string
  bare?: boolean
  heightClassName?: string
  animate?: boolean
  areaOpacity?: number
  accessibilityLayer?: boolean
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

const ComposedSeriesChartImpl = dynamic(() => import('./ComposedSeriesChartImpl'), {
  ssr: false,
  loading: () => (
    <div className="flex h-48 items-center justify-center">
      <Spinner className="h-6 w-6 text-muted-foreground" />
    </div>
  ),
})

export function ComposedSeriesChart({
  title,
  data,
  index,
  series,
  referenceLines,
  loading,
  error,
  valueFormatter = defaultValueFormatter,
  leftAxisFormatter,
  rightAxisFormatter,
  rightAxisMinMax,
  showLegend = true,
  showGridLines = true,
  curveType = 'monotone',
  connectNulls = true,
  className = '',
  emptyMessage = 'No data available',
  bare = false,
  heightClassName = 'h-56',
  animate = true,
  areaOpacity = 0.2,
  accessibilityLayer = true,
}: ComposedSeriesChartProps) {
  const wrapperClassName = bare ? className : `rounded-lg border bg-card p-4 ${className}`
  const stateClassName = bare
    ? `flex items-center justify-center ${heightClassName}`
    : 'flex h-48 items-center justify-center'

  if (error) {
    return (
      <div className={wrapperClassName}>
        {title && !bare ? <h3 className="mb-4 text-base font-medium text-card-foreground">{title}</h3> : null}
        <div className={stateClassName}>
          <p className="text-sm text-destructive">{error}</p>
        </div>
      </div>
    )
  }

  if (loading) {
    return (
      <div className={wrapperClassName}>
        {title && !bare ? <h3 className="mb-4 text-base font-medium text-card-foreground">{title}</h3> : null}
        <div className={stateClassName}>
          <Spinner className="h-6 w-6 text-muted-foreground" />
        </div>
      </div>
    )
  }

  if (!data || data.length === 0) {
    return (
      <div className={wrapperClassName}>
        {title && !bare ? <h3 className="mb-4 text-base font-medium text-card-foreground">{title}</h3> : null}
        <div className={stateClassName}>
          <EmptyState
            variant="subtle"
            size="sm"
            illustration={<EmptyStateIllustration kind="mercato-records" className="size-24" />}
            title={emptyMessage}
          />
        </div>
      </div>
    )
  }

  return (
    <div className={wrapperClassName}>
      {title && !bare ? <h3 className="mb-4 text-base font-medium text-card-foreground">{title}</h3> : null}
      <div className={`${heightClassName} w-full`}>
        <ComposedSeriesChartImpl
          data={data}
          index={index}
          series={series}
          referenceLines={referenceLines}
          valueFormatter={valueFormatter}
          leftAxisFormatter={leftAxisFormatter}
          rightAxisFormatter={rightAxisFormatter}
          rightAxisMinMax={rightAxisMinMax}
          showLegend={showLegend}
          showGridLines={showGridLines}
          curveType={curveType}
          connectNulls={connectNulls}
          animate={animate}
          areaOpacity={areaOpacity}
          accessibilityLayer={accessibilityLayer}
        />
      </div>
    </div>
  )
}

export default ComposedSeriesChart
