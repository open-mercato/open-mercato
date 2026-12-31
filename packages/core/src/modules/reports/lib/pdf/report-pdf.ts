import type {
  Dataset,
  FilterExpr,
  ParameterDef,
  ReportColumnDescriptor,
  RelativeDateFilter,
  ReportDefinition,
} from '@open-mercato/shared/modules/reports/dsl'
import { readFieldValue } from '../aggregator'
import { cellTone, conditionalFormatMap } from '../conditional-format'
import { buildChartRenderPlan, chartPaletteFor, formatChartRenderPlan, type ChartSpec } from '../chart-spec'
import { describeField } from '../columns'
import type { ExecutionResult } from '../execute'
import { humanizeHeader, pickExportColumns, rollupGroupKeys } from '../export'
import { expandResultWithDetails, isDetailExportRow } from '../group-details'
import { columnHeaderLabel, findColumn, formatReportValue, NULL_DISPLAY, rollupCellLabel, type FormatContext } from '../format'
import { renderChartSvg } from './chart-svg'
import { parameterDisplayLabel } from '../parameter-labels'
import {
  pageSizeForLocale,
  type PdfBlock,
  type PdfCriterion,
  type PdfLabels,
  type PdfTable,
  type ReportPdfDocument,
} from './html'

export type Translate = (key: string, fallback: string) => string

const DEFAULT_PDF_MAX_ROWS = 2000
const DEFAULT_PDF_TIMEOUT_MS = 60_000
/** Pivot tables wider than this many columns print landscape. */
export const PDF_LANDSCAPE_COLUMNS = 8
/** Pivot column cap in print (the full matrix is in XLSX). */
export const PDF_MAX_PIVOT_COLUMNS = 24

/** Rows printed per table (`OM_REPORTS_PDF_MAX_ROWS`, default 2 000). */
export function readPdfMaxRows(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.OM_REPORTS_PDF_MAX_ROWS)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_PDF_MAX_ROWS
}

/** Chromium render timeout for report PDFs (`OM_REPORTS_PDF_TIMEOUT_MS`, default 60 s). */
export function readPdfTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.OM_REPORTS_PDF_TIMEOUT_MS)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_PDF_TIMEOUT_MS
}

export function pdfLabels(translate: Translate): PdfLabels {
  return {
    asOf: translate('reports.pdf.asOf', 'As of'),
    runBy: translate('reports.pdf.runBy', 'Run by'),
    folder: translate('reports.pdf.folder', 'Folder'),
    criteria: translate('reports.pdf.criteria', 'Filters'),
    page: translate('reports.pdf.page', 'Page'),
    of: translate('reports.pdf.of', 'of'),
    noRows: translate('reports.pdf.noRows', 'No rows match these filters.'),
    chartsUnavailable: translate('reports.pdf.chartsUnavailable', 'Charts unavailable: the PDF renderer is not available, so this file contains tables only.'),
    rowsCapped: translate('reports.pdf.rowsCapped', 'Showing {shown} of {total} rows. Download XLSX for the full data.'),
  }
}

export function formatAsOf(date: Date, locale: string, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(date) + ` (${timeZone})`
  } catch {
    return date.toISOString()
  }
}

function flattenFilters(filters: readonly FilterExpr[]): Exclude<FilterExpr, { kind: 'group' }>[] {
  const out: Exclude<FilterExpr, { kind: 'group' }>[] = []
  for (const filter of filters) {
    if (filter.kind === 'group') out.push(...flattenFilters(filter.children))
    else out.push(filter)
  }
  return out
}

function fieldLabel(dataset: Dataset, key: string, translate: Translate): string {
  const descriptor = describeField(dataset, key)
  return descriptor.labelKey ? translate(descriptor.labelKey, humanizeHeader(key)) : humanizeHeader(key)
}

