import { createHash } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { runWithCacheTenant } from '@open-mercato/cache'
import type { CacheStrategy } from '@open-mercato/cache'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { registerDeferredShutdownHook } from '@open-mercato/shared/lib/runtime/deferred-shutdown'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { getActiveApmRuntime } from '../bootstrap'
import { loadApmConfig, type ApmConfig } from './config'
import {
  buildUnconfiguredOverview,
  enforceRuntimeCollectionState,
  enforceRuntimeTenantAttribution,
  evaluateApmOverview,
  type ApmOverviewResponse,
} from './health'
import { redactApmUrl, sanitizeApmError } from './redact'
import { createPostgresApmStorage } from './storage/postgres'
import type { ApmProbeResult, ApmRange, ApmStorage } from './storage/types'

const logger = createLogger('apm').child({ component: 'overview-service' })

function safeReportOverviewError(error: unknown, code: string): void {
  try {
    reportTelemetryError(sanitizeApmError(error, code), {
      module: 'apm',
      code,
    })
  } catch {
    // Telemetry reporting must never interrupt best-effort overview degradation.
  }
}

const DEFAULT_TENANT_LOOKUP_TIMEOUT_MS = 400
const MAX_TENANT_NAME_LOOKUP_IDS = 200
const TENANT_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SHORT_CACHE_TTL_MS = 15_000
const LONG_CACHE_TTL_MS = 60_000
const COLD_START_CACHE_TTL_MS = 5_000

const GLOBAL_READER_KEY = Symbol.for('@open-mercato/enterprise.apmReadStorage')

type ReaderStorageEntry = {
  dbKeyHash: string
  storage: ApmStorage
}

type GlobalReaderScope = typeof globalThis & {
  [GLOBAL_READER_KEY]?: ReaderStorageEntry | null
}

export function hashApmDbKey(databaseUrl: string | null): string {
  if (!databaseUrl) return 'unconfigured'
  return createHash('sha256').update(redactApmUrl(databaseUrl)).digest('hex').slice(0, 12)
}

export function getOrCreateReadStorage(config: ApmConfig, env: NodeJS.ProcessEnv): ApmStorage | null {
  const activeRuntime = getActiveApmRuntime()
  if (activeRuntime) {
    return activeRuntime.storage
  }
  if (!config.databaseUrl) {
    return null
  }
  const dbKeyHash = hashApmDbKey(config.databaseUrl)
  const scope = globalThis as GlobalReaderScope
  const existing = scope[GLOBAL_READER_KEY]
  if (existing && existing.dbKeyHash === dbKeyHash) {
    return existing.storage
  }
  if (existing) {
    void existing.storage.close().catch(() => undefined)
  }
  const storage = createPostgresApmStorage({ config, env, poolMax: 3, requireMigration: false })
  scope[GLOBAL_READER_KEY] = { dbKeyHash, storage }
  registerDeferredShutdownHook(
    'enterprise-apm-read-storage',
    async () => {
      const current = (globalThis as GlobalReaderScope)[GLOBAL_READER_KEY]
      if (current?.storage === storage) {
        ;(globalThis as GlobalReaderScope)[GLOBAL_READER_KEY] = null
      }
      await storage.close()
    },
    { deadlineMs: 1_500 },
  )
  return storage
}

export async function resetApmReadStorageForTests(): Promise<void> {
  const scope = globalThis as GlobalReaderScope
  const existing = scope[GLOBAL_READER_KEY]
  scope[GLOBAL_READER_KEY] = null
  if (existing) {
    await existing.storage.close().catch(() => undefined)
  }
}

export type TenantDirectoryLookupResult = {
  activeTenantCount: number | null
  namesById: Map<string, string> | null
}

