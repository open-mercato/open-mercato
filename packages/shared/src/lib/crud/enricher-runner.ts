/**
 * Response Enricher Runner
 *
 * Executes response enrichers against API response payloads.
 * Handles timeout, fallback, ACL feature gating, and error isolation.
 */

import type {
  EnricherContext,
  EnricherRegistryEntry,
  EnrichmentResult,
  ResponseEnricher,
  SingleEnrichmentResult,
} from './response-enricher'
import { getEnrichersForEntity } from './enricher-registry'
import {
  evaluateEnricherPresence,
  mapPresenceReasonToMetricResult,
  recordPresenceGuardMetric,
} from './enricher-presence'
import { logEnricherTiming } from '../umes/enricher-timing'
import { createLogger } from '../logger'
import {
  recordTelemetryMetric,
  reportTelemetryError,
  withTelemetrySpan,
} from '../telemetry/runtime'
import { authorizeFeatures } from '../../security/featurePolicy'
import { hasRoutedReadsInScope } from '../db/read-routing-state'

const logger = createLogger('shared').child({ component: 'umes' })

const DEFAULT_TIMEOUT = 2000
const SLOW_WARN_MS = 100
const SLOW_ERROR_MS = 500
const LOG_THROTTLE_INTERVAL_MS = 30_000
const DEFAULT_CACHE_TTL_MS = 60_000
const ENRICHER_DURATION_METRIC = 'om.enricher.duration'

type SlowLogState = {
  lastLoggedAt: number
  suppressedCount: number
  maxElapsedMs: number
}

const slowLogStateByEnricher = new Map<string, SlowLogState>()
const metricFailureLoggedAtByEnricher = new Map<string, number>()

function logMetricRecordingFailure(enricherId: string, err: unknown, failedAt: number): void {
  const lastLoggedAt = metricFailureLoggedAtByEnricher.get(enricherId)
  if (lastLoggedAt !== undefined && failedAt - lastLoggedAt < LOG_THROTTLE_INTERVAL_MS) return
  metricFailureLoggedAtByEnricher.set(enricherId, failedAt)
  logger.warn('Enricher duration metric recording failed', {
    enricherId,
    metric: ENRICHER_DURATION_METRIC,
    err,
  })
}

type EnricherOutcome = 'success' | 'error' | 'timeout'

type EnricherExecutionResult<T> =
  | { ok: true; value: T }
  | { ok: false }

class EnricherTimeoutError extends Error {
  constructor(ms: number) {
    super(`Enricher timed out after ${ms}ms`)
    this.name = 'EnricherTimeoutError'
  }
}

function recordEnricherDuration(
  enricherId: string,
  moduleId: string,
  targetEntity: string,
  outcome: EnricherOutcome,
  elapsedMs: number,
  finishedAt: number,
): void {
  logEnricherTiming(enricherId, moduleId, targetEntity, elapsedMs)
  try {
    recordTelemetryMetric({
      kind: 'histogram',
      name: ENRICHER_DURATION_METRIC,
      value: Math.max(0, elapsedMs) / 1000,
      labels: { 'enricher.id': enricherId, outcome },
      unit: 's',
    })
  } catch (err) {
    logMetricRecordingFailure(enricherId, err, finishedAt)
  }
}

function logSlowEnricher(enricherId: string, elapsedMs: number, finishedAt: number): void {
  if (elapsedMs <= SLOW_WARN_MS) return

  if (elapsedMs <= SLOW_ERROR_MS) {
    logger.debug('Enricher exceeded slow threshold', {
      enricherId,
      elapsedMs,
      thresholdMs: SLOW_WARN_MS,
    })
    return
  }

  const state = slowLogStateByEnricher.get(enricherId)
  if (state && finishedAt - state.lastLoggedAt < LOG_THROTTLE_INTERVAL_MS) {
    state.suppressedCount += 1
    state.maxElapsedMs = Math.max(state.maxElapsedMs, elapsedMs)
    return
  }

  logger.error('Enricher exceeded slow threshold', {
    enricherId,
    elapsedMs,
    thresholdMs: SLOW_ERROR_MS,
    suppressedCount: state?.suppressedCount ?? 0,
    maxElapsedMs: Math.max(state?.maxElapsedMs ?? 0, elapsedMs),
  })
  slowLogStateByEnricher.set(enricherId, {
    lastLoggedAt: finishedAt,
    suppressedCount: 0,
    maxElapsedMs: 0,
  })
}