function valueWords(value: unknown, column: ReportColumnDescriptor | undefined, ctx: FormatContext): string {
  if (Array.isArray(value)) return value.map((entry) => formatReportValue(entry, column, ctx)).join(', ')
  if (value && typeof value === 'object') {
    const range = value as { from?: unknown; to?: unknown }
    if ('from' in range || 'to' in range) {
      return `${range.from ? formatReportValue(range.from, column, ctx) : '…'} – ${range.to ? formatReportValue(range.to, column, ctx) : '…'}`
    }
  }
  return formatReportValue(value, column, ctx)
}

function opWords(op: string, values: string, translate: Translate): string {
  switch (op) {
    case 'eq':
    case 'in':
      return values
    case 'is_null':
      return translate('reports.detail.filters.op.is_null', 'is null')
    case 'is_not_null':
      return translate('reports.detail.filters.op.is_not_null', 'is not null')
    default:
      return `${translate(`reports.detail.filters.op.${op}`, op)} ${values}`
  }
}

/** "Within today − 30 days", "On start of month − 1 month". */
export function describeRelativeDate(filter: RelativeDateFilter, translate: Translate): string {
  const op = translate(`reports.relativeDate.op.${filter.op}`, filter.op)
  const anchor = translate(`reports.relativeDate.anchor.${filter.anchor}`, filter.anchor.replace(/_/g, ' '))
  const offset = Math.trunc(Number(filter.offset ?? 0))
  if (!offset) return `${op} ${anchor}`
  const unit = translate(`reports.relativeDate.unit.${filter.unit ?? 'day'}`, filter.unit ?? 'day')
  return `${op} ${anchor} ${offset > 0 ? '+' : '−'} ${Math.abs(offset)} ${unit}`
}

/**
 * Parameters and filters in plain words for the PDF / email header:
 * "Placed at: Last quarter", "Status: Open, Won". Parameter-bound filters
 * show the run's parameter value; unbound parameters are listed after.
 */
export function describeCriteria(input: {
  definition: ReportDefinition
  dataset: Dataset
  params?: Record<string, unknown>
  parameterDefs?: readonly ParameterDef[]
  translate: Translate
  locale: string
  timeZone: string
}): PdfCriterion[] {
  const { dataset, translate } = input
  const params = input.params ?? {}
  const ctx: FormatContext = { locale: input.locale, timeZone: input.timeZone, translate }
  const out: PdfCriterion[] = []
  const usedParams = new Set<string>()
  for (const filter of flattenFilters(input.definition.filters ?? [])) {
    const label = fieldLabel(dataset, filter.field, translate)
    const column = describeField(dataset, filter.field)
    if (filter.kind === 'date_range') {
      const value =
        filter.token === 'custom'
          ? `${filter.from ?? '…'} – ${filter.to ?? '…'}`
          : translate(`reports.detail.filters.dateRangeToken.${filter.token}`, filter.token)
      out.push({ label, value })
      continue
    }
    if (filter.kind === 'relative_date') {
      out.push({ label, value: describeRelativeDate(filter, translate) })
      continue
    }
    if (filter.kind === 'parameter') {
      usedParams.add(filter.parameter)
      const def = input.parameterDefs?.find((p) => p.key === filter.parameter)
      const raw = params[filter.parameter] ?? def?.defaultValue
      if (raw === undefined || raw === null || raw === '') continue
      const value =
        typeof raw === 'string' && def?.kind === 'date_range'
          ? translate(`reports.detail.filters.dateRangeToken.${raw}`, raw)
          : valueWords(raw, column, ctx)
      out.push({ label, value: opWords(filter.op, value, translate) })
      continue
    }
    const value = filter.op === 'is_null' || filter.op === 'is_not_null' ? '' : valueWords(filter.value, column, ctx)
    out.push({ label, value: opWords(filter.op, value, translate) })
  }
  for (const def of input.parameterDefs ?? []) {
    if (usedParams.has(def.key)) continue
    const raw = params[def.key] ?? def.defaultValue
    if (raw === undefined || raw === null || raw === '') continue
    const label = def.labelKey ? parameterDisplayLabel(def, translate) : humanizeHeader(def.key)
    out.push({ label, value: typeof raw === 'object' ? valueWords(raw, undefined, ctx) : String(raw) })
  }
  return out
}

