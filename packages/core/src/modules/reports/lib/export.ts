import { conditionalFormatMap } from './conditional-format'
import { columnHeaderLabel, humanizeHeader, rollupCellLabel } from './format'
import type { Dataset, ParameterDef, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { ConditionalFormat, ReportColumnDescriptor } from '@open-mercato/shared/modules/reports/dsl'
import {
  defaultExportFilename,
  formatCsvCell,
  normalizeExportFormat,
  serializeExport,
  type CrudExportColumn,
  type CrudExportFormat,
} from '@open-mercato/shared/lib/crud/exporters'
import { buildXlsx, XLSX_CONTENT_TYPE, type XlsxCellKind, type XlsxColumn } from './xlsx'
import { executeReport, type ExecutionResult } from './execute'
import type { AggregateDeps } from './sql/aggregate'
import { measureAlias } from './aggregator'
import { zoneOffset } from './relative-dates'
import { detailMergeDown, expandResultWithDetails, hasDetailRows, ROW_TYPE_KEY } from './group-details'

export type ReportExportInput = {
  dataset: Dataset
  definition: ReportDefinition
  /** Features of the **running** user (not the report owner). */
  userFeatures: ReadonlySet<string>
  tenantId: string
  organizationId: string
  /** Raw parameter values from the request body / URL / schedule frozen state. */
  params?: Record<string, unknown>
  /** Parameter declarations from the report (preferred). */
  parameterDefs?: ParameterDef[]
  /** Pin the clock when resolving relative date-range tokens. */
  now?: Date
  /** Optional override for the flat-list multi-page read cap. */
  inMemoryCap?: number
  /** Request `em` + DI container; required for aggregated definitions. */
  aggregateDeps?: AggregateDeps
  /** Aggregate statement timeout (ms). */
  timeoutMs?: number
  /** Running user id (row-level RBAC pass-through). */
  userId?: string
}

export type ReportExportArtifact = ReportSerializedExport & {
  total: number
  cap: number
  truncated: boolean
}

/**
 * Build the column list used for export. For aggregated reports the executor
 * provides `meta.fields` (groupBy keys + measure aliases, or row keys + col
 * labels for pivot); for flat_list we read the definition's `fields`. As a
 * last resort the column list is inferred from the first row.
 */
export function pickExportColumns(
  definition: ReportDefinition,
  result: ExecutionResult,
): CrudExportColumn[] {
  if (result.meta.fields && result.meta.fields.length > 0) {
    return result.meta.fields.map((field) => ({ field, header: humanizeHeader(field) }))
  }
  if (definition.type === 'flat_list' && definition.fields.length > 0) {
    return definition.fields.map((field) => ({ field, header: humanizeHeader(field) }))
  }
  if (definition.type === 'grouped') {
    const fields: CrudExportColumn[] = [
      ...definition.groupBy.map((field) => ({ field, header: humanizeHeader(field) })),
      ...definition.measures.map((m) => {
        const alias = measureAlias(m)
        return { field: alias, header: humanizeHeader(alias) }
      }),
    ]
    return fields
  }
  if (definition.type === 'summary') {
    return definition.measures.map((m) => {
      const alias = measureAlias(m)
      return { field: alias, header: humanizeHeader(alias) }
    })
  }
  // Pivot already populated meta.fields via executeReport; chart should also have it.
  if (Array.isArray(result.rows) && result.rows.length > 0) {
    const first = result.rows[0] as Record<string, unknown>
    return Object.keys(first).map((field) => ({ field, header: humanizeHeader(field) }))
  }
  return [{ field: 'id', header: 'ID' }]
}

export { humanizeHeader } from './format'

/** Group keys whose ROLLUP rows (subtotals, grand total) get a label in exports. */
export function rollupGroupKeys(definition: ReportDefinition): string[] {
  return definition.type === 'grouped' ? definition.groupBy : []
}

export type ReportExportFormat = CrudExportFormat | 'xlsx'

export const REPORT_EXPORT_FORMATS: readonly ReportExportFormat[] = ['csv', 'xlsx', 'json', 'xml', 'markdown']

export function isReportExportFormat(value: unknown): value is ReportExportFormat {
  return typeof value === 'string' && (REPORT_EXPORT_FORMATS as readonly string[]).includes(value)
}

export function normalizeReportExportFormat(raw: unknown): ReportExportFormat | null {
  if (typeof raw === 'string' && ['xlsx', 'excel', 'xls'].includes(raw.trim().toLowerCase())) return 'xlsx'
  return normalizeExportFormat(raw)
}

export function reportExportFilename(base: string | undefined | null, format: ReportExportFormat | ReportFileFormat, extension?: string): string {
  if (format !== 'xlsx' && format !== 'pdf' && !extension) return defaultExportFilename(base, format)
  const safeBase = (base && base.trim().length > 0 ? base.trim() : 'export').replace(/[^a-z0-9_\-]/gi, '_')
  return `${safeBase}.${extension ?? format}`
}

/** Formats of the file-producing export pipeline (`POST /api/reports/reports/:id/export`, schedules). */
export type ReportFileFormat = 'csv' | 'xlsx' | 'json' | 'pdf'

export const REPORT_FILE_FORMATS: readonly ReportFileFormat[] = ['csv', 'xlsx', 'json', 'pdf']

export function isReportFileFormat(value: unknown): value is ReportFileFormat {
  return typeof value === 'string' && (REPORT_FILE_FORMATS as readonly string[]).includes(value)
}

export function normalizeReportFileFormat(raw: unknown): ReportFileFormat | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim().toLowerCase()
  if (value === 'pdf') return 'pdf'
  const normalized = normalizeReportExportFormat(value)
  return normalized && isReportFileFormat(normalized) ? normalized : null
}

