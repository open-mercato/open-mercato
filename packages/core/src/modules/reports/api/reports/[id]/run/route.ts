import { NextResponse } from 'next/server'
import { resolveReportsRequestAccess } from '../../../../lib/access'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { ReportDefinition, ParameterDef } from '@open-mercato/shared/modules/reports/dsl'
import { reportRunSchema } from '../../../../data/validators'
import { loadDataset } from '../../../../lib/datasets-registry'
import { type ExecutionInput } from '../../../../lib/execute'
import { dispatchAsyncRun } from '../../../../lib/async-run'
import { FieldAclDeniedError } from '../../../../lib/field-redact'
import { executeReportCached, peekReportCache, resolveCacheTtlMs, resolveReportsCache, tieredRunShareKey } from '../../../../lib/result-cache'
import { findMissingBoundParams, type EmbedBindings } from '../../../../lib/embed-spots'
import { embedVisibleToUser } from '../../../../lib/embed-access'
import { canRunReport, loadScopedEmbed, loadScopedReport, markArtifactExecuted } from '../../../../lib/report-access'
import { embedBindingMissingResponse, runErrorResponse } from '../../../../lib/run-errors'
import { runInTier } from '../../../../lib/tiered-run'
import { readMaterializedResult } from '../../../../lib/materialize'
import { getMaterializeRefreshQueue } from '../../../../lib/queues'
import { visibilityFingerprint } from '../../../../lib/visibility'
import { reportsTag, reportsErrorSchema } from '../../../openapi'
import { canReuseUtcResult, reportTimeZone } from '../../../../lib/report-timezone'

import { appendDefinitionFilters } from '../../../../lib/dashboard-filters'
import { drillToFilterExprs } from '../../../../lib/drill'
import { recordsDefinition } from '../../../../lib/authoring'
import { readDetailRowsMax } from '../../../../lib/group-details'
export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['reports.view'] },
}

