import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { Dataset, ParameterDef, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { loadDictionary } from '@open-mercato/shared/lib/i18n/server'
import { createFallbackTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { defaultLocale, locales, type Locale } from '@open-mercato/shared/lib/i18n/config'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { ReportExecution, type Report, type ReportDashboard } from '../data/entities'
import { dashboardLayoutSchema, type DashboardTileInput } from '../data/validators'
import { runDashboardTile } from './dashboard-tile-run'
import { resolveDashboardRunIdentity } from './dashboard-request'
import { assertViewerFieldAcl } from './dashboard-run-as'
import { appendDefinitionFilters, describeFilterSelection, parseDashboardFilters, tileFilterConditions } from './dashboard-filters'
import { readParameterDefs } from './embed-spots'
import { markdownToPlainText } from './markdown'
import { resolveAccessForUser, type ReportsAccess } from './access'
import { hashParams, tryResolveProgressService, type ReportsProgressService } from './async-run'
import { mapWithConcurrency, mergeTileParams } from './dashboard-params'
import { loadDataset } from './datasets-registry'
import { executeReport, readBackgroundAggregateTimeoutMs, type ExecutionResult } from './execute'
import { isReportFileFormat, PDF_CONTENT_TYPE, reportExportFilename, type ReportFileFormat } from './export'
import { buildReportRowsFile, ExportCancelledError, exportDetailsOption, streamFlatListPages, type ExportRunInput } from './export-build'
import { ExportStorageError, storeExportFile } from './export-storage'
import { releaseExportBody, type ExportBody } from './export-writers'
import { FieldAclDeniedError } from './field-redact'
import { redactDetailFieldsForRun } from './group-details'
import { notifyReportsUser } from './notify'
import { buildDashboardPdfHtml, buildReportPdfHtml, pageSizeForLocale, type DashboardPdfTile } from './pdf/html'
import { renderReportPdf, ReportPdfError, tryResolvePdfRenderer } from './pdf/render'
import {
  buildReportPdfBlock,
  buildReportPdfDocument,
  formatAsOf,
  pdfLabels,
  readPdfMaxRows,
  readPdfTimeoutMs,
  type Translate,
} from './pdf/report-pdf'
import type { ExportBuildJob } from './queues'
import { canRunReport, canViewDashboard, loadScopedDashboard, loadScopedReport, resolveFolderPath } from './report-access'
import { isAggregateUserError, ReportCancelledError } from './sql/errors'
import { readTierConfig } from './tiers'

const logger = createLogger('reports').child({ component: 'export-job' })

type Resolver = { resolve: <T = unknown>(name: string) => T }

/** Dashboard tiles run at most this many at a time in the `async` tier. */
export const DASHBOARD_PDF_TILE_CONCURRENCY = 4
/** Rows printed per dashboard table tile. */
export const DASHBOARD_PDF_TILE_ROWS = 50
const PROGRESS_INTERVAL_MS = 1_000
const CANCEL_CHECK_EVERY_PAGES = 10

export class ExportJobError extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = 'ExportJobError'
  }
}

export function resolveExportLocale(raw: string | undefined | null): Locale {
  return raw && (locales as readonly string[]).includes(raw) ? (raw as Locale) : defaultLocale
}

export async function loadTranslator(locale: Locale): Promise<Translate> {
  try {
    return createFallbackTranslator(await loadDictionary(locale))
  } catch {
    return (_key, fallback) => fallback
  }
}

/** Map an export failure to the short code stored in `error_text` and shown to the requester. */
export function exportErrorCode(err: unknown): string {
  if (err instanceof ExportJobError) return err.code
  if (err instanceof ExportStorageError) return err.code
  if (err instanceof ReportPdfError) return err.code
  if (err instanceof FieldAclDeniedError) return 'field_acl_denied'
  if (isAggregateUserError(err)) return err.code
  return 'export_failed'
}

/**
 * Requester-facing reason of a failed export, shown by the progress bar
 * (`reports.exports.failureReasons.<code>`); a code without a translation
 * stays the code. `error_text` keeps the stable code.
 */
