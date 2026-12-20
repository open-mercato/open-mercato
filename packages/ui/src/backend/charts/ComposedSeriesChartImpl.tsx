"use client"

import * as React from 'react'
import {
  Area,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { ChartTooltipContent, resolveChartColor } from './ChartUtils'
import type {
  ComposedSeriesChartProps,
  ComposedSeriesDefinition,
  ComposedSeriesReferenceLine,
} from './ComposedSeriesChart'

type ImplProps = Pick<
  ComposedSeriesChartProps,
  | 'data'
  | 'index'
  | 'series'
  | 'referenceLines'
  | 'valueFormatter'
  | 'leftAxisFormatter'
  | 'rightAxisFormatter'
  | 'rightAxisMinMax'
  | 'showLegend'
  | 'showGridLines'
  | 'curveType'
  | 'connectNulls'
  | 'animate'
  | 'areaOpacity'
  | 'accessibilityLayer'
> & {
  valueFormatter: (value: number) => string
}

const AXIS_TICK = { fontSize: 11, fill: 'var(--muted-foreground)' }

export default function ComposedSeriesChartImpl({
  data,
  index,
  series,
  referenceLines = [],
  valueFormatter,
  leftAxisFormatter,
  rightAxisFormatter,
  rightAxisMinMax,
  showLegend = true,
  showGridLines = true,
  curveType = 'monotone',
  connectNulls = true,
  animate = true,
  areaOpacity = 0.2,
  accessibilityLayer = true,
}: ImplProps) {
  const gradientId = React.useId().replace(/:/g, '')
  const hasRightAxis = series.some((s) => s.yAxisId === 'right')
    || referenceLines.some((r) => r.yAxisId === 'right')

  const categoryLabels = React.useMemo(() => {
    const labels: Record<string, string> = {}
    for (const item of series) {
      if (item.label) labels[item.key] = item.label
    }
    return labels
  }, [series])

  const formatLeftTick = (value: number) => (leftAxisFormatter ?? valueFormatter)(value)
  const formatRightTick = (value: number) => (rightAxisFormatter ?? valueFormatter)(value)

  const rightDomain: [number, number | ((dataMax: number) => number)] | undefined =
    typeof rightAxisMinMax === 'number' && Number.isFinite(rightAxisMinMax) && rightAxisMinMax > 0
      ? [0, (dataMax: number) => Math.max(rightAxisMinMax, Number.isFinite(dataMax) ? dataMax : 0)]
      : undefined

  return (
    <ResponsiveContainer width="100%" height="100%">
      <ComposedChart
        data={data}
        margin={{ top: 5, right: hasRightAxis ? 12 : 10, left: 10, bottom: 5 }}
        accessibilityLayer={accessibilityLayer}
      >
        <defs>
          {series.map((item: ComposedSeriesDefinition, idx: number) => {
            if (item.type !== 'area') return null
            const color = resolveChartColor(item.color, idx)
            return (
              <linearGradient key={item.key} id={`${gradientId}-${idx}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={color} stopOpacity={0.25} />
                <stop offset="100%" stopColor={color} stopOpacity={0.02} />
              </linearGradient>
            )
          })}
        </defs>
        {showGridLines ? (
          <CartesianGrid vertical={false} stroke="var(--border)" strokeOpacity={0.7} />
        ) : null}
        <XAxis
          dataKey={index}
          tick={AXIS_TICK}
          tickLine={false}
          axisLine={false}
          tickMargin={8}
          minTickGap={24}
          interval="preserveStartEnd"
        />
        <YAxis
          yAxisId="left"
          tickFormatter={formatLeftTick}
          allowDecimals={false}
          tick={AXIS_TICK}
          tickLine={false}
          axisLine={false}
          tickMargin={4}
          width={56}
        />
        {hasRightAxis ? (
          <YAxis
            yAxisId="right"
            orientation="right"
            domain={rightDomain}
            tickFormatter={formatRightTick}
            allowDecimals={false}
            tick={AXIS_TICK}
            tickLine={false}
            axisLine={false}
            tickMargin={4}
            width={44}
          />
        ) : null}
        <Tooltip
          content={<ChartTooltipContent valueFormatter={valueFormatter} categoryLabels={categoryLabels} />}
          cursor={{ stroke: 'var(--muted-foreground)', strokeOpacity: 0.35 }}
        />
        {showLegend && series.length > 1 ? (
          <Legend
            verticalAlign="top"
            height={36}
            iconType="circle"
            iconSize={8}
            formatter={(value) => (
              <span style={{ color: 'var(--muted-foreground)', fontSize: '12px' }}>{value}</span>
            )}
          />
        ) : null}
        {referenceLines.map((refLine: ComposedSeriesReferenceLine, idx: number) => {
          const stroke = resolveChartColor(refLine.color, series.length + idx)
          return (
            <ReferenceLine
              key={`ref-${idx}-${refLine.y}`}
              yAxisId={refLine.yAxisId ?? 'left'}
              y={refLine.y}
              stroke={stroke}
              strokeDasharray={refLine.strokeDasharray ?? '4 4'}
              strokeWidth={1.5}
              label={
                refLine.label
                  ? {
                      value: refLine.label,
                      position: 'insideTopRight',
                      fill: stroke,
                      fontSize: 11,
                    }
                  : undefined
              }
            />
          )
        })}
        {series.map((item: ComposedSeriesDefinition, idx: number) => {
          const color = resolveChartColor(item.color, idx)
          const axisId = item.yAxisId ?? 'left'
          const name = item.label ?? item.key
          if (item.type === 'area') {
            return (
              <Area
                key={item.key}
                yAxisId={axisId}
                type={curveType}
                dataKey={item.key}
                name={name}
                stroke={color}
                fill={`url(#${gradientId}-${idx})`}
                fillOpacity={Math.min(1, areaOpacity / 0.2)}
                strokeWidth={2}
                strokeLinecap="round"
                connectNulls={connectNulls}
                isAnimationActive={animate}
                dot={false}
                activeDot={{ r: 4, strokeWidth: 2, stroke: 'var(--card)' }}
              />
            )
          }
          return (
            <Line
              key={item.key}
              yAxisId={axisId}
              type={curveType}
              dataKey={item.key}
              name={name}
              stroke={color}
              strokeWidth={2}
              strokeLinecap="round"
              connectNulls={connectNulls}
              isAnimationActive={animate}
              dot={false}
              activeDot={{ r: 4, strokeWidth: 2, stroke: 'var(--card)' }}
            />
          )
        })}
      </ComposedChart>
    </ResponsiveContainer>
  )
}