async function runObservedEnricher<T>(
  entry: EnricherRegistryEntry,
  targetEntity: string,
  timeoutMs: number,
  fn: () => Promise<T>,
): Promise<EnricherExecutionResult<T>> {
  const enricher = entry.enricher

  const execute = async (): Promise<EnricherExecutionResult<T>> => {
    const startTime = performance.now()
    let outcome: EnricherOutcome = 'success'
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const work = Promise.resolve(fn())
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new EnricherTimeoutError(timeoutMs)), timeoutMs)
      })
      const value = await Promise.race([work, timeout])
      return { ok: true, value }
    } catch (err) {
      const timedOut = err instanceof EnricherTimeoutError
      outcome = timedOut ? 'timeout' : 'error'
      if (enricher.critical) {
        throw err
      }
      logger.warn('Enricher failed', { enricherId: enricher.id, err })
      reportTelemetryError(err, {
        module: 'umes',
        code: timedOut ? 'umes.enricher_timeout' : 'umes.enricher_failed',
        attributes: {
          'enricher.id': enricher.id,
          'enricher.target_entity': targetEntity,
        },
      })
      return { ok: false }
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer)
      }
      const finishedAt = performance.now()
      const elapsedMs = Math.max(0, finishedAt - startTime)
      logSlowEnricher(enricher.id, elapsedMs, finishedAt)
      recordEnricherDuration(enricher.id, entry.moduleId, targetEntity, outcome, elapsedMs, finishedAt)
    }
  }

  let execution: Promise<EnricherExecutionResult<T>> | undefined
  let criticalRejected = false
  let criticalRejection: unknown
  const runOnce = (): Promise<EnricherExecutionResult<T>> => {
    if (!execution) {
      execution = execute().catch((err) => {
        criticalRejected = true
        criticalRejection = err
        throw err
      })
      execution.catch(() => {})
    }
    return execution
  }

  try {
    await withTelemetrySpan(`enricher ${enricher.id}`, runOnce, {
      kind: 'internal',
      attributes: {
        'enricher.id': enricher.id,
        'enricher.target_entity': targetEntity,
      },
    })
  } catch (error) {
    if (criticalRejected && Object.is(error, criticalRejection)) {
      throw error
    }
    reportTelemetryError(error, {
      module: 'umes',
      code: execution
        ? 'umes.enricher_span_finalization_failed'
        : 'umes.enricher_span_setup_failed',
      attributes: {
        'enricher.id': enricher.id,
        'enricher.target_entity': targetEntity,
      },
    })
  }

  return execution ?? runOnce()
}

function hasRequiredFeatures(
  enricher: ResponseEnricher,
  userFeatures: string[] | undefined,
): boolean {
  if (!enricher.features || enricher.features.length === 0) return true
  if (!userFeatures) return false
  return authorizeFeatures(enricher.features, { grantedFeatures: userFeatures })
}

function filterByACLAndTenant(
  entries: EnricherRegistryEntry[],
  context: EnricherContext,
): EnricherRegistryEntry[] {
  return entries.filter((entry) => {
    const enricher = entry.enricher
    if (!hasRequiredFeatures(enricher, context.userFeatures)) return false
    if (enricher.disabledTenantIds?.includes(context.tenantId)) return false
    return true
  })
}