export function exportFailureMessage(code: string, translate: Translate): string {
  return translate(`reports.exports.failureReasons.${code}`, code)
}

async function runByLabel(em: EntityManager, userId: string, scope: { tenantId: string; organizationId: string }): Promise<string | null> {
  try {
    const user = await findOneWithDecryption(em, User, { id: userId, tenantId: scope.tenantId } as Record<string, unknown>, undefined, scope)
    if (!user) return null
    const name = typeof user.name === 'string' && user.name.trim() ? user.name.trim() : null
    return name ?? (typeof user.email === 'string' ? user.email : null)
  } catch {
    return null
  }
}

function createProgressTracker(
  progress: ReportsProgressService | null,
  progressJobId: string | null,
  scope: { tenantId: string; organizationId: string },
) {
  let lastAt = 0
  return {
    async update(processed: number, estimate: number | null) {
      if (!progress?.updateProgress || !progressJobId) return
      const now = Date.now()
      if (now - lastAt < PROGRESS_INTERVAL_MS) return
      lastAt = now
      try {
        await progress.updateProgress(
          progressJobId,
          { processedCount: processed, ...(estimate !== null && estimate >= processed ? { totalCount: estimate } : {}) },
          scope,
        )
      } catch (err) {
        logger.debug('Could not update export progress', { progressJobId, err })
      }
    },
  }
}

type BuiltFile = {
  /** A temp file for streamed formats: released once stored (or on failure). */
  body: ExportBody
  contentType: string
  fileExtension: string
  rowCount: number
  total: number
  chartsUnavailable?: boolean
  /** Extra execution meta (definition snapshot, rendered tile reports) for the download ACL re-check. */
  meta?: Record<string, unknown>
}

/** Rows for a PDF: keyset pages up to the print cap (flat lists) or the full aggregate. */
async function readPdfResult(input: ExportRunInput, maxRows: number): Promise<{ result: ExecutionResult; total: number }> {
  if (input.definition.type !== 'flat_list') {
    const { details, ...rest } = input
    const result = await executeReport(input.queryEngine, {
      ...rest,
      readAllPages: true,
      resolveFkLabels: true,
      ...exportDetailsOption(input.definition, details, maxRows),
    })
    return { result, total: result.total }
  }
  const rows: Record<string, unknown>[] = []
  let meta: ExecutionResult['meta'] | null = null
  const fkLabels: Record<string, string> = {}
  const { total } = await streamFlatListPages(
    input,
    async (page) => {
      if (!meta) meta = page.meta
      rows.push(...page.rows)
      Object.assign(fkLabels, page.meta.fkLabels ?? {})
    },
    { maxRows, resolveFkLabels: true },
  )
  const baseMeta: ExecutionResult['meta'] = meta ?? { duration_ms: 0, truncated: false, cap: maxRows }
  const result: ExecutionResult = {
    mode: 'sync',
    rows,
    total: Math.max(total ?? rows.length, rows.length),
    meta: { ...baseMeta, fkLabels: Object.keys(fkLabels).length ? fkLabels : undefined },
  }
  return { result, total: result.total }
}