const NUMERIC_KINDS = new Set(['integer', 'float', 'money', 'pivot_cell'])

function columnHeader(key: string, column: ReportColumnDescriptor | undefined, translate: Translate): string {
  return columnHeaderLabel(key, column, translate)
}

/** Display table for a result: formatted cells, capped rows (and pivot columns), subtotal rows emphasised. */
export function buildPdfTable(input: {
  definition: ReportDefinition
  result: ExecutionResult
  translate: Translate
  locale: string
  timeZone: string
  maxRows: number
  total?: number
  maxColumns?: number
}): PdfTable {
  const { translate } = input
  // A result run with details prints each group's Details rows under it.
  const result = expandResultWithDetails(input.definition, input.result)
  const expanded = result !== input.result
  const allKeys = pickExportColumns(input.definition, result).map((column) => column.field)
  const keys = input.maxColumns && allKeys.length > input.maxColumns ? allKeys.slice(0, input.maxColumns) : allKeys
  const columns = keys.map((key) => findColumn(result.meta.columns, key))
  const rows = result.rows.slice(0, input.maxRows)
  const formats = conditionalFormatMap(input.definition.conditionalFormats)
  const toned = keys.some((key) => formats.has(key))
  const groupKeys = rollupGroupKeys(input.definition)
  return {
    headers: keys.map((key, i) => columnHeader(key, columns[i], translate)),
    numericColumns: columns.flatMap((column, i) => (column && NUMERIC_KINDS.has(column.kind) ? [i] : [])),
    rows: rows.map((row) => {
      const level = typeof row._level === 'number' ? row._level : 0
      return {
        emphasis: level !== 0 || row._other === true,
        ...(isDetailExportRow(row) ? { detail: true } : {}),
        ...(toned ? { tones: keys.map((key) => cellTone(formats.get(key), readFieldValue(row, key))) } : {}),
        cells: keys.map((key, i) =>
          (expanded && readFieldValue(row, key) === undefined ? '' : null) ?? rollupCellLabel(row, groupKeys, key, translate) ?? formatReportValue(readFieldValue(row, key), columns[i], {
            locale: input.locale,
            timeZone: input.timeZone,
            translate,
            row,
            fkLabels: result.meta.fkLabels,
          }),
        ),
      }
    }),
    shown: rows.length,
    total: expanded ? result.rows.length : Math.max(input.total ?? result.total, rows.length),
  }
}

/** Chart of a chart report as static SVG (empty string when nothing is plottable). */
export function buildChartSvg(input: {
  chart: ChartSpec
  /** The report's group keys; a scatter with a measure on X plots one series per group. */
  groupBy?: readonly string[]
  result: ExecutionResult
  translate: Translate
  locale: string
  timeZone: string
  width?: number
  height?: number
}): string {
  const { chart, result, translate } = input
  const ctx = { locale: input.locale, timeZone: input.timeZone, translate, fkLabels: result.meta.fkLabels }
  const seriesOrder = chart.seriesField ? findColumn(result.meta.columns, chart.seriesField)?.definedOrder : undefined
  const raw = buildChartRenderPlan(chart, result.rows, { groupBy: input.groupBy, seriesOrder })
  const plan = formatChartRenderPlan(raw, result.rows, chart, {
    formatValue: (value, key, row) => formatReportValue(value, findColumn(result.meta.columns, key), { ...ctx, row }),
    seriesLabel: (key) => columnHeader(key, findColumn(result.meta.columns, key), translate),
    otherSeriesLabel: translate('reports.chart.otherSeries', 'Other'),
  })
  const firstY = chart.yFields[0]
  const yColumn = firstY ? findColumn(result.meta.columns, firstY) : undefined
  const numberFormat = new Intl.NumberFormat(input.locale, { maximumFractionDigits: 2, notation: 'compact' })
  const percentFormat = new Intl.NumberFormat(input.locale, { style: 'percent', maximumFractionDigits: 1 })
  return renderChartSvg(plan, {
    width: input.width,
    height: input.height,
    palette: chartPaletteFor(chart),
    xAxisTitle: chart.xAxisLabel,
    yAxisTitle: chart.yAxisLabel,
    formatNumber: (value) =>
      yColumn?.kind === 'money' && yColumn.currency
        ? formatReportValue(value, yColumn, ctx)
        : numberFormat.format(value),
    formatPercent: (ratio) => (ratio === null ? '—' : percentFormat.format(ratio)),
    funnelLabels: {
      ofFirst: translate('reports.chart.funnel.ofFirst', 'of first'),
      ofPrevious: translate('reports.chart.funnel.ofPrevious', 'of previous'),
    },
  })
}

