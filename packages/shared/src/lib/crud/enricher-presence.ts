/**
 * Central empty-scope presence guard evaluator for response enrichers.
 *
 * Evaluates cached per-(table, tenantId, organizationId) row existence with
 * single-flight stampede coalescing, monotonic in-process invalidation
 * generations, additive probe timeout bounds, and strict fail-open semantics.
 */

import { createLogger } from '../logger'
import { recordTelemetryMetric, reportTelemetryError } from '../telemetry/runtime'
import { VALID_SQL_TABLE_NAME } from './enricher-registry'
import type { EnricherContext, ResponseEnricher } from './response-enricher'

// Shared symbol owned by `@open-mercato/cache/tenantContext`. Accessing it via
// `globalThis` keeps this file free of Node-only / `@open-mercato/cache` runtime
// imports because `enricher-runner` -> `query-extension-runner` is imported by
// client components. On Node whenever `@open-mercato/cache` is loaded (every
// real cache service), `tenantContext` initializes this slot with its
// `AsyncLocalStorage<string | null>`.
const CACHE_TENANT_STORAGE_KEY = Symbol.for('@open-mercato/cache/tenant-context')

type CacheTenantStorageLike = {
  run: <T>(tenantId: string | null, fn: () => T) => T
}

function runWithOptionalCacheTenant<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
  const storage = (globalThis as Record<symbol, unknown>)[CACHE_TENANT_STORAGE_KEY] as
    | CacheTenantStorageLike
    | undefined
  if (storage && typeof storage.run === 'function') {
    return storage.run(tenantId, fn)
  }
  return fn()
}

const logger = createLogger('shared').child({ component: 'umes.presence' })

export const DEFAULT_PRESENCE_TTL_MS = 30_000
export const MAX_PRESENCE_PROBE_TIMEOUT_MS = 500
const DEFAULT_ENRICHER_TIMEOUT_MS = 2_000
const LOG_THROTTLE_INTERVAL_MS = 30_000
export const MAX_PRESENCE_GENERATION_ENTRIES = 10_000
const PRESENCE_GUARD_METRIC = 'om.enricher.presence_guard'

const GLOBAL_STATE_KEY = Symbol.for('@open-mercato/shared/crud/enricher-presence-state')

export type PresenceCacheLike = {
  get: (key: string) => Promise<unknown>
  set: (key: string, value: unknown, options?: { ttl?: number; tags?: string[] }) => Promise<unknown>
  delete?: (key: string) => Promise<unknown>
}

export type PresenceMetricResult =
  | 'hit_empty'
  | 'hit_present'
  | 'miss_empty'
  | 'miss_present'
  | 'when_disabled'
  | 'fail_open'
  | 'invalidate_unavailable'

export type PresenceEvaluationReason =
  | 'hit_empty'
  | 'hit_present'
  | 'miss_empty'
  | 'miss_present'
  | 'fail_open_scope'
  | 'fail_open_unavailable'
  | 'fail_open_invalid'
  | 'fail_open_cache_error'
  | 'fail_open_query_error'
  | 'fail_open_timeout'

export type PresenceEvaluationResult = {
  shouldRun: boolean
  reason: PresenceEvaluationReason
}

type PresenceGlobalState = {
  inFlightProbes: Map<string, Promise<boolean>>
  invalidationGenerations: Map<string, number>
  nextGeneration: number
  evictionFloor: number
  throttleByKey: Map<string, number>
  maxGenerationEntries: number
}

type GlobalWithPresenceState = typeof globalThis & {
  [GLOBAL_STATE_KEY]?: PresenceGlobalState
}

function getPresenceState(): PresenceGlobalState {
  const scope = globalThis as GlobalWithPresenceState
  if (!scope[GLOBAL_STATE_KEY]) {
    scope[GLOBAL_STATE_KEY] = {
      inFlightProbes: new Map(),
      invalidationGenerations: new Map(),
      nextGeneration: 0,
      evictionFloor: 0,
      throttleByKey: new Map(),
      maxGenerationEntries: MAX_PRESENCE_GENERATION_ENTRIES,
    }
  }
  return scope[GLOBAL_STATE_KEY]
}

class PresenceProbeTimeoutError extends Error {
  constructor(ms: number) {
    super(`Enricher presence probe timed out after ${ms}ms`)
    this.name = 'PresenceProbeTimeoutError'
  }
}

function buildScopeKey(tableName: string, tenantId: string, organizationId: string): string {
  return `${tableName}\0${tenantId}\0${organizationId}`
}

function getGeneration(state: PresenceGlobalState, scopeKey: string): number {
  return state.invalidationGenerations.get(scopeKey) ?? state.evictionFloor
}

