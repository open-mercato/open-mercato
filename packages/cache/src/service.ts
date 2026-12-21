import type {
  CacheGetOptions,
  CacheRecordSealer,
  CacheServiceOptions,
  CacheSetOptions,
  CacheStrategy,
  CacheValue,
} from './types'
import { createMemoryStrategy } from './strategies/memory'
import { createRedisStrategy } from './strategies/redis'
import { createSqliteStrategy } from './strategies/sqlite'
import { createJsonFileStrategy } from './strategies/jsonfile'
import { getCurrentCacheTenant } from './tenantContext'
import { createHash } from 'node:crypto'
import { CacheDependencyUnavailableError } from './errors'
import { matchCacheKeyPattern } from './patterns'
import { openCacheRecord, readCacheSealingMode, sealCacheRecord, type CacheSealingReporter } from './record-sealing'

function normalizeTenantKey(raw: string | null | undefined): string {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!value) return 'global'
  return value.replace(/[^a-zA-Z0-9._-]/g, '_')
}

type TenantPrefixes = {
  keyPrefix: string
  tagPrefix: string
  scopeTag: string
}

type CacheMetadata = {
  key: string
  expiresAt: number | null
}

function isCacheMetadata(value: CacheValue | null): value is CacheMetadata {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const record = value as Record<string, unknown>
  const hasValidKey = typeof record.key === 'string'
  const hasValidExpiresAt =
    !('expiresAt' in record)
    || record.expiresAt === null
    || typeof record.expiresAt === 'number'

  return hasValidKey && hasValidExpiresAt
}

type CacheStrategyName = NonNullable<CacheServiceOptions['strategy']>
const KNOWN_STRATEGIES: CacheStrategyName[] = ['memory', 'redis', 'sqlite', 'jsonfile']
const SEALED_RECORD_PREFIX = 'sealed:v1:'
const GLOBAL_KEY_PREFIX = 'tenant:global:key:'

type TenantAwareCacheStrategy = CacheStrategy & {
  deleteByPatternsAcrossScopes(patterns: string[]): Promise<number>
}

function isCacheStrategyName(value: string | undefined): value is CacheStrategyName {
  if (!value) return false
  return KNOWN_STRATEGIES.includes(value as CacheStrategyName)
}

function resolveConfiguredStrategyType(options?: CacheServiceOptions): CacheStrategyName {
  const envStrategy = isCacheStrategyName(process.env.CACHE_STRATEGY)
    ? process.env.CACHE_STRATEGY
    : undefined
  return options?.strategy ?? envStrategy ?? 'memory'
}

function resolveTenantPrefixes(): TenantPrefixes {
  const tenant = normalizeTenantKey(getCurrentCacheTenant())
  const base = `tenant:${tenant}:`
  return {
    keyPrefix: `${base}key:`,
    tagPrefix: `${base}tag:`,
    scopeTag: `${base}tag:__scope__`,
  }
}

function hashIdentifier(input: string): string {
  return createHash('sha256').update(input).digest('hex')
}

function storageKey(originalKey: string, prefixes: TenantPrefixes): string {
  return `${prefixes.keyPrefix}k:${hashIdentifier(originalKey)}`
}

function metaKey(originalKey: string, prefixes: TenantPrefixes): string {
  return `${prefixes.keyPrefix}meta:${hashIdentifier(originalKey)}`
}

function hashedTag(tag: string, prefixes: TenantPrefixes): string {
  return `${prefixes.tagPrefix}t:${hashIdentifier(tag)}`
}

function buildTagSet(tags: string[] | undefined, prefixes: TenantPrefixes, includeScope: boolean): string[] {
  const scoped = new Set<string>()
  if (includeScope) scoped.add(prefixes.scopeTag)
  if (Array.isArray(tags)) {
    for (const tag of tags) {
      if (typeof tag === 'string' && tag.length > 0) scoped.add(hashedTag(tag, prefixes))
    }
  }
  return Array.from(scoped)
}

