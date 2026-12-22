import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { Dataset, ParameterDef, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { parseNumberWithDefault } from '@open-mercato/shared/lib/number'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { Report, ReportMaterialization } from '../data/entities'
import { hashParams } from './async-run'
import { resolveAccessForUser, type ReportsAccess } from './access'
import { loadDataset } from './datasets-registry'
import { executeReport, type ExecutionResult } from './execute'
import { canRunReport, loadScopedReport } from './report-access'
import { readTierConfig } from './tiers'
import { visibilityFingerprint } from './visibility'

const logger = createLogger('reports').child({ component: 'materialize' })

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

export const MATERIALIZE_MIN_INTERVAL_MINUTES = 15
export const MATERIALIZE_MAX_INTERVAL_MINUTES = 24 * 60
/** `on_change` refreshes at most every 5 minutes. */
export const MATERIALIZE_ON_CHANGE_MIN_GAP_MS = 5 * 60_000
/** `on_change` safety refresh when no data change arrives. */
export const MATERIALIZE_ON_CHANGE_SAFETY_MS = 24 * 60 * 60_000
export const MATERIALIZE_MAX_PARAMETER_SETS = 20
export const MATERIALIZE_MAX_GROUPS = 10_000
export const MATERIALIZE_MAX_BYTES = 5 * 1024 * 1024
/** A `refreshing` row older than this is considered abandoned (worker crash) and becomes due again. */
const REFRESHING_STUCK_MS = 15 * 60_000

export const materializationPolicySchema = z
  .object({
    refreshPolicy: z.enum(['interval', 'on_change']),
    intervalMinutes: z.number().int().min(MATERIALIZE_MIN_INTERVAL_MINUTES).max(MATERIALIZE_MAX_INTERVAL_MINUTES).optional(),
    /** Parameter value sets to precompute; empty = default parameters only. */
    parameterSets: z.array(z.record(z.string(), z.unknown())).max(MATERIALIZE_MAX_PARAMETER_SETS).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.refreshPolicy === 'interval' && value.intervalMinutes === undefined) {
      ctx.addIssue({ code: 'custom', path: ['intervalMinutes'], message: 'intervalMinutes is required for the interval policy' })
    }
  })

export type MaterializationPolicy = z.infer<typeof materializationPolicySchema>