export async function POST(req: Request, ctx: { params?: { id?: string } }) {
  const reportId = ctx.params?.id
  if (!reportId) {
    return NextResponse.json(
      { error: { code: 'BAD_REQUEST', message: 'report id is required' } },
      { status: 400 },
    )
  }

  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const { access, container, em } = resolved
  const organizationId = access.organizationId

  let body: unknown = {}
  try {
    if (req.headers.get('content-length') !== '0') body = await req.json()
  } catch {
    body = {}
  }
  const parsedBody = reportRunSchema.safeParse(body ?? {})
  if (!parsedBody.success) {
    return NextResponse.json(
      { error: { code: 'BAD_REQUEST', message: 'Invalid run body' } },
      { status: 400 },
    )
  }

  const userFeatures = access.userFeatures
  const report = await loadScopedReport(em, reportId, access)
  if (!report) {
    return NextResponse.json(
      { error: { code: 'REPORT_NOT_FOUND', message: 'Report not found' } },
      { status: 404 },
    )
  }
  if (!(await canRunReport(em, report, access))) {
    return NextResponse.json(
      { error: { code: 'REPORT_FOLDER_FORBIDDEN', message: 'You do not have access to this report' } },
      { status: 403 },
    )
  }

  const dataset = await loadDataset(report.datasetId, userFeatures, { em, access })
  if (!dataset) {
    return NextResponse.json(
      { error: { code: 'REPORT_DATASET_NOT_FOUND', message: `Dataset '${report.datasetId}' not found or not visible` } },
      { status: 404 },
    )
  }

  const drill = parsedBody.data.drill ?? []
  const drilledDefinition = appendDefinitionFilters(report.definitionJson as ReportDefinition, drillToFilterExprs(drill))
  // "Show records": the flat list behind the (drilled) group, same dataset and filters.
  const showRecords = parsedBody.data.records === true && drilledDefinition.type !== 'flat_list'
  const definition = showRecords ? recordsDefinition(drilledDefinition, dataset) : drilledDefinition
  const unsavedVariant = drill.length > 0 || showRecords
  const params = parsedBody.data.params ?? {}
  if (parsedBody.data.embedId) {
    const embed = await loadScopedEmbed(em, parsedBody.data.embedId, { type: 'report', id: report.id }, access)
    if (!embed) {
      return NextResponse.json({ error: { code: 'REPORT_EMBED_NOT_FOUND', message: 'Embed not found' } }, { status: 404 })
    }
    if (!embedVisibleToUser(embed, access.userFeatures)) {
      return NextResponse.json({ error: { code: 'REPORT_EMBED_NOT_FOUND', message: 'Embed not found' } }, { status: 404 })
    }
    const missing = findMissingBoundParams(embed.paramBindingsJson as EmbedBindings, params)
    if (missing.length) return embedBindingMissingResponse(missing)
  }
  // Grouped Details read live record rows: never served from a materialisation (aggregate only).
  const wantsDetails = parsedBody.data.details === true && definition.type === 'grouped' && definition.fields.length > 0
  const tier = parsedBody.data.tier ?? 'run'
  const timezone = reportTimeZone(parsedBody.data.timeZone)
  const parameterDefs = (report.parametersJson as ParameterDef[] | undefined) ?? undefined
  const fingerprint = visibilityFingerprint({ dataset, userFeatures, userId: access.userId })

  const escalate = async (reason: string, estimatedRows: number | null) => {
    // A drilled run is an unsaved variant; background runs execute the saved definition only.
    if (unsavedVariant) {
      return NextResponse.json({
        mode: 'sync',
        status: 'too_heavy',
        executionId: report.id,
        rows: [],
        total: 0,
        meta: { tier, reason, estimateRows: estimatedRows, drilled: true },
      })
    }
    const dispatched = await dispatchAsyncRun({ em, report, access, params, visibilityFingerprint: fingerprint, container, timezone })
    return NextResponse.json(
      {
        mode: 'async',
        status: 'escalated',
        executionId: dispatched.executionId,
        progressJobId: dispatched.progressJobId,
        deduplicated: dispatched.deduplicated,
        reason,
        estimatedRows,
      },
      { status: 202 },
    )
  }

  if (parsedBody.data.mode === 'async') return escalate('requested', null)

  // Materialised results answer in one indexed read (aggregates only).
  let materializationHint: string | null = null
  // Materialisations are computed in UTC: reused only when the timezone cannot change the result.
  if (!parsedBody.data.refresh && !unsavedVariant && !wantsDetails && report.materializationJson && definition.type !== 'flat_list' && canReuseUtcResult(definition, timezone)) {
    const read = await readMaterializedResult({ em, report, dataset, params, userFeatures, userId: access.userId })
    if (read.hit) {
      if (read.stale) {
        void getMaterializeRefreshQueue()
          .enqueue({ tenantId: access.tenantId, organizationId, materializationId: read.materializationId })
          .catch(() => undefined)
      }
      await markArtifactExecuted(em, 'report', report.id, access)
      return NextResponse.json({
        mode: 'sync',
        status: 'ok',
        executionId: report.id,
        rows: read.result.rows,
        total: read.result.total,
        meta: { ...read.result.meta, cached: false, tier },
      })
    }
    materializationHint = read.hint
  }

  const queryEngine = container.resolve('queryEngine') as QueryEngine
  const executionInput: ExecutionInput = {
    dataset,
    definition,
    userFeatures,
    userId: access.userId,
    tenantId: access.tenantId,
    organizationId,
    params,
    parameterDefs,
    page: parsedBody.data.page,
    cursor: parsedBody.data.cursor,
    pageSize: parsedBody.data.pageSize,
    aggregateDeps: { em, container },
    signal: req.signal,
    timezone,
    ...(wantsDetails ? { details: { maxRows: readDetailRowsMax() } } : {}),
  }

  const cacheService = resolveReportsCache(container)
  const refresh = parsedBody.data.refresh === true
  const readCache = unsavedVariant ? null : cacheService
  try {
    const outcome = await runInTier({
      tier,
      input: executionInput,
      ...(readCache ? { shareKey: tieredRunShareKey(tier, executionInput, { reportId: report.id, dataset }) } : {}),
      ...(readCache
        ? { peek: (attempt: ExecutionInput) => peekReportCache(attempt, { cache: readCache, refresh, reportId: report.id, dataset }) }
        : {}),
      execute: (attempt) =>
        executeReportCached(queryEngine, attempt, {
          cache: unsavedVariant ? null : cacheService,
          refresh,
          reportId: report.id,
          dataset,
          ttlMs: resolveCacheTtlMs(report.cacheTtlSeconds),
        }),
    })
    if (outcome.status === 'escalate') return escalate(outcome.reason, outcome.estimateRows)
    if (outcome.status === 'too_heavy') {
      return NextResponse.json({
        mode: 'sync',
        status: 'too_heavy',
        executionId: report.id,
        rows: [],
        total: 0,
        meta: { tier, reason: outcome.reason, estimateRows: outcome.estimateRows },
      })
    }
    await markArtifactExecuted(em, 'report', report.id, access)
    const out = outcome.result
    return NextResponse.json({
      mode: 'sync',
      status: 'ok',
      executionId: report.id,
      rows: out.rows,
      total: out.total,
      ...(out.details ? { details: out.details } : {}),
      meta: {
        ...out.meta,
        tier,
        mode: outcome.mode,
        estimateRows: outcome.estimateRows,
        ...(materializationHint ? { materializationHint } : {}),
      },
    })
  } catch (err) {
    if (err instanceof FieldAclDeniedError) {
      return NextResponse.json(
        {
          error: {
            code: err.code,
            message: 'You cannot run this report because it references fields you may not see',
            fields: err.fields,
          },
        },
        { status: 403 },
      )
    }
    const userError = runErrorResponse(err)
    if (userError) return userError
    throw err
  }
}

