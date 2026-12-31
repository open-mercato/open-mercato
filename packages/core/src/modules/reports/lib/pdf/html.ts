import type { ConditionalFormatTone } from '@open-mercato/shared/modules/reports/dsl'
import { TONE_FILE_COLORS } from '../conditional-format'
/**
 * Print HTML for report and dashboard PDFs. Pure string builders: no
 * scripts, no external resources (the renderer blocks network and runs
 * with JavaScript disabled). Page size, orientation, repeated table
 * headers and page numbers come from print CSS.
 */

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function cssString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ')}"`
}

export type PdfPageSize = 'A4' | 'Letter'

/** Letter for US / Canada / Mexico / Philippines style locales, A4 elsewhere. */
export function pageSizeForLocale(locale: string | undefined | null): PdfPageSize {
  const region = (locale ?? '').split(/[-_]/)[1]?.toUpperCase()
  return region && ['US', 'CA', 'MX', 'PH', 'CL', 'CO', 'VE', 'GT', 'PR'].includes(region) ? 'Letter' : 'A4'
}

/** DS chart palette for print (the app's `--chart-*` named colors, inlined because the PDF has no app stylesheet). */
export const PRINT_CHART_COLORS: Readonly<Record<string, string>> = {
  blue: '#3b82f6',
  emerald: '#10b981',
  violet: '#8b5cf6',
  amber: '#f59e0b',
  rose: '#f43f5e',
  cyan: '#06b6d4',
  indigo: '#6366f1',
  pink: '#ec4899',
  teal: '#14b8a6',
  orange: '#f97316',
  gray: '#6b7280',
  lime: '#84cc16',
  fuchsia: '#d946ef',
  sky: '#0ea5e9',
  red: '#ef4444',
  green: '#22c55e',
  yellow: '#eab308',
  slate: '#64748b',
}

export type PdfLabels = {
  asOf: string
  runBy: string
  folder: string
  criteria: string
  page: string
  of: string
  noRows: string
  chartsUnavailable: string
  /** Footer under a capped table; `{shown}` and `{total}` are interpolated. */
  rowsCapped: string
}

export type PdfCriterion = { label: string; value: string }

export type PdfTable = {
  headers: string[]
  /** Right-align these column indexes (numbers, money). */
  numericColumns: number[]
  /** `detail`: a grouped Details row, printed indented under its group. */
  rows: Array<{ cells: string[]; emphasis?: boolean; detail?: boolean; tones?: Array<ConditionalFormatTone | null> }>
  shown: number
  total: number
}

export type PdfMetric = { label: string; value: string }

export type PdfBlock = {
  chartSvg?: string | null
  table?: PdfTable | null
  metrics?: PdfMetric[] | null
}

export type ReportPdfDocument = PdfBlock & {
  title: string
  description?: string | null
  folderPath?: string | null
  runBy?: string | null
  asOf: string
  criteria: PdfCriterion[]
  chartsUnavailable?: boolean
  pageSize: PdfPageSize
  landscape: boolean
  lang: string
  labels: PdfLabels
}

export function interpolate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => (key in vars ? vars[key] : match))
}

function chartPaletteCss(): string {
  return Object.entries(PRINT_CHART_COLORS)
    .map(([name, hex]) => `--report-chart-${name}:${hex};`)
    .join('')
}