function logThrottledWarn(
  throttleKey: string,
  message: string,
  meta: Record<string, unknown>,
): void {
  const state = getPresenceState()
  const now = Date.now()
  const lastLoggedAt = state.throttleByKey.get(throttleKey)
  if (lastLoggedAt !== undefined && now - lastLoggedAt < LOG_THROTTLE_INTERVAL_MS) {
    return
  }
  state.throttleByKey.set(throttleKey, now)
  if (state.throttleByKey.size > 1_000) {
    const oldestKey = state.throttleByKey.keys().next().value
    if (oldestKey !== undefined) state.throttleByKey.delete(oldestKey)
  }
  logger.warn(message, meta)
}

export function buildEnricherPresenceCacheKey(
  tableName: string,
  tenantId: string,
  organizationId: string,
): string {
  return `umes:presence:${tableName}:${tenantId}:${organizationId}`
}

export function buildEnricherPresenceCacheTags(
  tableName: string,
  tenantId: string,
  organizationId: string,
): string[] {
  return [
    'umes:presence',
    `umes:presence:${tableName}`,
    `tenant:${tenantId}`,
    `organization:${organizationId}`,
  ]
}

export function recordPresenceGuardMetric(
  enricherId: string,
  result: PresenceMetricResult,
): void {
  try {
    recordTelemetryMetric({
      kind: 'counter',
      name: PRESENCE_GUARD_METRIC,
      value: 1,
      unit: '{check}',
      labels: {
        'enricher.id': enricherId,
        result,
      },
    })
  } catch (err) {
    logThrottledWarn(`metric:${enricherId}`, 'Enricher presence guard metric recording failed', {
      enricherId,
      result,
      err,
    })
  }
}

export function mapPresenceReasonToMetricResult(
  reason: PresenceEvaluationReason,
): PresenceMetricResult {
  switch (reason) {
    case 'hit_empty':
    case 'hit_present':
    case 'miss_empty':
    case 'miss_present':
      return reason
    default:
      return 'fail_open'
  }
}

/**
 * Advance the monotonic in-process invalidation generation for a `(table, tenant, org)`
 * scope and evict any in-flight cold probe so subsequent reads re-probe immediately
 * and concurrent probes cannot seal a stale `false` into cache.
 */
export function invalidateEnricherPresenceInProcess(
  tableName: string,
  tenantId: string,
  organizationId: string,
): void {
  const state = getPresenceState()
  const scopeKey = buildScopeKey(tableName, tenantId, organizationId)
  state.nextGeneration += 1
  state.invalidationGenerations.delete(scopeKey)
  state.invalidationGenerations.set(scopeKey, state.nextGeneration)
  while (state.invalidationGenerations.size > state.maxGenerationEntries) {
    const oldest = state.invalidationGenerations.entries().next().value as [string, number] | undefined
    if (!oldest) break
    state.invalidationGenerations.delete(oldest[0])
    state.evictionFloor = Math.max(state.evictionFloor, oldest[1])
  }
  state.inFlightProbes.delete(scopeKey)
}

/**
 * Reset process-local presence guard state. Intended for test isolation only.
 */
export function resetEnricherPresenceStateForTests(options?: {
  maxGenerationEntries?: number
}): void {
  const state = getPresenceState()
  state.inFlightProbes.clear()
  state.invalidationGenerations.clear()
  state.nextGeneration = 0
  state.evictionFloor = 0
  state.throttleByKey.clear()
  state.maxGenerationEntries = options?.maxGenerationEntries ?? MAX_PRESENCE_GENERATION_ENTRIES
}

function parseExistsFlag(raw: unknown): boolean {
  if (typeof raw === 'boolean') return raw
  if (typeof raw === 'number') return raw !== 0
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase()
    if (normalized === 't' || normalized === 'true' || normalized === '1') return true
    if (normalized === 'f' || normalized === 'false' || normalized === '0') return false
  }
  return true
}

function resolvePresenceTtlMs(enricher: ResponseEnricher): number {
  const ttlMs = enricher.presenceGuard?.ttlMs
  if (typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0) {
    return ttlMs
  }
  return DEFAULT_PRESENCE_TTL_MS
}

type EntityManagerWithConnection = {
  getConnection?: () => {
    execute?: (sql: string, params?: unknown[]) => Promise<unknown>
  }
}

function hasEntityManagerConnection(em: unknown): em is EntityManagerWithConnection {
  return typeof (em as EntityManagerWithConnection | null | undefined)?.getConnection === 'function'
}

