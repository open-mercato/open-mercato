import { createHash } from 'node:crypto'
import type { Dataset, ParameterDef, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { executeReport, type ExecutionInput, type ExecutionResult } from './execute'
import { visibilityFingerprint } from './visibility'

/**
 * Narrow contract for the cache service the result cache talks to.
 *
 * Keep it small on purpose — the reports module should not bind to the full
 * `@open-mercato/cache` surface (other strategies like SQLite, JSON, or
 * tenant-aware wrappers all satisfy this shape) and the contract is what unit
 * tests pretend to be.
 */
export type ReportsCacheService = {
  get(key: string, options?: { returnExpired?: boolean }): Promise<unknown>
  set(key: string, value: unknown, options?: { ttl?: number; tags?: string[] }): Promise<void>
  deleteByTags(tags: string[]): Promise<number>
}

export type ReportsCacheKeyInput = {
  reportId: string
  tenantId: string
  organizationId: string
  definition: ReportDefinition
  params: Record<string, unknown> | undefined
  parameterDefs: ParameterDef[] | undefined
  userFeatureFingerprint?: string | null
}

export const REPORTS_CACHE_DEFAULT_TTL_MS = 5 * 60_000

const REPORTS_CACHE_KEY_PREFIX = 'reports:result'

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']'
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const parts: string[] = []
  for (const key of keys) parts.push(JSON.stringify(key) + ':' + stableStringify(obj[key]))
  return '{' + parts.join(',') + '}'
}

function hashPayload(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex').slice(0, 32)
}

export function buildReportCacheKey(input: ReportsCacheKeyInput): string {
  const payload = {
    definition: input.definition,
    params: input.params ?? {},
    parameterDefs: input.parameterDefs ?? [],
    features: input.userFeatureFingerprint ?? null,
  }
  const digest = hashPayload(payload)
  return `${REPORTS_CACHE_KEY_PREFIX}:${input.tenantId}:${input.organizationId}:${input.reportId}:${digest}`
}

export function buildReportCacheTags(input: {
  tenantId: string
  organizationId: string
  reportId: string
  datasetId: string
}): string[] {
  return [
    `tenant:${input.tenantId}`,
    `reports:org:${input.organizationId}`,
    `reports:report:${input.reportId}`,
    `reports:dataset:${input.datasetId}`,
  ]
}

export function buildReportInvalidationTags(input: {
  tenantId: string
  reportId?: string | null
  datasetId?: string | null
}): string[] {
  const tags = [`tenant:${input.tenantId}`]
  if (input.reportId) tags.push(`reports:report:${input.reportId}`)
  if (input.datasetId) tags.push(`reports:dataset:${input.datasetId}`)
  return tags
}

export function buildUserFeatureFingerprint(userFeatures: ReadonlySet<string>): string {
  if (userFeatures.has('*')) return '*'
  if (!userFeatures.size) return ''
  const sorted = Array.from(userFeatures).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return createHash('sha256').update(sorted.join('|')).digest('hex').slice(0, 16)
}

type ExecuteReportFn = (queryEngine: QueryEngine, input: ExecutionInput) => Promise<ExecutionResult>

export type CachedExecuteOptions = {
  cache: ReportsCacheService | null | undefined
  reportId: string
  dataset: Dataset
  /** Joined datasets the definition reads (their field ACL is part of the visibility fingerprint). */
  joinedDatasets?: readonly Dataset[]
  ttlMs?: number
  /**
   * Refresh: skip the cached entry and recompute, but still store the fresh
   * result (and share it with identical runs in flight), so the next open of
   * the report or tile sees it.
   */
  refresh?: boolean
  /** Override the executor — tests pass a stub. Defaults to `executeReport`. */
  executor?: ExecuteReportFn
}

export type CachedExecutionResult = ExecutionResult & {
  meta: ExecutionResult['meta'] & { cached?: boolean; asOf?: string }
}

const MIN_TTL_SECONDS = 60
const MAX_TTL_SECONDS = 24 * 60 * 60

/** Per-report TTL (`reports_reports.cache_ttl_seconds`, clamped to 1 min – 24 h) or the 5 min default. */
export function resolveCacheTtlMs(cacheTtlSeconds: number | null | undefined): number {
  if (typeof cacheTtlSeconds !== 'number' || !Number.isFinite(cacheTtlSeconds) || cacheTtlSeconds <= 0) {
    return REPORTS_CACHE_DEFAULT_TTL_MS
  }
  return Math.min(MAX_TTL_SECONDS, Math.max(MIN_TTL_SECONDS, Math.floor(cacheTtlSeconds))) * 1000
}