function getActiveEnrichers(
  targetEntity: string,
  context: EnricherContext,
): EnricherRegistryEntry[] {
  const entries = getEnrichersForEntity(targetEntity)
  return filterByACLAndTenant(entries, context)
}

/**
 * Plan describing whether (and how) a CRUD list cache may embed enricher output.
 */
export type ListCacheEnricherPlan = {
  /**
   * Stable signature of the active, cache-embeddable enrichers in registry
   * (priority) order. Included in the CRUD list cache key so a cached enriched
   * payload is only ever served back to a request whose entitlements select the
   * exact same enricher set. Empty string when nothing is embeddable — keeping
   * the cache key identical to the pre-enricher shape for unaffected routes.
   */
  signature: string
  /**
   * True only when there is at least one active enricher for the context AND
   * every active enricher opted into `cacheableOnListHit`. When true, the
   * enriched list payload may be stored in the cache and served on a hit without
   * re-running enrichers. When false, enrichers MUST re-run on every request so
   * the response reflects live data (cross-module reads, wall-clock values, etc.)
   * and no live enrichment is embedded in the shared cache entry.
   */
  skipEnrichersOnCacheHit: boolean
}

/**
 * Resolve, for the given context, whether the CRUD list cache may embed enricher
 * output and the cache-key signature to partition by when it can.
 *
 * The enriched payload is only embeddable (and the cache hit allowed to skip
 * enrichment) when every active enricher is `cacheableOnListHit` — i.e. its
 * output is a pure function of the cached record and invalidated together with
 * it. If any active enricher reads data the list cache does not invalidate on,
 * the route falls back to caching the pre-enrichment payload and re-running
 * enrichers on every request.
 */
export function resolveListCacheEnricherPlan(
  targetEntity: string,
  context: EnricherContext,
): ListCacheEnricherPlan {
  const active = getActiveEnrichers(targetEntity, context).filter(({ enricher }) => !enricher.detailOnly)
  if (active.length === 0) return { signature: '', skipEnrichersOnCacheHit: false }
  const allCacheable = active.every((entry) => entry.enricher.cacheableOnListHit === true)
  if (!allCacheable) return { signature: '', skipEnrichersOnCacheHit: false }
  return {
    signature: active.map((entry) => entry.enricher.id).join(','),
    skipEnrichersOnCacheHit: true,
  }
}

type CacheLike = {
  get: (key: string) => Promise<unknown>
  set: (key: string, value: unknown, options?: { ttl?: number; tags?: string[] }) => Promise<unknown>
  delete?: (key: string) => Promise<unknown>
}

function clonePresenceEmptyValue(
  emptyValue: Record<string, unknown> | (() => Record<string, unknown>),
): Record<string, unknown> {
  if (typeof emptyValue === 'function') {
    return emptyValue()
  }
  return structuredClone(emptyValue)
}

async function evaluatePresenceWhen(
  when: (context: EnricherContext) => boolean | Promise<boolean>,
  context: EnricherContext,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const work = Promise.resolve().then(() => when(context))
    work.catch(() => {})
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new EnricherTimeoutError(timeoutMs)), timeoutMs)
    })
    return Boolean(await Promise.race([work, timeout]))
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}

function resolveCache(context: EnricherContext): CacheLike | null {
  const container = context.container as { resolve?: (name: string) => unknown } | undefined
  if (!container?.resolve) return null
  try {
    const cache = container.resolve('cache') as CacheLike
    if (cache && typeof cache.get === 'function' && typeof cache.set === 'function') {
      return cache
    }
  } catch {
    // ignore cache resolution failures
  }
  try {
    const cacheService = container.resolve('cacheService') as CacheLike
    if (cacheService && typeof cacheService.get === 'function' && typeof cacheService.set === 'function') {
      return cacheService
    }
  } catch {
    // ignore cache service resolution failures
  }
  return null
}

