"use client"

import * as React from 'react'
import { createContext, useContext } from 'react'

/** Per-series style for `LineChart` / `BarChart`, keyed by category in `seriesStyles`. */
export type ChartSeriesStyle = {
  /** Dashed stroke for a forecast, target or previous period. The legend and tooltip follow. */
  dashed?: boolean
  /** Neutral colour for a comparison or baseline; the series does not use up a palette colour. */
  muted?: boolean
}

/** A reference mark: `axis: 'x'` draws a vertical line (e.g. "now"), `axis: 'y'` a horizontal one (e.g. a target). */
export type ChartReferenceLine = {
  axis: 'x' | 'y'
  /** Position in data units: a category from `index`, or a number on a value axis. */
  value: string | number
  label?: string
  dashed?: boolean
}

/** Neutral series colour; falls back to `--muted-foreground` for stylesheets without the chart legend token. */
export const MUTED_SERIES_COLOR = 'var(--chart-legend-gray, var(--muted-foreground))'
export const REFERENCE_LINE_COLOR = 'var(--muted-foreground)'
export const SERIES_DASH_ARRAY = '6 4'
export const REFERENCE_LINE_DASH_ARRAY = '4 4'

export type ChartConfig = {
  [key: string]: {
    label?: string
    color?: string
  }
}

type ChartContextProps = {
  config: ChartConfig
}

const ChartContext = createContext<ChartContextProps | null>(null)

export function useChart() {
  const context = useContext(ChartContext)
  if (!context) {
    throw new Error('useChart must be used within a ChartContainer')
  }
  return context
}

interface ChartContainerProps extends React.HTMLAttributes<HTMLDivElement> {
  config: ChartConfig
  children: React.ReactNode
}

export function ChartContainer({
  config,
  children,
  className,
  ...props
}: ChartContainerProps) {
  const configId = React.useId()

  return (
    <ChartContext.Provider value={{ config }}>
      <div
        data-chart={configId}
        className={className}
        {...props}
        style={
          {
            ...props.style,
            '--color-chart-1': 'var(--chart-1)',
            '--color-chart-2': 'var(--chart-2)',
            '--color-chart-3': 'var(--chart-3)',
            '--color-chart-4': 'var(--chart-4)',
            '--color-chart-5': 'var(--chart-5)',
            ...Object.entries(config).reduce(
              (acc, [key, value]) => {
                if (value.color) {
                  acc[`--color-${key}`] = value.color
                }
                return acc
              },
              {} as Record<string, string>
            ),
          } as React.CSSProperties
        }
      >
        {children}
      </div>
    </ChartContext.Provider>
  )
}

interface ChartTooltipContentProps {
  active?: boolean
  payload?: Array<{
    name: string
    value: number
    color?: string
    dataKey?: string
    payload?: Record<string, unknown>
  }>
  label?: string
  labelFormatter?: (label: string, payload: unknown[]) => React.ReactNode
  valueFormatter?: (value: number) => string
  hideLabel?: boolean
  indicator?: 'line' | 'dot' | 'dashed'
  nameKey?: string
  categoryLabels?: Record<string, string>
  /** Series marked `dashed` get the dashed indicator, whatever `indicator` is. */
  seriesStyles?: Record<string, ChartSeriesStyle>
}

