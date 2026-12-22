import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { Dataset, ParameterDef, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { executeReport, readEnvCap, type ExecutionResult } from './execute'
import { detailMergeDown, expandResultWithDetails } from './group-details'
import {
  pickExportColumns,
  withRowTypeColumn,
  exportShowsFkLabels,
  planExportColumns,
  rollupGroupKeys,
  xlsxColumnsFor,
  type ExportColumnPlan,
  type ExportTranslate,
  type ReportFileFormat,
} from './export'
import {
  createCsvFileWriter,
  createJsonFileWriter,
  createNdjsonFileWriter,
  createTempFileSink,
  createXlsxFileWriter,
  type ExportBody,
  type ExportSink,
  type RowFileWriter,
} from './export-writers'
import type { AggregateDeps } from './sql/aggregate'

/** Flat-list page size for keyset reads (the QueryEngine page cap). */
export const EXPORT_PAGE_SIZE = 100

export class ExportCancelledError extends Error {
  constructor() {
    super('[internal] export cancelled')
    this.name = 'ExportCancelledError'
  }
}

export type ExportRunInput = {
  queryEngine: QueryEngine
  dataset: Dataset
  definition: ReportDefinition
  userFeatures: ReadonlySet<string>
  userId?: string
  tenantId: string
  organizationId: string
  params?: Record<string, unknown>
  parameterDefs?: ParameterDef[]
  now?: Date
  aggregateDeps?: AggregateDeps
  timeoutMs?: number
  signal?: AbortSignal
  /** Report timezone (the requester's `timeZone`; default UTC). */
  timezone?: string
  /** Grouped reports: export each group's Details rows under it (export row cap: `OM_REPORTS_INMEMORY_CAP`). */
  details?: boolean
}

/** `ExecutionInput.details` of an export: the export row cap, grouped reports with Details only. */
export function exportDetailsOption(definition: ReportDefinition, details: boolean | undefined, maxRows?: number): { details: { maxRows: number } } | Record<string, never> {
  if (details !== true || definition.type !== 'grouped' || definition.fields.length === 0) return {}
  return { details: { maxRows: maxRows ?? readEnvCap() } }
}

export type ExportProgress = (processed: number, estimate: number | null) => Promise<void> | void

/**
 * Read a flat list page by page with keyset cursors (no `OFFSET`) and hand
 * each page to `onPage`. Memory stays at one page. Stops at `maxRows` when
 * given. Returns the rows read and the total reported by the first page.
 */
export async function streamFlatListPages(
  input: ExportRunInput,
  onPage: (page: ExecutionResult, readSoFar: number) => Promise<void>,
  options: { maxRows?: number; isCancelled?: () => Promise<boolean> | boolean; resolveFkLabels?: boolean } = {},
): Promise<{ read: number; total: number | null; totalIsFloor: boolean }> {
  let cursor: string | undefined
  let read = 0
  let total: number | null = null
  let totalIsFloor = false
  for (;;) {
    if (input.signal?.aborted || (options.isCancelled && (await options.isCancelled()))) throw new ExportCancelledError()
    const remaining = options.maxRows !== undefined ? options.maxRows - read : EXPORT_PAGE_SIZE
    if (remaining <= 0) break
    const page = await executeReport(input.queryEngine, {
      dataset: input.dataset,
      definition: input.definition,
      userFeatures: input.userFeatures,
      userId: input.userId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      params: input.params,
      parameterDefs: input.parameterDefs,
      now: input.now,
      timezone: input.timezone,
      cursor,
      pageSize: EXPORT_PAGE_SIZE,
      resolveFkLabels: options.resolveFkLabels === true,
      // Flat lists with formulas, joins, OR groups or buckets page through the
      // SQL engine, which needs the EM + container and the tier timeout.
      aggregateDeps: input.aggregateDeps,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
    })
    if (total === null) {
      total = page.total
      totalIsFloor = Boolean(page.meta.totalIsFloor)
    }
    const rows = page.rows.length > remaining ? page.rows.slice(0, remaining) : page.rows
    read += rows.length
    await onPage(rows === page.rows ? page : { ...page, rows }, read)
    if (!page.meta.nextCursor || page.rows.length === 0) break
    // Safety stop: a cursor that does not advance would loop forever.
    if (page.meta.nextCursor === cursor) break
    cursor = page.meta.nextCursor
  }
  return { read, total, totalIsFloor }
}

export type BuiltExportFile = {
  /** A temp file for streamed formats: the caller must `releaseExportBody` it. */
  body: ExportBody
  contentType: string
  fileExtension: string
  rowCount: number
  total: number
}

function createRowWriter(
  format: Exclude<ReportFileFormat, 'pdf'>,
  plan: ExportColumnPlan,
  result: ExecutionResult,
  flat: boolean,
  options: { sheetName?: string; sink?: ExportSink; maxRowsPerSheet?: number; timeZone?: string },
  definition?: ReportDefinition,
): RowFileWriter {
  if (format === 'xlsx') {
    return createXlsxFileWriter(xlsxColumnsFor(plan.columns, result.meta.columns, definition?.conditionalFormats, options.timeZone), {
      sheetName: options.sheetName,
      maxRowsPerSheet: options.maxRowsPerSheet,
      mergeDown: definition ? detailMergeDown(definition, result) : undefined,
    })
  }
  const sink = options.sink ?? createTempFileSink()
  if (format === 'csv') return createCsvFileWriter(plan.columns, sink)
  return flat ? createNdjsonFileWriter(plan.columns, sink) : createJsonFileWriter(plan.columns, sink)
}

/**
 * Build a CSV / XLSX / JSON export file. Flat lists stream keyset pages of
 * 100 rows through a streaming writer (NDJSON for JSON) with progress
 * reported per page and no row cap; aggregated reports run once through
 * the SQL engine (bounded by the group cap) and are written in one pass.
 */
export async function buildReportRowsFile(
  input: ExportRunInput,
  format: Exclude<ReportFileFormat, 'pdf'>,
  options: {
    sheetName?: string
    translate?: ExportTranslate
    onProgress?: ExportProgress
    isCancelled?: () => Promise<boolean> | boolean
    sink?: ExportSink
    maxRowsPerSheet?: number
    /** IANA zone for date / datetime cells (spec 4 writers); UTC when omitted. */
    timeZone?: string
  } = {},
): Promise<BuiltExportFile> {
  if (input.definition.type === 'flat_list') {
    let writer: RowFileWriter | null = null
    let plan: ExportColumnPlan | null = null
    let firstPage: ExecutionResult | null = null
    try {
      const { read, total } = await streamFlatListPages(
        input,
        async (page, readSoFar) => {
          if (!writer || !plan) {
            firstPage = page
            plan = planExportColumns(pickExportColumns(input.definition, page), page.meta.columns, options.translate, { timeZone: options.timeZone })
            writer = createRowWriter(format, plan, page, true, options, input.definition)
          }
          const labels = exportShowsFkLabels(format) ? page.meta.fkLabels : undefined
          const pagePlan: ExportColumnPlan = plan
          await writer.writeRows(page.rows.map((row) => pagePlan.mapRow(row, labels)))
          await options.onProgress?.(readSoFar, firstPage?.total ?? null)
        },
        { isCancelled: options.isCancelled, resolveFkLabels: exportShowsFkLabels(format) },
      )
      if (!writer) {
        const empty: ExecutionResult = { mode: 'sync', rows: [], total: 0, meta: { duration_ms: 0, truncated: false, cap: 0 } }
        plan = planExportColumns(pickExportColumns(input.definition, empty), undefined, options.translate, { timeZone: options.timeZone })
        writer = createRowWriter(format, plan, empty, true, options, input.definition)
      }
      const finished: RowFileWriter = writer
      const body = await finished.finish()
      return { body, contentType: finished.contentType, fileExtension: finished.fileExtension, rowCount: read, total: Math.max(total ?? read, read) }
    } catch (err) {
      const pending: RowFileWriter | null = writer
      if (pending) await (pending as RowFileWriter).discard().catch(() => undefined)
      throw err
    }
  }

  const computed = await executeReport(input.queryEngine, {
    dataset: input.dataset,
    definition: input.definition,
    userFeatures: input.userFeatures,
    userId: input.userId,
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    params: input.params,
    parameterDefs: input.parameterDefs,
    now: input.now,
    timezone: input.timezone,
    readAllPages: true,
    aggregateDeps: input.aggregateDeps,
    timeoutMs: input.timeoutMs,
    signal: input.signal,
    resolveFkLabels: exportShowsFkLabels(format),
    ...exportDetailsOption(input.definition, input.details),
  })
  const result = expandResultWithDetails(input.definition, computed)
  const plan = planExportColumns(withRowTypeColumn(pickExportColumns(input.definition, result), result, format), result.meta.columns, options.translate, { timeZone: options.timeZone, groupKeys: rollupGroupKeys(input.definition) })
  const writer = createRowWriter(format, plan, result, false, options, input.definition)
  try {
    const labels = exportShowsFkLabels(format) ? result.meta.fkLabels : undefined
    await writer.writeRows(result.rows.map((row) => plan.mapRow(row, labels)))
    await options.onProgress?.(result.rows.length, result.rows.length)
    const body = await writer.finish()
    return { body, contentType: writer.contentType, fileExtension: writer.fileExtension, rowCount: result.rows.length, total: result.total }
  } catch (err) {
    await writer.discard().catch(() => undefined)
    throw err
  }
}