function buildCacheKey(
  enricher: ResponseEnricher,
  context: EnricherContext,
  targetEntity: string,
  mode: 'one' | 'many',
  recordIds: string[],
): string {
  const sortedIds = [...recordIds].sort((a, b) => a.localeCompare(b))
  return `umes:enricher:${enricher.id}:entity:${targetEntity}:tenant:${context.tenantId}:org:${context.organizationId}:mode:${mode}:ids:${JSON.stringify(sortedIds)}`
}

const UNKNOWN_RECORD_ID = 'unknown'

function extractRecordId(record: Record<string, unknown>): string {
  const idValue = record.id
  if (typeof idValue === 'string' && idValue.trim().length > 0) return idValue.trim()
  if (typeof idValue === 'number') return String(idValue)
  return UNKNOWN_RECORD_ID
}

function getEnricherCacheTtl(enricher: ResponseEnricher): number {
  const ttl = enricher.cache?.ttl
  if (typeof ttl === 'number' && Number.isFinite(ttl) && ttl > 0) {
    return ttl
  }
  return DEFAULT_CACHE_TTL_MS
}

function getEnricherCacheTags(enricher: ResponseEnricher, context: EnricherContext): string[] {
  const tags = new Set<string>([
    `tenant:${context.tenantId}`,
    `organization:${context.organizationId}`,
    `enricher:${enricher.id}`,
  ])
  for (const tag of enricher.cache?.tags ?? []) {
    if (!tag || tag.trim().length === 0) continue
    tags.add(tag)
  }
  return Array.from(tags)
}

async function readEnricherCache<T>(
  cache: CacheLike | null,
  key: string,
): Promise<T | null> {
  if (!cache) return null
  try {
    const value = await cache.get(key)
    return value == null ? null : (value as T)
  } catch {
    return null
  }
}

/**
 * The cache write was skipped because no safe envelope could be built. Logged
 * rather than swallowed: from outside the runner a silently-skipped write is
 * indistinguishable from a broken cache, and "this enricher is not purely
 * additive" is the answer an author needs to see.
 */
function logSkippedCacheWrite(enricher: ResponseEnricher): void {
  logger.debug('Skipped enricher cache write — enrichment is not purely additive or lacks usable record ids', {
    enricherId: enricher.id,
  })
}

async function writeEnricherCache(
  cache: CacheLike | null,
  key: string,
  value: unknown,
  ttl: number,
  tags: string[],
): Promise<void> {
  if (!cache) return
  try {
    await cache.set(key, value, { ttl, tags })
  } catch {
    // ignore cache write failures
  }
}

/**
 * Cached read-through payload: the fields each enricher ADDED, keyed by record id.
 *
 * Caching whole records would replace the freshly-read record with the snapshot
 * taken at write time, so an edit to a base field (a product's name, an order's
 * status) would not surface until the entry expired, and a cached array would
 * also carry — and therefore overwrite — whatever the previous enricher in the
 * chain contributed. The additive delta is a pure function of the enricher, the
 * tenant/organization scope and the record ids, which is exactly what the cache
 * key already encodes, so it is the only part of the result that is safe to reuse.
 */
type EnricherCacheEnvelope = {
  version: 1
  deltas: Record<string, Record<string, unknown>>
}

const ENRICHER_CACHE_VERSION = 1

function isEnricherCacheEnvelope(value: unknown): value is EnricherCacheEnvelope {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as { version?: unknown; deltas?: unknown }
  if (candidate.version !== ENRICHER_CACHE_VERSION) return false
  return typeof candidate.deltas === 'object' && candidate.deltas !== null
}

/**
 * The keys an enricher added to a record, or `null` when the enrichment was not
 * purely additive — it changed or dropped a key that was already there. A
 * non-additive enricher is never cached: replaying only its added keys onto a
 * later record would silently lose the change it made to the existing ones.
 *
 * Comparison is by identity at the top level only, so an enricher that mutates a
 * nested object in place is indistinguishable from one that left the record
 * alone: its nested change is absent from the delta and therefore lost on a
 * later hit. That fails safe — the served record is under-enriched, never
 * stale-wrong — and a deep clone of every record on every enriched response is
 * not worth paying for the case.
 */