async function buildReportFile(args: {
  ctx: Resolver
  em: EntityManager
  report: Report
  dataset: Dataset
  access: ReportsAccess
  format: ReportFileFormat
  params: Record<string, unknown>
  locale: Locale
  timeZone: string
  translate: Translate
  signal: AbortSignal
  isCancelled: () => Promise<boolean>
  onProgress: (processed: number, estimate: number | null) => Promise<void>
  details?: boolean
}): Promise<BuiltFile> {
  const { report, access } = args
  const saved = report.definitionJson as ReportDefinition
  // A file with details stores the definition it was built from (Details fields the requester may not see left out): downloads re-check exactly those columns.
  const definition = args.details ? (await redactDetailFieldsForRun(saved, args.dataset, access.userFeatures)).definition : saved
  const parameterDefs = (report.parametersJson as ParameterDef[] | undefined) ?? undefined
  const now = new Date()
  const input: ExportRunInput = {
    queryEngine: args.ctx.resolve('queryEngine') as QueryEngine,
    dataset: args.dataset,
    definition,
    userFeatures: access.userFeatures,
    userId: access.userId,
    tenantId: access.tenantId,
    organizationId: access.organizationId,
    params: args.params,
    parameterDefs,
    now,
    aggregateDeps: { em: args.em, container: args.ctx },
    timeoutMs: Math.max(readBackgroundAggregateTimeoutMs(), readTierConfig().asyncTimeoutMs),
    signal: args.signal,
    timezone: args.timeZone,
    details: args.details === true,
  }
  if (args.format !== 'pdf') {
    const file = await buildReportRowsFile(input, args.format, {
      sheetName: report.name,
      translate: args.translate,
      onProgress: args.onProgress,
      isCancelled: args.isCancelled,
      timeZone: args.timeZone,
    })
    return { ...file, meta: { definition, ...(args.details ? { details: true } : {}) } }
  }
  const maxRows = readPdfMaxRows()
  const { result, total } = await readPdfResult(input, maxRows)
  await args.onProgress(result.rows.length, total)
  const rendered = await renderReportResultPdf({
    ctx: args.ctx,
    em: args.em,
    report,
    dataset: args.dataset,
    access,
    result,
    total,
    params: args.params,
    translate: args.translate,
    locale: args.locale,
    timeZone: args.timeZone,
    asOf: now,
    maxRows,
  })
  return {
    body: rendered.body,
    contentType: PDF_CONTENT_TYPE,
    fileExtension: 'pdf',
    rowCount: result.rows.length,
    total,
    chartsUnavailable: rendered.chartsUnavailable,
    meta: { definition, ...(args.details ? { details: true } : {}) },
  }
}

/**
 * Render an already-executed report result as a PDF (Chromium through the
 * soft-optional `pdfRenderer` service, `pdf-lib` table-only fallback).
 * Shared by the export worker and scheduled deliveries.
 */
export async function renderReportResultPdf(args: {
  ctx: Resolver
  em: EntityManager
  report: Report
  dataset: Dataset
  access: ReportsAccess
  result: ExecutionResult
  total: number
  params: Record<string, unknown>
  translate: Translate
  locale: Locale
  timeZone: string
  asOf: Date
  maxRows: number
}): Promise<{ body: Buffer; chartsUnavailable: boolean }> {
  const { report, access } = args
  const doc = buildReportPdfDocument({
    report: { name: report.name, description: report.description ?? null },
    folderPath: await resolveFolderPath(args.em, report.folderId, access),
    runBy: await runByLabel(args.em, access.userId, access),
    definition: report.definitionJson as ReportDefinition,
    dataset: args.dataset,
    result: args.result,
    total: args.total,
    params: args.params,
    parameterDefs: (report.parametersJson as ParameterDef[] | undefined) ?? undefined,
    translate: args.translate,
    locale: args.locale,
    timeZone: args.timeZone,
    asOf: args.asOf,
    maxRows: args.maxRows,
  })
  return renderReportPdf({
    html: buildReportPdfHtml(doc),
    renderer: tryResolvePdfRenderer(args.ctx),
    timeoutMs: readPdfTimeoutMs(),
    fallback: {
      title: doc.title,
      description: doc.description,
      meta: [`${doc.labels.asOf}: ${doc.asOf}`, ...(doc.runBy ? [`${doc.labels.runBy}: ${doc.runBy}`] : []), ...(doc.folderPath ? [`${doc.labels.folder}: ${doc.folderPath}`] : [])],
      criteria: doc.criteria,
      blocks: [{ table: doc.table, metrics: doc.metrics }],
      pageSize: doc.pageSize,
      landscape: doc.landscape,
      labels: doc.labels,
    },
  })
}

/**
 * The report behind a dashboard PDF tile, once the running user (`access`:
 * the requester, or the dashboard's run-as / view-as user) may run it. As on
 * screen, the dataset must be visible to the viewer too (`loadTileDataset`).
 * The report name becomes the heading only when the viewer may run the
 * report: a tile over someone's private report prints the tile title or
 * "Report", never the report's name.
 */
