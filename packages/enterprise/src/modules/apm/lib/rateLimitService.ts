import type { EntityManager } from '@mikro-orm/postgresql'
import { runWithCacheTenant } from '@open-mercato/cache'
import type { CacheStrategy } from '@open-mercato/cache'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { loadApmConfig } from './config'
import {
  getOrCreateReadStorage,
  hashApmDbKey,
  lookupTenantNamesBestEffort,
  type TenantDirectoryLookupResult,
} from './overviewService'
import {
  buildSchemaPendingRateLimits,
  buildUnconfiguredRateLimits,
  enforceRateLimitsRuntimeConfig,
  evaluateApmRateLimits,
  type ApmRateLimitsResponse,
} from './rateLimitHealth'
import { sanitizeApmError } from './redact'
import type { ApmRange, ApmRateLimitsFilters, ApmStorage } from './storage/types'

const logger = createLogger('apm').child({ component: 'rate-limit-service' })

const SHORT_CACHE_TTL_MS = 15_000
const LONG_CACHE_TTL_MS = 60_000
const COLD_START_CACHE_TTL_MS = 5_000

function safeReportRateLimitServiceError(error: unknown, code: string): void {
  try {
    reportTelemetryError(sanitizeApmError(error, code), {
      module: 'apm',
      code,
    })
  } catch {
    // Telemetry reporting must never interrupt best-effort service degradation.
  }
}

export type GetApmRateLimitsOptions = {
  range: ApmRange
  filters?: ApmRateLimitsFilters
  container: AppContainer
  env?: NodeJS.ProcessEnv
  storage?: ApmStorage | null
  nowMs?: number
  tenantLookupTimeoutMs?: number
}

export async function getApmRateLimits(
  options: GetApmRateLimitsOptions,
): Promise<ApmRateLimitsResponse> {
  const env = options.env ?? process.env
  const config = loadApmConfig(env)

  if (!config.databaseUrl && !options.storage) {
    return buildUnconfiguredRateLimits(config)
  }

  // Strip tenantId filter when tenant attribution is opted out so callers cannot probe per-tenant rows
  const filters: ApmRateLimitsFilters | undefined =
    options.filters && config.tenantAttribution === 'off'
      ? {
          routeKey: options.filters.routeKey,
          policyKey: options.filters.policyKey,
          source: options.filters.source,
        }
      : options.filters
  const hasFilters = Boolean(
    filters?.routeKey || filters?.policyKey || filters?.tenantId || filters?.source,
  )

  const dbKeyHash = hashApmDbKey(config.databaseUrl ?? 'injected')
  const collectionState = config.collectionEnabled && config.rlEnabled ? 'enabled' : 'paused'
  const cacheKey = `apm:v1:rate-limits:${dbKeyHash}:${options.range}:${collectionState}:${config.tenantAttribution}:${config.rlOffendersEnabled}:${config.rlClientHint}`
  const cache = !hasFilters ? tryResolve<CacheStrategy>(options.container, 'cache') : null

  if (cache) {
    try {
      const cached = (await runWithCacheTenant(null, () => cache.get(cacheKey))) as ApmRateLimitsResponse | null
      if (cached && typeof cached === 'object' && cached.configured === true) {
        return enforceRateLimitsRuntimeConfig(cached, config)
      }
    } catch (error) {
      logger.warn('Failed to read APM rate-limits payload from DI cache', {
        err: sanitizeApmError(error, 'apm_rl_cache_read_failed'),
      })
      safeReportRateLimitServiceError(error, 'apm.rl_cache_read_failed')
    }
  }

  const storage = options.storage !== undefined ? options.storage : getOrCreateReadStorage(config, env)
  if (!storage) {
    return buildUnconfiguredRateLimits(config)
  }
  if (typeof storage.queryRateLimits !== 'function') {
    return buildSchemaPendingRateLimits(config)
  }

  const nowMs = options.nowMs ?? Date.now()
  const raw = await storage.queryRateLimits(options.range, filters, nowMs)

  let tenantLookup: TenantDirectoryLookupResult = { activeTenantCount: null, namesById: null }
  if (raw.schemaReady && config.tenantAttribution !== 'off') {
    const em = tryResolve<EntityManager>(options.container, 'em')
    if (em) {
      const tenantIds = [
        ...raw.byTenant.map((t) => t.tenantId),
        ...(config.rlOffendersEnabled ? raw.topOffenders.map((o) => o.tenantId) : []),
      ]
      tenantLookup = await lookupTenantNamesBestEffort(
        em,
        tenantIds,
        options.tenantLookupTimeoutMs,
      )
    }
  }

  const response = evaluateApmRateLimits({
    raw,
    config,
    filters,
    tenantNamesById: tenantLookup.namesById,
    activeTenantCountFromMainDb: tenantLookup.activeTenantCount,
  })

  if (cache) {
    const isShortTtl =
      !response.schemaReady
      || (response.kpis.total429 === 0 && response.kpis.totalFailClosed503 === 0)
    const ttl = isShortTtl
      ? COLD_START_CACHE_TTL_MS
      : options.range === '1h' || options.range === '6h'
        ? SHORT_CACHE_TTL_MS
        : LONG_CACHE_TTL_MS
    try {
      await runWithCacheTenant(null, () =>
        cache.set(cacheKey, response, {
          ttl,
          tags: ['apm:rate-limits'],
        }),
      )
    } catch (error) {
      logger.warn('Failed to write APM rate-limits payload to DI cache', {
        err: sanitizeApmError(error, 'apm_rl_cache_write_failed'),
      })
      safeReportRateLimitServiceError(error, 'apm.rl_cache_write_failed')
    }
  }

  return response
}