function baseCss(pageSize: PdfPageSize, landscape: boolean, labels: PdfLabels): string {
  return `
@page { size: ${pageSize} ${landscape ? 'landscape' : 'portrait'}; margin: 14mm 12mm 16mm 12mm;
  @bottom-right { content: ${cssString(labels.page)} " " counter(page) " " ${cssString(labels.of)} " " counter(pages); font: 9px sans-serif; color: #6b7280; } }
:root { ${chartPaletteCss()} }
* { box-sizing: border-box; }
body { font-family: -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, 'Noto Sans', sans-serif; font-size: 10px; color: #111827; margin: 0; }
h1 { font-size: 18px; margin: 0 0 4px; }
h2 { font-size: 12px; margin: 0 0 6px; }
.description { color: #4b5563; margin: 0 0 6px; }
.meta { color: #4b5563; display: flex; flex-wrap: wrap; gap: 4px 16px; margin-bottom: 6px; }
.criteria { border: 1px solid #e5e7eb; border-radius: 4px; padding: 6px 8px; margin-bottom: 10px; color: #374151; }
.criteria b { color: #111827; }
.notice { background: #f3f4f6; border-radius: 4px; padding: 4px 8px; margin-bottom: 8px; color: #4b5563; }
.chart { margin: 4px 0 10px; break-inside: avoid; }
.report-chart text { font-family: inherit; }
.report-chart .tick { font-size: 9px; fill: #6b7280; }
.report-chart .axis-title { font-size: 10px; font-weight: 600; fill: #374151; }
.report-chart .legend { font-size: 9px; fill: #374151; }
.report-chart .label { font-size: 8px; fill: #374151; }
.report-chart .grid { stroke: #e5e7eb; stroke-width: 1; }
.report-chart .axis { stroke: #9ca3af; stroke-width: 1; }
table { width: 100%; border-collapse: collapse; }
thead { display: table-header-group; }
tr { break-inside: avoid; }
th { text-align: left; font-weight: 600; background: #f9fafb; border-bottom: 1px solid #d1d5db; padding: 4px 6px; }
td { border-bottom: 1px solid #f3f4f6; padding: 3px 6px; vertical-align: top; }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
tr.emphasis td { font-weight: 600; background: #f9fafb; }
tr.detail td { color: #4b5563; font-size: 0.95em; }
tr.detail td:not(.num) { padding-left: 18px; }
.capped { color: #4b5563; margin-top: 6px; }
.empty { color: #6b7280; padding: 8px 0; }
.metrics { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 10px; }
.metric { border: 1px solid #e5e7eb; border-radius: 6px; padding: 8px 12px; min-width: 140px; }
.metric .label { color: #6b7280; font-size: 9px; }
.metric .value { font-size: 16px; font-weight: 600; margin-top: 2px; }
.tiles { display: grid; grid-template-columns: repeat(12, 1fr); gap: 8px; }
.tile { border: 1px solid #e5e7eb; border-radius: 6px; padding: 8px; break-inside: avoid; overflow: hidden; }
.tile .report-chart { width: 100%; height: auto; }
.tile-error { color: #6b7280; }
.tiles { break-inside: avoid; page-break-inside: avoid; }
`
}

