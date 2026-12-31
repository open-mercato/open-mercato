import type { Row } from '../aggregator'
import { chartColorName, shouldShowDataLabels, truncateAxisLabel, type ChartRenderPlan, type FunnelStep } from '../chart-spec'
import { escapeHtml } from './html'

/**
 * Static SVG for a chart render plan — the PDF renderer runs with
 * JavaScript disabled, so charts are drawn on the server as plain SVG with
 * a fixed size. Colors reference the DS chart palette through CSS
 * variables (`--report-chart-<name>`) that the PDF stylesheet defines.
 */

export type ChartSvgOptions = {
  width?: number
  height?: number
  palette: readonly string[]
  /** Value label for the Y axis / data labels / pie slices. */
  formatNumber?: (value: number) => string
  /** Axis titles set by the report author (cartesian charts). */
  xAxisTitle?: string
  yAxisTitle?: string
  /** Funnel percentage label (ratio, 1 = 100%; null shows "—"). */
  formatPercent?: (ratio: number | null) => string
  /** Localized suffixes of the funnel percentages ("of first", "of previous"). */
  funnelLabels?: { ofFirst: string; ofPrevious: string }
}

const PADDING = { top: 16, right: 16, bottom: 56, left: 64 }
const LEGEND_ROW = 18
/** Room for an axis title (author-set `xAxisLabel` / `yAxisLabel`). */
const AXIS_TITLE = 18

function toNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim().length > 0) {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  if (typeof value === 'bigint') return Number(value)
  return null
}

function color(palette: readonly string[], index: number): string {
  return `var(--report-chart-${chartColorName(palette, index)})`
}

function fmt(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2)
}

/** "Nice" axis ticks covering `[min, max]`. */
export function niceTicks(min: number, max: number, count = 5): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0]
  if (min === max) {
    if (min === 0) return [0, 1]
    return min > 0 ? [0, min] : [min, 0]
  }
  const span = max - min
  const raw = span / Math.max(1, count)
  const magnitude = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((candidate) => span / candidate <= count) ?? 10 * magnitude
  const start = Math.floor(min / step) * step
  const end = Math.ceil(max / step) * step
  const ticks: number[] = []
  for (let value = start; value <= end + step / 2; value += step) ticks.push(Number(value.toFixed(10)))
  return ticks
}

function legendSvg(labels: readonly string[], palette: readonly string[], y: number, width: number): string {
  if (labels.length <= 1) return ''
  let x = PADDING.left
  let row = 0
  const parts: string[] = []
  labels.forEach((label, index) => {
    const text = truncateAxisLabel(label, 24)
    const itemWidth = 18 + text.length * 6.2 + 12
    if (x + itemWidth > width - PADDING.right && x > PADDING.left) {
      x = PADDING.left
      row += 1
    }
    const top = y + row * LEGEND_ROW
    parts.push(
      `<rect x="${x}" y="${top}" width="10" height="10" rx="2" fill="${color(palette, index)}"/>` +
        `<text x="${x + 14}" y="${top + 9}" class="legend">${escapeHtml(text)}</text>`,
    )
    x += itemWidth
  })
  return parts.join('')
}

type CartesianSeries = { label: string; kind: 'bar' | 'line' | 'area'; values: Array<number | null>; stacked: boolean }

