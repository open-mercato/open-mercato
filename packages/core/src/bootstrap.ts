import type { AwilixContainer } from 'awilix'
import { asValue, asFunction } from 'awilix'
import { getDefaultEncryptionMaps, type ModuleSubscriber } from '@open-mercato/shared/modules/registry'
import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'
import { createEventBus } from '@open-mercato/events/index'
import { setGlobalEventBus } from '@open-mercato/shared/modules/events'
import { createCacheService } from '@open-mercato/cache'
import { readCacheSealingMode } from '@open-mercato/cache/record-sealing'
import type { CacheSealingIssue, CacheStrategy } from '@open-mercato/cache'
import { createTenantCacheRecordSealer } from '@open-mercato/shared/lib/cache/tenant-record-sealer'
import { recordTelemetryMetric, reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { createKmsService } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { registerTenantEncryptionSubscriber } from '@open-mercato/shared/lib/encryption/subscriber'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { warnUnresolvedEncryptionMapEntityIds } from '@open-mercato/shared/lib/encryption/unresolvedMapEntityIds'
import { getSearchModuleConfigs } from '@open-mercato/shared/modules/search'
import {
  registerSearchModule,
  createSearchDeleteSubscriber,
  searchDeleteMetadata,
} from '@open-mercato/search'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { readRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('core')

// Use globalThis to survive tsx/webpack module duplication (same pattern as container.ts DI registrars)
const RL_GLOBAL_KEY = '__openMercatoRateLimiterService__'
const RL_SHUTDOWN_KEY = '__openMercatoRateLimiterShutdown__'

const CACHE_GLOBAL_KEY = '__openMercatoCacheService__'
const CACHE_SHUTDOWN_KEY = '__openMercatoCacheShutdown__'

// Escape hatch: set OM_CACHE_SINGLETON=off to fall back to the legacy
// per-request cache instance (e.g. to isolate a regression). Default ON.
function isCacheSingletonEnabled(): boolean {
  const raw = process.env.OM_CACHE_SINGLETON
  if (raw === undefined) return true
  const normalized = raw.trim().toLowerCase()
  if (!normalized.length) return true
  return !(normalized === '0' || normalized === 'off' || normalized === 'false' || normalized === 'no')
}

/**
 * Process-wide cache service singleton, mirroring getCachedRateLimiterService.
 *
 * bootstrap() previously built a fresh cache per request container, so under
 * the default memory strategy every cross-request cache was a no-op (each
 * instance is process-local) and under sqlite each request leaked a native
 * handle. Reusing one instance is safe by construction: tenant scope resolves
 * per-call via AsyncLocalStorage (packages/cache/src/tenantContext.ts), so the
 * service holds no request-bound state.
 *
 * Returns null when disabled via the escape hatch or when creation fails, so
 * the caller falls back to a per-request instance.
 */
const UNSEALED_GLOBAL_CACHE_KEY_PATTERNS = [
  'content:legal-documents:*',
  'content:legal-document-domains:*',
  'domain_routing:*',
  'sso:scim-admission:*',
  'database_usage:*',
  'module-config:*',
  'rbac:*',
  'customer_rbac:*',
  'org-scope:*',
  'nav:sidebar:*',
  'crud:cf-def-index:*',
  'query_index:cf-defs:*',
  'query_index:cf-kinds:*',
  'communication_channels:poll-lease:*',
  'inbox_ops:rate_limit:*',
]
const CACHE_SEALING_LOG_INTERVAL_MS = 60_000
const cacheSealingLoggedAt = new Map<string, number>()
let cacheSealingWithoutEncryptionWarned = false

function reportCacheSealingIssue(issue: CacheSealingIssue): void {
  const labels = { operation: issue.operation, reason: issue.reason, strategy: issue.strategy }
  try {
    recordTelemetryMetric({ kind: 'counter', name: 'om.cache.sealing_issues', value: 1, unit: '{issue}', labels })
    if (issue.error !== undefined) {
      reportTelemetryError(issue.error, {
        module: 'cache',
        code: issue.operation === 'seal' ? 'cache.seal_failed' : 'cache.open_failed',
        attributes: labels,
      })
    }
    if (issue.reason === 'unscoped') return
    const throttleKey = `${issue.operation}:${issue.reason}:${issue.strategy}`
    const now = Date.now()
    if (now - (cacheSealingLoggedAt.get(throttleKey) ?? 0) < CACHE_SEALING_LOG_INTERVAL_MS) return
    cacheSealingLoggedAt.set(throttleKey, now)
    const message = issue.operation === 'seal'
      ? 'Persistent cache fill skipped because the record could not be sealed'
      : 'Sealed persistent cache record could not be opened; serving a miss'
    logger.warn(message, issue.error === undefined ? labels : { ...labels, err: issue.error })
  } catch {
    // Observability must never break cache operations.
  }
}

function createTenantCacheRecordSealerForApp() {
  return createTenantCacheRecordSealer(async () => {
    const { getOrm } = await import('@open-mercato/shared/lib/db/mikro')
    const orm = await getOrm()
    return new TenantDataEncryptionService(orm.em, { kms: createKmsService(), defaultEncryptionMaps: [] })
  })
}

function warnOnSealingWithoutEncryption(sealingMode: 'read-only' | 'write'): void {
  if (sealingMode !== 'write' || cacheSealingWithoutEncryptionWarned || isTenantDataEncryptionEnabled()) return
  cacheSealingWithoutEncryptionWarned = true
  logger.warn(
    'CACHE_PERSISTENCE_ENCRYPTION_MODE=write needs TENANT_DATA_ENCRYPTION; tenant cache fills are skipped until it is enabled',
  )
}

function createConfiguredCacheService(): CacheStrategy {
  const sealingMode = readCacheSealingMode()
  try {
    if (sealingMode === 'off') return createCacheService()
    warnOnSealingWithoutEncryption(sealingMode)
    return createCacheService({
      recordSealer: createTenantCacheRecordSealerForApp(),
      onSealingIssue: reportCacheSealingIssue,
      unsealedGlobalKeyPatterns: UNSEALED_GLOBAL_CACHE_KEY_PATTERNS,
    })
  } catch (err) {
    logger.warn('Cache service initialization failed; falling back to memory strategy', { err })
    return createCacheService({ strategy: 'memory' })
  }
}

export function getCachedCacheService(): CacheStrategy | null {
  if (!isCacheSingletonEnabled()) return null
  let service = (globalThis as any)[CACHE_GLOBAL_KEY] as CacheStrategy | null ?? null
  if (!service) {
    // Validate sealing mode before swallowing initialization failures so an
    // invalid CACHE_PERSISTENCE_ENCRYPTION_MODE fails loudly instead of
    // silently degrading to unsealed memory caching.
    readCacheSealingMode()
    try {
      service = createConfiguredCacheService()
      ;(globalThis as any)[CACHE_GLOBAL_KEY] = service

      // Register shutdown hook once to close persistent handles (sqlite/redis) on process exit
      if (!(globalThis as any)[CACHE_SHUTDOWN_KEY]) {
        const shutdown = () => { service?.close?.().catch(() => {}) }
        process.once('SIGTERM', shutdown)
        process.once('SIGINT', shutdown)
        ;(globalThis as any)[CACHE_SHUTDOWN_KEY] = true
      }
    } catch (err) {
      logger.warn('Failed to create cache service', { component: 'cache', err })
    }
  }
  return service
}

export function getCachedRateLimiterService(): RateLimiterService | null {
  let service = (globalThis as any)[RL_GLOBAL_KEY] as RateLimiterService | null ?? null
  if (!service) {
    try {
      const rateLimitConfig = readRateLimitConfig()
      service = new RateLimiterService(rateLimitConfig)
      // Fire-and-forget async init (only needed for Redis strategy;
      // memory strategy works synchronously, and Redis has an in-memory
      // insurance limiter so the first few requests are still protected)
      service.initialize().catch((err) => {
        logger.warn('Async initialization failed', { component: 'ratelimit', err })
      })
      ;(globalThis as any)[RL_GLOBAL_KEY] = service

      // Register shutdown hook once to disconnect Redis on process exit
      if (!(globalThis as any)[RL_SHUTDOWN_KEY]) {
        const shutdown = () => { service?.destroy().catch(() => {}) }
        process.once('SIGTERM', shutdown)
        process.once('SIGINT', shutdown)
        ;(globalThis as any)[RL_SHUTDOWN_KEY] = true
      }
    } catch (err) {
      logger.warn('Failed to create rate limiter service', { component: 'ratelimit', err })
    }
  }
  return service
}

export async function bootstrap(container: AwilixContainer) {
  // Register the cache service. Prefer the process-wide singleton so caches
  // survive across request containers; fall back to a per-request instance
  // when the singleton is disabled or fails to build.
  let cache: any = getCachedCacheService()
  if (!cache) {
    cache = createConfiguredCacheService()
  }
  container.register({ cache: asValue(cache) })

  // Create and register the DI-aware event bus
  let eventBus: any
  try {
    // Support both QUEUE_STRATEGY and legacy EVENTS_STRATEGY env vars
    const strategyEnv = process.env.QUEUE_STRATEGY || process.env.EVENTS_STRATEGY
    const queueStrategy = strategyEnv === 'async' || strategyEnv === 'redis' ? 'async' : 'local'
    eventBus = createEventBus({ resolve: container.resolve, queueStrategy })
  } catch (err: any) {
    // Fall back to local strategy to avoid breaking the app on misconfiguration
    logger.warn('Event bus initialization failed; falling back to local strategy', { err })
    try {
      eventBus = createEventBus({ resolve: container.resolve, queueStrategy: 'local' })
    } catch {
      // In extreme cases, provide a no-op bus to avoid crashes. It deliberately
      // omits `dispatchQueued` so the events worker fails its job loudly instead
      // of quietly completing it with zero subscribers dispatched.
      eventBus = {
        emit: async () => {},
        on: () => {},
        registerModuleSubscribers: () => {},
        clearQueue: async () => ({ removed: 0 }),
      }
    }
  }
  container.register({ eventBus: asValue(eventBus) })
  // Wire the global event bus so createModuleEvents().emit works outside DI context
  setGlobalEventBus(eventBus)
  // Auto-register discovered module subscribers
  try {
    let loadedModules: any[] = []
    try {
      const { getModules } = await import('@open-mercato/shared/lib/i18n/server')
      loadedModules = getModules()
    } catch (err) {
      // The events worker dispatches persistent subscribers through this bus, so
      // an empty registry here means queued events silently run nothing. Swallowing
      // it made that failure invisible; log it.
      logger.warn('Module registry unavailable; event bus starts with no module subscribers', { err })
    }
    const subs = loadedModules.flatMap((m) =>
      (m.subscribers || []).map((subscriber: ModuleSubscriber) => ({
        ...subscriber,
        moduleId: subscriber.moduleId ?? m.id,
      })),
    )
    if (subs.length) (container.resolve as any)('eventBus').registerModuleSubscribers(subs)

    // Extract sync subscribers and register in the sync-subscriber-store
    const syncSubs = subs.filter((s: any) => s.sync === true)
    if (syncSubs.length) {
      try {
        const { registerSyncSubscribers } = await import('@open-mercato/shared/lib/crud/sync-subscriber-store')
        registerSyncSubscribers(
          syncSubs.map((s: any) => ({
            metadata: { event: s.event, sync: true as const, priority: s.priority, id: s.id },
            handler: s.handler,
          })),
        )
      } catch {
        // sync-subscriber-store may not be available
      }
    }
  } catch (err) {
    logger.error("Failed to register module subscribers:", { err });
  }

  // KMS + tenant encryption
  const kmsService = createKmsService()
  container.register({ kmsService: asValue(kmsService) })
  let defaultEncryptionMaps: ModuleEncryptionMap[] = []
  if (isTenantDataEncryptionEnabled()) {
    try {
      const { getModules } = await import('@open-mercato/shared/lib/i18n/server')
      defaultEncryptionMaps = getDefaultEncryptionMaps(getModules())
    } catch (err) {
      logger.error('Failed to load default encryption maps', { component: 'encryption', err })
      throw err
    }
    warnUnresolvedEncryptionMapEntityIds(defaultEncryptionMaps)
  }
  try {
    const em = container.resolve('em') as EntityManager
    container.register({
      tenantEncryptionService: asFunction(({ caller }: { caller: AwilixContainer }) => new TenantDataEncryptionService(
        caller.resolve<EntityManager>('em'),
        { cache: caller.resolve<CacheStrategy>('cache'), kms: kmsService, defaultEncryptionMaps },
      )).scoped().proxy().inject((caller) => ({ caller })),
    })
    const tenantEncryptionService = container.resolve<TenantDataEncryptionService>('tenantEncryptionService')
    // Register on the static config toggle only — never on KMS health. The
    // subscriber re-checks `service.isEnabled()` (which includes KMS health) on
    // every read/write, so registering while Vault is down is a no-op that
    // starts encrypting again the moment KMS recovers. Gating registration on
    // health instead left a boot-time outage fail-open for the whole process
    // lifetime, recoverable only by a restart (#5948).
    if (isTenantDataEncryptionEnabled()) {
      try {
        registerTenantEncryptionSubscriber(em, tenantEncryptionService)
      } catch (err) {
        logger.warn('Failed to register MikroORM encryption subscriber', { component: 'encryption', err })
      }
      if (!kmsService.isHealthy()) {
        logger.warn(
          'Vault/KMS unhealthy - tenant data encryption is paused until it recovers; the subscriber is registered and resumes automatically',
          { component: 'encryption' },
        )
      }
    }
  } catch (err) {
    logger.warn('Failed to initialize tenant encryption service', { component: 'encryption', err })
  }

  // Register rate limiter service (singleton via globalThis — reused across request containers)
  // getCachedRateLimiterService() never throws; returns null on failure
  const rateLimiterService = getCachedRateLimiterService()
  if (rateLimiterService) {
    container.register({ rateLimiterService: asValue(rateLimiterService) })
  }

  // Register search module
  try {
    // Get configs from global registry (registered during app bootstrap)
    const searchModuleConfigs = getSearchModuleConfigs()
    registerSearchModule(container as any, { moduleConfigs: searchModuleConfigs })

    // Register searchModuleConfigs in container so status API can access vector-enabled entities
    container.register({
      searchModuleConfigs: asValue(searchModuleConfigs),
    })

    // Register search delete event subscriber
    // Note: search.index_record is now handled by auto-discovered fulltext_upsert.ts subscriber
    try {
      const searchIndexer = container.resolve('searchIndexer') as any
      if (searchIndexer && eventBus) {
        eventBus.registerModuleSubscribers([
          {
            event: searchDeleteMetadata.event,
            persistent: searchDeleteMetadata.persistent,
            handler: createSearchDeleteSubscriber(searchIndexer),
          },
        ])
      }
    } catch {
      // searchIndexer may not be available
    }
  } catch (err) {
    logger.warn('Failed to register search module', { component: 'search', err })
  }
}