type CacheSealingOptions = {
  sealer?: CacheRecordSealer
  report?: CacheSealingReporter
  unsealedGlobalKeyPatterns: string[]
}

type ScannedCacheRecord = {
  physicalKey: string
  key: string
  expiresAt: number | null
  unreadable?: boolean
}

function reportFirstIssue(report: CacheSealingReporter | undefined): CacheSealingReporter | undefined {
  if (!report) return undefined
  let reported = false
  return (issue) => {
    if (reported) return
    reported = true
    report(issue)
  }
}

function resolveSealingOptions(options: CacheServiceOptions | undefined, strategy: string): CacheSealingOptions {
  const onSealingIssue = options?.onSealingIssue
  return {
    sealer: options?.recordSealer,
    unsealedGlobalKeyPatterns: options?.unsealedGlobalKeyPatterns ?? [],
    report: onSealingIssue
      ? (issue) => {
          try {
            onSealingIssue({ ...issue, strategy })
          } catch {
            // A failing sealing hook must never break cache operations.
          }
        }
      : undefined,
  }
}

function createTenantAwareWrapper(
  base: CacheStrategy,
  reportsBoundedCounters: boolean,
  persistent: boolean,
  sealing?: CacheSealingOptions,
): TenantAwareCacheStrategy {
  const sealer = sealing?.sealer
  const report = sealing?.report
  const unsealedGlobalKeyPatterns = sealing?.unsealedGlobalKeyPatterns ?? []
  const sealingMode = persistent ? readCacheSealingMode() : 'off'
  const sealedWrites = sealingMode === 'write'
  const sealedReads = sealingMode !== 'off'

  function keepsLegacyFormat(key: string, prefixes: TenantPrefixes): boolean {
    return prefixes.keyPrefix === GLOBAL_KEY_PREFIX
      && unsealedGlobalKeyPatterns.some((pattern) => matchCacheKeyPattern(key, pattern))
  }

  function sealedPrefixes(prefixes: TenantPrefixes): TenantPrefixes {
    return { ...prefixes, keyPrefix: prefixes.keyPrefix + SEALED_RECORD_PREFIX }
  }

  function normalizeDeletionCount(raw: number): number {
    if (!raw) return raw
    if (!Number.isFinite(raw)) return raw
    return Math.ceil(raw / 2)
  }

  async function* scanLayout(keyPrefix: string, sealed: boolean, maintenance: boolean): AsyncGenerator<ScannedCacheRecord> {
    const prefix = sealed ? keyPrefix + SEALED_RECORD_PREFIX : keyPrefix
    const physicalPrefix = `${prefix}meta:`
    for (const physicalKey of await base.keys(`${physicalPrefix}*`)) {
      if (!maintenance && !physicalKey.startsWith(physicalPrefix)) continue
      let record = await base.get(physicalKey, { returnExpired: true })
      if (sealed && record !== null && record !== undefined) {
        const opened = await openCacheRecord(sealer, physicalKey, record, report)
        record = opened?.value ?? null
        if (maintenance && !isCacheMetadata(record)) {
          yield { physicalKey, key: '', expiresAt: null, unreadable: true }
          continue
        }
      }
      if (!sealed && typeof record === 'string') {
        yield { physicalKey, key: record, expiresAt: null }
        continue
      }
      if (isCacheMetadata(record)) {
        yield { physicalKey, key: record.key, expiresAt: record.expiresAt ?? null }
      }
    }
  }

  async function* scanRecords(keyPrefix: string, maintenance = false): AsyncGenerator<ScannedCacheRecord> {
    if (!sealedReads && !(maintenance && persistent)) {
      yield* scanLayout(keyPrefix, false, maintenance)
      return
    }
    const seen = new Set<string>()
    for await (const entry of scanLayout(keyPrefix, true, maintenance)) {
      if (!maintenance && !sealedWrites) seen.add(entry.key)
      yield entry
    }
    if (!sealedWrites || maintenance) {
      for await (const entry of scanLayout(keyPrefix, false, maintenance)) {
        if (maintenance || !seen.has(entry.key)) yield entry
      }
      return
    }
    if (keyPrefix !== GLOBAL_KEY_PREFIX || unsealedGlobalKeyPatterns.length === 0) return
    for await (const entry of scanLayout(keyPrefix, false, false)) {
      if (unsealedGlobalKeyPatterns.some((pattern) => matchCacheKeyPattern(entry.key, pattern))) yield entry
    }
  }

  async function getSealed(key: string, prefixes: TenantPrefixes, options?: CacheGetOptions) {
    if (!sealedReads || keepsLegacyFormat(key, prefixes)) return undefined
    const physicalKey = storageKey(key, sealedPrefixes(prefixes))
    const record = await base.get(physicalKey, options)
    if (record === null) return sealedWrites ? null : undefined
    return openCacheRecord(sealer, physicalKey, record, report)
  }

  const get = async (key: string, options?: CacheGetOptions) => {
    const prefixes = resolveTenantPrefixes()
    const sealed = await getSealed(key, prefixes, options)
    if (sealed !== undefined) return sealed?.value ?? null
    return base.get(storageKey(key, prefixes), options)
  }

  const set = async (key: string, value: CacheValue, options?: CacheSetOptions) => {
    const prefixes = resolveTenantPrefixes()
    const sealedWrite = sealedWrites && !keepsLegacyFormat(key, prefixes)
    const activePrefixes = sealedWrite ? sealedPrefixes(prefixes) : prefixes
    const hashedTags = buildTagSet(options?.tags, prefixes, true)
    const ttl = options?.ttl ?? undefined
    const nextOptions: CacheSetOptions = options
      ? { ...options, tags: hashedTags }
      : { tags: hashedTags }
    const physicalKey = storageKey(key, activePrefixes)
    const physicalMetaKey = metaKey(key, activePrefixes)
    const metaPayload: CacheMetadata = { key, expiresAt: ttl ? Date.now() + ttl : null }
    if (sealedWrite) {
      const reportOnce = reportFirstIssue(report)
      const [sealedValue, sealedMetadata] = await Promise.all([
        sealCacheRecord(sealer, physicalKey, value, reportOnce),
        sealCacheRecord(sealer, physicalMetaKey, metaPayload, reportOnce),
      ])
      if (!sealedValue || !sealedMetadata) return
      await base.set(physicalKey, sealedValue, nextOptions)
      await base.set(physicalMetaKey, sealedMetadata, { ttl, tags: hashedTags })
      return
    }
    if (sealedReads && !keepsLegacyFormat(key, prefixes)) {
      const staleSealed = sealedPrefixes(prefixes)
      await base.delete(storageKey(key, staleSealed))
      await base.delete(metaKey(key, staleSealed))
    }
    await base.set(physicalKey, value, nextOptions)
    await base.set(physicalMetaKey, metaPayload, {
      ttl,
      tags: hashedTags,
    })
  }

  const has = async (key: string) => {
    const prefixes = resolveTenantPrefixes()
    const sealed = await getSealed(key, prefixes)
    return sealed === undefined ? base.has(storageKey(key, prefixes)) : sealed !== null
  }

  const del = async (key: string) => {
    const prefixes = resolveTenantPrefixes()
    const layouts = sealedReads ? [sealedPrefixes(prefixes), prefixes] : [prefixes]
    let deleted = false
    for (const activePrefixes of layouts) {
      if (await base.delete(storageKey(key, activePrefixes))) deleted = true
      await base.delete(metaKey(key, activePrefixes))
    }
    return deleted
  }

  const deleteByTags = async (tags: string[]) => {
    const prefixes = resolveTenantPrefixes()
    const scopedTags = buildTagSet(tags, prefixes, false)
    if (!scopedTags.length) return 0
    const removed = await base.deleteByTags(scopedTags)
    return normalizeDeletionCount(removed)
  }

  const clear = async () => {
    const prefixes = resolveTenantPrefixes()
    const removed = await base.deleteByTags([prefixes.scopeTag])
    return normalizeDeletionCount(removed)
  }

  const keys = async (pattern?: string) => {
    const prefixes = resolveTenantPrefixes()
    const originals: string[] = []
    for await (const { key: original } of scanRecords(prefixes.keyPrefix)) {
      if (!original) continue
      if (pattern && !matchCacheKeyPattern(original, pattern)) continue
      originals.push(original)
    }
    return originals
  }

  const deleteByPatternsAcrossScopes = async (patterns: string[]) => {
    const normalizedPatterns = Array.from(new Set(patterns.map((pattern) => pattern.trim()).filter(Boolean)))
    if (normalizedPatterns.length === 0) return 0

    let deleted = 0
    for await (const { physicalKey, key: originalKey, unreadable } of scanRecords('tenant:*:key:', true)) {
      if (!unreadable) {
        if (!originalKey || !normalizedPatterns.some((pattern) => matchCacheKeyPattern(originalKey, pattern))) {
          continue
        }
      }

      const markerIndex = physicalKey.lastIndexOf(':meta:')
      if (markerIndex < 0) continue
      const primaryKey = `${physicalKey.slice(0, markerIndex)}:k:${physicalKey.slice(markerIndex + ':meta:'.length)}`
      if (await base.delete(primaryKey)) deleted += 1
      await base.delete(physicalKey)
    }
    return deleted
  }

  const stats = async () => {
    const prefixes = resolveTenantPrefixes()
    let size = 0
    let expired = 0
    const now = Date.now()
    for await (const { key: original, expiresAt } of scanRecords(prefixes.keyPrefix)) {
      if (!original) continue
      size++
      if (expiresAt !== null && expiresAt <= now) expired++
    }
    // size/expired stay tenant-scoped (derived from this tenant's meta keys).
    // Only memory-backed strategies track the process-global bound counters, so
    // skip the extra base.stats() round-trip for redis/sqlite/jsonfile and omit
    // the optional fields (the stats() contract marks them optional). Keyed off
    // the configured strategy: a backend degraded to the memory fallback
    // intentionally does not surface these diagnostics.
    if (!reportsBoundedCounters) {
      return { size, expired }
    }
    const { evictions, sweeps, lastSweepReclaimed } = await base.stats()
    return { size, expired, evictions, sweeps, lastSweepReclaimed }
  }

  const cleanup = base.cleanup
    ? async () => normalizeDeletionCount(await base.cleanup!())
    : undefined

  const close = base.close
    ? async () => base.close!()
    : undefined
  const healthcheck = base.healthcheck
    ? async () => base.healthcheck!()
    : undefined

  return {
    get,
    set,
    has,
    delete: del,
    deleteByTags,
    clear,
    keys,
    stats,
    healthcheck,
    cleanup,
    close,
    deleteByPatternsAcrossScopes,
  }
}

