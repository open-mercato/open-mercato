import type { AwilixContainer } from 'awilix'
import { asValue } from 'awilix'
import { getDefaultEncryptionMaps, type ModuleSubscriber } from '@open-mercato/shared/modules/registry'
import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'
import { createScopedEventBusFactory, type EventBus } from '@open-mercato/events/index'
import { setGlobalEventBus } from '@open-mercato/shared/modules/events'
import { createCacheService, describeCacheSelection } from '@open-mercato/cache'
import { readCacheSealingMode } from '@open-mercato/cache/record-sealing'
import { createTenantCacheRecordSealer } from '@open-mercato/shared/lib/cache/tenant-record-sealer'
import type { CacheFallbackChangeEvent, CacheOperationObserver, CacheSealingIssue, CacheStrategy } from '@open-mercato/cache'
import {
  formatCacheProviderStrategyLabel,
  isCacheProviderError,
  prepareCacheProviderSelection,
  readSelectedCacheProviderId,
} from '@open-mercato/cache/provider'
import { runDeferredOAuthStateCacheWarningCheck } from './modules/communication_channels/lib/oauth-state-cache-warning'
import { createKmsService, writeKmsBootBanner, type KmsService } from '@open-mercato/shared/lib/encryption/kms'
import {
  closeKmsDriver,
  getKmsDatabaseBindingChecker,
  prepareKmsDriver,
  probeOptionalKmsDatabaseBinding,
  registerKmsDatabaseBindingChecker,
  type KmsDatabaseBindingChecker,
  type KmsDatabaseBindingQueryRow,
} from '@open-mercato/shared/lib/encryption/kms-driver'
import { readScopeProvisioningBinding } from '@open-mercato/shared/lib/encryption/scopeProvisioning'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { registerTenantEncryptionSubscriber } from '@open-mercato/shared/lib/encryption/subscriber'
import { isTenantDataEncryptionEnabled, resolveEncryptionUnavailablePolicy } from '@open-mercato/shared/lib/encryption/toggles'
import { warnUnresolvedEncryptionMapEntityIds } from '@open-mercato/shared/lib/encryption/unresolvedMapEntityIds'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { assertSearchTokenKeyConfigured } from '@open-mercato/shared/lib/search/tokenKey'
import { prepareFulltextProvider, prepareLegacyFulltextProvider, registerFulltextProviderLifecycle } from '@open-mercato/search/fulltext/provider'
import { prepareSearchTokenProvider } from '@open-mercato/shared/lib/search/tokenProvider'
import { getSearchModuleConfigs } from '@open-mercato/shared/modules/search'
import {
  registerSearchModule,
  createSearchDeleteSubscriber,
  searchDeleteMetadata,
} from '@open-mercato/search'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { readRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import { setRateLimiterResolver } from '@open-mercato/shared/lib/ratelimit/helpers'
import {
  closePreparedRateLimitAdmissionProvider,
  prepareRateLimitAdmissionProvider,
} from '@open-mercato/shared/lib/ratelimit/admission'
import {
  closePreparedRateLimitProvider,
  getPreparedRateLimitProvider,
  isRateLimitProviderError,
  prepareRateLimitProviderSelection,
} from '@open-mercato/shared/lib/ratelimit/provider'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { registerDeferredShutdownHook } from '@open-mercato/shared/lib/runtime/deferred-shutdown'
import {
  getTelemetryRuntime,
  hasTelemetryMetricConsumer,
  recordTelemetryMetric,
  registerTelemetryMetricCollector,
  reportTelemetryError,
} from '@open-mercato/shared/lib/telemetry/runtime'
import { asScopedService, runProcessEventSetups } from '@open-mercato/shared/lib/di/process-registrar'
import { runInRequestScope, runWithRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { registerSyncSubscribers } from '@open-mercato/shared/lib/crud/sync-subscriber-store'
import { setEnricherPresenceDefaultCache } from '@open-mercato/shared/lib/crud/enricher-presence-subscriber'
import { getModules } from '@open-mercato/shared/lib/modules/registry'
import { registerScopedSearchModule } from '@open-mercato/search/di'
import type { SearchIndexer } from '@open-mercato/search'
import type { SearchDeletePayload } from '@open-mercato/shared/modules/search'

const logger = createLogger('core')

// Use globalThis to survive tsx/webpack module duplication (same pattern as container.ts DI registrars)
const RL_GLOBAL_KEY = '__openMercatoRateLimiterService__'
const RL_SHUTDOWN_KEY = '__openMercatoRateLimiterShutdown__'
const RL_SHUTDOWN_HOOK_ID = 'core:rate-limiter'
const RL_ADMISSION_SHUTDOWN_KEY = '__openMercatoRateLimitAdmissionShutdown__'
const RL_ADMISSION_SHUTDOWN_HOOK_ID = 'core:rate-limit-admission'

const CACHE_GLOBAL_KEY = '__openMercatoCacheService__'
const CACHE_SHUTDOWN_KEY = '__openMercatoCacheShutdown__'
const CACHE_SHUTDOWN_HOOK_ID = 'core:cache'
const CACHE_FALLBACK_STATE_KEY = Symbol.for('@open-mercato/core.cacheFallbackTelemetryState')

const STOCK_CACHE_STRATEGY_LABELS = new Set<string>(['memory', 'redis', 'sqlite', 'jsonfile'])

type CacheFallbackTelemetryState = {
  byStrategy: Map<string, boolean>
  collector?: () => void
}

function getCacheFallbackTelemetryState(): CacheFallbackTelemetryState {
  const globalStore = globalThis as unknown as Record<symbol, CacheFallbackTelemetryState | undefined>
  let state = globalStore[CACHE_FALLBACK_STATE_KEY]
  if (!state) {
    state = { byStrategy: new Map() }
    globalStore[CACHE_FALLBACK_STATE_KEY] = state
  }
  return state
}

function recordCacheFallbackGauge(event: CacheFallbackChangeEvent): void {
  recordTelemetryMetric({
    kind: 'gauge',
    name: 'om.cache.fallback_active',
    value: event.active ? 1 : 0,
    unit: '1',
    labels: {
      strategy: event.strategy,
    },
  })
}

function ensureCacheFallbackMetricCollector(state: CacheFallbackTelemetryState): void {
  if (!state.collector) {
    state.collector = () => {
      for (const [strategy, active] of state.byStrategy) {
        recordCacheFallbackGauge({ strategy, active })
      }
    }
  }
  registerTelemetryMetricCollector(state.collector)
}

export function createCacheTelemetryObserver(): CacheOperationObserver {
  return {
    isEnabled() {
      return typeof hasTelemetryMetricConsumer === 'function'
        ? hasTelemetryMetricConsumer()
        : Boolean(getTelemetryRuntime()?.recordMetric)
    },
    onOperation(event) {
      recordTelemetryMetric({
        kind: 'counter',
        name: 'om.cache.operations',
        value: 1,
        unit: '{operation}',
        labels: {
          op: event.op,
          outcome: event.outcome,
          strategy: event.strategy,
        },
      })
      recordTelemetryMetric({
        kind: 'histogram',
        name: 'om.cache.duration',
        value: Number.isFinite(event.durationMs) ? Math.max(0, event.durationMs) / 1_000 : 0,
        unit: 's',
        labels: {
          op: event.op,
          strategy: event.strategy,
        },
      })
    },
    onFallbackChange(event) {
      const state = getCacheFallbackTelemetryState()
      ensureCacheFallbackMetricCollector(state)
      const current = state.byStrategy.get(event.strategy)
      if (event.active) {
        if (current === true) return
        state.byStrategy.set(event.strategy, true)
        recordCacheFallbackGauge({ strategy: event.strategy, active: true })
        return
      }
      if (current !== undefined) return
      state.byStrategy.set(event.strategy, false)
      recordCacheFallbackGauge({ strategy: event.strategy, active: false })
    },
  }
}

function resolveConfiguredStrategyLabelForFallback(): string | undefined {
  if (typeof describeCacheSelection !== 'function') return undefined
  try {
    const selection = describeCacheSelection()
    if (selection.kind === 'provider') {
      return formatCacheProviderStrategyLabel(selection.id)
    }
    return STOCK_CACHE_STRATEGY_LABELS.has(selection.strategy) ? selection.strategy : 'memory'
  } catch {
    return undefined
  }
}

function createMemoryFallbackObserver(
  baseObserver: CacheOperationObserver,
  configuredStrategy: string,
): CacheOperationObserver {
  return {
    isEnabled: baseObserver.isEnabled,
    onOperation(event) {
      baseObserver.onOperation({
        ...event,
        strategy: configuredStrategy,
      })
    },
    // Suppress the fallback memory instance's initial `active: false` signal for
    // `memory`; the caller reports `active: true` for `configuredStrategy` once
    // fallback construction succeeds.
    onFallbackChange() {},
  }
}

const UNSEALED_GLOBAL_CACHE_KEY_PATTERNS = [
  'content:legal-documents:*',
  'content:legal-document-domains:*',
  'domain_routing:*',
  'sso:scim-admission:*',
  'database_usage:*',
  'apm:*',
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
    await prepareSelectedKmsDriver()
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

function createObservedCacheService(): CacheStrategy {
  const observer = createCacheTelemetryObserver()
  if (process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE === undefined
    && parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES, false) && isTenantDataEncryptionEnabled()) {
    process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = 'write'
  }
  const sealingMode = readCacheSealingMode()
  try {
    if (sealingMode === 'off') return createCacheService({ observer })
    warnOnSealingWithoutEncryption(sealingMode)
    return createCacheService({
      observer,
      recordSealer: createTenantCacheRecordSealerForApp(),
      onSealingIssue: reportCacheSealingIssue,
      unsealedGlobalKeyPatterns: UNSEALED_GLOBAL_CACHE_KEY_PATTERNS,
    })
  } catch (err) {
    if (isCacheProviderError(err)) throw err
    const configuredStrategy = resolveConfiguredStrategyLabelForFallback()
    logger.warn('Cache service initialization failed; falling back to memory strategy', { err })
    try {
      getTelemetryRuntime()?.reportError(err, { module: 'core', code: 'core.cache_init_failed' })
    } catch (telemetryError) {
      logger.warn('Failed to report cache initialization error', { err: telemetryError })
    }
    if (configuredStrategy && configuredStrategy !== 'memory') {
      const fallbackCache = createCacheService({
        strategy: 'memory',
        observer: createMemoryFallbackObserver(observer, configuredStrategy),
      })
      try {
        observer.onFallbackChange?.({ strategy: configuredStrategy, active: true })
      } catch {
        // Telemetry failures must never break cache bootstrap fallback.
      }
      return fallbackCache
    }
    return createCacheService({ strategy: 'memory', observer })
  }
}

// Escape hatch: set OM_CACHE_SINGLETON=off to fall back to the legacy
// per-request cache instance (e.g. to isolate a regression). Default ON.
// A selected cache provider (CACHE_PROVIDER) always uses the process singleton:
// provider transports are owned once per process and closed on shutdown, so a
// per-request instance would open (and leak) one client per request container.
function isCacheSingletonEnabled(): boolean {
  if (readSelectedCacheProviderId(process.env)) return true
  const raw = process.env.OM_CACHE_SINGLETON
  if (raw === undefined) return true
  const normalized = raw.trim().toLowerCase()
  if (!normalized.length) return true
  return !(normalized === '0' || normalized === 'off' || normalized === 'false' || normalized === 'no')
}

const kmsServicesWarnedUnhealthy = new WeakSet<KmsService>()

/**
 * `bootstrap()` runs per request under default settings and the KMS is one instance per process
 * (#11821), so the unhealthy warning is logged once per outage of an instance, not per request.
 */
function warnUnhealthyKmsOnce(kmsService: KmsService): void {
  if (kmsService.isHealthy()) {
    kmsServicesWarnedUnhealthy.delete(kmsService)
    return
  }
  if (kmsServicesWarnedUnhealthy.has(kmsService)) return
  kmsServicesWarnedUnhealthy.add(kmsService)
  logger.warn(
    'Vault/KMS unhealthy at boot - tenants with a cached key keep encrypting; other encrypted writes follow OM_ENCRYPTION_UNAVAILABLE_POLICY until it recovers',
    { component: 'encryption', policy: resolveEncryptionUnavailablePolicy() },
  )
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
 * the caller falls back to a per-request instance. A `CacheProviderError`
 * (selected provider missing, invalid or not prepared) is rethrown instead of
 * degrading to memory: silently ignoring a configured provider would split the
 * cache across replicas.
 */
export function getCachedCacheService(): CacheStrategy | null {
  if (!isCacheSingletonEnabled()) return null
  let service = (globalThis as any)[CACHE_GLOBAL_KEY] as CacheStrategy | null ?? null
  if (!service) {
    try {
      service = createObservedCacheService()
      ;(globalThis as any)[CACHE_GLOBAL_KEY] = service

      // Register shutdown hook once to close persistent handles (sqlite/redis) on process exit
      const cacheGlobals = globalThis as Record<string, unknown>
      if (!cacheGlobals[CACHE_SHUTDOWN_KEY]) {
        const shutdown = async () => {
          const current = cacheGlobals[CACHE_GLOBAL_KEY] as CacheStrategy | null | undefined
          delete cacheGlobals[CACHE_GLOBAL_KEY]
          delete cacheGlobals[CACHE_SHUTDOWN_KEY]
          if (!current?.close) return
          try {
            await current.close()
          } catch {
            // Ignore cache teardown errors during process shutdown
          }
        }
        registerDeferredShutdownHook(CACHE_SHUTDOWN_HOOK_ID, shutdown)
        cacheGlobals[CACHE_SHUTDOWN_KEY] = true
      }
    } catch (err) {
      if (isCacheProviderError(err)) throw err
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
      const prepared = getPreparedRateLimitProvider()
      service = new RateLimiterService(
        rateLimitConfig,
        prepared
          ? {
            store: prepared.store,
            providerId: prepared.id,
            placement: prepared.placement,
            namespace: prepared.namespace,
            digestKey: prepared.digestKey,
            ownsStore: false,
          }
          : undefined,
      )
      // Fire-and-forget async init (only needed for stock Redis strategy;
      // memory strategy works synchronously, and opt-in providers are already
      // prepared by prepareRateLimitProviderSelection()).
      service.initialize().catch(() => {
        logger.warn('Async initialization failed', { component: 'ratelimit' })
        reportTelemetryError(new Error('[internal] Async initialization failed'), { module: 'core', code: 'core.rate_limiter_init_failed' })
      })
      ;(globalThis as any)[RL_GLOBAL_KEY] = service

      // Register shutdown hook once to disconnect Redis / close provider store on process exit
      const rateLimiterGlobals = globalThis as Record<string, unknown>
      if (!rateLimiterGlobals[RL_SHUTDOWN_KEY]) {
        const shutdown = async () => {
          const current = rateLimiterGlobals[RL_GLOBAL_KEY] as RateLimiterService | null | undefined
          delete rateLimiterGlobals[RL_GLOBAL_KEY]
          delete rateLimiterGlobals[RL_SHUTDOWN_KEY]
          if (current) {
            try {
              await current.destroy()
            } catch {
              // Ignore rate limiter teardown errors during process shutdown
            }
          }
          try {
            await closePreparedRateLimitProvider()
          } catch {
            // Ignore provider teardown errors during process shutdown
          }
        }
        registerDeferredShutdownHook(RL_SHUTDOWN_HOOK_ID, shutdown)
        rateLimiterGlobals[RL_SHUTDOWN_KEY] = true
      }
    } catch (err) {
      if (isRateLimitProviderError(err)) throw err
      logger.warn('Failed to create rate limiter service', { component: 'ratelimit' })
      reportTelemetryError(new Error('[internal] Failed to create rate limiter service'), { module: 'core', code: 'core.rate_limiter_create_failed' })
    }
  }
  return service
}

setRateLimiterResolver(getCachedRateLimiterService)

async function prepareSelectedRateLimitAdmissionProvider(): Promise<void> {
  const prepared = await prepareRateLimitAdmissionProvider()
  if (prepared.kind !== 'provider') return
  const globals = globalThis as Record<string, unknown>
  if (globals[RL_ADMISSION_SHUTDOWN_KEY]) return
  globals[RL_ADMISSION_SHUTDOWN_KEY] = true
  registerDeferredShutdownHook(RL_ADMISSION_SHUTDOWN_HOOK_ID, async () => {
    delete globals[RL_ADMISSION_SHUTDOWN_KEY]
    try {
      await closePreparedRateLimitAdmissionProvider()
    } catch {
      // Ignore admission provider teardown errors during process shutdown
    }
  })
}

function resolveBootstrapEventBusQueueStrategy(): 'local' | 'async' | undefined {
  if (process.env.QUEUE_STRATEGY?.trim()) {
    // Omit explicit queueStrategy when QUEUE_STRATEGY is configured so createEventBus
    // honors isExternalQueueSelected('events') (QUEUE_STRATEGY=npm:* + QUEUE_ROUTES)
    // and otherwise derives the stock baseline from resolveQueueStrategySetting().
    return undefined
  }
  const legacyStrategy = process.env.EVENTS_STRATEGY?.trim()
  if (legacyStrategy === 'async' || legacyStrategy === 'redis') return 'async'
  return 'local'
}

export async function bootstrap(container: AwilixContainer) {
  await prepareCacheProviderSelection()
  await prepareSelectedRateLimitAdmissionProvider()
  runDeferredOAuthStateCacheWarningCheck()
  // Register the cache service. Prefer the process-wide singleton so caches
  // survive across request containers; fall back to a per-request instance
  // when the singleton is disabled or fails to build.
  let cache: any = getCachedCacheService()
  if (!cache) {
    cache = createObservedCacheService()
  }
  setEnricherPresenceDefaultCache(getCachedCacheService)
  container.register({ cache: asValue(cache) })

  const registerEventBus = (queueStrategy?: 'local' | 'async'): EventBus => {
    const createScopedBus = createScopedEventBusFactory(queueStrategy ? { queueStrategy } : {})
    container.register({
      eventBus: asScopedService((caller) => createScopedBus(
        <Value = unknown>(name: string, options?: { allowUnregistered?: boolean }) => caller.resolve<Value>(name, options),
        caller,
      )),
    })
    return createScopedBus.definitions
  }
  let definitions: EventBus
  try {
    definitions = registerEventBus(resolveBootstrapEventBusQueueStrategy())
  } catch (error) {
    logger.warn('Event bus initialization failed; falling back to local strategy', { err: error })
    try {
      getTelemetryRuntime()?.reportError(error, { module: 'core', code: 'core.event_bus_init_failed' })
    } catch (telemetryError) {
      logger.warn('Failed to report event bus initialization error', { err: telemetryError })
    }
    try {
      definitions = registerEventBus('local')
    } catch (error) {
      try {
        getTelemetryRuntime()?.reportError(error, { module: 'core', code: 'core.event_bus_fallback_failed' })
      } catch (telemetryError) {
        logger.warn('Failed to report event bus fallback error', { err: telemetryError })
      }
      // In extreme cases, provide a no-op bus to avoid crashes. It deliberately
      // omits `dispatchQueued` so the events worker fails its job loudly instead
      // of quietly completing it with zero subscribers dispatched.
      definitions = {
        emit: async () => {},
        emitEvent: async () => {},
        on: () => {},
        registerModuleSubscribers: () => {},
        clearQueue: async () => ({ removed: 0 }),
      }
      container.register({ eventBus: asValue(definitions) })
    }
  }
  const eventBus = container.resolve<EventBus>('eventBus')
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
    if (subs.length) definitions.registerModuleSubscribers(subs)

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

  // KMS + tenant encryption + search-token provider
  await prepareSelectedKmsDriver()
  await prepareSearchTokenProvider()
  const kmsService = createKmsService()
  writeKmsBootBanner(kmsService)
  if (
    process.env.NEXT_PHASE !== 'phase-production-build'
    && parseBooleanWithDefault(process.env.OM_SEARCH_ENABLED, true)
  ) {
    assertSearchTokenKeyConfigured(kmsService)
  }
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
      tenantEncryptionService: asScopedService((caller) => new TenantDataEncryptionService(
        caller.resolve<EntityManager>('em'),
        { cache: caller.resolve<CacheStrategy>('cache'), kms: kmsService, defaultEncryptionMaps },
      )),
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
      warnUnhealthyKmsOnce(kmsService)
    }
  } catch (err) {
    logger.warn('Failed to initialize tenant encryption service', { component: 'encryption', err })
  }

  // Register rate limiter service (singleton via globalThis — reused across request containers).
  // Explicit OM_RATE_LIMIT_PROVIDER configuration is prepared first and throws loudly on error
  // rather than silently degrading to per-process memory.
  await prepareRateLimitProviderSelection()
  const rateLimiterService = getCachedRateLimiterService()
  if (rateLimiterService) {
    container.register({ rateLimiterService: asValue(rateLimiterService) })
  }

  // Register search module
  const fulltextProvider = await prepareLegacyFulltextProvider()
  if (fulltextProvider) container.register({ activeFulltextProvider: asValue(fulltextProvider) })
  try {
    // Get configs from global registry (registered during app bootstrap)
    const searchModuleConfigs = getSearchModuleConfigs()
    registerSearchModule(container as any, { moduleConfigs: searchModuleConfigs, fulltextProvider })

    // Register searchModuleConfigs in container so status API can access vector-enabled entities
    container.register({
      searchModuleConfigs: asValue(searchModuleConfigs),
    })

    // Register search delete event subscriber
    // Note: search.index_record is now handled by auto-discovered fulltext_upsert.ts subscriber
    try {
      const searchIndexer = container.resolve('searchIndexer') as any
      if (searchIndexer && eventBus) {
        definitions.registerModuleSubscribers([
          {
            id: 'search.delete_record',
            moduleId: 'search',
            event: searchDeleteMetadata.event,
            persistent: searchDeleteMetadata.persistent,
            handler: async (payload, context) => {
              const callerIndexer = context.resolve<SearchIndexer>('searchIndexer')
              await createSearchDeleteSubscriber(callerIndexer)(payload as SearchDeletePayload)
            },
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

const processEventSetupBuses = new WeakMap<AwilixContainer, EventBus>()

/** @internal Completes generation-local setup after module and app registration. */
export async function finalizeProcessRoot(root: AwilixContainer): Promise<void> {
  const definitions = processEventSetupBuses.get(root)
  if (!definitions) return
  processEventSetupBuses.delete(root)
  await runProcessEventSetups(root, definitions)
}

const KMS_DRIVER_SHUTDOWN_KEY = Symbol.for('@open-mercato/core/kms-driver-shutdown')

/**
 * Start the driver selected with OM_KMS_DRIVER once per process before any KMS consumer is built.
 * A no-op for the legacy selection; a failure propagates so protected work never starts on a
 * substitute key.
 */
const applicationDatabaseKmsBindingChecker: KmsDatabaseBindingChecker = async ({ env }) => {
  if (!env.DATABASE_URL?.trim()) return { status: 'absent' }
  const { getOrm } = await import('@open-mercato/shared/lib/db/mikro')
  const orm = await getOrm()
  const binding = await probeOptionalKmsDatabaseBinding(async (sql, params) =>
    orm.em.getConnection().execute<KmsDatabaseBindingQueryRow[]>(sql, params ? [...params] : [], 'all'),
  )
  const scopeProvisioningIdentity = await readScopeProvisioningBinding(orm.em)
  return { ...binding, scopeProvisioningIdentity }
}

/**
 * Register the provider-neutral deployment binding probe unless a host or Enterprise composition
 * already supplied one, so a bound or maintenance-fenced database refuses legacy and mismatched
 * serving processes even when no commercial driver code is installed.
 */
function ensureKmsDatabaseBindingChecker(): void {
  if (getKmsDatabaseBindingChecker()) return
  registerKmsDatabaseBindingChecker(applicationDatabaseKmsBindingChecker)
}

async function prepareSelectedKmsDriver(): Promise<void> {
  ensureKmsDatabaseBindingChecker()
  const prepared = await prepareKmsDriver()
  if (prepared.kind !== 'driver') return
  const state = globalThis as typeof globalThis & { [KMS_DRIVER_SHUTDOWN_KEY]?: boolean }
  if (state[KMS_DRIVER_SHUTDOWN_KEY]) return
  state[KMS_DRIVER_SHUTDOWN_KEY] = true
  process.once('beforeExit', () => { void closeKmsDriver() })
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.prependOnceListener(signal, () => {
      // A signal listener suppresses Node's default termination. Preserve it when this is
      // the sole listener, and leave graceful shutdown to the process owner otherwise.
      const useDefaultTermination = process.listenerCount(signal) === 0
      void closeKmsDriver().finally(() => {
        if (useDefaultTermination) process.kill(process.pid, signal)
      })
    })
  }
}

export async function bootstrapProcessRoot(root: AwilixContainer): Promise<() => void> {
  await prepareCacheProviderSelection()
  await prepareSelectedRateLimitAdmissionProvider()
  runDeferredOAuthStateCacheWarningCheck()
  const cache = getCachedCacheService()
  if (!cache) throw new Error('[internal] Process root requires the shared cache service')
  setEnricherPresenceDefaultCache(() => getCachedCacheService() ?? cache)
  await prepareSelectedKmsDriver()
  await prepareSearchTokenProvider()
  const kmsService = createKmsService()
  writeKmsBootBanner(kmsService)
  if (
    process.env.NEXT_PHASE !== 'phase-production-build'
    && parseBooleanWithDefault(process.env.OM_SEARCH_ENABLED, true)
  ) {
    assertSearchTokenKeyConfigured(kmsService)
  }
  const rateLimiterService = getCachedRateLimiterService()
  const searchModuleConfigs = getSearchModuleConfigs()
  const modules = getModules()
  const defaultEncryptionMaps = isTenantDataEncryptionEnabled() ? getDefaultEncryptionMaps(modules) : []
  warnUnresolvedEncryptionMapEntityIds(defaultEncryptionMaps)
  const eventBusQueueStrategy = resolveBootstrapEventBusQueueStrategy()
  const createScopedBus = createScopedEventBusFactory(
    eventBusQueueStrategy ? { queueStrategy: eventBusQueueStrategy } : {},
  )
  const definitions = createScopedBus.definitions
  const subscribers = modules.flatMap((module) => (module.subscribers ?? []).map((subscriber) => ({
    ...subscriber,
    moduleId: subscriber.moduleId ?? module.id,
  })))
  definitions.registerModuleSubscribers(subscribers.map((subscriber) => ({
    ...subscriber,
    handler: async (payload, context) => { await subscriber.handler(payload, context) },
  })))
  definitions.on(searchDeleteMetadata.event, async (payload, context) => {
    const indexer = context.resolve<SearchIndexer>('searchIndexer')
    await createSearchDeleteSubscriber(indexer)(payload as SearchDeletePayload)
  }, { id: 'search.delete_record', moduleId: 'search', persistent: searchDeleteMetadata.persistent })

  root.register({
    cache: asValue(cache),
    kmsService: asValue(kmsService),
    searchModuleConfigs: asValue(searchModuleConfigs),
    tenantEncryptionService: asScopedService((caller) => new TenantDataEncryptionService(
      caller.resolve<EntityManager>('em'),
      { cache: caller.resolve<CacheStrategy>('cache'), kms: caller.resolve<KmsService>('kmsService'), defaultEncryptionMaps },
    )),
    eventBus: asScopedService((caller): EventBus => {
      const bus = createScopedBus(
        <Value = unknown>(name: string, options?: { allowUnregistered?: boolean }) => caller.resolve<Value>(name, options),
        caller,
      )
      const emit: EventBus['emit'] = (event, payload, options) =>
        runWithRequestScopeContainer(caller, () => bus.emit(event, payload, options))
      return {
        ...bus,
        emit,
        emitEvent: emit,
        dispatchQueued: (event, payload, options, resolve, container, targetSubscriberIds) => {
          const dispatch = () => bus.dispatchQueued!(event, payload, options, resolve, container, targetSubscriberIds)
          if (container) return runWithRequestScopeContainer(container, dispatch)
          return resolve ? dispatch() : runWithRequestScopeContainer(caller, dispatch)
        },
      }
    }),
  })
  if (rateLimiterService) root.register({ rateLimiterService: asValue(rateLimiterService) })
  const fulltextProvider = await prepareFulltextProvider()
  if (fulltextProvider) registerFulltextProviderLifecycle(root, fulltextProvider)
  registerScopedSearchModule(root, { moduleConfigs: searchModuleConfigs, fulltextProvider })
  processEventSetupBuses.set(root, definitions)

  return () => {
    registerSyncSubscribers(subscribers.filter((subscriber) => subscriber.sync === true).map((subscriber) => ({
      metadata: { event: subscriber.event, sync: true, priority: subscriber.priority, id: subscriber.id },
      handler: async (payload, context) => subscriber.handler(payload, context),
    })))
    setGlobalEventBus({
      emit: (event, payload, options) => runInRequestScope(async () => {
        const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
        const caller = await createRequestContainer()
        try {
          await caller.resolve<EventBus>('eventBus').emit(event, payload, options)
        } finally {
          await caller.dispose()
        }
      }),
    })
  }
}