export const openApi = {
  tag: reportsTag,
  summary: 'Execute a report',
  methods: {
    POST: {
      summary: 'Run a report in the `run` (default) or `interactive` tier',
      description:
        'Resolves parameters, applies field-level ACL against the **running** user and runs the report inside its tier budget. A materialised result matching the viewer visibility is served first (`meta.materialized`, `meta.stale`, `meta.asOf`). Otherwise the EXPLAIN cost guard runs; over budget, the `run` tier escalates to an async run (202 with `executionId` + `progressJobId`) and the `interactive` tier answers `status: "too_heavy"`. `drill` adds unsaved AND filters (drill-down from dashboards; never cached, materialised or escalated: over budget answers `too_heavy`). `records: true` (aggregated reports) runs the drilled group as a flat list of the same dataset ("Show records"), with the same rules as a drill. Flat lists page with a keyset `cursor` (`meta.nextCursor`); `meta.totalIsFloor` marks a capped total (use `POST /count`). Busy tenants get 429 `reports_busy` with `Retry-After`. `timeZone` (IANA, default UTC) is the report timezone: date buckets, relative dates and `TODAY()` resolve in it; a UTC materialisation answers only when the zone cannot change the result. `details: true` (grouped reports with Details fields) adds `details: { rows, truncated, cap, fields, columns, hiddenFields? }`: the record rows of every returned group (`_group` = index into `rows`, `id` = record id), read live (never from a materialisation), capped at `OM_REPORTS_DETAIL_ROWS_MAX` (default 2 000); ROLLUP subtotal / total rows and "Other" get none; Details fields the caller may not see are left out (`hiddenFields`).',
      tags: [reportsTag],
      responses: [
        { status: 200, description: 'Sync result (`status: "ok"`) or `status: "too_heavy"` (interactive tier)' },
        { status: 202, description: 'Escalated or requested async run; follow `progressJobId` or poll GET /api/reports/executions/:executionId' },
      ],
      errors: [
        { status: 400, description: 'Invalid run body, `parameter_required` / `parameter_invalid`, `unsupported_filter`, or `embed_binding_missing` (embedId given and a record-field-bound parameter is empty)', schema: reportsErrorSchema },
        { status: 401, description: 'Auth required', schema: reportsErrorSchema },
        { status: 403, description: 'Field-ACL or folder ACL denied', schema: reportsErrorSchema },
        { status: 404, description: 'Report or dataset not found', schema: reportsErrorSchema },
        { status: 429, description: '`reports_busy`: tenant or user concurrency limit; retry after `Retry-After` seconds', schema: reportsErrorSchema },
        { status: 499, description: '`report_cancelled`: the request was aborted', schema: reportsErrorSchema },
      ],
    },
  },
}