function cartesianSvg(
  categories: readonly string[],
  series: readonly CartesianSeries[],
  options: Required<Pick<ChartSvgOptions, 'width' | 'height'>> & ChartSvgOptions,
  showDataLabels: boolean,
): string {
  const { width, height, palette } = options
  const legend = series.length > 1
  const xTitle = options.xAxisTitle?.trim() || ''
  const yTitle = options.yAxisTitle?.trim() || ''
  const left = PADDING.left + (yTitle ? AXIS_TITLE : 0)
  const plotBottom = height - PADDING.bottom - (legend ? LEGEND_ROW * 2 : 0) - (xTitle ? AXIS_TITLE : 0)
  const plotHeight = Math.max(40, plotBottom - PADDING.top)
  const plotWidth = Math.max(40, width - left - PADDING.right)

  const stackTotals = categories.map((_, i) =>
    series.filter((s) => s.kind === 'bar' && s.stacked).reduce((sum, s) => sum + Math.max(0, s.values[i] ?? 0), 0),
  )
  const values = series.flatMap((s) => s.values.filter((v): v is number => v !== null))
  const max = Math.max(0, ...values, ...stackTotals)
  const min = Math.min(0, ...values)
  const ticks = niceTicks(min, max)
  const lo = ticks[0]
  const hi = ticks[ticks.length - 1]
  const scaleY = (v: number) => plotBottom - ((v - lo) / (hi - lo || 1)) * plotHeight
  const band = plotWidth / Math.max(1, categories.length)
  const centerX = (i: number) => left + band * i + band / 2
  const format = options.formatNumber ?? fmt

  const parts: string[] = []
  for (const tick of ticks) {
    const y = scaleY(tick)
    parts.push(`<line x1="${left}" x2="${width - PADDING.right}" y1="${y}" y2="${y}" class="grid"/>`)
    parts.push(`<text x="${left - 6}" y="${y + 3}" text-anchor="end" class="tick">${escapeHtml(format(tick))}</text>`)
  }
  const labelEvery = Math.max(1, Math.ceil(categories.length / Math.max(1, Math.floor(plotWidth / 48))))
  categories.forEach((category, i) => {
    if (i % labelEvery !== 0) return
    parts.push(`<text x="${centerX(i)}" y="${plotBottom + 14}" text-anchor="middle" class="tick">${escapeHtml(truncateAxisLabel(category, 14))}</text>`)
  })

  const bars = series.map((s, index) => ({ s, index })).filter(({ s }) => s.kind === 'bar')
  const grouped = bars.filter(({ s }) => !s.stacked)
  const barSlot = band * 0.8
  const groupedWidth = grouped.length ? barSlot / (grouped.length + (bars.some(({ s }) => s.stacked) ? 1 : 0)) : barSlot
  const zero = scaleY(Math.max(lo, Math.min(hi, 0)))
  const stackOffsets = categories.map(() => 0)
  grouped.forEach(({ s, index }, slot) => {
    s.values.forEach((value, i) => {
      if (value === null) return
      const x = left + band * i + (band - barSlot) / 2 + slot * groupedWidth
      const y = scaleY(value)
      parts.push(`<rect x="${x}" y="${Math.min(y, zero)}" width="${Math.max(1, groupedWidth - 2)}" height="${Math.abs(zero - y)}" fill="${color(palette, index)}"/>`)
      if (showDataLabels) {
        parts.push(`<text x="${x + groupedWidth / 2}" y="${Math.min(y, zero) - 3}" text-anchor="middle" class="label">${escapeHtml(format(value))}</text>`)
      }
    })
  })
  bars.filter(({ s }) => s.stacked).forEach(({ s, index }) => {
    s.values.forEach((value, i) => {
      if (value === null || value <= 0) return
      const x = left + band * i + (band - barSlot) / 2 + grouped.length * groupedWidth
      const top = scaleY(stackOffsets[i] + value)
      const bottom = scaleY(stackOffsets[i])
      stackOffsets[i] += value
      parts.push(`<rect x="${x}" y="${top}" width="${Math.max(1, groupedWidth - 2)}" height="${Math.max(0, bottom - top)}" fill="${color(palette, index)}"/>`)
    })
  })
  series.forEach((s, index) => {
    if (s.kind === 'bar') return
    const points = s.values
      .map((value, i) => (value === null ? null : `${centerX(i)},${scaleY(value)}`))
      .filter((point): point is string => point !== null)
    if (!points.length) return
    if (s.kind === 'area') {
      const first = points[0].split(',')[0]
      const last = points[points.length - 1].split(',')[0]
      parts.push(`<polygon points="${first},${zero} ${points.join(' ')} ${last},${zero}" fill="${color(palette, index)}" fill-opacity="0.25"/>`)
    }
    parts.push(`<polyline points="${points.join(' ')}" fill="none" stroke="${color(palette, index)}" stroke-width="2"/>`)
  })
  parts.push(`<line x1="${left}" x2="${width - PADDING.right}" y1="${zero}" y2="${zero}" class="axis"/>`)
  if (xTitle) {
    parts.push(`<text x="${left + plotWidth / 2}" y="${plotBottom + 34}" text-anchor="middle" class="axis-title">${escapeHtml(truncateAxisLabel(xTitle, 60))}</text>`)
  }
  if (yTitle) {
    const cy = PADDING.top + plotHeight / 2
    parts.push(`<text x="14" y="${cy}" text-anchor="middle" transform="rotate(-90 14 ${cy})" class="axis-title">${escapeHtml(truncateAxisLabel(yTitle, 40))}</text>`)
  }
  if (legend) parts.push(legendSvg(series.map((s) => s.label), palette, plotBottom + 28 + (xTitle ? AXIS_TITLE : 0), width))
  return parts.join('')
}

