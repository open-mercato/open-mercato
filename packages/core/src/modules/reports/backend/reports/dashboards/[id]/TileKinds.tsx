"use client"

import * as React from 'react'
import Link from 'next/link'
import { useOptionalLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import { TruncatedCell } from '@open-mercato/ui/backend/TruncatedCell'
import { parseMarkdown, type MarkdownInline } from '../../../../lib/markdown'
import type { DashboardTone, GaugeSegment } from '../../../../lib/dashboard-tiles'
import { useElementSize, type ElementSize } from './useElementSize'

export type MetricView = {
  value: number | null
  label: string | null
  target: number | null
  tone: DashboardTone
  comparison: 'previous_period' | 'same_period_last_year' | 'none'
  comparisonAvailable: boolean
  previous: number | null
  delta: number | null
  ratio: number | null
}

export type GaugeView = { value: number | null; min: number; max: number; fraction: number; tone: DashboardTone; segments?: GaugeSegment[] }

const TONE_TEXT: Record<DashboardTone, string> = {
  success: 'text-status-success-text',
  warning: 'text-status-warning-text',
  error: 'text-status-error-text',
  neutral: 'text-foreground',
}

const TONE_ICON: Record<DashboardTone, string> = {
  success: 'text-status-success-icon',
  warning: 'text-status-warning-icon',
  error: 'text-status-error-icon',
  neutral: 'text-muted-foreground',
}

export function useNumberFormat() {
  const locale = useOptionalLocale() ?? 'en'
  return React.useCallback(
    (value: number | null, options?: Intl.NumberFormatOptions) => (value === null ? '—' : value.toLocaleString(locale, { maximumFractionDigits: 2, ...options })),
    [locale],
  )
}

function renderInline(nodes: readonly MarkdownInline[], keyPrefix: string): React.ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`
    switch (node.type) {
      case 'text':
        return <React.Fragment key={key}>{node.text}</React.Fragment>
      case 'strong':
        return <strong key={key}>{renderInline(node.children, key)}</strong>
      case 'em':
        return <em key={key}>{renderInline(node.children, key)}</em>
      case 'code':
        return <code key={key} className="rounded bg-muted px-1 font-mono text-xs">{node.text}</code>
      case 'link':
        return node.href.startsWith('/') ? (
          <Link key={key} href={node.href} className="text-primary underline">{renderInline(node.children, key)}</Link>
        ) : (
          <a key={key} href={node.href} target="_blank" rel="noopener noreferrer nofollow" className="text-primary underline">
            {renderInline(node.children, key)}
          </a>
        )
    }
  })
}

/** Sanitised markdown (no HTML; http/https and internal links only). */
export function MarkdownView({ source }: { source: string }) {
  const blocks = React.useMemo(() => parseMarkdown(source), [source])
  return (
    <div className="space-y-2 text-sm text-foreground">
      {blocks.map((block, index) => {
        const key = `b${index}`
        if (block.type === 'heading') {
          const className = block.level === 1 ? 'text-lg font-semibold' : block.level === 2 ? 'text-base font-semibold' : 'text-sm font-semibold'
          return <p key={key} role="heading" aria-level={block.level} className={className}>{renderInline(block.children, key)}</p>
        }
        if (block.type === 'list') {
          const items = block.items.map((item, itemIndex) => <li key={`${key}-${itemIndex}`}>{renderInline(item, `${key}-${itemIndex}`)}</li>)
          return block.ordered
            ? <ol key={key} className="list-decimal space-y-1 pl-5">{items}</ol>
            : <ul key={key} className="list-disc space-y-1 pl-5">{items}</ul>
        }
        return <p key={key}>{renderInline(block.children, key)}</p>
      })}
    </div>
  )
}

/**
 * Metric tile. `valueClassName` is the DS text size of the value, scaled by
 * the tile height (`valueTextClassForHeight`); `text-3xl` by default.
 */
export function MetricTileView({ metric, onDrill, valueClassName = 'text-3xl' }: { metric: MetricView; onDrill?: () => void; valueClassName?: string }) {
  const t = useT()
  const format = useNumberFormat()
  const deltaTone: DashboardTone = metric.delta === null || metric.delta === 0 ? 'neutral' : metric.delta > 0 ? 'success' : 'error'
  const value = (
    <span className={`truncate font-semibold ${valueClassName} ${TONE_TEXT[metric.tone]}`} data-testid="dashboard-metric-value">
      {format(metric.value)}
    </span>
  )
  return (
    <div className="flex h-full min-w-0 flex-col justify-center gap-1">
      {metric.label ? <span className="truncate text-xs text-muted-foreground">{metric.label}</span> : null}
      {onDrill ? (
        <Button type="button" variant="ghost" className="h-auto w-fit max-w-full justify-start p-0 text-left hover:bg-transparent hover:underline" onClick={onDrill}>{value}</Button>
      ) : value}
      {metric.target !== null ? (
        <span className="text-xs text-muted-foreground">
          {t('reports.dashboard.metric.targetLine', 'Target {target}', { target: format(metric.target) })}
        </span>
      ) : null}
      {metric.comparison !== 'none' ? (
        metric.comparisonAvailable ? (
          <span className={`text-xs ${TONE_TEXT[deltaTone]}`}>
            {metric.delta === null
              ? t('reports.dashboard.metric.noPrevious', 'No data for the comparison period')
              : t(`reports.dashboard.metric.delta.${metric.comparison}`, '{delta} vs previous', {
                delta: `${metric.delta > 0 ? '+' : ''}${format(metric.delta)}${metric.ratio !== null ? ` (${metric.ratio > 0 ? '+' : ''}${format(metric.ratio * 100, { maximumFractionDigits: 1 })}%)` : ''}`,
              })}
          </span>
        ) : (
          <span className="text-xs text-muted-foreground">
            {t('reports.dashboard.metric.comparisonUnavailable', 'Comparison needs a date range filter or parameter on the report')}
          </span>
        )
      ) : null}
    </div>
  )
}

/** Half-circle gauge; the arc length encodes `fraction`, the tone colours it. */
// Dial geometry in the SVG's own units: a half circle over the centre point.
const GAUGE_CX = 50
const GAUGE_CY = 48
const GAUGE_R = 36
const GAUGE_STROKE = 11
/** Gap between bands, as a fraction of the dial. */
const GAUGE_BAND_GAP = 0.006

/** Point on the dial at `fraction` (0 = left end, 1 = right end) and `radius`. */
function dialPoint(fraction: number, radius: number): { x: number; y: number } {
  const angle = Math.PI * (1 - fraction)
  return { x: GAUGE_CX + radius * Math.cos(angle), y: GAUGE_CY - radius * Math.sin(angle) }
}

function dialArc(from: number, to: number): string {
  const start = dialPoint(from, GAUGE_R)
  const end = dialPoint(to, GAUGE_R)
  return `M${start.x.toFixed(2)} ${start.y.toFixed(2)} A${GAUGE_R} ${GAUGE_R} 0 0 1 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`
}

/**
 * Gauge in the style of a CRM dashboard dial: the arc split into its coloured
 * bands, a needle at the value (pinned to the end when the value is out of
 * range), the band limits around the arc and the value under it.
 */
export function GaugeTileView({ gauge, valueClassName = 'text-2xl' }: { gauge: GaugeView; valueClassName?: string }) {
  const t = useT()
  const format = useNumberFormat()
  const compact = React.useCallback((value: number) => format(value, { notation: 'compact', maximumFractionDigits: 1 }), [format])
  const segments = gauge.segments?.length ? gauge.segments : [{ from: 0, to: 1, upTo: gauge.max, tone: 'neutral' as DashboardTone }]
  const needle = gauge.value === null ? null : dialPoint(gauge.fraction, GAUGE_R - GAUGE_STROKE / 2 - 2)
  const needleBase = gauge.value === null ? null : {
    left: dialPoint(gauge.fraction - 0.5, 2.2),
    right: dialPoint(gauge.fraction + 0.5, 2.2),
  }
  const outOfRange = gauge.value !== null && (gauge.value > gauge.max || gauge.value < gauge.min)
  const limits = segments.slice(0, -1).map((segment) => ({ fraction: segment.to, value: segment.upTo }))
  return (
    <div className="flex h-full min-h-0 flex-col items-center justify-center gap-1">
      <svg viewBox="0 0 100 60" className="min-h-0 w-full max-w-64 flex-1" role="img" aria-label={format(gauge.value)}>
        {segments.map((segment, index) => (
          <path
            key={index}
            d={dialArc(segment.from + (index > 0 ? GAUGE_BAND_GAP / 2 : 0), segment.to - (index < segments.length - 1 ? GAUGE_BAND_GAP / 2 : 0))}
            fill="none"
            stroke="currentColor"
            strokeWidth={GAUGE_STROKE}
            className={segment.tone === 'neutral' ? 'text-muted' : TONE_ICON[segment.tone]}
          />
        ))}
        {limits.map((limit, index) => {
          const point = dialPoint(limit.fraction, GAUGE_R + GAUGE_STROKE / 2 + 4)
          return (
            <text key={index} x={point.x} y={point.y} textAnchor="middle" dominantBaseline="central" className="fill-muted-foreground" style={{ fontSize: 4.2 }}>
              {compact(limit.value)}
            </text>
          )
        })}
        {needle && needleBase ? (
          <g className="text-foreground" data-testid="reports-gauge-needle">
            <polygon
              points={`${needle.x.toFixed(2)},${needle.y.toFixed(2)} ${needleBase.left.x.toFixed(2)},${needleBase.left.y.toFixed(2)} ${needleBase.right.x.toFixed(2)},${needleBase.right.y.toFixed(2)}`}
              fill="currentColor"
            />
            <circle cx={GAUGE_CX} cy={GAUGE_CY} r={3.2} fill="currentColor" />
          </g>
        ) : null}
        <text x={GAUGE_CX - GAUGE_R} y={GAUGE_CY + 8} textAnchor="middle" className="fill-muted-foreground" style={{ fontSize: 4.2 }}>{compact(gauge.min)}</text>
        <text x={GAUGE_CX + GAUGE_R} y={GAUGE_CY + 8} textAnchor="middle" className="fill-muted-foreground" style={{ fontSize: 4.2 }}>{compact(gauge.max)}</text>
      </svg>
      <span className={`font-semibold tabular-nums ${valueClassName} ${TONE_TEXT[gauge.tone]}`}>{format(gauge.value)}</span>
      {outOfRange ? (
        <span className="text-xs text-muted-foreground">
          {gauge.value !== null && gauge.value > gauge.max
            ? t('reports.dashboards.gauge.aboveMax', 'Above the dial maximum')
            : t('reports.dashboards.gauge.belowMin', 'Below the dial minimum')}
        </span>
      ) : null}
    </div>
  )
}

export function RecordListTileView({
  rows,
  columns,
  recordHref,
  columnLabel,
  formatValue,
  compact = false,
}: {
  rows: Record<string, unknown>[]
  columns: string[]
  recordHref: string | null
  columnLabel: (column: string) => string
  formatValue: (value: unknown, column: string, row: Record<string, unknown>) => string
  /** Dashboard tile density: fixed columns, truncated cells with a tooltip, no horizontal scroll. */
  compact?: boolean
}) {
  const t = useT()
  if (!rows.length) return <p className="text-sm text-muted-foreground">{t('reports.embed.empty', 'No data.')}</p>
  const cell = (content: React.ReactNode) => (compact ? <TruncatedCell maxWidth="100%">{content}</TruncatedCell> : content)
  return (
    <div className={compact ? 'overflow-hidden' : 'overflow-x-auto'}>
      <table className={compact ? 'w-full table-fixed text-xs' : 'w-full text-sm'}>
        <thead>
          <tr className="border-b border-border">
            {columns.map((column) => (
              <th key={column} className={compact ? 'px-2 py-1 text-left text-xs font-medium text-muted-foreground' : 'px-2 py-1.5 text-left text-xs font-medium text-muted-foreground'}>{cell(columnLabel(column))}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => {
            const id = typeof row.id === 'string' || typeof row.id === 'number' ? String(row.id) : null
            const href = recordHref && id ? recordHref.replace('{id}', encodeURIComponent(id)) : null
            return (
              <tr key={id ?? index} className="border-b border-border/60 last:border-b-0">
                {columns.map((column, columnIndex) => (
                  <td key={column} className={compact ? 'px-2 py-1 align-top' : 'px-2 py-1.5 align-top'}>
                    {cell(href && columnIndex === 0 ? (
                      <Link href={href} className="text-primary hover:underline">{formatValue(row[column], column, row)}</Link>
                    ) : formatValue(row[column], column, row))}
                  </td>
                ))}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

export type TileFit = 'chart' | 'scroll' | 'scale'

const TILE_FIT_CLASSES: Record<TileFit, string> = {
  chart: 'overflow-hidden',
  scroll: 'overflow-y-auto overflow-x-hidden',
  scale: 'overflow-hidden',
}

/**
 * Body of a dashboard tile (reports review feedback round 2, #11). Measures
 * its own height (whole pixels, rAF-batched) and hands it to `children`, so
 * charts fill the body (`chart`: never scrolls), tables scroll vertically only
 * (`scroll`), and metric / gauge / summary values scale their text (`scale`).
 */
export function TileBody({
  fit,
  className,
  children,
}: {
  fit: TileFit
  className?: string
  children: (size: ElementSize) => React.ReactNode
}) {
  const [ref, size] = useElementSize<HTMLDivElement>()
  return (
    <div ref={ref} className={`min-h-0 min-w-0 flex-1 ${TILE_FIT_CLASSES[fit]} ${className ?? ''}`.trim()} data-tile-fit={fit}>
      {children(size)}
    </div>
  )
}
