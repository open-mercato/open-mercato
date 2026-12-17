import { NextResponse } from 'next/server'
import { resolveReportsRequestAccess } from '../../lib/access'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { ReportDefinition, ParameterDef } from '@open-mercato/shared/modules/reports/dsl'
import { reportPreviewSchema } from '../../data/validators'
import { loadDataset } from '../../lib/datasets-registry'
import { executeReport } from '../../lib/execute'
import { FieldAclDeniedError } from '../../lib/field-redact'
import { runErrorResponse } from '../../lib/run-errors'
import { runInTier } from '../../lib/tiered-run'
import { beginPreviewSession, combineSignals, previewSessionKey } from '../../lib/concurrency'
import { readTierConfig } from '../../lib/tiers'
import { capPreviewRows, withPreviewLimit } from '../../lib/preview-limit'
import { reportTimeZone } from '../../lib/report-timezone'
import { readDetailRowsMax, remapDetailGroups } from '../../lib/group-details'
import { reportsTag, reportsErrorSchema } from '../openapi'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['reports.author'] },
}

const DEFAULT_PREVIEW_LIMIT = 10
const MAX_PREVIEW_LIMIT = 100
const FLAT_PREVIEW_PAGE_SIZE = 20

/**
 * Ad-hoc preview executor for the builder's live preview (`interactive`
 * tier, `OM_REPORTS_INTERACTIVE_TIMEOUT_MS`). Over budget, aggregates re-run
 * as a sample (`meta.mode: 'sample'`, `OM_REPORTS_PREVIEW_SAMPLE_ROWS`); a
 * sample that still does not fit answers `status: 'too_heavy'`. The
 * `X-Report-Session` header scopes server-side abort: a new preview of the
 * same session cancels the previous statement.
 *
 *
 * Accepts a fully-formed (but unsaved) report definition + dataset id and
 * returns a small slice of rows. Differences vs `/api/reports/[id]/run`:
 *   - no `report` record involved, so no folder ACL check
 *   - definition comes from the request body, not the DB
 *   - caps grouped / chart reports at `min(definition.limit, body.limit ?? 10, 100)`
 *     groups (the report's own top N and Other row are kept) so the builder
 *     cannot accidentally run an expensive scan from every keystroke
 *   - gated by `reports.author` (same as builder access)
 *   - bypasses the result cache (each keystroke is a different shape)
 *
 * Field-level ACL still runs against the calling user, identical to /run.
 */