export function renderTable(table: PdfTable, labels: PdfLabels): string {
  if (!table.rows.length) return `<div class="empty">${escapeHtml(labels.noRows)}</div>`
  const numeric = new Set(table.numericColumns)
  const head = table.headers
    .map((header, i) => `<th${numeric.has(i) ? ' class="num"' : ''}>${escapeHtml(header)}</th>`)
    .join('')
  const body = table.rows
    .map((row) => {
      const cells = row.cells
        .map((cell, i) => {
          const tone = row.tones?.[i]
          const style = tone ? ` style="background:#${TONE_FILE_COLORS[tone].fill};color:#${TONE_FILE_COLORS[tone].text}"` : ''
          return `<td${numeric.has(i) ? ' class="num"' : ''}${style}>${escapeHtml(cell)}</td>`
        })
        .join('')
      const classes = [row.emphasis ? 'emphasis' : '', row.detail ? 'detail' : ''].filter(Boolean).join(' ')
      return `<tr${classes ? ` class="${classes}"` : ''}>${cells}</tr>`
    })
    .join('')
  const capped =
    table.total > table.shown
      ? `<div class="capped">${escapeHtml(
          interpolate(labels.rowsCapped, { shown: formatCount(table.shown), total: formatCount(table.total) }),
        )}</div>`
      : ''
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>${capped}`
}

function formatCount(value: number): string {
  return value.toLocaleString('en-US').replace(/,/g, '\u202f')
}

export function renderMetrics(metrics: readonly PdfMetric[]): string {
  return `<div class="metrics">${metrics
    .map((metric) => `<div class="metric"><div class="label">${escapeHtml(metric.label)}</div><div class="value">${escapeHtml(metric.value)}</div></div>`)
    .join('')}</div>`
}

function renderBlock(block: PdfBlock, labels: PdfLabels): string {
  const parts: string[] = []
  if (block.metrics?.length) parts.push(renderMetrics(block.metrics))
  if (block.chartSvg) parts.push(`<div class="chart">${block.chartSvg}</div>`)
  if (block.table) parts.push(renderTable(block.table, labels))
  return parts.join('')
}

function renderHeader(doc: {
  title: string
  description?: string | null
  folderPath?: string | null
  runBy?: string | null
  asOf: string
  criteria: PdfCriterion[]
  labels: PdfLabels
}): string {
  const meta: string[] = [`<span>${escapeHtml(doc.labels.asOf)}: ${escapeHtml(doc.asOf)}</span>`]
  if (doc.runBy) meta.push(`<span>${escapeHtml(doc.labels.runBy)}: ${escapeHtml(doc.runBy)}</span>`)
  if (doc.folderPath) meta.push(`<span>${escapeHtml(doc.labels.folder)}: ${escapeHtml(doc.folderPath)}</span>`)
  const criteria = doc.criteria.length
    ? `<div class="criteria"><b>${escapeHtml(doc.labels.criteria)}:</b> ${doc.criteria
        .map((c) => `${escapeHtml(c.label)}: ${escapeHtml(c.value)}`)
        .join('; ')}</div>`
    : ''
  return (
    `<header><h1>${escapeHtml(doc.title)}</h1>` +
    (doc.description ? `<p class="description">${escapeHtml(doc.description)}</p>` : '') +
    `<div class="meta">${meta.join('')}</div>${criteria}</header>`
  )
}

function wrapDocument(lang: string, title: string, css: string, body: string): string {
  return (
    `<!doctype html><html lang="${escapeHtml(lang)}"><head><meta charset="utf-8">` +
    `<title>${escapeHtml(title)}</title><style>${css}</style></head><body>${body}</body></html>`
  )
}

export function buildReportPdfHtml(doc: ReportPdfDocument): string {
  const notice = doc.chartsUnavailable ? `<div class="notice">${escapeHtml(doc.labels.chartsUnavailable)}</div>` : ''
  return wrapDocument(
    doc.lang,
    doc.title,
    baseCss(doc.pageSize, doc.landscape, doc.labels),
    renderHeader(doc) + notice + renderBlock(doc, doc.labels),
  )
}

export type DashboardPdfTile = PdfBlock & {
  title: string
  x: number
  y: number
  w: number
  h: number
  error?: string | null
}

export type DashboardPdfDocument = {
  title: string
  description?: string | null
  asOf: string
  runBy?: string | null
  criteria: PdfCriterion[]
  tiles: DashboardPdfTile[]
  cols: number
  pageSize: PdfPageSize
  lang: string
  labels: PdfLabels
}

/** Group tiles into visual rows (tiles whose vertical spans overlap share a row); page breaks go between rows. */
export function groupTilesIntoRows<T extends { y: number; h: number; x: number }>(tiles: readonly T[]): T[][] {
  const sorted = [...tiles].sort((a, b) => a.y - b.y || a.x - b.x)
  const rows: T[][] = []
  let bottom = -1
  for (const tile of sorted) {
    if (!rows.length || tile.y >= bottom) {
      rows.push([tile])
      bottom = tile.y + tile.h
    } else {
      rows[rows.length - 1].push(tile)
      bottom = Math.max(bottom, tile.y + tile.h)
    }
  }
  return rows.map((row) => row.sort((a, b) => a.x - b.x))
}

/** Dashboard print layout: 12-column CSS grid following the stored layout, one grid per visual row. */
export function buildDashboardPdfHtml(doc: DashboardPdfDocument): string {
  const cols = Math.max(1, doc.cols)
  const scale = 12 / cols
  const rows = groupTilesIntoRows(doc.tiles)
  const body = rows
    .map((row) => {
      const tiles = row
        .map((tile) => {
          const start = Math.min(12, Math.floor(tile.x * scale) + 1)
          const span = Math.max(1, Math.min(13 - start, Math.round(tile.w * scale)))
          const content = tile.error
            ? `<div class="tile-error">${escapeHtml(tile.error)}</div>`
            : renderBlock(tile, doc.labels)
          return `<section class="tile" style="grid-column:${start} / span ${span}"><h2>${escapeHtml(tile.title)}</h2>${content}</section>`
        })
        .join('')
      return `<div class="tiles">${tiles}</div>`
    })
    .join('<div style="height:8px"></div>')
  return wrapDocument(
    doc.lang,
    doc.title,
    baseCss(doc.pageSize, true, doc.labels),
    renderHeader({ ...doc, folderPath: null }) + body,
  )
}