export function ChartTooltipContent({
  active,
  payload,
  label,
  labelFormatter,
  valueFormatter = (value) => value.toLocaleString(),
  hideLabel = false,
  indicator = 'dot',
  nameKey,
  categoryLabels,
  seriesStyles,
}: ChartTooltipContentProps) {
  if (!active || !payload?.length) {
    return null
  }

  return (
    <div className="rounded-lg border bg-popover px-3 py-2 text-popover-foreground shadow-md">
      {!hideLabel && label && (
        <div className="mb-1 text-sm font-medium">
          {labelFormatter ? labelFormatter(label, payload) : label}
        </div>
      )}
      <div className="flex flex-col gap-1">
        {payload.map((item, index) => {
          const rawName = nameKey && item.payload ? String(item.payload[nameKey]) : item.name
          // Cartesian series carry their stable key in `dataKey`; their `name` may
          // already be the display label, which can collide with another series' key.
          const lookupKey = !nameKey && typeof item.dataKey === 'string' ? item.dataKey : rawName
          const name = categoryLabels?.[lookupKey] ?? categoryLabels?.[rawName] ?? rawName
          const itemIndicator = seriesStyles?.[lookupKey]?.dashed ? 'dashed' : indicator
          return (
            <div key={index} className="flex items-center justify-between gap-8">
              <div className="flex items-center gap-2">
                {itemIndicator === 'dot' && (
                  <span
                    className="h-2.5 w-2.5 shrink-0 rounded-full"
                    style={{ backgroundColor: item.color }}
                  />
                )}
                {itemIndicator === 'line' && (
                  <span
                    className="h-0.5 w-3 shrink-0 rounded-full"
                    style={{ backgroundColor: item.color }}
                  />
                )}
                {itemIndicator === 'dashed' && (
                  <span
                    className="h-0.5 w-3 shrink-0 rounded-full border-t-2 border-dashed"
                    style={{ borderColor: item.color }}
                  />
                )}
                <span className="text-sm text-muted-foreground">{name}</span>
              </div>
              <span className="text-sm font-medium tabular-nums">
                {valueFormatter(item.value)}
              </span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

export const CHART_COLORS = [
  'var(--chart-1)',
  'var(--chart-2)',
  'var(--chart-3)',
  'var(--chart-4)',
  'var(--chart-5)',
] as const

export const NAMED_COLORS: Record<string, string> = {
  blue: 'var(--chart-blue)',
  emerald: 'var(--chart-emerald)',
  amber: 'var(--chart-amber)',
  rose: 'var(--chart-rose)',
  violet: 'var(--chart-violet)',
  cyan: 'var(--chart-cyan)',
  indigo: 'var(--chart-indigo)',
  pink: 'var(--chart-pink)',
  teal: 'var(--chart-teal)',
  orange: 'var(--chart-orange)',
}

export function getChartColor(index: number): string {
  return CHART_COLORS[index % CHART_COLORS.length]
}

function isRawCssColor(color: string): boolean {
  return color.startsWith('#') || color.startsWith('var(') || /^(rgb|hsl|oklch|oklab|color)\(/.test(color)
}

export function resolveChartColor(color: string | undefined, index: number): string {
  if (color && NAMED_COLORS[color]) {
    return NAMED_COLORS[color]
  }
  if (color && isRawCssColor(color)) {
    return color
  }
  return CHART_COLORS[index % CHART_COLORS.length]
}

/**
 * Resolves one colour per category. `colors` stays positional (aligned with `categories`);
 * muted series take `MUTED_SERIES_COLOR` and are skipped when assigning the default palette,
 * so the remaining series keep the colours they would have without the muted one.
 */
export function resolveSeriesColors(
  categories: string[],
  colors: string[] | undefined,
  seriesStyles: Record<string, ChartSeriesStyle> | undefined,
): string[] {
  let paletteIndex = 0
  return categories.map((category, idx) => {
    if (seriesStyles?.[category]?.muted) return MUTED_SERIES_COLOR
    return resolveChartColor(colors?.[idx], paletteIndex++)
  })
}

const LEGEND_ICON_SIZE = 8
const DASHED_LEGEND_ICON_SIZE = 14

/**
 * Legend icon for one series: a line with the series dash, or the default dot. Set it per series;
 * `iconType` on the Recharts `<Legend>` would override it for all of them.
 */
export function resolveSeriesLegendType(style: ChartSeriesStyle | undefined): 'plainline' | 'circle' {
  return style?.dashed ? 'plainline' : 'circle'
}

/** The icon size is shared by the whole legend; a dashed icon needs more room for its dashes to show. */
export function resolveLegendIconSize(
  categories: string[],
  seriesStyles: Record<string, ChartSeriesStyle> | undefined,
): number {
  return categories.some((category) => seriesStyles?.[category]?.dashed) ? DASHED_LEGEND_ICON_SIZE : LEGEND_ICON_SIZE
}