export async function POST(req: Request) {
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const { auth, access, container, em } = resolved
  const organizationId = access.organizationId

  let body: unknown = {}
  try {
    if (req.headers.get('content-length') !== '0') body = await req.json()
  } catch {
    body = {}
  }
  const parsed = reportPreviewSchema.safeParse(body ?? {})
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: {
          code: 'BAD_REQUEST',
          message: 'Invalid preview body',
          issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
        },
      },
      { status: 400 },
    )
  }

  const userFeatures = access.userFeatures

  const dataset = await loadDataset(parsed.data.datasetId, userFeatures, { em, access })
  if (!dataset) {
    return NextResponse.json(
      { error: { code: 'REPORT_DATASET_NOT_FOUND', message: `Dataset '${parsed.data.datasetId}' not found or not visible` } },
      { status: 404 },
    )
  }

  const requestedLimit = parsed.data.limit ?? DEFAULT_PREVIEW_LIMIT
  const limit = Math.min(Math.max(1, requestedLimit), MAX_PREVIEW_LIMIT)
  const rawDefinition = parsed.data.definition as ReportDefinition
  // Flat lists read one keyset page (`FLAT_PREVIEW_PAGE_SIZE`); aggregates
  // are capped at `limit` groups.
  const isFlat = rawDefinition.type === 'flat_list'
  const definition = (isFlat ? rawDefinition : withPreviewLimit(rawDefinition, limit)) as ReportDefinition
  const wantsDetails = parsed.data.details === true && definition.type === 'grouped' && definition.fields.length > 0

  // A new preview of the same builder session aborts the previous one.
  const session = beginPreviewSession(previewSessionKey(access.tenantId, access.userId, req.headers.get('x-report-session')))
  const queryEngine = container.resolve('queryEngine') as QueryEngine
  try {
    const outcome = await runInTier({
      tier: 'interactive',
      allowSample: true,
      input: {
        dataset,
        definition,
        userFeatures,
        userId: access.userId,
        tenantId: access.tenantId,
        organizationId,
        params: parsed.data.params ?? {},
        parameterDefs: parsed.data.parameters as ParameterDef[] | undefined,
        pageSize: isFlat ? Math.min(parsed.data.limit ?? FLAT_PREVIEW_PAGE_SIZE, MAX_PREVIEW_LIMIT) : undefined,
        cursor: isFlat ? parsed.data.cursor : undefined,
        aggregateDeps: { em, container },
        signal: combineSignals(req.signal, session.signal),
        timezone: reportTimeZone(parsed.data.timeZone),
        ...(wantsDetails ? { details: { maxRows: readDetailRowsMax() } } : {}),
      },
      execute: (attempt) => executeReport(queryEngine, attempt),
    })
    const asOf = new Date().toISOString()
    if (outcome.status !== 'ok') {
      return NextResponse.json({
        status: 'too_heavy',
        mode: 'sync',
        rows: [],
        total: 0,
        meta: { preview: true, previewLimit: limit, tier: 'interactive', reason: outcome.reason, estimateRows: outcome.estimateRows, asOf, cached: false },
      })
    }
    const out = outcome.result
    const rows = Array.isArray(out.rows) ? (isFlat ? out.rows : capPreviewRows(out.rows, limit)) : []
    const details = out.details ? remapDetailGroups(out.details, out.rows, rows) : undefined
    return NextResponse.json({
      status: 'ok',
      mode: 'sync',
      rows,
      total: out.total,
      ...(details ? { details } : {}),
      meta: {
        ...out.meta,
        previewLimit: limit,
        preview: true,
        tier: 'interactive',
        mode: outcome.mode,
        ...(outcome.mode === 'sample' ? { sampleRows: readTierConfig().previewSampleRows } : {}),
        durationMs: out.meta.duration_ms,
        estimateRows: outcome.estimateRows,
        asOf,
        cached: false,
      },
    })
  } catch (err) {
    if (err instanceof FieldAclDeniedError) {
      return NextResponse.json(
        {
          error: {
            code: err.code,
            message: 'Preview blocked: the definition references fields you may not see',
            fields: err.fields,
          },
        },
        { status: 403 },
      )
    }
    const userError = runErrorResponse(err)
    if (userError) return userError
    throw err
  } finally {
    session.end()
  }
}

export const openApi = {
  tag: reportsTag,
  summary: 'Preview an ad-hoc report definition',
  methods: {
    POST: {
      summary: 'Run an ad-hoc definition without persisting',
      description:
        'Executes a builder-supplied report definition in the `interactive` tier and returns a small result. Aggregates over budget re-run as a sample (`meta.mode: "sample"`), then answer `status: "too_heavy"` with `meta.estimateRows`. Flat lists return one keyset page (`meta.nextCursor`). Send `X-Report-Session` so a newer preview cancels the previous one. Busy tenants get 429 `reports_busy`. `timeZone` (IANA, default UTC) is the report timezone for date buckets, relative dates and `TODAY()`. `details: true` (grouped definitions with Details fields) adds `details: { rows, truncated, cap, fields, columns, hiddenFields? }` with the record rows of the returned groups (`_group` = index into `rows`), capped at `OM_REPORTS_DETAIL_ROWS_MAX`.',
      tags: [reportsTag],
      responses: [
        { status: 200, description: 'Preview rows + meta' },
      ],
      errors: [
        { status: 400, description: 'Invalid preview body', schema: reportsErrorSchema },
        { status: 401, description: 'Auth required', schema: reportsErrorSchema },
        { status: 403, description: 'Field-ACL denied', schema: reportsErrorSchema },
        { status: 404, description: 'Dataset not visible', schema: reportsErrorSchema },
        { status: 429, description: '`reports_busy`: tenant or user concurrency limit', schema: reportsErrorSchema },
        { status: 499, description: '`report_cancelled`: superseded by a newer preview or aborted by the client', schema: reportsErrorSchema },
      ],
    },
  },
}