function createConfiguredTenantAwareStrategy(options?: CacheServiceOptions): TenantAwareCacheStrategy {
  const strategyType = resolveConfiguredStrategyType(options)
  const persistent = strategyType !== 'memory'
  if (persistent) {
    // Validate sealing mode before opening any persistent backend handle.
    readCacheSealingMode()
  }

  const envTtl = process.env.CACHE_TTL
  const parsedEnvTtl = envTtl ? Number.parseInt(envTtl, 10) : undefined
  const defaultTtl = options?.defaultTtl ?? (typeof parsedEnvTtl === 'number' && Number.isFinite(parsedEnvTtl) ? parsedEnvTtl : undefined)

  const envMaxEntries = process.env.CACHE_MEMORY_MAX_ENTRIES
  const parsedEnvMaxEntries = envMaxEntries ? Number.parseInt(envMaxEntries, 10) : undefined
  const maxEntries = options?.maxEntries ?? (typeof parsedEnvMaxEntries === 'number' && Number.isFinite(parsedEnvMaxEntries) ? parsedEnvMaxEntries : undefined)

  const baseStrategy = createStrategyForType(strategyType, options, defaultTtl, maxEntries)
  const resilientStrategy = withDependencyFallback(baseStrategy, strategyType, defaultTtl, maxEntries)
  const reportsBoundedCounters = strategyType === 'memory'

  return createTenantAwareWrapper(
    resilientStrategy,
    reportsBoundedCounters,
    persistent,
    persistent ? resolveSealingOptions(options, strategyType) : undefined,
  )
}