/**
 * Best-effort lightweight lookup of active tenant count and display names from
 * the main application DB, executed cleanly inside `em.transactional(...)` via
 * `txEm.execute(...)` (which preserves the transaction context on a single
 * connection) with server-side `SET LOCAL statement_timeout` (300–500 ms,
 * default 400 ms) so PostgreSQL cancels the query cleanly before handler return
 * and never leaves an in-flight query running after request-scope EM disposal.
 */
export async function lookupTenantNamesBestEffort(
  em: EntityManager,
  tenantIds: readonly string[],
  timeoutMs = DEFAULT_TENANT_LOOKUP_TIMEOUT_MS,
): Promise<TenantDirectoryLookupResult> {
  const boundedTimeoutMs = Math.min(500, Math.max(300, Math.floor(timeoutMs)))
  const requestedIds = Array.from(
    new Set(
      tenantIds
        .map((id) => (typeof id === 'string' ? id.trim().toLowerCase() : ''))
        .filter((id) => TENANT_UUID_PATTERN.test(id)),
    ),
  ).slice(0, MAX_TENANT_NAME_LOOKUP_IDS)

  try {
    return await em.transactional(async (txEm) => {
      await txEm.execute(`SET LOCAL statement_timeout = '${boundedTimeoutMs}ms'`)
      const countRows = await txEm.execute<Array<{ active_count: string | number | bigint }>>(
        `SELECT COUNT(*) AS active_count FROM tenants WHERE deleted_at IS NULL`,
      )
      const parsedCount = Number(countRows[0]?.active_count ?? 0)
      const activeTenantCount = Number.isFinite(parsedCount) && parsedCount >= 0 ? Math.trunc(parsedCount) : 0

      const namesById = new Map<string, string>()
      if (requestedIds.length > 0) {
        const placeholders = requestedIds.map(() => '?').join(', ')
        const rows = await txEm.execute<Array<{ id: string; name: string | null }>>(
          `SELECT id::text AS id, name FROM tenants WHERE deleted_at IS NULL AND id IN (${placeholders})`,
          requestedIds,
        )
        for (const row of rows) {
          const id = String(row.id ?? '').toLowerCase()
          const name = typeof row.name === 'string' && row.name.trim().length > 0 ? row.name.trim() : null
          if (id && name) {
            namesById.set(id, name)
          }
        }
      }
      return {
        activeTenantCount,
        namesById,
      }
    })
  } catch (error) {
    logger.warn('Best-effort main-DB tenant name lookup timed out or failed; falling back to UUIDs', {
      err: sanitizeApmError(error, 'apm_tenant_lookup_failed'),
    })
    safeReportOverviewError(error, 'apm.tenant_lookup_failed')
    return {
      activeTenantCount: null,
      namesById: null,
    }
  }
}

export type GetApmOverviewOptions = {
  range: ApmRange
  container: AppContainer
  env?: NodeJS.ProcessEnv
  storage?: ApmStorage | null
  nowMs?: number
  tenantLookupTimeoutMs?: number
}