/** Tenant-scoped dataset tag, invalidated by data-change events of the dataset's entities. */
export function datasetDataTag(tenantId: string, datasetId: string): string {
  return `reports:data:${tenantId}:${datasetId}`
}

/**
 * Wrap `executeReport` with read-through caching.
 *
 * Key (spec 3 §7): `(tenantId, organizationId, reportId, definition, params,
 * parameterDefs, visibilityFingerprint, mode)` plus the flat-list page
 * (cursor / page / page size). The visibility fingerprint is the hash of the
 * dataset-relevant features the user holds, plus the user id unless the
 * dataset declares `rowScope: 'organization'` — so users with the same data
 * visibility share entries, and no entry crosses a visibility boundary.
 *
 * Tags: `tenant:<id>`, `reports:org:<id>`, `reports:report:<id>`,
 * `reports:dataset:<id>`, `reports:data:<tenant>:<dataset>`.
 */
export async function executeReportCached(
  queryEngine: QueryEngine,
  input: ExecutionInput,
  options: CachedExecuteOptions,
): Promise<CachedExecutionResult> {
  const executor = options.executor ?? executeReport
  if (!options.cache) {
    const result = await executor(queryEngine, input)
    return { ...result, meta: { ...result.meta, cached: false, asOf: new Date().toISOString() } }
  }

  const key = resultCacheKey(input, options)
  const hit = options.refresh ? null : await readCachedResult(options.cache, key)
  if (hit) return hit

  // An identical run (same key, so the same visibility) is already computing:
  // share its result instead of running the statement again. Its failure
  // (an abort of the other request included) falls back to an own run.
  const existing = inFlightRuns.get(key)
  if (existing) {
    const shared = await existing
    if (shared) return shared
  }

  // Registered in the same tick as the lookup above, so two misses cannot both start.
  let settle!: (value: CachedExecutionResult | null) => void
  const pending = new Promise<CachedExecutionResult | null>((resolve) => { settle = resolve })
  inFlightRuns.set(key, pending)
  try {
    const stored = await computeAndStore(queryEngine, input, options, options.cache, executor, key)
    settle(stored.meta.truncated ? null : { ...stored, meta: { ...stored.meta, cached: true } })
    return stored
  } catch (err) {
    settle(null)
    throw err
  } finally {
    if (inFlightRuns.get(key) === pending) inFlightRuns.delete(key)
  }
}

/**
 * Runs in flight per cache key in this process. Concurrent viewers opening
 * the same dashboard on a cold cache wait for one run instead of each
 * computing it (resolves `null` when the run failed or was not cacheable).
 */
const inFlightRuns = new Map<string, Promise<CachedExecutionResult | null>>()