export const PDF_CONTENT_TYPE = 'application/pdf'
export const NDJSON_CONTENT_TYPE = 'application/x-ndjson'

function xlsxKind(kind: ReportColumnDescriptor['kind'] | undefined): XlsxCellKind {
  switch (kind) {
    case 'integer':
    case 'float':
    case 'pivot_cell':
      return 'number'
    case 'money':
      return 'money'
    case 'date':
      return 'date'
    case 'datetime':
      return 'datetime'
    case 'boolean':
      return 'boolean'
    default:
      return 'string'
  }
}

/**
 * Exports stay machine-readable: raw typed values (ISO dates, plain
 * decimals) plus, for money columns, a currency column next to the amount
 * so spreadsheets and downstream tools never lose the unit.
 */
export type ExportTranslate = (key: string, fallback: string) => string

/**
 * Output columns + row mapper for an export: the base columns, a currency
 * column after every money column, and headers from column labels in the
 * requester's locale (`labelKey` through `translate`) with a humanized key
 * as fallback. Planned once and applied page by page by streaming writers.
 */
export type ExportColumnPlan = {
  columns: CrudExportColumn[]
  /** `fkLabels` (record id -> display label, `meta.fkLabels`) replaces fk ids with their labels. */
  mapRow: (row: Record<string, unknown>, fkLabels?: Readonly<Record<string, string>>) => Record<string, unknown>
}

/**
 * Formats read by people show a record's label for an fk column, like the
 * report UI; JSON keeps the ids for the systems that import it.
 */