function computeAdditiveDelta(
  input: Record<string, unknown>,
  output: Record<string, unknown>,
): Record<string, unknown> | null {
  const delta: Record<string, unknown> = {}
  for (const key of Object.keys(input)) {
    if (!Object.prototype.hasOwnProperty.call(output, key)) return null
    if (output[key] !== input[key]) return null
  }
  for (const key of Object.keys(output)) {
    if (Object.prototype.hasOwnProperty.call(input, key)) continue
    delta[key] = output[key]
  }
  return delta
}

/**
 * Build the cacheable envelope for a batch, or `null` when it cannot be built
 * safely — an unusable record id, a duplicate id (the deltas would collide), or
 * a non-additive enrichment. Every failure mode skips the cache write and leaves
 * the enricher running on every request, which is the pre-cache behavior.
 */
function buildCacheEnvelope<T extends Record<string, unknown>>(
  inputs: T[],
  outputs: T[],
): EnricherCacheEnvelope | null {
  if (inputs.length !== outputs.length) return null
  const deltas: Record<string, Record<string, unknown>> = {}
  for (let index = 0; index < inputs.length; index += 1) {
    const recordId = extractRecordId(inputs[index])
    if (recordId === UNKNOWN_RECORD_ID) return null
    if (Object.prototype.hasOwnProperty.call(deltas, recordId)) return null
    const delta = computeAdditiveDelta(inputs[index], outputs[index])
    if (!delta) return null
    deltas[recordId] = delta
  }
  return { version: ENRICHER_CACHE_VERSION, deltas }
}

/**
 * Merge a cached envelope onto freshly-read records. Returns `null` — a miss —
 * when the envelope does not cover every record, so a partially-cached batch
 * re-runs the enricher rather than returning some records unenriched.
 */
function applyCacheEnvelope<T extends Record<string, unknown>>(
  envelope: EnricherCacheEnvelope,
  records: T[],
): T[] | null {
  const merged: T[] = []
  for (const record of records) {
    const recordId = extractRecordId(record)
    if (recordId === UNKNOWN_RECORD_ID) return null
    const delta = envelope.deltas[recordId]
    if (!delta || typeof delta !== 'object') return null
    merged.push({ ...record, ...delta } as T)
  }
  return merged
}

/**
 * Apply response enrichers to a list of records.
 *
 * Runs AFTER CrudHooks.afterList, BEFORE HTTP response serialization.
 * Each enricher runs independently — a failed non-critical enricher is skipped.
 */