async function awaitInFlight(key: string, timeoutMs?: number): Promise<CachedExecutionResult | null> {
  const pending = inFlightRuns.get(key)
  if (!pending) return null
  if (!timeoutMs || timeoutMs <= 0) return pending
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs) })
  try {
    return await Promise.race([pending, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function computeAndStore(
  queryEngine: QueryEngine,
  input: ExecutionInput,
  options: CachedExecuteOptions,
  cache: ReportsCacheService,
  executor: ExecuteReportFn,
  key: string,
): Promise<CachedExecutionResult> {
  const result = await executor(queryEngine, input)
  const asOf = new Date().toISOString()
  // Never cache truncated results — they could mask growing datasets.
  if (result.meta.truncated) {
    return { ...result, meta: { ...result.meta, cached: false, asOf } }
  }

  const tags = [
    ...buildReportCacheTags({
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      reportId: options.reportId,
      datasetId: options.dataset.id,
    }),
    datasetDataTag(input.tenantId, options.dataset.id),
    ...(options.joinedDatasets ?? []).map((joined) => datasetDataTag(input.tenantId, joined.id)),
  ]
  const ttl = options.ttlMs ?? REPORTS_CACHE_DEFAULT_TTL_MS
  const stored: CachedExecutionResult = { ...result, meta: { ...result.meta, asOf } }
  await cache.set(key, stored, { ttl, tags })
  return { ...stored, meta: { ...stored.meta, cached: false } }
}

/**
 * Cache-only read with the same key as `executeReportCached`: the cached
 * result, or `null` on a miss / without a cache / on a cache error. Lets a
 * tiered run answer a hit before it takes a concurrency slot or runs the
 * EXPLAIN cost guard (spec 3 §4: cache hits never queue behind queries).
 */
export async function peekReportCache(
  input: ExecutionInput,
  options: Pick<CachedExecuteOptions, 'cache' | 'reportId' | 'dataset' | 'joinedDatasets' | 'refresh'>,
): Promise<CachedExecutionResult | null> {
  if (!options.cache) return null
  try {
    const key = resultCacheKey(input, options)
    // A run of the same key in flight is waited for (within the caller's tier
    // budget) before the caller takes a concurrency slot of its own. A refresh
    // skips the stored result but still shares a run that is computing now.
    const stored = options.refresh ? null : await readCachedResult(options.cache, key)
    return stored ?? (await awaitInFlight(key, input.timeoutMs))
  } catch {
    return null
  }
}

async function readCachedResult(cache: ReportsCacheService, key: string): Promise<CachedExecutionResult | null> {
  const cached = await cache.get(key)
  if (cached && typeof cached === 'object') {
    const candidate = cached as CachedExecutionResult
    if (candidate.mode === 'sync' && Array.isArray(candidate.rows)) {
      return { ...candidate, meta: { ...candidate.meta, cached: true } }
    }
  }
  return null
}

/**
 * Share key for `runInTier`: the tier plus the result cache key, so only
 * callers that would read the same cached result share a run.
 */
export function tieredRunShareKey(
  tier: string,
  input: ExecutionInput,
  options: Pick<CachedExecuteOptions, 'reportId' | 'dataset' | 'joinedDatasets'>,
): string {
  return `${tier}:${resultCacheKey(input, options)}`
}

function resultCacheKey(
  input: ExecutionInput,
  options: Pick<CachedExecuteOptions, 'reportId' | 'dataset' | 'joinedDatasets'>,
): string {
  const visibility = visibilityFingerprint({
    dataset: options.dataset,
    joinedDatasets: options.joinedDatasets,
    userFeatures: input.userFeatures,
    userId: input.userId,
  })
  const mode = typeof input.sampleRows === 'number' && input.sampleRows > 0 ? `sample:${input.sampleRows}` : 'full'
  const page = input.definition.type === 'flat_list' ? `|c:${input.cursor ?? ''}|p:${input.page ?? 1}|s:${input.pageSize ?? ''}` : ''
  // Date buckets and relative dates resolve in the report timezone.
  const zone = input.timezone && input.timezone !== 'UTC' ? `|tz:${input.timezone}` : ''
  // Grouped Details are part of the cached result.
  const details = input.details && input.definition.type === 'grouped' ? `|d:${input.details.maxRows}` : ''
  return buildReportCacheKey({
    reportId: options.reportId,
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    definition: input.definition,
    params: input.params,
    parameterDefs: input.parameterDefs,
    userFeatureFingerprint: `${visibility}|m:${mode}${page}${zone}${details}`,
  })
}

type CacheResolver = { resolve: <T = unknown>(name: string) => T }

function asReportsCache(value: unknown): ReportsCacheService | null {
  if (!value || typeof value !== 'object') return null
  const cache = value as Partial<ReportsCacheService>
  return typeof cache.get === 'function' && typeof cache.set === 'function' && typeof cache.deleteByTags === 'function'
    ? (value as ReportsCacheService)
    : null
}

/**
 * The cache service, or `null` when none is available. The cache is
 * registered as `cache` (core bootstrap); `cacheService` is only a legacy
 * fallback, the same order `enricher-runner` uses. Never throws.
 */
export function resolveReportsCache(container: CacheResolver): ReportsCacheService | null {
  for (const token of ['cache', 'cacheService']) {
    try {
      const cache = asReportsCache(container.resolve(token))
      if (cache) return cache
    } catch {
      // not registered under this token
    }
  }
  return null
}

/**
 * Helper used by command side-effects + subscribers to drop cached results
 * after a report definition changes or its underlying dataset entity is
 * mutated.
 */
export async function invalidateReportCache(
  cache: ReportsCacheService | null | undefined,
  tags: string[],
): Promise<number> {
  if (!cache || !tags.length) return 0
  return cache.deleteByTags(tags)
}
