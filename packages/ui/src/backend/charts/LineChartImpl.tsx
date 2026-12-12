"use client"

import * as React from 'react'
import {
  LineChart as RechartsLineChart,
  AreaChart as RechartsAreaChart,
  Line,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Legend,
} from 'recharts'
import { ChartTooltipContent, SERIES_DASH_ARRAY, resolveSeriesColors } from './ChartUtils'
import { renderReferenceLines } from './ChartReferenceLines'
import type { LineChartProps } from './LineChart'

type ImplProps = Pick<
  LineChartProps,
  | 'data'
  | 'index'
  | 'categories'
  | 'colors'
  | 'showArea'
  | 'valueFormatter'
  | 'showLegend'
  | 'showGridLines'
  | 'curveType'
  | 'connectNulls'
  | 'categoryLabels'
  | 'animate'
  | 'areaOpacity'
  | 'accessibilityLayer'
  | 'seriesStyles'
  | 'referenceLines'
> & {
  valueFormatter: (value: number) => string
}

export default function LineChartImpl({
  data,
  index,
  categories,
  colors,
  showArea = false,
  valueFormatter,
  showLegend = true,
  showGridLines = true,
  curveType = 'monotone',
  connectNulls = true,
  categoryLabels,
  animate = true,
  areaOpacity = 0.2,
  accessibilityLayer = true,
  seriesStyles,
  referenceLines,
}: ImplProps) {
  const seriesColors = resolveSeriesColors(categories, colors, seriesStyles)
  const getLineColor = (idx: number): string => seriesColors[idx]
  // Dashed series get a plain dashed legend icon; the others keep the Recharts default.
  const dashProps = (category: string) =>
    seriesStyles?.[category]?.dashed
      ? { strokeDasharray: SERIES_DASH_ARRAY, legendType: 'plainline' as const }
      : {}
  const ChartComponent = showArea ? RechartsAreaChart : RechartsLineChart

  return (
    <ResponsiveContainer width="100%" height="100%">
      <ChartComponent
        data={data}
        margin={{ top: 5, right: 10, left: 10, bottom: 5 }}
        accessibilityLayer={accessibilityLayer}
      >
        {showGridLines && (
          <CartesianGrid
            strokeDasharray="3 3"
            stroke="hsl(var(--border))"
          />
        )}
        <XAxis
          dataKey={index}
          tick={{ fontSize: 12 }}
          tickLine={false}
          axisLine={false}
        />
        <YAxis
          tickFormatter={valueFormatter}
          tick={{ fontSize: 12 }}
          tickLine={false}
          axisLine={false}
          width={56}
        />
        <Tooltip
          content={
            <ChartTooltipContent
              valueFormatter={valueFormatter}
              categoryLabels={categoryLabels}
              seriesStyles={seriesStyles}
            />
          }
          cursor={{ stroke: 'hsl(var(--muted-foreground))', strokeDasharray: '3 3' }}
        />
        {showLegend && categories.length > 1 && (
          <Legend
            verticalAlign="top"
            height={36}
            formatter={(value) => (
              <span style={{ color: 'hsl(var(--muted-foreground))', fontSize: '12px' }}>{value}</span>
            )}
          />
        )}
        {showArea
          ? categories.map((category, idx) => (
              <Area
                key={category}
                type={curveType}
                dataKey={category}
                name={categoryLabels?.[category] ?? category}
                stroke={getLineColor(idx)}
                fill={getLineColor(idx)}
                fillOpacity={areaOpacity}
                strokeWidth={2}
                {...dashProps(category)}
                connectNulls={connectNulls}
                isAnimationActive={animate}
                dot={false}
                activeDot={{ r: 4, strokeWidth: 0 }}
              />
            ))
          : categories.map((category, idx) => (
              <Line
                key={category}
                type={curveType}
                dataKey={category}
                name={categoryLabels?.[category] ?? category}
                stroke={getLineColor(idx)}
                strokeWidth={2}
                {...dashProps(category)}
                connectNulls={connectNulls}
                isAnimationActive={animate}
                dot={false}
                activeDot={{ r: 4, strokeWidth: 0 }}
              />
            ))}
        {renderReferenceLines(referenceLines)}
      </ChartComponent>
    </ResponsiveContainer>
  )
}