export async function resolvePdfReportTile(
  em: EntityManager,
  tile: { reportId?: string | null; title?: string | null },
  access: ReportsAccess,
  translate: Translate,
  viewer: ReportsAccess = access,
): Promise<{ error: 'not_found' | 'forbidden'; title: string } | { report: Report; dataset: Dataset; title: string }> {
  const untitled = tile.title || translate('reports.pdf.untitledTile', 'Report')
  const report = tile.reportId ? await loadScopedReport(em, tile.reportId, access) : null
  if (!report) return { error: 'not_found', title: untitled }
  if (!(await canRunReport(em, report, access))) return { error: 'forbidden', title: untitled }
  const dataset = await loadDataset(report.datasetId, access.userFeatures, { em, access })
  if (!dataset) return { error: 'forbidden', title: untitled }
  const runAs = viewer.userId !== access.userId
  if (runAs && !(await loadDataset(report.datasetId, viewer.userFeatures, { em, access: viewer }))) return { error: 'forbidden', title: untitled }
  const nameVisible = !runAs || (await canRunReport(em, report, viewer))
  return { report, dataset, title: tile.title || (nameVisible ? report.name : '') || untitled }
}

/**
 * Dashboard PDF, run as the dashboard identity like the screen: tile data as
 * `runAccess` (the requester, or the run-as / view-as user resolved live by
 * `resolveDashboardRunIdentity`), with the requester's (`access`) dataset
 * visibility and field ACL intersected.
 */