function polar(cx: number, cy: number, r: number, angle: number): [number, number] {
  return [cx + r * Math.cos(angle - Math.PI / 2), cy + r * Math.sin(angle - Math.PI / 2)]
}

function pieSvg(
  data: ReadonlyArray<{ name: string; value: number }>,
  donut: boolean,
  options: Required<Pick<ChartSvgOptions, 'width' | 'height'>> & ChartSvgOptions,
): string {
  const { width, height, palette } = options
  const slices = data.filter((slice) => slice.value > 0)
  const total = slices.reduce((sum, slice) => sum + slice.value, 0)
  if (total <= 0) return ''
  const legendWidth = Math.min(220, width * 0.4)
  const r = Math.max(20, Math.min((width - legendWidth) / 2, height / 2) - 16)
  const cx = (width - legendWidth) / 2
  const cy = height / 2
  const parts: string[] = []
  let angle = 0
  slices.forEach((slice, index) => {
    const sweep = (slice.value / total) * Math.PI * 2
    if (slices.length === 1) {
      parts.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color(palette, index)}"/>`)
    } else {
      const [x1, y1] = polar(cx, cy, r, angle)
      const [x2, y2] = polar(cx, cy, r, angle + sweep)
      const large = sweep > Math.PI ? 1 : 0
      parts.push(`<path d="M${cx},${cy} L${x1},${y1} A${r},${r} 0 ${large} 1 ${x2},${y2} Z" fill="${color(palette, index)}" stroke="#fff" stroke-width="1"/>`)
    }
    angle += sweep
  })
  if (donut) parts.push(`<circle cx="${cx}" cy="${cy}" r="${r * 0.55}" fill="#fff"/>`)
  const format = options.formatNumber ?? fmt
  slices.slice(0, Math.floor(height / LEGEND_ROW) - 1).forEach((slice, index) => {
    const y = 16 + index * LEGEND_ROW
    const pct = ((slice.value / total) * 100).toFixed(1)
    parts.push(
      `<rect x="${width - legendWidth}" y="${y}" width="10" height="10" rx="2" fill="${color(palette, index)}"/>` +
        `<text x="${width - legendWidth + 14}" y="${y + 9}" class="legend">${escapeHtml(truncateAxisLabel(slice.name, 22))} · ${escapeHtml(format(slice.value))} (${pct}%)</text>`,
    )
  })
  return parts.join('')
}

function scatterSvg(
  plan: Extract<ChartRenderPlan, { kind: 'scatter' }>,
  options: Required<Pick<ChartSvgOptions, 'width' | 'height'>> & ChartSvgOptions,
): string {
  const { width, height, palette } = options
  const points = plan.series.flatMap((s) => s.data.map((row) => [toNumber(row[plan.xField]), toNumber(row[plan.yField])] as const))
  const xs = points.map(([x]) => x).filter((v): v is number => v !== null)
  const ys = points.map(([, y]) => y).filter((v): v is number => v !== null)
  if (!xs.length || !ys.length) return ''
  const xTicks = niceTicks(Math.min(...xs), Math.max(...xs))
  const yTicks = niceTicks(Math.min(0, ...ys), Math.max(...ys))
  const plotBottom = height - PADDING.bottom
  const plotWidth = width - PADDING.left - PADDING.right
  const sx = (v: number) => PADDING.left + ((v - xTicks[0]) / (xTicks[xTicks.length - 1] - xTicks[0] || 1)) * plotWidth
  const sy = (v: number) => plotBottom - ((v - yTicks[0]) / (yTicks[yTicks.length - 1] - yTicks[0] || 1)) * (plotBottom - PADDING.top)
  const format = options.formatNumber ?? fmt
  const parts: string[] = []
  for (const tick of yTicks) {
    parts.push(`<line x1="${PADDING.left}" x2="${width - PADDING.right}" y1="${sy(tick)}" y2="${sy(tick)}" class="grid"/>`)
    parts.push(`<text x="${PADDING.left - 6}" y="${sy(tick) + 3}" text-anchor="end" class="tick">${escapeHtml(format(tick))}</text>`)
  }
  for (const tick of xTicks) {
    parts.push(`<text x="${sx(tick)}" y="${plotBottom + 14}" text-anchor="middle" class="tick">${escapeHtml(format(tick))}</text>`)
  }
  plan.series.forEach((s, index) => {
    for (const row of s.data) {
      const x = toNumber(row[plan.xField])
      const y = toNumber(row[plan.yField])
      if (x === null || y === null) continue
      parts.push(`<circle cx="${sx(x)}" cy="${sy(y)}" r="3" fill="${color(palette, index)}"/>`)
    }
  })
  return parts.join('')
}