export function exportShowsFkLabels(format: string): boolean {
  return format !== 'json'
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

function toInstant(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
  if (typeof value !== 'string' || !value.trim()) return null
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

/** Offset (ms) of `timeZone` at `date`; an unknown zone counts as UTC. */
export function exportZoneOffsetMs(date: Date, timeZone: string | undefined): number {
  if (!timeZone || timeZone === 'UTC') return 0
  try {
    return zoneOffset(date.getTime(), timeZone)
  } catch {
    return 0
  }
}

/** ISO 8601 with the zone's offset, e.g. `2026-12-04T16:42:37.255+01:00`. */
export function formatZonedIso(date: Date, timeZone: string | undefined): string {
  const offset = exportZoneOffsetMs(date, timeZone)
  const wall = new Date(date.getTime() + offset).toISOString().slice(0, 23)
  const minutes = Math.round(Math.abs(offset) / 60_000)
  const sign = offset < 0 ? '-' : '+'
  return `${wall}${sign}${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}

/**
 * Exported date / datetime cell value (spec 4, writers): datetimes as ISO 8601
 * in the export time zone, dates as `YYYY-MM-DD` in that zone. The QueryEngine
 * returns timestamps as Postgres text (`2026-12-04 15:42:37.255+00`), so both
 * strings and `Date`s are normalised. Anything unparseable stays as it is.
 */
export function normalizeExportDateValue(value: unknown, kind: 'date' | 'datetime', timeZone: string | undefined): unknown {
  if (kind === 'date' && typeof value === 'string' && DATE_ONLY.test(value)) return value
  const instant = toInstant(value)
  if (!instant) return value
  const iso = formatZonedIso(instant, timeZone)
  return kind === 'date' ? iso.slice(0, 10) : iso
}

export function planExportColumns(
  baseColumns: CrudExportColumn[],
  descriptors: readonly ReportColumnDescriptor[] | undefined,
  translate?: ExportTranslate,
  options: { timeZone?: string; groupKeys?: readonly string[] } = {},
): ExportColumnPlan {
  const byKey = new Map((descriptors ?? []).map((descriptor) => [descriptor.key, descriptor]))
  const tr: ExportTranslate = translate ?? ((_key, fallback) => fallback)
  const headerFor = (column: CrudExportColumn): string => {
    const descriptor = byKey.get(column.field)
    return descriptor ? columnHeaderLabel(column.field, descriptor, tr) : column.header
  }
  const groupKeys = (options.groupKeys ?? []).filter((key) => baseColumns.some((column) => column.field === key))
  const present = new Set(baseColumns.map((c) => c.field))
  const extra: Array<{ after: string; field: string; value: (row: Record<string, unknown>) => unknown }> = []
  for (const descriptor of descriptors ?? []) {
    if (descriptor.kind !== 'money') continue
    if (descriptor.currencyField) {
      if (present.has(descriptor.currencyField)) continue
      const source = descriptor.currencyField
      extra.push({ after: descriptor.key, field: `${descriptor.key}__currency`, value: (row) => row[source] ?? null })
    } else if (descriptor.currency) {
      const code = descriptor.currency
      extra.push({ after: descriptor.key, field: `${descriptor.key}__currency`, value: () => code })
    }
  }
  const currencySuffix = translate ? translate('reports.export.currencyColumn', 'Currency') : 'Currency'
  const columns: CrudExportColumn[] = []
  for (const column of baseColumns) {
    const header = headerFor(column)
    columns.push({ field: column.field, header })
    for (const e of extra) if (e.after === column.field) columns.push({ field: e.field, header: `${header} ${currencySuffix}` })
  }
  const dateFields: Array<{ field: string; kind: 'date' | 'datetime' }> = []
  for (const column of baseColumns) {
    const kind = byKey.get(column.field)?.kind
    if (kind === 'date' || kind === 'datetime') dateFields.push({ field: column.field, kind })
  }
  const fkFields = baseColumns.map((column) => column.field).filter((field) => byKey.get(field)?.kind === 'fk')
  if (!extra.length && !dateFields.length && !fkFields.length && !groupKeys.length) return { columns, mapRow: (row) => row }
  return {
    columns,
    mapRow: (row, fkLabels) => {
      const copy: Record<string, unknown> = { ...row }
      for (const key of groupKeys) {
        const label = rollupCellLabel(row, groupKeys, key, tr)
        if (label) copy[key] = label
      }
      for (const e of extra) copy[e.field] = e.value(row)
      if (fkLabels) {
        for (const field of fkFields) {
          const value = copy[field]
          if (value === null || value === undefined) continue
          const label = fkLabels[String(value)]
          if (label) copy[field] = label
        }
      }
      for (const { field, kind } of dateFields) {
        if (copy[field] !== null && copy[field] !== undefined) copy[field] = normalizeExportDateValue(copy[field], kind, options.timeZone)
      }
      return copy
    },
  }
}

function withCurrencyColumns(
  columns: CrudExportColumn[],
  rows: Record<string, unknown>[],
  descriptors: readonly ReportColumnDescriptor[] | undefined,
  translate?: ExportTranslate,
  timeZone?: string,
  fkLabels?: Readonly<Record<string, string>>,
  groupKeys?: readonly string[],
): { columns: CrudExportColumn[]; rows: Record<string, unknown>[] } {
  const plan = planExportColumns(columns, descriptors, translate, { timeZone, groupKeys })
  return { columns: plan.columns, rows: rows.map((row) => plan.mapRow(row, fkLabels)) }
}

/** XLSX column descriptors for planned export columns (typed cells, money precision). */
export function xlsxColumnsFor(
  columns: readonly CrudExportColumn[],
  descriptors: readonly ReportColumnDescriptor[] | undefined,
  conditionalFormats?: readonly ConditionalFormat[],
  timeZone?: string,
): XlsxColumn[] {
  const byKey = new Map((descriptors ?? []).map((c) => [c.key, c]))
  const formats = conditionalFormatMap(conditionalFormats)
  return columns.map((column) => {
    const descriptor = byKey.get(column.field)
    const conditionalFormat = formats.get(column.field)
    const kind = xlsxKind(descriptor?.kind)
    return {
      key: column.field,
      header: column.header,
      kind,
      precision: descriptor?.format?.precision,
      ...(conditionalFormat ? { conditionalFormat } : {}),
      ...(kind === 'datetime' && timeZone ? { timeZone } : {}),
    }
  })
}

export type ReportSerializedExport = {
  body: string | Buffer
  contentType: string
  fileExtension: string
}

/**
 * Machine-readable formats (JSON, XML) of a result exported with details get
 * a `rowType` column (`group` / `detail`); people-facing formats show the
 * layout itself (blank cells, merged group keys).
 */
export function withRowTypeColumn(columns: CrudExportColumn[], result: Pick<ExecutionResult, 'rows'>, format: string): CrudExportColumn[] {
  if ((format !== 'json' && format !== 'xml') || !hasDetailRows(result)) return columns
  return [...columns, { field: ROW_TYPE_KEY, header: ROW_TYPE_KEY }]
}

/** Serialize an already-computed result (no re-execution). A result run with `details` is exported with its detail rows. */
export function serializeReportResult(
  definition: ReportDefinition,
  computed: ExecutionResult,
  format: ReportExportFormat,
  options: { sheetName?: string; translate?: ExportTranslate; timeZone?: string } = {},
): ReportSerializedExport {
  const result = expandResultWithDetails(definition, computed)
  const baseColumns = withRowTypeColumn(pickExportColumns(definition, result), result, format)
  const fkLabels = exportShowsFkLabels(format) ? result.meta.fkLabels : undefined
  const { columns, rows } = withCurrencyColumns(baseColumns, result.rows, result.meta.columns, options.translate, options.timeZone, fkLabels, rollupGroupKeys(definition))
  if (format === 'xlsx') {
    const body = buildXlsx({
      sheetName: options.sheetName,
      columns: xlsxColumnsFor(columns, result.meta.columns, definition.conditionalFormats, options.timeZone),
      rows,
      mergeDown: detailMergeDown(definition, result),
    })
    return { body, contentType: XLSX_CONTENT_TYPE, fileExtension: 'xlsx' }
  }
  if (format === 'csv') return serializeReportCsv(columns, rows)
  return serializeExport({ columns, rows }, format)
}

const NUMERIC_STRING = /^[-+]?(\d+([.,]\d+)?|[.,]\d+)([eE][-+]?\d+)?$/
const CSV_BOM = '\uFEFF'

/**
 * One CSV cell. Numeric strings such as `-12.50` (decimals arrive as
 * strings) stay unprefixed so spreadsheets read them as numbers; every
 * other string keeps the platform formula-injection guard.
 */
export function formatReportCsvCell(value: unknown): string {
  if (typeof value === 'string' && NUMERIC_STRING.test(value.trim())) {
    return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value
  }
  return formatCsvCell(value)
}

/** Reports CSV: UTF-8 BOM (Excel opens non-ASCII correctly) + numeric-aware cells. */
export function serializeReportCsv(columns: CrudExportColumn[], rows: Record<string, unknown>[]): ReportSerializedExport {
  const lines = [columns.map((column) => formatCsvCell(column.header)).join(',')]
  for (const row of rows) lines.push(columns.map((column) => formatReportCsvCell(row[column.field])).join(','))
  return { body: CSV_BOM + lines.join('\n'), contentType: 'text/csv; charset=utf-8', fileExtension: 'csv' }
}

/**
 * Run a report and serialize it to csv / xlsx / json / xml / markdown.
 */
export async function runReportExport(
  queryEngine: QueryEngine,
  input: ReportExportInput,
  format: ReportExportFormat,
): Promise<ReportExportArtifact> {
  const result = await executeReport(queryEngine, {
    dataset: input.dataset,
    definition: input.definition,
    userFeatures: input.userFeatures,
    userId: input.userId,
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    params: input.params,
    parameterDefs: input.parameterDefs,
    now: input.now,
    inMemoryCap: input.inMemoryCap,
    readAllPages: true,
    aggregateDeps: input.aggregateDeps,
    timeoutMs: input.timeoutMs,
  })
  const serialized = serializeReportResult(input.definition, result, format)
  return {
    ...serialized,
    total: result.total,
    cap: result.meta.cap,
    truncated: result.meta.truncated,
  }
}
