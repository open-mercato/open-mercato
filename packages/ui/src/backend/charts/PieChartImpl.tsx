"use client"

import * as React from 'react'
import {
  PieChart as RechartsPieChart,
  Pie,
  Cell,
  Tooltip,
  ResponsiveContainer,
  Label,
} from 'recharts'
import { ChartTooltipContent, resolveChartColor } from './ChartUtils'
import type { PieChartProps } from './PieChart'

/** Largest font (px) for the donut total, and the share of the hole's width the text may fill. */
const CENTER_LABEL_MAX_FONT = 24
const CENTER_LABEL_MIN_FONT = 10
const CENTER_LABEL_HOLE_SHARE = 0.8
/** Average glyph width of a bold tabular number, as a share of the font size. */
const GLYPH_WIDTH_RATIO = 0.62

/** Ring radii as shares of the largest radius that fits the plot. */
const OUTER_RADIUS_SHARE = 0.88
const INNER_RADIUS_SHARE = 0.68

type LabelViewBox = { cx?: number; cy?: number; innerRadius?: number; x?: number; y?: number; width?: number; height?: number }

/**
 * Centre and hole radius of the ring. Recharts gives a centre-positioned Label
 * the plot's cartesian box, not the pie's polar one, so the ring (centred in
 * that box) is derived from it.
 */
function ringGeometry(box: LabelViewBox): { cx: number; cy: number; innerRadius: number } | null {
  if (typeof box.cx === 'number' && typeof box.cy === 'number') {
    return { cx: box.cx, cy: box.cy, innerRadius: typeof box.innerRadius === 'number' ? box.innerRadius : 40 }
  }
  if ([box.x, box.y, box.width, box.height].every((v) => typeof v === 'number')) {
    const width = box.width as number
    const height = box.height as number
    const maxRadius = Math.min(width, height) / 2
    return { cx: (box.x as number) + width / 2, cy: (box.y as number) + height / 2, innerRadius: maxRadius * INNER_RADIUS_SHARE }
  }
  return null
}

/**
 * The donut total, centred on the ring (middle baseline) and shrunk to fit the
 * hole, so a long money value does not run over the slices.
 */
export function donutCenterFontSize(text: string, innerRadius: number): number {
  const width = innerRadius * 2 * CENTER_LABEL_HOLE_SHARE
  const fitted = width / (Math.max(text.length, 1) * GLYPH_WIDTH_RATIO)
  return Math.max(CENTER_LABEL_MIN_FONT, Math.min(CENTER_LABEL_MAX_FONT, Math.floor(fitted)))
}

function DonutCenterLabel({ viewBox, text }: { viewBox?: unknown; text: string }) {
  const ring = ringGeometry((viewBox ?? {}) as LabelViewBox)
  if (!ring) return null
  const fontSize = donutCenterFontSize(text, ring.innerRadius)
  return (
    <text
      x={ring.cx}
      y={ring.cy}
      textAnchor="middle"
      dominantBaseline="central"
      className="fill-foreground font-bold tabular-nums"
      style={{ fontSize }}
    >
      {text}
    </text>
  )
}

type ImplProps = Pick<
  PieChartProps,
  'data' | 'colors' | 'variant' | 'valueFormatter' | 'showLabel' | 'showTooltip'
> & {
  valueFormatter: (value: number) => string
  total: number
}

export default function PieChartImpl({
  data,
  colors,
  variant = 'donut',
  valueFormatter,
  showLabel = true,
  showTooltip = true,
  total,
}: ImplProps) {
  const getSliceColor = (idx: number): string => resolveChartColor(colors?.[idx], idx)
  const innerRadius = variant === 'donut' ? `${INNER_RADIUS_SHARE * 100}%` : 0
  const outerRadius = `${OUTER_RADIUS_SHARE * 100}%`

  return (
    <ResponsiveContainer width="100%" height="100%">
      <RechartsPieChart>
        <Pie
          data={data}
          dataKey="value"
          nameKey="name"
          cx="50%"
          cy="50%"
          innerRadius={innerRadius}
          outerRadius={outerRadius}
          paddingAngle={data.length > 1 ? 3 : 0}
          cornerRadius={4}
          isAnimationActive={false}
          stroke="var(--card)"
          strokeWidth={2}
        >
          {data.map((_, idx) => (
            <Cell key={`cell-${idx}`} fill={getSliceColor(idx)} />
          ))}
          {showLabel && variant === 'donut' && (
            <Label
              position="center"
              content={(props) => <DonutCenterLabel viewBox={props.viewBox} text={valueFormatter(total)} />}
            />
          )}
        </Pie>
        {showTooltip && (
          <Tooltip
            content={
              <ChartTooltipContent
                valueFormatter={valueFormatter}
                hideLabel
              />
            }
          />
        )}
      </RechartsPieChart>
    </ResponsiveContainer>
  )
}