const FUNNEL_LABEL_SHARE = 0.38

function defaultPercent(ratio: number | null): string {
  return ratio === null ? '—' : `${(ratio * 100).toFixed(1)}%`
}

/** Funnel as centered horizontal bars of decreasing width, step labels on the left. */
function funnelSvg(
  steps: readonly FunnelStep[],
  options: Required<Pick<ChartSvgOptions, 'width' | 'height'>> & ChartSvgOptions,
): string {
  if (!steps.length) return ''
  const { width, height, palette } = options
  const format = options.formatNumber ?? fmt
  const percent = options.formatPercent ?? defaultPercent
  const ofFirst = options.funnelLabels?.ofFirst ?? 'of first'
  const ofPrevious = options.funnelLabels?.ofPrevious ?? 'of previous'
  const max = Math.max(0, ...steps.map((step) => step.value))
  const top = PADDING.top
  const rowHeight = Math.max(16, (height - top * 2) / steps.length)
  const labelWidth = width * FUNNEL_LABEL_SHARE
  const plotLeft = labelWidth + 8
  const plotWidth = Math.max(40, width - plotLeft - PADDING.right)
  const centerX = plotLeft + plotWidth / 2
  const parts: string[] = []
  steps.forEach((step, index) => {
    const y = top + rowHeight * index
    const barHeight = Math.max(8, rowHeight - 6)
    const barWidth = max > 0 ? Math.max(2, (Math.max(0, step.value) / max) * plotWidth) : 2
    parts.push(`<rect x="${centerX - barWidth / 2}" y="${y + 3}" width="${barWidth}" height="${barHeight}" rx="2" fill="${color(palette, index)}"/>`)
    const detail = [format(step.value), `${percent(step.pctOfFirst)} ${ofFirst}`]
    if (index > 0) detail.push(`${percent(step.pctOfPrevious)} ${ofPrevious}`)
    parts.push(`<text x="8" y="${y + rowHeight / 2 - 2}" class="legend">${escapeHtml(truncateAxisLabel(step.name, 40))}</text>`)
    parts.push(`<text x="8" y="${y + rowHeight / 2 + 10}" class="tick">${escapeHtml(detail.join(' · '))}</text>`)
  })
  return parts.join('')
}

function categoryLabels(data: readonly Row[], index: string): string[] {
  return data.map((row) => {
    const value = row[index]
    return value === null || value === undefined ? '—' : String(value)
  })
}

/** Render a (display-formatted) chart plan as a standalone `<svg>` string. Empty string when nothing is plottable. */
export function renderChartSvg(plan: ChartRenderPlan, options: ChartSvgOptions): string {
  const sized = { ...options, width: options.width ?? 720, height: options.height ?? 320 }
  let body = ''
  if (plan.kind === 'pie' || plan.kind === 'donut') {
    body = pieSvg(plan.data, plan.kind === 'donut', sized)
  } else if (plan.kind === 'funnel') {
    body = funnelSvg(plan.data, sized)
  } else if (plan.kind === 'scatter') {
    body = scatterSvg(plan, sized)
  } else if (plan.kind === 'combo') {
    const series = plan.series.map((s) => ({
      label: s.label,
      kind: s.kind,
      stacked: Boolean(s.stackId),
      values: plan.data.map((row) => toNumber(row[s.key])),
    }))
    body = cartesianSvg(categoryLabels(plan.data, plan.index), series, sized, false)
  } else if (plan.kind === 'bar' || plan.kind === 'line' || plan.kind === 'area') {
    const series = plan.categories.map((key) => ({
      label: key,
      kind: plan.kind,
      stacked: plan.kind === 'bar' && Boolean(plan.stacked),
      values: plan.data.map((row) => toNumber(row[key])),
    }))
    const showLabels = shouldShowDataLabels('auto', {
      kind: plan.kind,
      pointCount: plan.data.length,
      seriesCount: series.length,
      stacked: plan.stacked,
    })
    body = cartesianSvg(categoryLabels(plan.data, plan.index), series, sized, showLabels)
  }
  if (!body) return ''
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" class="report-chart" width="${sized.width}" height="${sized.height}" ` +
    `viewBox="0 0 ${sized.width} ${sized.height}" role="img">${body}</svg>`
  )
}