/**
 * Cache service that provides a unified interface to different cache strategies
 *
 * Configuration via environment variables:
 * - CACHE_STRATEGY: 'memory' | 'redis' | 'sqlite' | 'jsonfile' (default: 'memory')
 * - CACHE_TTL: Default TTL in milliseconds (optional)
 * - CACHE_REDIS_URL: Redis connection URL (for redis strategy)
 * - CACHE_SQLITE_PATH: SQLite database file path (for sqlite strategy)
 * - CACHE_JSON_FILE_PATH: JSON file path (for jsonfile strategy)
 * - CACHE_PERSISTENCE_ENCRYPTION_MODE: 'off' (default), 'read-only', or 'write'
 *
 * @example
 * const cache = createCacheService({ strategy: 'memory', defaultTtl: 60000 })
 * await cache.set('user:123', { name: 'John' }, { tags: ['users', 'user:123'] })
 * const user = await cache.get('user:123')
 * await cache.deleteByTags(['users']) // Invalidate all user-related cache
 */
export function createCacheService(options?: CacheServiceOptions): CacheStrategy {
  return createConfiguredTenantAwareStrategy(options)
}

/**
 * Delete matching logical keys across every tenant scope in the configured
 * stock cache backend without bootstrapping application DI or querying the
 * tenant database. Intended for maintenance tasks that already operate on all
 * scopes, such as post-generation structural invalidation.
 */
