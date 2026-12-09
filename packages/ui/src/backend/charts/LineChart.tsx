"use client"

import * as React from 'react'
import dynamic from 'next/dynamic'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { EmptyState } from '../../primitives/empty-state'
import { EmptyStateIllustration } from '../../primitives/empty-state-illustration'

export type LineChartDataItem = Record<string, string | number | null | undefined>

export type LineChartProps = {
  title?: string
  data: LineChartDataItem[]
  index: string
  categories: string[]
  loading?: boolean
  error?: string | null
  colors?: string[]
  showArea?: boolean
  valueFormatter?: (value: number) => string
  /** Shorter formatter for the value axis (e.g. compact numbers); the tooltip keeps `valueFormatter`. */
  axisValueFormatter?: (value: number) => string
  showLegend?: boolean
  showGridLines?: boolean
  curveType?: 'linear' | 'natural' | 'monotone' | 'step'
  connectNulls?: boolean
  className?: string
  /** Drops the card frame for hosts that already render one (dashboard tiles). */
  bare?: boolean
  emptyMessage?: string
  categoryLabels?: Record<string, string>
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

const LineChartImpl = dynamic(() => import('./LineChartImpl'), {
  ssr: false,
  loading: () => (
    <div className="flex h-48 items-center justify-center">
      <Spinner className="h-6 w-6 text-muted-foreground" />
    </div>
  ),
})

export function LineChart({
  title,
  data,
  index,
  categories,
  loading,
  error,
  colors,
  showArea = false,
  valueFormatter = defaultValueFormatter,
  axisValueFormatter,
  showLegend = true,
  showGridLines = true,
  curveType = 'monotone',
  connectNulls = true,
  className = '',
  bare = false,
  emptyMessage = 'No data available',
  categoryLabels,
}: LineChartProps) {
  if (error) {
    return (
      <div className={bare ? className : `rounded-lg border bg-card p-4 ${className}`}>
        {title && !bare && <h3 className="mb-4 text-base font-medium text-card-foreground">{title}</h3>}
        <div className="flex h-48 items-center justify-center">
          <p className="text-sm text-destructive">{error}</p>
        </div>
      </div>
    )
  }

  if (loading) {
    return (
      <div className={bare ? className : `rounded-lg border bg-card p-4 ${className}`}>
        {title && !bare && <h3 className="mb-4 text-base font-medium text-card-foreground">{title}</h3>}
        <div className="flex h-48 items-center justify-center">
          <Spinner className="h-6 w-6 text-muted-foreground" />
        </div>
      </div>
    )
  }

  if (!data || data.length === 0) {
    return (
      <div className={bare ? className : `rounded-lg border bg-card p-4 ${className}`}>
        {title && !bare && <h3 className="mb-4 text-base font-medium text-card-foreground">{title}</h3>}
        <div className="flex h-48 items-center justify-center">
          <EmptyState variant="subtle" size="sm" illustration={<EmptyStateIllustration kind="mercato-records" className="size-24" />} title={emptyMessage} />
        </div>
      </div>
    )
  }

  return (
    <div className={bare ? className : `rounded-lg border bg-card p-4 ${className}`}>
      {title && !bare && <h3 className="mb-4 text-base font-medium text-card-foreground">{title}</h3>}
      <div className="h-52 w-full">
        <LineChartImpl
          data={data}
          index={index}
          categories={categories}
          colors={colors}
          showArea={showArea}
          valueFormatter={valueFormatter}
          axisValueFormatter={axisValueFormatter}
          showLegend={showLegend}
          showGridLines={showGridLines}
          curveType={curveType}
          connectNulls={connectNulls}
          categoryLabels={categoryLabels}
        />
      </div>
    </div>
  )
}

export default LineChart