export async function buildDashboardFile(args: {
  ctx: Resolver
  em: EntityManager
  dashboard: ReportDashboard
  /** The requester: the viewer whose field ACL is intersected. */
  access: ReportsAccess
  /** Identity the tiles run as (defaults to the requester). */
  runAccess?: ReportsAccess
  params: Record<string, unknown>
  /** Filter-bar selection; unset filters use their defaults, as on screen. */
  filters?: Record<string, unknown>
  /** View-as selection the identity was resolved with (kept for the download re-check). */
  viewAsUserId?: string | null
  locale: Locale
  timeZone: string
  translate: Translate
  signal: AbortSignal
  onProgress: (processed: number, estimate: number | null) => Promise<void>
}): Promise<BuiltFile> {
  const { dashboard, access, translate } = args
  const runAccess = args.runAccess ?? access
  const filterConfig = parseDashboardFilters(dashboard.filtersJson)
  const parsed = dashboardLayoutSchema.safeParse(dashboard.layoutJson ?? { tiles: [] })
  if (!parsed.success) throw new ExportJobError('dashboard_layout_invalid')
  const layout = parsed.data
  const now = new Date()
  const queryEngine = args.ctx.resolve('queryEngine') as QueryEngine
  const tileWidthPx = (w: number) => Math.max(240, Math.round((w / Math.max(1, layout.grid.cols)) * 1040))
  let done = 0
  const rendered = new Set<string>()
  const tiles = await mapWithConcurrency(layout.tiles, DASHBOARD_PDF_TILE_CONCURRENCY, async (tile): Promise<DashboardPdfTile> => {
    const base = { x: tile.x, y: tile.y, w: tile.w, h: tile.h }
    const fail = (title: string, code: string): DashboardPdfTile => ({
      ...base,
      title,
      error: translate(`reports.pdf.tileError.${code}`, translate('reports.pdf.tileError.generic', 'This tile could not be rendered.')),
    })
    try {
      if (tile.kind !== 'report' || !tile.reportId) {
        const built = await buildNonReportPdfTile(tile, { ...args, runAccess, now, queryEngine, filterConfig })
        if (tile.reportId && !built.error) rendered.add(tile.reportId)
        return { ...base, ...built }
      }
      const resolved = await resolvePdfReportTile(args.em, tile, runAccess, translate, access)
      if ('error' in resolved) return fail(resolved.title, resolved.error)
      const { report, dataset, title } = resolved
      const applied = tileFilterConditions(filterConfig, tile.id, args.filters, {
        now,
        allowedFields: new Set(dataset.fields.map((field) => field.key)),
      })
      const definition = appendDefinitionFilters(report.definitionJson as ReportDefinition, applied.filters)
      // The executor enforces the running user's field ACL; this adds the requester's.
      assertViewerFieldAcl(definition, dataset, { runUserId: runAccess.userId, viewer: access })
      const { result, total } = await readPdfResult(
        {
          queryEngine,
          dataset,
          definition,
          userFeatures: runAccess.userFeatures,
          userId: runAccess.userId,
          tenantId: runAccess.tenantId,
          organizationId: runAccess.organizationId,
          params: mergeTileParams(args.params, tile.paramBindings),
          parameterDefs: (report.parametersJson as ParameterDef[] | undefined) ?? undefined,
          now,
          aggregateDeps: { em: args.em.fork(), container: args.ctx },
          timeoutMs: readTierConfig().asyncTimeoutMs,
          signal: args.signal,
          timezone: args.timeZone,
        },
        DASHBOARD_PDF_TILE_ROWS,
      )
      const block = buildReportPdfBlock({
        definition,
        result,
        total,
        translate,
        locale: args.locale,
        timeZone: args.timeZone,
        maxRows: DASHBOARD_PDF_TILE_ROWS,
        chartWidth: tileWidthPx(tile.w),
        chartHeight: Math.max(160, Math.min(360, tile.h * 60)),
        withTable: tile.mode !== 'chart-only' && definition.type !== 'chart',
      })
      rendered.add(report.id)
      return { ...base, title, chartSvg: block.chartSvg, table: block.table, metrics: block.metrics }
    } catch (err) {
      if (err instanceof ReportCancelledError || args.signal.aborted) throw new ExportCancelledError()
      if (err instanceof FieldAclDeniedError) return fail(tile.title ?? '', 'forbidden')
      logger.warn('Dashboard PDF tile failed', { dashboardId: dashboard.id, tileId: tile.id, err })
      return fail(tile.title ?? '', 'generic')
    } finally {
      done += 1
      await args.onProgress(done, layout.tiles.length)
    }
  })
  const labels = pdfLabels(translate)
  const runBy = await runByLabel(args.em, access.userId, access)
  const runsAsOther = runAccess.userId !== access.userId
  const runAsLabel = runsAsOther ? (await runByLabel(args.em, runAccess.userId, access)) ?? runAccess.userId : null
  const criteria = [
    ...(runAsLabel ? [{ label: translate('reports.pdf.runAs', 'Run as'), value: runAsLabel }] : []),
    ...Object.entries(args.params)
      .filter(([, value]) => value !== undefined && value !== null && value !== '')
      .map(([key, value]) => ({ label: key, value: typeof value === 'object' ? JSON.stringify(value) : String(value) })),
    ...describeFilterSelection(filterConfig, args.filters, now),
  ]
  const doc = {
    title: dashboard.name,
    description: dashboard.description ?? null,
    asOf: formatAsOf(now, args.locale, args.timeZone),
    runBy,
    criteria,
    tiles,
    cols: layout.grid.cols,
    pageSize: pageSizeForLocale(args.locale),
    lang: args.locale,
    labels,
  }
  const pdf = await renderReportPdf({
    html: buildDashboardPdfHtml(doc),
    renderer: tryResolvePdfRenderer(args.ctx),
    timeoutMs: readPdfTimeoutMs(),
    fallback: {
      title: doc.title,
      description: doc.description,
      meta: [`${labels.asOf}: ${doc.asOf}`, ...(runBy ? [`${labels.runBy}: ${runBy}`] : [])],
      criteria,
      blocks: tiles.map((tile) => ({ title: tile.title, error: tile.error, table: tile.table, metrics: tile.metrics })),
      pageSize: doc.pageSize,
      landscape: true,
      labels,
    },
  })
  return {
    body: pdf.body,
    contentType: PDF_CONTENT_TYPE,
    fileExtension: 'pdf',
    rowCount: tiles.length,
    total: tiles.length,
    chartsUnavailable: pdf.chartsUnavailable,
    meta: {
      renderedReportIds: [...rendered],
      // Marks a file built as another identity: the download re-resolves it live (`canDownloadExecutionFile`).
      ...(runsAsOther ? { runAs: { viewAsUserId: args.viewAsUserId ?? null } } : {}),
    },
  }
}