export function parseMaterializationPolicy(raw: unknown): MaterializationPolicy | null {
  if (!raw || typeof raw !== 'object') return null
  const parsed = materializationPolicySchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

/** Parameter sets a policy precomputes (default parameters `{}` when none are listed). */
export function policyParameterSets(policy: MaterializationPolicy): Record<string, unknown>[] {
  return policy.parameterSets?.length ? policy.parameterSets : [{}]
}

export function readMaterializeMaxPerTenant(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = parseNumberWithDefault(env.OM_REPORTS_MATERIALIZE_MAX_PER_TENANT, 100, { integer: true })
  return parsed > 0 ? parsed : 100
}

/** Next refresh after a refresh finished at `from`. */
export function computeNextRefreshAt(policy: Pick<MaterializationPolicy, 'refreshPolicy' | 'intervalMinutes'>, from: Date): Date {
  if (policy.refreshPolicy === 'interval') {
    const minutes = Math.min(MATERIALIZE_MAX_INTERVAL_MINUTES, Math.max(MATERIALIZE_MIN_INTERVAL_MINUTES, policy.intervalMinutes ?? 60))
    return new Date(from.getTime() + minutes * 60_000)
  }
  return new Date(from.getTime() + MATERIALIZE_ON_CHANGE_SAFETY_MS)
}

/** Due time after a data change for `on_change` (debounced: at least 5 min after the last refresh). */
export function onChangeDueAt(asOf: Date | null | undefined, now: Date): Date {
  if (!asOf) return now
  const earliest = asOf.getTime() + MATERIALIZE_ON_CHANGE_MIN_GAP_MS
  return new Date(Math.max(now.getTime(), earliest))
}

/** Retry time after a failed refresh. */
export function computeRetryAt(policy: Pick<MaterializationPolicy, 'refreshPolicy' | 'intervalMinutes'>, now: Date): Date {
  const minutes = policy.refreshPolicy === 'interval' ? Math.max(MATERIALIZE_MIN_INTERVAL_MINUTES, policy.intervalMinutes ?? 60) : 15
  return new Date(now.getTime() + minutes * 60_000)
}

/**
 * Stale = older than twice its interval (`interval`), or a data change is
 * pending (`on_change` row marked `stale`). Stale rows are still served,
 * flagged, and a refresh is enqueued.
 */
export function isMaterializationStale(
  row: Pick<ReportMaterialization, 'refreshPolicy' | 'intervalMinutes' | 'asOf' | 'status'>,
  now: Date,
): boolean {
  if (!row.asOf) return true
  if (row.status === 'stale') return true
  if (row.refreshPolicy === 'interval') {
    const minutes = row.intervalMinutes ?? 60
    return now.getTime() - row.asOf.getTime() > 2 * minutes * 60_000
  }
  return false
}

/** Whether a refresh is due (`refreshing` rows only when abandoned). */
export function isMaterializationDue(
  row: Pick<ReportMaterialization, 'nextRefreshAt' | 'status' | 'updatedAt'>,
  now: Date,
): boolean {
  if (row.status === 'refreshing') {
    const touched = row.updatedAt?.getTime() ?? 0
    return now.getTime() - touched > REFRESHING_STUCK_MS
  }
  return row.nextRefreshAt.getTime() <= now.getTime()
}

/** Result size guard: ≤ 10 000 groups and ≤ 5 MB serialized. */
export function checkMaterializationSize(result: Pick<ExecutionResult, 'rows'>): { ok: true; bytes: number } | { ok: false; reason: 'too_many_groups' | 'too_large'; bytes: number } {
  const bytes = Buffer.byteLength(JSON.stringify(result.rows), 'utf8')
  if (result.rows.length > MATERIALIZE_MAX_GROUPS) return { ok: false, reason: 'too_many_groups', bytes }
  if (bytes > MATERIALIZE_MAX_BYTES) return { ok: false, reason: 'too_large', bytes }
  return { ok: true, bytes }
}

export class MaterializationLimitError extends Error {
  readonly code = 'materialization_limit' as const
  readonly status = 422
  constructor(readonly limit: number) {
    super(`This tenant already has the maximum of ${limit} materialised results`)
  }
}

export class MaterializationUnsupportedError extends Error {
  readonly code = 'materialization_unsupported' as const
  readonly status = 422
  constructor() {
    super('Only aggregated reports (grouped, pivot, chart, summary) can be materialised')
  }
}

// ---------------------------------------------------------------------------
// Configure
// ---------------------------------------------------------------------------

type Scope = { tenantId: string; organizationId: string }

/**
 * Apply a policy to a report: store it, drop previous materialisations and
 * create one row per parameter set for the configuring user's visibility
 * (run-as = that user, live ACL at refresh time). `null` turns
 * materialisation off. Returns the ids of the rows to refresh now.
 */
export async function configureReportMaterialization(input: {
  em: EntityManager
  report: Report
  dataset: Dataset
  policy: MaterializationPolicy | null
  access: ReportsAccess
  now?: Date
}): Promise<string[]> {
  const { em, report } = input
  const now = input.now ?? new Date()
  const scope: Scope = { tenantId: report.tenantId, organizationId: report.organizationId }
  if (input.policy && (report.definitionJson as ReportDefinition).type === 'flat_list') throw new MaterializationUnsupportedError()

  const sets = input.policy ? policyParameterSets(input.policy) : []
  if (input.policy) {
    const others = await em.count(ReportMaterialization, {
      ...scope,
      deletedAt: null,
      reportId: { $ne: report.id },
    } as Record<string, unknown>)
    const limit = readMaterializeMaxPerTenant()
    if (others + sets.length > limit) throw new MaterializationLimitError(limit)
  }

  await em.nativeUpdate(ReportMaterialization, { ...scope, reportId: report.id, deletedAt: null } as Record<string, unknown>, { deletedAt: now })
  report.materializationJson = input.policy ? { ...input.policy } : null
  const fingerprint = visibilityFingerprint({ dataset: input.dataset, userFeatures: input.access.userFeatures, userId: input.access.userId })
  const rows = sets.map((params) =>
    em.create(ReportMaterialization, {
      ...scope,
      reportId: report.id,
      dashboardTileId: null,
      paramsHash: hashParams(params),
      paramsJson: params,
      visibilityFingerprint: fingerprint,
      runAsUserId: input.access.userId,
      refreshPolicy: input.policy!.refreshPolicy,
      intervalMinutes: input.policy!.refreshPolicy === 'interval' ? input.policy!.intervalMinutes ?? null : null,
      status: 'stale',
      nextRefreshAt: now,
      createdAt: now,
      updatedAt: now,
    }),
  )
  for (const row of rows) em.persist(row)
  await em.flush()
  return rows.map((row) => row.id)
}

/** Definition changed: drop the stored results; the rows become due now and rebuild. */
export async function invalidateReportMaterializations(em: EntityManager, report: Pick<Report, 'id' | 'tenantId' | 'organizationId'>, now = new Date()): Promise<number> {
  return em.nativeUpdate(
    ReportMaterialization,
    { tenantId: report.tenantId, organizationId: report.organizationId, reportId: report.id, deletedAt: null } as Record<string, unknown>,
    { resultJson: null, asOf: null, rowCount: null, status: 'stale', nextRefreshAt: now },
  )
}

// ---------------------------------------------------------------------------
// Read path
// ---------------------------------------------------------------------------

export type MaterializedRead =
  | { hit: true; result: ExecutionResult & { meta: ExecutionResult['meta'] & { materialized: true; stale: boolean; asOf: string } }; materializationId: string; stale: boolean }
  | { hit: false; hint: 'visibility_mismatch' | 'not_ready' | null }

/**
 * Serve a materialised result when the report is materialised for this
 * viewer's visibility fingerprint and parameter set. A stale row is served
 * (flagged) and the caller enqueues a refresh.
 */
export async function readMaterializedResult(input: {
  em: EntityManager
  report: Pick<Report, 'id' | 'tenantId' | 'organizationId' | 'materializationJson'>
  dataset: Dataset
  params: Record<string, unknown>
  userFeatures: ReadonlySet<string>
  userId: string
  now?: Date
}): Promise<MaterializedRead> {
  if (!parseMaterializationPolicy(input.report.materializationJson)) return { hit: false, hint: null }
  const scope: Scope = { tenantId: input.report.tenantId, organizationId: input.report.organizationId }
  const paramsHash = hashParams(input.params)
  const fingerprint = visibilityFingerprint({ dataset: input.dataset, userFeatures: input.userFeatures, userId: input.userId })
  const row = await findOneWithDecryption(
    input.em,
    ReportMaterialization,
    { ...scope, reportId: input.report.id, paramsHash, visibilityFingerprint: fingerprint, deletedAt: null } as Record<string, unknown>,
    {},
    scope,
  )
  if (!row) {
    const other = await input.em.count(ReportMaterialization, { ...scope, reportId: input.report.id, paramsHash, deletedAt: null } as Record<string, unknown>)
    return { hit: false, hint: other > 0 ? 'visibility_mismatch' : null }
  }
  const stored = row.resultJson as { rows?: unknown; total?: unknown; meta?: unknown } | null
  if (!stored || !Array.isArray(stored.rows) || !row.asOf) return { hit: false, hint: 'not_ready' }
  const now = input.now ?? new Date()
  const stale = isMaterializationStale(row, now)
  const meta = (stored.meta && typeof stored.meta === 'object' ? stored.meta : {}) as ExecutionResult['meta']
  return {
    hit: true,
    materializationId: row.id,
    stale,
    result: {
      mode: 'sync',
      rows: stored.rows as Record<string, unknown>[],
      total: typeof stored.total === 'number' ? stored.total : stored.rows.length,
      meta: { ...meta, duration_ms: 0, materialized: true, stale, asOf: row.asOf.toISOString() },
    },
  }
}

// ---------------------------------------------------------------------------
// Refresh
// ---------------------------------------------------------------------------

type Resolver = { resolve: <T = unknown>(name: string) => T }

/**
 * Recompute one materialisation in the `async` tier as its run-as user (live
 * ACL; fails closed when the user lost access). Enforces the size limits.
 */
export async function refreshMaterialization(ctx: Resolver, em: EntityManager, materializationId: string, now = new Date()): Promise<'fresh' | 'failed' | 'skipped'> {
  const row = await em.findOne(ReportMaterialization, { id: materializationId, deletedAt: null } as Record<string, unknown>)
  if (!row) return 'skipped'
  const scope: Scope = { tenantId: row.tenantId, organizationId: row.organizationId }
  const report = await loadScopedReport(em, row.reportId, scope)
  const policy = report ? parseMaterializationPolicy(report.materializationJson) : null
  if (!report || !policy) {
    row.deletedAt = now
    await em.flush()
    return 'skipped'
  }
  const fail = async (message: string) => {
    row.status = 'failed'
    row.lastError = message.slice(0, 500)
    row.nextRefreshAt = computeRetryAt(policy, now)
    await em.flush()
    return 'failed' as const
  }
  row.status = 'refreshing'
  await em.flush()
  if (!row.runAsUserId) return fail('run_as_user_missing')
  try {
    const access = await resolveAccessForUser(ctx, em, row.runAsUserId, scope)
    if (!(await canRunReport(em, report, access))) return fail('report_access_denied')
    const dataset = await loadDataset(report.datasetId, access.userFeatures, { em, access })
    if (!dataset) return fail('dataset_not_visible')
    const fingerprint = visibilityFingerprint({ dataset, userFeatures: access.userFeatures, userId: access.userId })
    if (fingerprint !== row.visibilityFingerprint) return fail('visibility_changed')
    const out = await executeReport(ctx.resolve('queryEngine') as QueryEngine, {
      dataset,
      definition: report.definitionJson as ReportDefinition,
      userFeatures: access.userFeatures,
      userId: access.userId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      params: row.paramsJson ?? {},
      parameterDefs: (report.parametersJson as ParameterDef[] | undefined) ?? undefined,
      aggregateDeps: { em, container: ctx },
      timeoutMs: readTierConfig().asyncTimeoutMs,
    })
    const size = checkMaterializationSize(out)
    if (!size.ok) return fail(size.reason)
    const asOf = new Date()
    row.resultJson = { rows: out.rows, total: out.total, meta: out.meta }
    row.rowCount = out.rows.length
    row.asOf = asOf
    row.status = 'fresh'
    row.lastError = null
    row.nextRefreshAt = computeNextRefreshAt(policy, asOf)
    await em.flush()
    return 'fresh'
  } catch (err) {
    logger.warn('Materialisation refresh failed', { materializationId, err })
    const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : null
    return fail(code ?? (err instanceof Error ? err.message : 'refresh_failed'))
  }
}

/** Due materialisations of a tenant (oldest due first). */
export async function findDueMaterializations(em: EntityManager, tenantId: string | null, now: Date, limit = 20): Promise<ReportMaterialization[]> {
  const candidates = await em.find(
    ReportMaterialization,
    {
      ...(tenantId ? { tenantId } : {}),
      deletedAt: null,
      $or: [{ nextRefreshAt: { $lte: now } }, { status: 'refreshing' }],
    } as Record<string, unknown>,
    { orderBy: { nextRefreshAt: 'ASC' }, limit: limit * 2, fields: ['id', 'nextRefreshAt', 'status', 'updatedAt', 'tenantId'] as never },
  )
  return candidates.filter((row) => isMaterializationDue(row, now)).slice(0, limit)
}

/** Data changed for these reports: `on_change` rows become stale and due (≥ 5 min after their last refresh). */
export async function markOnChangeMaterializationsDue(em: EntityManager, tenantId: string, reportIds: string[], now = new Date()): Promise<number> {
  if (!reportIds.length) return 0
  const rows = await em.find(ReportMaterialization, {
    tenantId,
    reportId: { $in: reportIds },
    refreshPolicy: 'on_change',
    deletedAt: null,
  } as Record<string, unknown>, { fields: ['id', 'asOf', 'status', 'nextRefreshAt'] as never })
  let changed = 0
  for (const row of rows) {
    const due = onChangeDueAt(row.asOf ?? null, now)
    if (row.status === 'stale' && row.nextRefreshAt.getTime() <= due.getTime()) continue
    await em.nativeUpdate(ReportMaterialization, { id: row.id } as Record<string, unknown>, { status: 'stale', nextRefreshAt: due })
    changed += 1
  }
  return changed
}
