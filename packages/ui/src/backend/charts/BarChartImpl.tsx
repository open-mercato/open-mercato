"use client"

import * as React from 'react'
import {
  BarChart as RechartsBarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
} from 'recharts'
import { ChartTooltipContent, SERIES_DASH_ARRAY, resolveSeriesColors } from './ChartUtils'
import { renderReferenceLines } from './ChartReferenceLines'
import type { BarChartDataItem, BarChartProps } from './BarChart'

const DASHED_BAR_FILL_OPACITY = 0.2
const DASHED_BAR_STROKE_WIDTH = 1.5

type ImplProps = Pick<
  BarChartProps,
  | 'data'
  | 'index'
  | 'categories'
  | 'colors'
  | 'layout'
  | 'valueFormatter'
  | 'showLegend'
  | 'showGridLines'
  | 'categoryLabels'
  | 'animate'
  | 'accessibilityLayer'
  | 'seriesStyles'
  | 'referenceLines'
> & {
  valueFormatter: (value: number) => string
  /** Fill the host element instead of the fixed default height (bare mode). */
  fillHeight?: boolean
}

export default function BarChartImpl({
  data,
  index,
  categories,
  colors,
  layout = 'vertical',
  valueFormatter,
  showLegend = true,
  showGridLines = true,
  categoryLabels,
  animate = true,
  accessibilityLayer = true,
  seriesStyles,
  referenceLines,
  fillHeight = false,
}: ImplProps) {
  const isHorizontal = layout === 'horizontal'
  const chartHeight = isHorizontal ? Math.max(200, data.length * 28) : 200
  const seriesColors = resolveSeriesColors(categories, colors, seriesStyles)
  const getBarColor = (idx: number): string => seriesColors[idx]
  // A dashed bar is drawn as a dashed outline over a light fill of the same colour;
  // a solid fill would hide the dashes.
  const dashProps = (idx: number) =>
    seriesStyles?.[categories[idx]]?.dashed
      ? {
          stroke: getBarColor(idx),
          strokeWidth: DASHED_BAR_STROKE_WIDTH,
          strokeDasharray: SERIES_DASH_ARRAY,
          fillOpacity: DASHED_BAR_FILL_OPACITY,
          legendType: 'plainline' as const,
        }
      : {}

  return (
    <ResponsiveContainer width="100%" height={fillHeight ? '100%' : chartHeight}>
      <RechartsBarChart
        data={data}
        layout={isHorizontal ? 'vertical' : 'horizontal'}
        margin={{ top: 5, right: 30, left: 20, bottom: 5 }}
        accessibilityLayer={accessibilityLayer}
      >
        {showGridLines && (
          <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" />
        )}
        <XAxis
          type={isHorizontal ? 'number' : 'category'}
          dataKey={isHorizontal ? undefined : index}
          tickFormatter={isHorizontal ? valueFormatter : undefined}
          tick={{ fontSize: 11 }}
        />
        <YAxis
          type={isHorizontal ? 'category' : 'number'}
          dataKey={isHorizontal ? index : undefined}
          tickFormatter={isHorizontal ? undefined : valueFormatter}
          width={isHorizontal ? 90 : 50}
          interval={0}
          tick={{ fontSize: 10 }}
        />
        <Tooltip
          content={
            <ChartTooltipContent
              valueFormatter={valueFormatter}
              categoryLabels={categoryLabels}
              seriesStyles={seriesStyles}
              labelFormatter={(label, payload) => {
                const entry = payload?.[0] as { payload?: BarChartDataItem } | undefined
                const item = entry?.payload
                return item?.[index] ? String(item[index]) : label
              }}
            />
          }
          cursor={{ fill: 'hsl(var(--muted))', opacity: 0.2 }}
        />
        {showLegend && categories.length > 1 && (
          <Legend verticalAlign="top" height={36} />
        )}
        {categories.map((category, idx) => (
          <Bar
            key={category}
            dataKey={category}
            name={categoryLabels?.[category] ?? category}
            fill={getBarColor(idx)}
            radius={isHorizontal ? [0, 4, 4, 0] : [4, 4, 0, 0]}
            isAnimationActive={animate}
            {...dashProps(idx)}
          />
        ))}
        {renderReferenceLines(referenceLines)}
      </RechartsBarChart>
    </ResponsiveContainer>
  )
}