export function executionDownloadPath(executionId: string): string {
  return `/api/reports/executions/${executionId}/download`
}

/**
 * Export build job: runs as the requester (live ACL re-resolved here; a
 * dashboard PDF runs its tiles as the dashboard identity, as on screen),
 * builds the file (streaming keyset reads for flat lists, the SQL engine
 * for aggregates, the PDF template for `pdf`), stores it in attachments,
 * completes the `ProgressJob` and notifies `reports.export_ready` with a
 * link to the ACL-checked download route. Fails closed: no requester → no
 * run. Cancellation is polled between pages.
 */
export async function runExportJob(payload: ExportBuildJob, ctx: Resolver): Promise<void> {
  const { tenantId, organizationId } = payload
  const scope = { tenantId, organizationId }
  const format = payload.format
  if (!isReportFileFormat(format)) {
    logger.warn('Export job with an unsupported format; skipped', { format })
    return
  }
  const em = (ctx.resolve('em') as EntityManager).fork()
  const targetKind: 'report' | 'dashboard' = payload.dashboardId ? 'dashboard' : 'report'
  const targetId = payload.dashboardId ?? payload.reportId
  const principal = payload.requestedByUserId ?? null
  if (!targetId || !principal) {
    logger.warn('Export job without a target or a requester; skipped', { targetId })
    return
  }
  let execution = payload.executionId
    ? await em.findOne(ReportExecution, { id: payload.executionId, tenantId, organizationId } as Record<string, unknown>)
    : null
  if (payload.executionId && !execution) return
  if (execution && execution.status !== 'pending' && execution.status !== 'running') return
  if (!execution) {
    execution = em.create(ReportExecution, {
      organizationId,
      tenantId,
      reportId: targetKind === 'report' ? targetId : null,
      dashboardId: targetKind === 'dashboard' ? targetId : null,
      scheduleId: payload.scheduleId ?? null,
      requestedByUserId: principal,
      paramsHash: hashParams(payload.params),
      status: 'pending',
      tier: 'async',
      format,
      startedAt: new Date(),
      createdAt: new Date(),
    })
    em.persist(execution)
    await em.flush()
  }
  const run = execution
  const progress = tryResolveProgressService(ctx)
  const progressJobId = run.progressJobId ?? payload.progressJobId ?? null
  const settle = async (status: 'failed' | 'cancelled', code: string | null, message?: string) => {
    run.status = status
    run.errorText = code
    run.completedAt = new Date()
    await em.flush()
    if (!progress || !progressJobId) return
    try {
      if (status === 'cancelled') await progress.markCancelled(progressJobId, scope)
      else await progress.failJob(progressJobId, { errorMessage: message ?? code ?? 'export_failed' }, scope)
    } catch (err) {
      logger.warn('Could not settle the export progress job', { executionId: run.id, err })
    }
  }
  if (run.cancelRequestedAt) return settle('cancelled', null)

  run.status = 'running'
  run.startedAt = new Date()
  await em.flush()
  if (progress && progressJobId) {
    try {
      await progress.startJob(progressJobId, scope)
    } catch (err) {
      logger.warn('Could not start the export progress job', { executionId: run.id, err })
    }
  }

  const abort = new AbortController()
  const pollEm = (ctx.resolve('em') as EntityManager).fork()
  let pages = 0
  const isCancelled = async (): Promise<boolean> => {
    pages += 1
    if (pages % CANCEL_CHECK_EVERY_PAGES !== 0) return abort.signal.aborted
    try {
      const row = await pollEm.findOne(
        ReportExecution,
        { id: run.id, ...scope } as Record<string, unknown>,
        { fields: ['id', 'cancelRequestedAt'] as never, disableIdentityMap: true },
      )
      const cancelled = Boolean(row?.cancelRequestedAt) ||
        Boolean(progress && progressJobId && (await progress.isCancellationRequested(progressJobId, tenantId, organizationId)))
      if (cancelled) abort.abort()
      return cancelled
    } catch {
      return false
    }
  }
  const tracker = createProgressTracker(progress, progressJobId, scope)
  const locale = resolveExportLocale(payload.locale)
  const translate = await loadTranslator(locale)
  const timeZone = payload.timeZone || 'UTC'
  const started = Date.now()
  // A streamed format leaves its file in a temp file until it is stored.
  let builtBody: ExportBody | null = null

  try {
    const access = await resolveAccessForUser(ctx, em, principal, scope)
    let built: BuiltFile
    let baseName: string
    if (targetKind === 'report') {
      const report = await loadScopedReport(em, targetId, scope)
      if (!report) throw new ExportJobError('report_not_found')
      if (!(await canRunReport(em, report, access))) throw new ExportJobError('report_access_denied')
      const dataset = await loadDataset(report.datasetId, access.userFeatures, { em, access })
      if (!dataset) throw new ExportJobError('dataset_not_visible')
      baseName = report.name || `report_${report.id.slice(0, 8)}`
      built = await buildReportFile({
        ctx, em, report, dataset, access, format,
        params: payload.params ?? {},
        locale, timeZone, translate,
        signal: abort.signal,
        isCancelled,
        onProgress: (processed, estimate) => tracker.update(processed, estimate),
        details: payload.details === true,
      })
    } else {
      if (format !== 'pdf') throw new ExportJobError('dashboard_format_unsupported')
      const dashboard = await loadScopedDashboard(em, targetId, scope)
      if (!dashboard) throw new ExportJobError('dashboard_not_found')
      if (!(await canViewDashboard(em, dashboard, access))) throw new ExportJobError('report_access_denied')
      // Same identity as on screen (viewer, run-as or view-as user), evaluated live.
      const viewAsUserId = payload.viewAsUserId ?? null
      const identity = await resolveDashboardRunIdentity(ctx, em, dashboard, access, viewAsUserId)
      if (!identity.ok) throw new ExportJobError(identity.code)
      baseName = dashboard.name || `dashboard_${dashboard.id.slice(0, 8)}`
      built = await buildDashboardFile({
        ctx, em, dashboard, access,
        runAccess: identity.runAccess,
        viewAsUserId,
        params: payload.params ?? {},
        filters: payload.filters,
        locale, timeZone, translate,
        signal: abort.signal,
        onProgress: (processed, estimate) => tracker.update(processed, estimate),
      })
    }
    builtBody = built.body
    if (await isCancelledNow(pollEm, run.id, scope)) return settle('cancelled', null)
    const fileName = reportExportFilename(baseName, format, built.fileExtension)
    const stored = await storeExportFile(ctx, {
      tenantId,
      organizationId,
      executionId: run.id,
      fileName,
      mimeType: built.contentType,
      body: built.body,
    })
    await releaseExportBody(builtBody)
    builtBody = null
    const asOf = new Date()
    run.status = 'completed'
    run.completedAt = asOf
    run.asOf = asOf
    run.format = format
    run.resultAttachmentId = stored.attachmentId
    run.rowCount = built.rowCount
    run.durationMs = Date.now() - started
    run.resultMetaJson = {
      ...(built.meta ?? {}),
      file: {
        fileName,
        contentType: built.contentType,
        fileExtension: built.fileExtension,
        size: stored.fileSize,
        chartsUnavailable: built.chartsUnavailable === true,
      },
      total: built.total,
      asOf: asOf.toISOString(),
    }
    await em.flush()
    if (progress && progressJobId) {
      try {
        await progress.completeJob(
          progressJobId,
          { resultSummary: { executionId: run.id, rowCount: built.rowCount, format, downloadHref: executionDownloadPath(run.id) } },
          scope,
        )
      } catch (err) {
        logger.warn('Could not complete the export progress job', { executionId: run.id, err })
      }
    }
    await notifyReportsUser(
      ctx,
      'reports.export_ready',
      {
        recipientUserId: principal,
        bodyVariables: { reportName: baseName },
        sourceEntityType: 'reports:execution',
        sourceEntityId: run.id,
        linkHref: executionDownloadPath(run.id),
        groupKey: `reports:export:${run.id}`,
      },
      scope,
    )
  } catch (err) {
    if (err instanceof ExportCancelledError || err instanceof ReportCancelledError || abort.signal.aborted) {
      return settle('cancelled', null)
    }
    const code = exportErrorCode(err)
    if (code === 'export_failed') {
      logger.error('Report export failed', { executionId: run.id, err })
      getTelemetryRuntime()?.reportError(err instanceof Error ? err : new Error('[internal] report export failed'), {
        module: 'reports',
        code: 'reports.export_failed',
        attributes: { executionId: run.id, format },
      })
    } else logger.warn('Report export failed', { executionId: run.id, code })
    await settle('failed', code, exportFailureMessage(code, translate))
  } finally {
    await releaseExportBody(builtBody)
  }
}