export async function purgeConfiguredCachePatternsAcrossTenantScopes(
  patterns: string[],
  options?: CacheServiceOptions,
): Promise<number> {
  // A newly-created memory strategy cannot reach the running app's process-local
  // cache, so constructing one here would only allocate and immediately discard
  // an empty store. Persistent stock backends remain cross-process maintainable.
  if (resolveConfiguredStrategyType(options) === 'memory') return 0

  const cache = createConfiguredTenantAwareStrategy(options)
  try {
    return await cache.deleteByPatternsAcrossScopes(patterns)
  } finally {
    await cache.close?.()
  }
}

/**
 * CacheService class wrapper for DI integration
 * Provides the same interface as the functional API but as a class
 */
export class CacheService implements CacheStrategy {
  private strategy: CacheStrategy

  constructor(options?: CacheServiceOptions) {
    this.strategy = createCacheService(options)
  }

  async get(key: string, options?: CacheGetOptions): Promise<CacheValue | null> {
    return this.strategy.get(key, options)
  }

  async set(key: string, value: CacheValue, options?: CacheSetOptions): Promise<void> {
    return this.strategy.set(key, value, options)
  }

  async has(key: string): Promise<boolean> {
    return this.strategy.has(key)
  }

  async delete(key: string): Promise<boolean> {
    return this.strategy.delete(key)
  }

  async deleteByTags(tags: string[]): Promise<number> {
    return this.strategy.deleteByTags(tags)
  }

  async clear(): Promise<number> {
    return this.strategy.clear()
  }

  async keys(pattern?: string): Promise<string[]> {
    return this.strategy.keys(pattern)
  }

  async stats(): Promise<{
    size: number
    expired: number
    evictions?: number
    sweeps?: number
    lastSweepReclaimed?: number
  }> {
    return this.strategy.stats()
  }

  async cleanup(): Promise<number> {
    if (this.strategy.cleanup) {
      return this.strategy.cleanup()
    }
    return 0
  }

  async close(): Promise<void> {
    if (this.strategy.close) {
      return this.strategy.close()
    }
  }
}