export async function applyResponseEnrichers<T extends Record<string, unknown>>(
  items: T[],
  targetEntity: string,
  context: EnricherContext,
  preFilteredEntries?: EnricherRegistryEntry[],
): Promise<EnrichmentResult<T>> {
  const enricherContext: EnricherContext = { ...context, targetEntity }
  const activeEntries = (preFilteredEntries
    ? filterByACLAndTenant(preFilteredEntries, context)
    : getActiveEnrichers(targetEntity, context)).filter(({ enricher }) => !enricher.detailOnly)

  if (activeEntries.length === 0) {
    return { items, _meta: { enrichedBy: [] } }
  }

  const enrichedBy: string[] = []
  const enricherErrors: string[] = []
  let currentItems = items
  const cache = resolveCache(context)

  for (const entry of activeEntries) {
    const enricher = entry.enricher
    const timeout = enricher.timeout ?? DEFAULT_TIMEOUT
    try {
      if (enricher.presenceGuard) {
        if (currentItems.length === 0) {
          enrichedBy.push(enricher.id)
          continue
        }
        if (enricher.presenceGuard.when) {
          const enabled = await evaluatePresenceWhen(enricher.presenceGuard.when, enricherContext, timeout)
          if (!enabled) {
            recordPresenceGuardMetric(enricher.id, 'when_disabled')
            enrichedBy.push(enricher.id)
            continue
          }
        }
        const presence = await evaluateEnricherPresence(enricher, enricherContext, cache)
        recordPresenceGuardMetric(enricher.id, mapPresenceReasonToMetricResult(presence.reason))
        if (!presence.shouldRun) {
          if (enricher.presenceGuard.emptyValue !== undefined) {
            const emptyValue = enricher.presenceGuard.emptyValue
            currentItems = currentItems.map((item) => ({
              ...item,
              ...clonePresenceEmptyValue(emptyValue),
            })) as T[]
          }
          enrichedBy.push(enricher.id)
          continue
        }
      }

      const recordIds = currentItems.map((item) => extractRecordId(item))
      const shouldUseCache = enricher.cache?.strategy === 'read-through'
      const cacheKey = shouldUseCache
        ? buildCacheKey(enricher, context, targetEntity, 'many', recordIds)
        : null
      // Snapshot BEFORE enrichment: the contract does not forbid an enricher
      // from mutating the records it was handed, and comparing a mutated record
      // against itself would yield an empty delta — caching "this enricher adds
      // nothing" and serving unenriched records for the rest of the TTL.
      const inputItems = shouldUseCache ? currentItems.map((item) => ({ ...item })) : currentItems
      if (shouldUseCache && cacheKey) {
        const cached = await readEnricherCache<unknown>(cache, cacheKey)
        if (isEnricherCacheEnvelope(cached)) {
          const merged = applyCacheEnvelope(cached, currentItems)
          if (merged) {
            currentItems = merged
            enrichedBy.push(enricher.id)
            continue
          }
        }
      }

      const execution = await runObservedEnricher(entry, targetEntity, timeout, () => {
        if (!enricher.enrichMany) {
          throw new Error(
            `Enricher ${enricher.id} must implement enrichMany() for list endpoints`,
          )
        }
        return enricher.enrichMany(currentItems, enricherContext) as Promise<T[]>
      })

      if (execution.ok) {
        currentItems = execution.value
        if (shouldUseCache && cacheKey && !hasRoutedReadsInScope()) {
          const envelope = buildCacheEnvelope(inputItems, execution.value)
          if (envelope) {
            await writeEnricherCache(
              cache,
              cacheKey,
              envelope,
              getEnricherCacheTtl(enricher),
              getEnricherCacheTags(enricher, context),
            )
          } else {
            logSkippedCacheWrite(enricher)
          }
        }
        enrichedBy.push(enricher.id)
        continue
      }
    } catch (err) {
      if (enricher.critical) throw err
      const timedOut = err instanceof EnricherTimeoutError
      logger.warn('Enricher failed', { enricherId: enricher.id, err })
      reportTelemetryError(err, {
        module: 'umes',
        code: timedOut ? 'umes.enricher_timeout' : 'umes.enricher_failed',
        attributes: {
          'enricher.id': enricher.id,
          'enricher.target_entity': targetEntity,
        },
      })
    }
    enricherErrors.push(enricher.id)
    if (enricher.fallback) {
      currentItems = currentItems.map((item) => ({
        ...item,
        ...enricher.fallback,
      })) as T[]
    }
  }

  return {
    items: currentItems,
    _meta: {
      enrichedBy,
      ...(enricherErrors.length > 0 ? { enricherErrors } : {}),
    },
  }
}

/**
 * Apply response enrichers to a single record.
 *
 * Used for detail endpoints (GET /:id), POST, and PUT responses.
 */