async function isCancelledNow(em: EntityManager, executionId: string, scope: { tenantId: string; organizationId: string }): Promise<boolean> {
  try {
    const row = await em.findOne(
      ReportExecution,
      { id: executionId, ...scope } as Record<string, unknown>,
      { fields: ['id', 'cancelRequestedAt'] as never, disableIdentityMap: true },
    )
    return Boolean(row?.cancelRequestedAt)
  } catch {
    return false
  }
}

/**
 * Dashboards v2 tile kinds in the PDF (spec 5 §2): text prints its plain
 * text, metric / gauge print their value (with target and comparison) and a
 * record list prints its rows. They run through the shared tile runner as
 * the dashboard identity (`runAccess`), with the exporting user as the viewer.
 */
async function buildNonReportPdfTile(
  tile: DashboardTileInput,
  args: { ctx: Resolver; em: EntityManager; dashboard: ReportDashboard; access: ReportsAccess; runAccess: ReportsAccess; params: Record<string, unknown>; filters?: Record<string, unknown>; filterConfig: ReturnType<typeof parseDashboardFilters>; locale: Locale; translate: Translate; signal: AbortSignal; now: Date; queryEngine: QueryEngine; timeZone?: string },
): Promise<Omit<DashboardPdfTile, 'x' | 'y' | 'w' | 'h'>> {
  const { translate } = args
  const title = tile.title || translate(`reports.dashboard.tile.kind.${tile.kind}`, tile.kind)
  if (tile.kind === 'text') {
    return { title, metrics: [{ label: '', value: markdownToPlainText(tile.text?.markdown ?? '') }] }
  }
  const result = await runDashboardTile(tile, {
    em: args.em.fork(),
    container: args.ctx,
    queryEngine: args.queryEngine,
    cacheService: null,
    now: args.now,
    dashboardId: args.dashboard.id,
    runAccess: args.runAccess,
    viewerAccess: args.access,
    dashboardParams: args.params,
    dashboardParameterDefs: readParameterDefs(args.dashboard.parametersJson),
    filterConfig: args.filterConfig,
    filterValues: args.filters,
    tier: 'run',
    refresh: false,
    signal: args.signal,
    timezone: args.timeZone,
  })
  if (result.status !== 'ok') {
    const code = result.status === 'forbidden' ? 'forbidden' : 'generic'
    return { title, error: translate(`reports.pdf.tileError.${code}`, translate('reports.pdf.tileError.generic', 'This tile could not be rendered.')) }
  }
  const number = (value: number | null) => (value === null ? '—' : value.toLocaleString(args.locale))
  if (result.metric) {
    const metrics = [{ label: result.metric.label ?? title, value: number(result.metric.value) }]
    if (result.metric.target !== null) metrics.push({ label: translate('reports.dashboard.metric.target', 'Target'), value: number(result.metric.target) })
    if (result.metric.previous !== null) metrics.push({ label: translate('reports.dashboard.metric.previous', 'Previous period'), value: number(result.metric.previous) })
    return { title, metrics }
  }
  if (result.gauge) {
    return { title, metrics: [{ label: title, value: `${number(result.gauge.value)} (${number(result.gauge.min)} – ${number(result.gauge.max)})` }] }
  }
  const columns = result.recordList?.columns ?? []
  const rows = (result.rows ?? []).map((row) => ({ cells: columns.map((column) => (row[column] === null || row[column] === undefined ? '' : String(row[column]))) }))
  return { title, table: { headers: columns, numericColumns: [], rows, shown: rows.length, total: result.total ?? rows.length } }
}