export async function evaluateEnricherPresence(
  enricher: ResponseEnricher,
  context: EnricherContext,
  cache: PresenceCacheLike | null,
): Promise<PresenceEvaluationResult> {
  const guard = enricher.presenceGuard
  if (!guard || !Array.isArray(guard.tables) || guard.tables.length === 0) {
    return { shouldRun: true, reason: 'fail_open_scope' }
  }

  const tenantId = context.tenantId
  const organizationId = context.organizationId
  if (!tenantId || !organizationId) {
    return { shouldRun: true, reason: 'fail_open_scope' }
  }

  const uniqueTables: string[] = []
  const seenTables = new Set<string>()
  for (const table of guard.tables) {
    if (typeof table !== 'string' || !VALID_SQL_TABLE_NAME.test(table)) {
      logThrottledWarn(
        `invalid:${enricher.id}`,
        'Enricher presenceGuard declared an invalid table name; failing open',
        { enricherId: enricher.id, table: String(table) },
      )
      return { shouldRun: true, reason: 'fail_open_invalid' }
    }
    if (!seenTables.has(table)) {
      seenTables.add(table)
      uniqueTables.push(table)
    }
  }

  if (!cache || typeof cache.get !== 'function' || typeof cache.set !== 'function') {
    return { shouldRun: true, reason: 'fail_open_unavailable' }
  }

  if (!hasEntityManagerConnection(context.em)) {
    return { shouldRun: true, reason: 'fail_open_unavailable' }
  }

  const em = context.em
  const probeTimeoutMs = Math.min(
    typeof enricher.timeout === 'number' && Number.isFinite(enricher.timeout) && enricher.timeout > 0
      ? enricher.timeout
      : DEFAULT_ENRICHER_TIMEOUT_MS,
    MAX_PRESENCE_PROBE_TIMEOUT_MS,
  )

  const evaluate = async (): Promise<PresenceEvaluationResult> =>
    runWithOptionalCacheTenant(tenantId, async () => {
      // Step 1: Parallel cache reads across all declared tables (zero DB connection touches on hit).
      let cachedValues: unknown[]
      try {
        cachedValues = await Promise.all(
          uniqueTables.map((table) =>
            cache.get(buildEnricherPresenceCacheKey(table, tenantId, organizationId)),
          ),
        )
      } catch (err) {
        logThrottledWarn(
          `cache_read:${enricher.id}`,
          'Enricher presence cache read failed; failing open',
          { enricherId: enricher.id, err },
        )
        reportTelemetryError(err, {
          module: 'umes',
          code: 'umes.presence_cache_read_failed',
          attributes: { 'enricher.id': enricher.id },
        })
        return { shouldRun: true, reason: 'fail_open_cache_error' }
      }

      const missedTables: string[] = []
      for (let i = 0; i < uniqueTables.length; i += 1) {
        const value = cachedValues[i]
        if (value === true) {
          return { shouldRun: true, reason: 'hit_present' }
        }
        if (value !== false) {
          missedTables.push(uniqueTables[i])
        }
      }

      if (missedTables.length === 0) {
        return { shouldRun: false, reason: 'hit_empty' }
      }

      // Step 2: Partition cache-missed tables into coalesced in-flight probes vs tables to query now.
      const state = getPresenceState()
      const coalescedEntries: Array<{ table: string; promise: Promise<boolean> }> = []
      const toProbe: Array<{ table: string; scopeKey: string; startGen: number }> = []

      for (const table of missedTables) {
        const scopeKey = buildScopeKey(table, tenantId, organizationId)
        const existing = state.inFlightProbes.get(scopeKey)
        if (existing) {
          coalescedEntries.push({ table, promise: existing })
        } else {
          toProbe.push({
            table,
            scopeKey,
            startGen: getGeneration(state, scopeKey),
          })
        }
      }

      let probedFlags: boolean[] | null = null
      let leaderFailed = false

      if (toProbe.length > 0) {
        const connection = em.getConnection?.()
        if (!connection || typeof connection.execute !== 'function') {
          return { shouldRun: true, reason: 'fail_open_unavailable' }
        }

        const selectClauses = toProbe.map(
          (item, index) =>
            `exists (select 1 from "${item.table}" where organization_id = ? and tenant_id = ? and deleted_at is null limit 1) as "t_${index}"`,
        )
        const sql = `select ${selectClauses.join(', ')}`
        const params = toProbe.flatMap(() => [organizationId, tenantId])

        let rawQueryPromise: Promise<unknown>
        try {
          rawQueryPromise = Promise.resolve(connection.execute!(sql, params))
        } catch (syncErr) {
          rawQueryPromise = Promise.reject(syncErr)
        }

        const batchPromise: Promise<boolean[]> = rawQueryPromise.then((rawResult) => {
          const firstRow = Array.isArray(rawResult)
            ? (rawResult[0] as Record<string, unknown> | undefined)
            : ((rawResult as { rows?: Record<string, unknown>[] } | null | undefined)?.rows?.[0])
          return toProbe.map((_, index) => parseExistsFlag(firstRow?.[`t_${index}`]))
        })

        for (let index = 0; index < toProbe.length; index += 1) {
          const item = toProbe[index]
          const tablePromise = batchPromise.then((flags) => flags[index])
          state.inFlightProbes.set(item.scopeKey, tablePromise)
          tablePromise
            .finally(() => {
              if (state.inFlightProbes.get(item.scopeKey) === tablePromise) {
                state.inFlightProbes.delete(item.scopeKey)
              }
            })
            .catch(() => {})
        }

        try {
          probedFlags = await batchPromise
        } catch (err) {
          leaderFailed = true
          logThrottledWarn(
            `query:${enricher.id}`,
            'Enricher presence SQL probe failed; failing open',
            { enricherId: enricher.id, tables: toProbe.map((item) => item.table), err },
          )
          reportTelemetryError(err, {
            module: 'umes',
            code: 'umes.presence_query_failed',
            attributes: { 'enricher.id': enricher.id },
          })
          return { shouldRun: true, reason: 'fail_open_query_error' }
        }

        // Write probed results to cache with pre- and post-set generation guard.
        const ttl = resolvePresenceTtlMs(enricher)
        await Promise.all(
          toProbe.map(async (item, index) => {
            const flag = probedFlags![index]
            if (getGeneration(state, item.scopeKey) !== item.startGen) {
              return
            }
            const cacheKey = buildEnricherPresenceCacheKey(item.table, tenantId, organizationId)
            const tags = buildEnricherPresenceCacheTags(item.table, tenantId, organizationId)
            try {
              await cache.set(cacheKey, flag, { ttl, tags })
              if (getGeneration(state, item.scopeKey) !== item.startGen && typeof cache.delete === 'function') {
                await cache.delete(cacheKey)
              }
            } catch (err) {
              logThrottledWarn(
                `cache_write:${enricher.id}:${item.table}`,
                'Enricher presence cache write failed',
                { enricherId: enricher.id, table: item.table, err },
              )
              reportTelemetryError(err, {
                module: 'umes',
                code: 'umes.presence_cache_write_failed',
                attributes: { 'enricher.id': enricher.id },
              })
            }
          }),
        )
      }

      if (probedFlags?.some((flag) => flag === true)) {
        return { shouldRun: true, reason: 'miss_present' }
      }

      // Await any coalesced in-flight probes alongside our own batch results.
      let coalescedFlags: boolean[] = []
      if (coalescedEntries.length > 0 && !leaderFailed) {
        try {
          coalescedFlags = await Promise.all(coalescedEntries.map((entry) => entry.promise))
        } catch (err) {
          logThrottledWarn(
            `query_coalesced:${enricher.id}`,
            'Coalesced enricher presence probe failed; failing open',
            { enricherId: enricher.id, err },
          )
          reportTelemetryError(err, {
            module: 'umes',
            code: 'umes.presence_query_failed',
            attributes: { 'enricher.id': enricher.id },
          })
          return { shouldRun: true, reason: 'fail_open_query_error' }
        }
      }

      const anyPresent = coalescedFlags.some((flag) => flag === true)

      return {
        shouldRun: anyPresent,
        reason: anyPresent ? 'miss_present' : 'miss_empty',
      }
    })

  let timer: ReturnType<typeof setTimeout> | undefined
  const work = evaluate()
  work.catch(() => {})
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PresenceProbeTimeoutError(probeTimeoutMs)), probeTimeoutMs)
    })
    return await Promise.race([work, timeoutPromise])
  } catch (err) {
    if (err instanceof PresenceProbeTimeoutError) {
      logThrottledWarn(
        `timeout:${enricher.id}`,
        'Enricher presence probe timed out; failing open',
        { enricherId: enricher.id, timeoutMs: probeTimeoutMs },
      )
      reportTelemetryError(err, {
        module: 'umes',
        code: 'umes.presence_probe_timeout',
        attributes: { 'enricher.id': enricher.id },
      })
      return { shouldRun: true, reason: 'fail_open_timeout' }
    }
    logThrottledWarn(
      `unexpected:${enricher.id}`,
      'Unexpected enricher presence evaluation error; failing open',
      { enricherId: enricher.id, err },
    )
    reportTelemetryError(err, {
      module: 'umes',
      code: 'umes.presence_query_failed',
      attributes: { 'enricher.id': enricher.id },
    })
    return { shouldRun: true, reason: 'fail_open_query_error' }
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}
