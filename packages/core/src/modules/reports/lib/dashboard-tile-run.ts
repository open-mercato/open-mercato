import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { Dataset, FilterExpr, ParameterDef, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import type { DashboardFiltersInput, DashboardTileInput } from '../data/validators'
import type { Report } from '../data/entities'
import type { ReportsAccess } from './access'
import type { AggregateDeps } from './sql/aggregate'
import { loadDataset } from './datasets-registry'
import { FieldAclDeniedError } from './field-redact'
import { executeReportCached, peekReportCache, resolveCacheTtlMs, tieredRunShareKey, type ReportsCacheService } from './result-cache'
import { runInTier, type TieredRunOutcome } from './tiered-run'
import { readMaterializedResult } from './materialize'
import { getMaterializeRefreshQueue } from './queues'
import { canRunReport, loadScopedReport } from './report-access'
import { classifyRunError } from './run-errors'
import { ReportsBusyError } from './concurrency'
import { mergeTileParams } from './dashboard-params'
import { appendDefinitionFilters, tileFilterConditions, type AppliedDashboardFilters } from './dashboard-filters'
import { bindDefinitionFilters } from './execute'
import {
  TileConfigError,
  buildSingleMeasureDefinition,
  computeDelta,
  gaugeFraction,
  gaugeSegments,
  readMeasureValue,
  resolveMetricTarget,
  resolveTone,
  shiftDateFilters,
  type DashboardTone,
  type GaugeSegment,
  type MetricComparison,
} from './dashboard-tiles'
import { assertViewerFieldAcl } from './dashboard-run-as'
import type { ExecutionInput, ExecutionResult } from './execute'
import { canReuseUtcResult, reportTimeZone } from './report-timezone'

/**
 * Run one dashboard tile (spec 5 §1-§3, §7). Shared by the per-tile endpoint
 * (progressive dashboard loading), the all-tiles endpoint (embeds) and the
 * dashboard PDF. Never throws: every failure becomes a per-tile status so one
 * bad tile never fails the dashboard.
 */

export type TileRunStatus = 'ok' | 'too_heavy' | 'forbidden' | 'error'

export type MetricTileResult = {
  value: number | null
  label: string | null
  target: number | null
  tone: DashboardTone
  comparison: MetricComparison
  /** `false` when the comparison was requested but the report has no date range to shift. */
  comparisonAvailable: boolean
  previous: number | null
  delta: number | null
  ratio: number | null
}

export type GaugeTileResult = {
  value: number | null
  min: number
  max: number
  fraction: number
  tone: DashboardTone
  /** The dial's coloured bands (additive; absent in results stored before it existed). */
  segments?: GaugeSegment[]
}

export type RecordListTileResult = {
  columns: string[]
  /** Record page template from the dataset (`{id}` placeholder), when it has one. */
  recordHref: string | null
}

export type TileRunResult = {
  tileId: string
  kind: DashboardTileInput['kind']
  reportId: string | null
  mode: DashboardTileInput['mode']
  status: TileRunStatus
  rows?: Record<string, unknown>[]
  total?: number
  meta?: Record<string, unknown>
  /** ISO time the data was computed (materialised / cached result time, else now). */
  asOf: string | null
  materialized: boolean
  metric?: MetricTileResult
  gauge?: GaugeTileResult
  recordList?: RecordListTileResult
  /** Dashboard filters this tile applied / ignored (unmapped). */
  filters: { applied: string[]; ignored: string[] }
  error?: { code: string; message: string; fields?: string[]; estimateRows?: number | null; retryAfterSeconds?: number }
}

export type TileRunContext = {
  em: EntityManager
  container: AggregateDeps['container']
  queryEngine: QueryEngine
  cacheService: ReportsCacheService | null
  now: Date
  dashboardId: string
  /** Identity whose data the tile shows (the viewer, or the dashboard's run-as user). */
  runAccess: ReportsAccess
  /** The person looking at the dashboard; their field ACL is intersected with the running user's. */
  viewerAccess: ReportsAccess
  dashboardParams: Record<string, unknown>
  /** The dashboard's declared parameters; record-list tiles bind their `parameter` filters against them. */
  dashboardParameterDefs: ParameterDef[]
  filterConfig: DashboardFiltersInput
  filterValues?: Record<string, unknown>
  tier: 'interactive' | 'run'
  refresh: boolean
  signal?: AbortSignal
  /** Report timezone of the tiles (default UTC). */
  timezone?: string
  /** Test seam: replaces `runInTier` + the cached executor. */
  runner?: (input: ExecutionInput, cache: { reportId: string; dataset: Dataset; ttlMs?: number }) => Promise<TieredRunOutcome>
}

function base(tile: DashboardTileInput, applied: { applied: string[]; ignored: string[] } = { applied: [], ignored: [] }): Omit<TileRunResult, 'status' | 'asOf' | 'materialized'> {
  return { tileId: tile.id, kind: tile.kind, reportId: tile.reportId ?? null, mode: tile.mode, filters: applied }
}

function failure(tile: DashboardTileInput, status: TileRunStatus, code: string, message: string, extra: Partial<NonNullable<TileRunResult['error']>> = {}): TileRunResult {
  return { ...base(tile), status, asOf: null, materialized: false, error: { code, message, ...extra } }
}

function readAsOf(result: ExecutionResult, now: Date): string {
  const meta = result.meta as ExecutionResult['meta'] & { asOf?: unknown }
  return typeof meta.asOf === 'string' ? meta.asOf : now.toISOString()
}

/** Visible dataset for both identities (the viewer must be allowed to discover it too). */
async function loadTileDataset(datasetId: string, ctx: TileRunContext): Promise<Dataset | null> {
  const dataset = await loadDataset(datasetId, ctx.runAccess.userFeatures, { em: ctx.em, access: ctx.runAccess })
  if (!dataset) return null
  if (ctx.runAccess.userId !== ctx.viewerAccess.userId && !(await loadDataset(datasetId, ctx.viewerAccess.userFeatures, { em: ctx.em, access: ctx.viewerAccess }))) return null
  return dataset
}

export async function runDashboardTile(tile: DashboardTileInput, ctx: TileRunContext): Promise<TileRunResult> {
  if (tile.kind === 'text') {
    return { ...base(tile), status: 'ok', asOf: null, materialized: false }
  }
  try {
    if (tile.kind === 'record_list') return await runRecordListTile(tile, ctx)
    if (!tile.reportId) return failure(tile, 'error', 'TILE_INVALID', 'This tile has no report.')
    const report = await loadScopedReport(ctx.em, tile.reportId, ctx.runAccess)
    if (!report) return failure(tile, 'error', 'REPORT_NOT_FOUND', 'The report referenced by this tile no longer exists.')
    if (!(await canRunReport(ctx.em, report, ctx.runAccess))) {
      return failure(tile, 'forbidden', 'forbidden', 'The running user does not have access to the report behind this tile.')
    }
    const dataset = await loadTileDataset(report.datasetId, ctx)
    if (!dataset) return failure(tile, 'forbidden', 'REPORT_DATASET_NOT_FOUND', `Dataset '${report.datasetId}' is not visible`)
    const allowedFields = new Set(dataset.fields.map((field) => field.key))
    const applied = tileFilterConditions(ctx.filterConfig, tile.id, ctx.filterValues, { now: ctx.now, allowedFields })
    const params = mergeTileParams(ctx.dashboardParams, tile.paramBindings)
    if (tile.kind === 'metric' || tile.kind === 'gauge') return await runMeasureTile(tile, report, dataset, params, applied, ctx)
    return await runReportTile(tile, report, dataset, params, applied, ctx)
  } catch (err) {
    return classifyFailure(tile, err)
  }
}

function classifyFailure(tile: DashboardTileInput, err: unknown): TileRunResult {
  if (err instanceof FieldAclDeniedError) {
    return failure(tile, 'forbidden', err.code, 'Insufficient access', { fields: err.fields })
  }
  if (err instanceof TileConfigError) return failure(tile, 'error', err.code, err.message)
  if (err instanceof ReportsBusyError) {
    return failure(tile, 'error', err.code, err.message, { retryAfterSeconds: err.retryAfterSeconds })
  }
  const userError = classifyRunError(err)
  if (userError) return failure(tile, 'error', userError.error.code, userError.error.message)
  return failure(tile, 'error', 'TILE_FAILED', err instanceof Error ? err.message : 'Unknown error')
}

async function execute(
  ctx: TileRunContext,
  input: Omit<ExecutionInput, 'userFeatures' | 'userId' | 'tenantId' | 'organizationId' | 'now' | 'aggregateDeps' | 'signal'>,
  cache: { reportId: string; ttlMs?: number },
): Promise<TieredRunOutcome> {
  const full: ExecutionInput = {
    ...input,
    userFeatures: ctx.runAccess.userFeatures,
    userId: ctx.runAccess.userId,
    tenantId: ctx.runAccess.tenantId,
    organizationId: ctx.runAccess.organizationId,
    now: ctx.now,
    aggregateDeps: { em: ctx.em, container: ctx.container },
    signal: ctx.signal,
    timezone: reportTimeZone(ctx.timezone),
  }
  if (ctx.runner) return ctx.runner(full, { ...cache, dataset: input.dataset })
  const peekCache = ctx.cacheService
  return runInTier({
    tier: ctx.tier,
    input: full,
    ...(peekCache ? { shareKey: tieredRunShareKey(ctx.tier, full, { reportId: cache.reportId, dataset: input.dataset }) } : {}),
    ...(peekCache
      ? { peek: (attempt: ExecutionInput) => peekReportCache(attempt, { cache: peekCache, refresh: ctx.refresh, reportId: cache.reportId, dataset: input.dataset }) }
      : {}),
    execute: (attempt) =>
      executeReportCached(ctx.queryEngine, attempt, {
        cache: ctx.cacheService,
        refresh: ctx.refresh,
        reportId: cache.reportId,
        dataset: input.dataset,
        ttlMs: cache.ttlMs,
      }),
  })
}

function tooHeavy(tile: DashboardTileInput, outcome: Exclude<TieredRunOutcome, { status: 'ok' }>, applied: TileRunResult['filters']): TileRunResult {
  return {
    ...base(tile, applied),
    status: 'too_heavy',
    asOf: null,
    materialized: false,
    error: { code: 'too_heavy', message: 'This tile is too heavy to run here; run the report in the background.', estimateRows: outcome.estimateRows },
  }
}

async function runReportTile(
  tile: DashboardTileInput,
  report: Report,
  dataset: Dataset,
  params: Record<string, unknown>,
  applied: AppliedDashboardFilters,
  ctx: TileRunContext,
): Promise<TileRunResult> {
  const definition = appendDefinitionFilters(report.definitionJson as ReportDefinition, applied.filters)
  assertViewerFieldAcl(definition, dataset, { runUserId: ctx.runAccess.userId, viewer: ctx.viewerAccess })
  const parameterDefs = (report.parametersJson as ParameterDef[] | undefined) ?? undefined
  const filterState = { applied: applied.applied, ignored: applied.ignored }

  // Materialised results are computed for the report's own filters; a filter-narrowed tile runs live.
  if (!ctx.refresh && !applied.filters.length && report.materializationJson && definition.type !== 'flat_list' && canReuseUtcResult(definition, reportTimeZone(ctx.timezone))) {
    const read = await readMaterializedResult({ em: ctx.em, report, dataset, params, userFeatures: ctx.runAccess.userFeatures, userId: ctx.runAccess.userId })
    if (read.hit) {
      if (read.stale) {
        void getMaterializeRefreshQueue()
          .enqueue({ tenantId: report.tenantId, organizationId: report.organizationId, materializationId: read.materializationId })
          .catch(() => undefined)
      }
      return {
        ...base(tile, filterState),
        status: 'ok',
        rows: read.result.rows,
        total: read.result.total,
        meta: { ...read.result.meta, fields: read.result.meta.fields ?? undefined },
        asOf: read.result.meta.asOf,
        materialized: true,
      }
    }
  }

  const outcome = await execute(ctx, { dataset, definition, params, parameterDefs }, { reportId: report.id, ttlMs: resolveCacheTtlMs(report.cacheTtlSeconds) })
  if (outcome.status !== 'ok') return tooHeavy(tile, outcome, filterState)
  const out = outcome.result
  return {
    ...base(tile, filterState),
    status: 'ok',
    rows: out.rows,
    total: out.total,
    meta: { ...out.meta, fields: out.meta.fields ?? undefined, tier: ctx.tier },
    asOf: readAsOf(out, ctx.now),
    materialized: false,
  }
}

async function runMeasureTile(
  tile: DashboardTileInput,
  report: Report,
  dataset: Dataset,
  params: Record<string, unknown>,
  applied: AppliedDashboardFilters,
  ctx: TileRunContext,
): Promise<TileRunResult> {
  const reportDefinition = report.definitionJson as ReportDefinition
  const parameterDefs = (report.parametersJson as ParameterDef[] | undefined) ?? undefined
  const alias = tile.kind === 'metric' ? tile.metric!.measure : tile.gauge!.measure
  const comparison: MetricComparison = tile.kind === 'metric' ? tile.metric!.comparison ?? 'none' : 'none'
  const filterState = { applied: applied.applied, ignored: applied.ignored }

  // Bind parameters up front so the comparison can shift concrete date bounds.
  const bound: FilterExpr[] = bindDefinitionFilters(
    {
      definition: appendDefinitionFilters(reportDefinition, applied.filters),
      dataset,
      params,
      parameterDefs: parameterDefs ?? dataset.parameters,
    },
    ctx.now,
  )
  const definition = buildSingleMeasureDefinition(reportDefinition, alias, bound)
  assertViewerFieldAcl(definition, dataset, { runUserId: ctx.runAccess.userId, viewer: ctx.viewerAccess })
  const cache = { reportId: report.id, ttlMs: resolveCacheTtlMs(report.cacheTtlSeconds) }

  const current = await execute(ctx, { dataset, definition, params, parameterDefs }, cache)
  if (current.status !== 'ok') return tooHeavy(tile, current, filterState)
  const value = readMeasureValue(current.result.rows, alias)
  const asOf = readAsOf(current.result, ctx.now)

  if (tile.kind === 'gauge') {
    const gauge = tile.gauge!
    return {
      ...base(tile, filterState),
      status: 'ok',
      rows: current.result.rows,
      total: current.result.total,
      meta: { ...current.result.meta, tier: ctx.tier },
      asOf,
      materialized: false,
      gauge: { value, min: gauge.min, max: gauge.max, fraction: gaugeFraction(value, gauge.min, gauge.max), tone: resolveTone(value, gauge.bands), segments: gaugeSegments(gauge.min, gauge.max, gauge.bands) },
    }
  }

  const metric = tile.metric!
  let previous: number | null = null
  let comparisonAvailable = comparison === 'none'
  if (comparison !== 'none') {
    const shifted = shiftDateFilters(bound, comparison)
    if (shifted) {
      comparisonAvailable = true
      const prior = await execute(ctx, { dataset, definition: { ...definition, filters: shifted }, params, parameterDefs }, cache)
      if (prior.status === 'ok') previous = readMeasureValue(prior.result.rows, alias)
    }
  }
  const { delta, ratio } = computeDelta(value, previous)
  return {
    ...base(tile, filterState),
    status: 'ok',
    rows: current.result.rows,
    total: current.result.total,
    meta: { ...current.result.meta, tier: ctx.tier },
    asOf,
    materialized: false,
    metric: {
      value,
      label: metric.label ?? null,
      target: resolveMetricTarget(metric.target, params),
      tone: resolveTone(value, metric.thresholds),
      comparison,
      comparisonAvailable,
      previous,
      delta,
      ratio,
    },
  }
}

function collectParameterKeys(filters: readonly FilterExpr[], into: Set<string>): Set<string> {
  for (const filter of filters) {
    if (filter.kind === 'group') collectParameterKeys(filter.children, into)
    else if (filter.kind === 'parameter') into.add(filter.parameter)
  }
  return into
}

async function runRecordListTile(tile: DashboardTileInput, ctx: TileRunContext): Promise<TileRunResult> {
  const config = tile.recordList!
  // Fail closed: a `parameter` filter the dashboard does not declare would be dropped and widen the list.
  const declared = new Set(ctx.dashboardParameterDefs.map((def) => def.key))
  const undeclared = [...collectParameterKeys(config.filters as FilterExpr[], new Set())].filter((key) => !declared.has(key))
  if (undeclared.length) {
    throw new TileConfigError('parameter_unbound', `The record list filters on parameters the dashboard does not declare: ${undeclared.join(', ')}`)
  }
  const dataset = await loadTileDataset(config.datasetId, ctx)
  if (!dataset) return failure(tile, 'forbidden', 'REPORT_DATASET_NOT_FOUND', `Dataset '${config.datasetId}' is not visible`)
  const allowedFields = new Set(dataset.fields.map((field) => field.key))
  const applied = tileFilterConditions(ctx.filterConfig, tile.id, ctx.filterValues, { now: ctx.now, allowedFields })
  const recordHref = dataset.recordHref ?? null
  const fields = recordHref && allowedFields.has('id') && !config.columns.includes('id') ? [...config.columns, 'id'] : config.columns
  const definition: ReportDefinition = {
    type: 'flat_list',
    fields,
    filters: [...(config.filters as FilterExpr[]), ...applied.filters],
    sort: config.sort,
    limit: config.limit,
  }
  assertViewerFieldAcl(definition, dataset, { runUserId: ctx.runAccess.userId, viewer: ctx.viewerAccess })
  const filterState = { applied: applied.applied, ignored: applied.ignored }
  const outcome = await execute(ctx, { dataset, definition, params: ctx.dashboardParams, parameterDefs: ctx.dashboardParameterDefs, pageSize: config.limit }, { reportId: `dashboard-tile:${ctx.dashboardId}:${tile.id}` })
  if (outcome.status !== 'ok') return tooHeavy(tile, outcome, filterState)
  const out = outcome.result
  return {
    ...base(tile, filterState),
    status: 'ok',
    rows: out.rows.slice(0, config.limit),
    total: out.total,
    meta: { ...out.meta, tier: ctx.tier },
    asOf: readAsOf(out, ctx.now),
    materialized: false,
    recordList: { columns: config.columns, recordHref: fields.includes('id') ? recordHref : null },
  }
}