function createStrategyForType(strategyType: CacheStrategyName, options?: CacheServiceOptions, defaultTtl?: number, maxEntries?: number): CacheStrategy {
  switch (strategyType) {
    case 'redis':
      return createRedisStrategy(options?.redisUrl, { defaultTtl })
    case 'sqlite':
      return createSqliteStrategy(options?.sqlitePath, { defaultTtl })
    case 'jsonfile':
      return createJsonFileStrategy(options?.jsonFilePath, { defaultTtl })
    case 'memory':
    default:
      return createMemoryStrategy({ defaultTtl, maxEntries })
  }
}

function describeDependencyFailure(error: CacheDependencyUnavailableError): string {
  const originalError = error.originalError
  if (!(originalError instanceof Error)) {
    return `missing dependency: ${error.dependency}`
  }

  const message = originalError.message.trim()
  if (message.length === 0) {
    return `missing dependency: ${error.dependency}`
  }

  if (message.includes('compiled against a different Node.js version') || message.includes('NODE_MODULE_VERSION')) {
    return `${error.dependency} native module needs rebuild for the current Node.js version`
  }

  if (message.includes('Cannot find module')) {
    return `missing dependency: ${error.dependency}`
  }

  return `${error.dependency} failed to load`
}

function withDependencyFallback(strategy: CacheStrategy, strategyType: CacheStrategyName, defaultTtl?: number, maxEntries?: number): CacheStrategy {
  if (strategyType === 'memory') return strategy

  let activeStrategy = strategy
  let fallbackStrategy: CacheStrategy | null = null
  let warned = false

  const ensureFallback = (error: CacheDependencyUnavailableError) => {
    if (!fallbackStrategy) {
      fallbackStrategy = createMemoryStrategy({ defaultTtl, maxEntries })
    }
    if (!warned) {
      const dependencyMessage = error.dependency
        ? ` (${describeDependencyFailure(error)})`
        : ''
      console.warn(`[cache] ${error.strategy} strategy unavailable${dependencyMessage}. Falling back to memory strategy.`)
      warned = true
    }
    activeStrategy = fallbackStrategy
  }

  const wrapMethod = <K extends keyof CacheStrategy>(method: K): CacheStrategy[K] => {
    const handler = async (...args: Parameters<NonNullable<CacheStrategy[K]>>) => {
      const fn = activeStrategy[method] as ((...methodArgs: Parameters<NonNullable<CacheStrategy[K]>>) => ReturnType<NonNullable<CacheStrategy[K]>>) | undefined
      if (!fn) {
        return undefined as Awaited<ReturnType<NonNullable<CacheStrategy[K]>>>
      }

      try {
        return await fn(...args)
      } catch (error) {
        if (error instanceof CacheDependencyUnavailableError) {
          ensureFallback(error)
          const fallbackFn = activeStrategy[method] as ((...methodArgs: Parameters<NonNullable<CacheStrategy[K]>>) => ReturnType<NonNullable<CacheStrategy[K]>>) | undefined
          if (!fallbackFn) {
            return undefined as Awaited<ReturnType<NonNullable<CacheStrategy[K]>>>
          }
          return fallbackFn(...args)
        }
        throw error
      }
    }

    return handler as CacheStrategy[K]
  }

  return {
    get: wrapMethod('get'),
    set: wrapMethod('set'),
    has: wrapMethod('has'),
    delete: wrapMethod('delete'),
    deleteByTags: wrapMethod('deleteByTags'),
    clear: wrapMethod('clear'),
    keys: wrapMethod('keys'),
    stats: wrapMethod('stats'),
    healthcheck: typeof strategy.healthcheck === 'function'
      ? async () => strategy.healthcheck!()
      : undefined,
    cleanup: typeof strategy.cleanup === 'function' ? wrapMethod('cleanup') : undefined,
    close: typeof strategy.close === 'function' ? wrapMethod('close') : undefined,
  }
}