export async function applyResponseEnricherToRecord<T extends Record<string, unknown>>(
  record: T,
  targetEntity: string,
  context: EnricherContext,
  preFilteredEntries?: EnricherRegistryEntry[],
): Promise<SingleEnrichmentResult<T>> {
  const enricherContext: EnricherContext = { ...context, targetEntity }
  const activeEntries = preFilteredEntries
    ? filterByACLAndTenant(preFilteredEntries, context)
    : getActiveEnrichers(targetEntity, context)

  if (activeEntries.length === 0) {
    return { record, _meta: { enrichedBy: [] } }
  }

  const enrichedBy: string[] = []
  const enricherErrors: string[] = []
  let currentRecord = record
  const cache = resolveCache(context)

  for (const entry of activeEntries) {
    const enricher = entry.enricher
    const timeout = enricher.timeout ?? DEFAULT_TIMEOUT
    try {
      if (enricher.presenceGuard) {
        if (enricher.presenceGuard.when) {
          const enabled = await evaluatePresenceWhen(enricher.presenceGuard.when, enricherContext, timeout)
          if (!enabled) {
            recordPresenceGuardMetric(enricher.id, 'when_disabled')
            enrichedBy.push(enricher.id)
            continue
          }
        }
        const presence = await evaluateEnricherPresence(enricher, enricherContext, cache)
        recordPresenceGuardMetric(enricher.id, mapPresenceReasonToMetricResult(presence.reason))
        if (!presence.shouldRun) {
          if (enricher.presenceGuard.emptyValue !== undefined) {
            currentRecord = {
              ...currentRecord,
              ...clonePresenceEmptyValue(enricher.presenceGuard.emptyValue),
            } as T
          }
          enrichedBy.push(enricher.id)
          continue
        }
      }

      const recordId = extractRecordId(currentRecord)
      const shouldUseCache = enricher.cache?.strategy === 'read-through'
      const cacheKey = shouldUseCache
        ? buildCacheKey(enricher, context, targetEntity, 'one', [recordId])
        : null
      // Snapshot before enrichment — see the list path for why.
      const inputRecord = shouldUseCache ? ({ ...currentRecord } as T) : currentRecord
      if (shouldUseCache && cacheKey) {
        const cached = await readEnricherCache<unknown>(cache, cacheKey)
        if (isEnricherCacheEnvelope(cached)) {
          const merged = applyCacheEnvelope(cached, [currentRecord])
          if (merged) {
            currentRecord = merged[0]
            enrichedBy.push(enricher.id)
            continue
          }
        }
      }

      const execution = await runObservedEnricher(entry, targetEntity, timeout, () =>
        enricher.enrichOne(currentRecord, enricherContext) as Promise<T>,
      )

      if (execution.ok) {
        currentRecord = execution.value
        if (shouldUseCache && cacheKey && !hasRoutedReadsInScope()) {
          const envelope = buildCacheEnvelope([inputRecord], [execution.value])
          if (envelope) {
            await writeEnricherCache(
              cache,
              cacheKey,
              envelope,
              getEnricherCacheTtl(enricher),
              getEnricherCacheTags(enricher, context),
            )
          } else {
            logSkippedCacheWrite(enricher)
          }
        }
        enrichedBy.push(enricher.id)
        continue
      }
    } catch (err) {
      if (enricher.critical) throw err
      const timedOut = err instanceof EnricherTimeoutError
      logger.warn('Enricher failed', { enricherId: enricher.id, err })
      reportTelemetryError(err, {
        module: 'umes',
        code: timedOut ? 'umes.enricher_timeout' : 'umes.enricher_failed',
        attributes: {
          'enricher.id': enricher.id,
          'enricher.target_entity': targetEntity,
        },
      })
    }
    enricherErrors.push(enricher.id)
    if (enricher.fallback) {
      currentRecord = { ...currentRecord, ...enricher.fallback } as T
    }
  }

  return {
    record: currentRecord,
    _meta: {
      enrichedBy,
      ...(enricherErrors.length > 0 ? { enricherErrors } : {}),
    },
  }
}