export async function getApmOverview(options: GetApmOverviewOptions): Promise<ApmOverviewResponse> {
  const env = options.env ?? process.env
  const config = loadApmConfig(env)

  if (!config.databaseUrl && !options.storage) {
    return buildUnconfiguredOverview(config)
  }

  const dbKeyHash = hashApmDbKey(config.databaseUrl ?? 'injected')
  const collectionState = config.collectionEnabled ? 'enabled' : 'paused'
  const cacheKey = `apm:v1:overview:${dbKeyHash}:${options.range}:${collectionState}:${config.tenantAttribution}:${config.rlEnabled}:${config.rlOffendersEnabled}`
  const cache = tryResolve<CacheStrategy>(options.container, 'cache')

  if (cache) {
    try {
      const cached = (await runWithCacheTenant(null, () => cache.get(cacheKey))) as ApmOverviewResponse | null
      if (cached && typeof cached === 'object' && cached.configured === true) {
        const withAttribution = enforceRuntimeTenantAttribution(cached, config.tenantAttribution)
        const withCollection = enforceRuntimeCollectionState(withAttribution, config.collectionEnabled)
        if (withCollection.rateLimits) {
          let nextRl = withCollection.rateLimits
          if (!config.rlEnabled) {
            nextRl = { ...nextRl, level: 'paused' }
          }
          if (!config.rlOffendersEnabled) {
            nextRl = {
              ...nextRl,
              patterns: nextRl.patterns.filter(
                (p) => p !== 'single_source_burst' && p !== 'distributed_attack',
              ),
            }
          }
          if (nextRl !== withCollection.rateLimits) {
            return { ...withCollection, rateLimits: nextRl }
          }
        }
        return withCollection
      }
    } catch (error) {
      logger.warn('Failed to read APM overview from DI cache', {
        err: sanitizeApmError(error, 'apm_cache_read_failed'),
      })
      safeReportOverviewError(error, 'apm.cache_read_failed')
    }
  }

  const storage = options.storage !== undefined ? options.storage : getOrCreateReadStorage(config, env)
  if (!storage) {
    return buildUnconfiguredOverview(config)
  }

  const nowMs = options.nowMs ?? Date.now()
  const raw = await storage.queryOverview(options.range, nowMs)

  let tenantLookup: TenantDirectoryLookupResult = { activeTenantCount: null, namesById: null }
  if (config.tenantAttribution !== 'off') {
    const em = tryResolve<EntityManager>(options.container, 'em')
    if (em) {
      tenantLookup = await lookupTenantNamesBestEffort(
        em,
        raw.tenantHealth.map((t) => t.tenantId),
        options.tenantLookupTimeoutMs,
      )
    }
  }

  const activeRuntime = getActiveApmRuntime()
  const overview = evaluateApmOverview({
    raw,
    config,
    collectionEnabled: config.collectionEnabled,
    nowMs,
    breakerOpen: activeRuntime?.isBreakerOpen() ?? false,
    sharedClusterWarning: storage.hasSharedClusterWarning(),
    isolationViolation: storage.getIsolationState() === 'permanently_disabled_isolation_violation',
    clusterIdentityUnverified: storage.isClusterIdentityVerified() === false,
    tenantNamesById: tenantLookup.namesById,
    activeTenantCountFromMainDb: tenantLookup.activeTenantCount,
  })

  if (cache) {
    const isColdEmpty = overview.health.status === 'no_traffic' || overview.health.status === 'unconfigured'
    const ttl = isColdEmpty
      ? COLD_START_CACHE_TTL_MS
      : options.range === '1h' || options.range === '6h'
        ? SHORT_CACHE_TTL_MS
        : LONG_CACHE_TTL_MS
    try {
      await runWithCacheTenant(null, () =>
        cache.set(cacheKey, overview, {
          ttl,
          tags: ['apm:overview'],
        }),
      )
    } catch (error) {
      logger.warn('Failed to write APM overview to DI cache', {
        err: sanitizeApmError(error, 'apm_cache_write_failed'),
      })
      safeReportOverviewError(error, 'apm.cache_write_failed')
    }
  }

  return overview
}

export async function runApmProbe(options: {
  env?: NodeJS.ProcessEnv
  storage?: ApmStorage | null
} = {}): Promise<ApmProbeResult> {
  const env = options.env ?? process.env
  const config = loadApmConfig(env)
  if (!config.databaseUrl && !options.storage) {
    return {
      configured: false,
      ok: false,
      latencyMs: 0,
      isolationState: 'unconfigured',
      clusterIdentityVerified: null,
      partitionHorizonDays: null,
    }
  }

  const storage = options.storage !== undefined ? options.storage : getOrCreateReadStorage(config, env)
  if (!storage) {
    return {
      configured: false,
      ok: false,
      latencyMs: 0,
      isolationState: 'unconfigured',
      clusterIdentityVerified: null,
      partitionHorizonDays: null,
    }
  }
  return storage.probe()
}