/** Report body by type: chart (SVG) + table; summary as metric cards; grouped / pivot / flat list as a table. */
export function buildReportPdfBlock(input: {
  definition: ReportDefinition
  result: ExecutionResult
  translate: Translate
  locale: string
  timeZone: string
  maxRows: number
  total?: number
  chartWidth?: number
  chartHeight?: number
  withTable?: boolean
}): PdfBlock & { columnCount: number } {
  const { definition, result } = input
  if (definition.type === 'summary') {
    const row = result.rows[0] ?? {}
    const keys = pickExportColumns(definition, result).map((column) => column.field)
    return {
      columnCount: keys.length,
      metrics: keys.map((key) => {
        const column = findColumn(result.meta.columns, key)
        const value = readFieldValue(row, key)
        return {
          label: columnHeader(key, column, input.translate),
          value: value === undefined ? NULL_DISPLAY : formatReportValue(value, column, { locale: input.locale, timeZone: input.timeZone, translate: input.translate, row }),
        }
      }),
    }
  }
  const table =
    input.withTable === false
      ? null
      : buildPdfTable({
          ...input,
          maxColumns: definition.type === 'pivot' ? PDF_MAX_PIVOT_COLUMNS : undefined,
        })
  const chartSvg =
    definition.type === 'chart'
      ? buildChartSvg({
          chart: definition.chart as ChartSpec,
          groupBy: definition.groupBy,
          result,
          translate: input.translate,
          locale: input.locale,
          timeZone: input.timeZone,
          width: input.chartWidth,
          height: input.chartHeight,
        })
      : null
  return { columnCount: table?.headers.length ?? 0, table, chartSvg: chartSvg || null }
}

export function buildReportPdfDocument(input: {
  report: { name: string; description?: string | null }
  folderPath?: string | null
  runBy?: string | null
  definition: ReportDefinition
  dataset: Dataset
  result: ExecutionResult
  total?: number
  params?: Record<string, unknown>
  parameterDefs?: readonly ParameterDef[]
  translate: Translate
  locale: string
  timeZone: string
  asOf: Date
  maxRows?: number
}): ReportPdfDocument {
  const maxRows = input.maxRows ?? readPdfMaxRows()
  const block = buildReportPdfBlock({ ...input, maxRows })
  const wide = input.definition.type === 'pivot' && block.columnCount > PDF_LANDSCAPE_COLUMNS
  return {
    ...block,
    title: input.report.name,
    description: input.report.description ?? null,
    folderPath: input.folderPath ?? null,
    runBy: input.runBy ?? null,
    asOf: formatAsOf(input.asOf, input.locale, input.timeZone),
    criteria: describeCriteria(input),
    pageSize: pageSizeForLocale(input.locale),
    landscape: wide || block.columnCount > 12,
    lang: input.locale.split(/[-_]/)[0] || 'en',
    labels: pdfLabels(input.translate),
  }
}
