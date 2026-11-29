import type { CacheStrategy, CacheServiceOptions, CacheGetOptions, CacheSetOptions, CacheValue } from './types'
import { createMemoryStrategy } from './strategies/memory'
import { createRedisStrategy } from './strategies/redis'
import { createSqliteStrategy } from './strategies/sqlite'
import { createJsonFileStrategy } from './strategies/jsonfile'
import { getCurrentCacheTenant } from './tenantContext'
import { createHash } from 'node:crypto'
import { CacheDependencyUnavailableError } from './errors'
import { matchCacheKeyPattern } from './patterns'
import { parseCacheCompression, parseCacheCompressionMinBytes } from './codec'
import type { CacheCodecOptions } from './codec'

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

<<<<<<< HEAD
=======
type CacheValueRecord = CacheMetadata & { value: CacheValue }
type CacheRecordLayout =
  | { kind: 'split' }
  | { kind: 'memory'; defaultTtl?: number; peek: (key: string) => Promise<CacheValue | null> }
  | { kind: 'provider'; defaultTtl?: number }

>>>>>>> ac7b7cb1db (fix(cache): keep retained memory entries discoverable (#11110) (#11162))
type CacheStrategyName = NonNullable<CacheServiceOptions['strategy']>
const KNOWN_STRATEGIES: CacheStrategyName[] = ['memory', 'redis', 'sqlite', 'jsonfile']
const TENANT_META_KEY_PATTERN = 'tenant:*:key:meta:*'
const TENANT_META_KEY_MARKER = ':key:meta:'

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

<<<<<<< HEAD
=======
function providerEntryKey(originalKey: string, keyPrefix: string): string {
  return `${keyPrefix}${PROVIDER_ENTRY_PREFIX}${hashIdentifier(originalKey)}`
}

function isCacheValueRecord(value: CacheValue | null): value is CacheValueRecord {
  return isCacheMetadata(value) && Object.hasOwn(value, 'value')
}

>>>>>>> ac7b7cb1db (fix(cache): keep retained memory entries discoverable (#11110) (#11162))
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

<<<<<<< HEAD
function createTenantAwareWrapper(base: CacheStrategy, reportsBoundedCounters: boolean): TenantAwareCacheStrategy {
  function normalizeDeletionCount(raw: number): number {
    if (!raw) return raw
    if (!Number.isFinite(raw)) return raw
    return Math.ceil(raw / 2)
  }

  const get = async (key: string, options?: CacheGetOptions) => {
    const prefixes = resolveTenantPrefixes()
    return base.get(storageKey(key, prefixes), options)
=======
function createTenantAwareWrapper(base: CacheStrategy, layout: CacheRecordLayout): TenantAwareCacheStrategy {
  const recordPrefix = layout.kind === 'split' ? 'meta:' : PROVIDER_ENTRY_PREFIX

  function valueKey(key: string, prefixes: TenantPrefixes) {
    return layout.kind === 'split' ? storageKey(key, prefixes) : providerEntryKey(key, prefixes.keyPrefix)
  }

  function normalizeDeletionCount(raw: number): number {
    if (layout.kind !== 'split' || !raw || !Number.isFinite(raw)) return raw
    return Math.ceil(raw / 2)
  }

  async function* scanRecords(keyPrefix: string) {
    for (const physicalKey of await base.keys(`${keyPrefix}${recordPrefix}*`)) {
      const record = await (layout.kind === 'memory'
        ? layout.peek(physicalKey)
        : base.get(physicalKey, { returnExpired: true }))
      if (layout.kind === 'split' && typeof record === 'string') {
        yield { physicalKey, key: record, expiresAt: null }
        continue
      }
      if (!isCacheMetadata(record) || (layout.kind !== 'split' && !isCacheValueRecord(record))) continue
      yield { physicalKey, key: record.key, expiresAt: record.expiresAt ?? null }
    }
  }

  const get = async (key: string, options?: CacheGetOptions) => {
    const record = await base.get(valueKey(key, resolveTenantPrefixes()), options)
    if (layout.kind === 'split') return record
    return isCacheValueRecord(record) ? record.value : null
>>>>>>> ac7b7cb1db (fix(cache): keep retained memory entries discoverable (#11110) (#11162))
  }

  const set = async (key: string, value: CacheValue, options?: CacheSetOptions) => {
    const prefixes = resolveTenantPrefixes()
<<<<<<< HEAD
    const hashedTags = buildTagSet(options?.tags, prefixes, true)
=======
    const tags = buildTagSet(options?.tags, prefixes, true)
    const nextOptions: CacheSetOptions = { ...options, tags }
    if (layout.kind !== 'split') {
      const ttl = options?.ttl ?? layout.defaultTtl
      const expiresAt = ttl && (layout.kind === 'memory' || ttl > 0) ? Date.now() + ttl : null
      const entry: CacheValueRecord = { key, value, expiresAt }
      await base.set(valueKey(key, prefixes), entry, nextOptions)
      return
    }

    await base.set(valueKey(key, prefixes), value, nextOptions)
>>>>>>> ac7b7cb1db (fix(cache): keep retained memory entries discoverable (#11110) (#11162))
    const ttl = options?.ttl ?? undefined
    const nextOptions: CacheSetOptions | undefined = options
      ? { ...options, tags: hashedTags }
      : { tags: hashedTags }
    await base.set(storageKey(key, prefixes), value, nextOptions)
    const metaPayload: CacheMetadata = { key, expiresAt: ttl ? Date.now() + ttl : null }
    await base.set(metaKey(key, prefixes), metaPayload, {
      ttl,
      tags: hashedTags,
    })
  }

  const has = async (key: string) => {
    const prefixes = resolveTenantPrefixes()
    return base.has(storageKey(key, prefixes))
  }

  const del = async (key: string) => {
    const prefixes = resolveTenantPrefixes()
<<<<<<< HEAD
    const primary = await base.delete(storageKey(key, prefixes))
    await base.delete(metaKey(key, prefixes))
=======
    const primary = await base.delete(valueKey(key, prefixes))
    if (layout.kind === 'split') await base.delete(metaKey(key, prefixes))
>>>>>>> ac7b7cb1db (fix(cache): keep retained memory entries discoverable (#11110) (#11162))
    return primary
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
    const metaPattern = `${prefixes.keyPrefix}meta:*`
    const metaKeys = await base.keys(metaPattern)
    const originals: string[] = []
<<<<<<< HEAD
    for (const metaKey of metaKeys) {
      const metaValue = await base.get(metaKey, { returnExpired: true })
      if (!metaValue) continue
      const metadata = typeof metaValue === 'string' ? null : (isCacheMetadata(metaValue) ? metaValue : null)
      const original = typeof metaValue === 'string' ? metaValue : metadata?.key
      if (!original) continue
      if (pattern && !matchCacheKeyPattern(original, pattern)) continue
      originals.push(original)
=======
    for await (const { key } of scanRecords(resolveTenantPrefixes().keyPrefix)) {
      if (layout.kind === 'split' && !key) continue
      if (pattern && !matchCacheKeyPattern(key, pattern)) continue
      originals.push(key)
>>>>>>> ac7b7cb1db (fix(cache): keep retained memory entries discoverable (#11110) (#11162))
    }
    return originals
  }

  const deleteByPatternsAcrossScopes = async (patterns: string[]) => {
    const normalizedPatterns = Array.from(new Set(patterns.map((pattern) => pattern.trim()).filter(Boolean)))
    if (normalizedPatterns.length === 0) return 0

    const metaKeys = await base.keys(TENANT_META_KEY_PATTERN)
    let deleted = 0
<<<<<<< HEAD
    for (const metadataKey of metaKeys) {
      const metadataValue = await base.get(metadataKey, { returnExpired: true })
      if (!metadataValue) continue
      const metadata = typeof metadataValue === 'string'
        ? null
        : (isCacheMetadata(metadataValue) ? metadataValue : null)
      const originalKey = typeof metadataValue === 'string' ? metadataValue : metadata?.key
      if (!originalKey || !normalizedPatterns.some((pattern) => matchCacheKeyPattern(originalKey, pattern))) {
=======
    for await (const { physicalKey, key } of scanRecords('tenant:*:key:')) {
      if (layout.kind === 'split' && !key) continue
      if (!normalizedPatterns.some((pattern) => matchCacheKeyPattern(key, pattern))) continue
      if (layout.kind !== 'split') {
        if (await base.delete(physicalKey)) deleted += 1
>>>>>>> ac7b7cb1db (fix(cache): keep retained memory entries discoverable (#11110) (#11162))
        continue
      }

      const markerIndex = metadataKey.lastIndexOf(TENANT_META_KEY_MARKER)
      if (markerIndex < 0) continue
      const primaryKey = `${metadataKey.slice(0, markerIndex)}:key:k:${metadataKey.slice(markerIndex + TENANT_META_KEY_MARKER.length)}`
      if (await base.delete(primaryKey)) deleted += 1
      await base.delete(metadataKey)
    }
    return deleted
  }

  const stats = async () => {
    const prefixes = resolveTenantPrefixes()
    const metaKeys = await base.keys(`${prefixes.keyPrefix}meta:*`)
    let size = 0
    let expired = 0
    const now = Date.now()
<<<<<<< HEAD
    for (const metaKey of metaKeys) {
      const metaValue = await base.get(metaKey, { returnExpired: true })
      if (!metaValue) continue
      const metadata = typeof metaValue === 'string' ? null : (isCacheMetadata(metaValue) ? metaValue : null)
      const original = typeof metaValue === 'string' ? metaValue : metadata?.key
      if (!original) continue
      size++
      const expiresAt = metadata?.expiresAt ?? null
      if (expiresAt !== null && expiresAt <= now) expired++
    }
    // size/expired stay tenant-scoped (derived from this tenant's meta keys).
    // Only memory-backed strategies track the process-global bound counters, so
    // skip the extra base.stats() round-trip for redis/sqlite/jsonfile and omit
    // the optional fields (the stats() contract marks them optional). Keyed off
    // the configured strategy: a backend degraded to the memory fallback
    // intentionally does not surface these diagnostics.
    if (!reportsBoundedCounters) {
=======
    for await (const { key, expiresAt } of scanRecords(resolveTenantPrefixes().keyPrefix)) {
      if (layout.kind === 'split' && !key) continue
      size++
      if (expiresAt !== null && (layout.kind === 'memory' ? expiresAt < now : expiresAt <= now)) expired++
    }
    if (layout.kind !== 'memory') {
>>>>>>> ac7b7cb1db (fix(cache): keep retained memory entries discoverable (#11110) (#11162))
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

  const envTtl = process.env.CACHE_TTL
  const parsedEnvTtl = envTtl ? Number.parseInt(envTtl, 10) : undefined
<<<<<<< HEAD
  const defaultTtl = options?.defaultTtl ?? (typeof parsedEnvTtl === 'number' && Number.isFinite(parsedEnvTtl) ? parsedEnvTtl : undefined)
=======
  return options?.defaultTtl ?? (typeof parsedEnvTtl === 'number' && Number.isFinite(parsedEnvTtl) ? parsedEnvTtl : undefined)
}

function resolveCodecOptions(options?: CacheServiceOptions): CacheCodecOptions {
  return {
    compression: options?.compression ?? parseCacheCompression(process.env.CACHE_COMPRESSION),
    compressionMinBytes: options?.compressionMinBytes ?? parseCacheCompressionMinBytes(process.env.CACHE_COMPRESSION_MIN_BYTES),
  }
}

function createProviderTenantAwareStrategy(provider: ResolvedCacheProvider, options?: CacheServiceOptions): TenantAwareCacheStrategy {
  const context = createCacheProviderHostContext(provider, {
    defaultTtl: resolveDefaultTtl(options),
    codec: resolveCodecOptions(options),
  })
  const lazyStrategy = createLazyProviderStrategy(
    provider,
    context,
    resolveProviderConnectTimeoutMs(),
    resolveProviderRetryCooldownMs(),
  )
  return createTenantAwareWrapper(lazyStrategy, { kind: 'provider', defaultTtl: context.defaultTtl })
}

function createTenantAwareStrategyForSelection(
  selection: EffectiveCacheSelection,
  options?: CacheServiceOptions,
): TenantAwareCacheStrategy {
  if (selection.kind === 'provider') return createProviderTenantAwareStrategy(selection.provider, options)
  return createStockTenantAwareStrategy(selection.strategy, options)
}

function createConfiguredTenantAwareStrategy(options?: CacheServiceOptions): TenantAwareCacheStrategy {
  return createTenantAwareStrategyForSelection(resolveEffectiveSelection(options), options)
}

function createMemoryTenantAwareStrategy(defaultTtl?: number, maxEntries?: number): TenantAwareCacheStrategy {
  const base = stockProviderFactories.memory({ defaultTtl, maxEntries, codecOptions: {} })
  return createTenantAwareWrapper(base, { kind: 'memory', defaultTtl, peek: base.peek })
}

function createStockTenantAwareStrategy(strategyType: CacheStrategyName, options?: CacheServiceOptions): TenantAwareCacheStrategy {
  const defaultTtl = resolveDefaultTtl(options)
>>>>>>> ac7b7cb1db (fix(cache): keep retained memory entries discoverable (#11110) (#11162))

  const envMaxEntries = process.env.CACHE_MEMORY_MAX_ENTRIES
  const parsedEnvMaxEntries = envMaxEntries ? Number.parseInt(envMaxEntries, 10) : undefined
  const maxEntries = options?.maxEntries ?? (typeof parsedEnvMaxEntries === 'number' && Number.isFinite(parsedEnvMaxEntries) ? parsedEnvMaxEntries : undefined)

<<<<<<< HEAD
  const codecOptions: CacheCodecOptions = {
    compression: options?.compression ?? parseCacheCompression(process.env.CACHE_COMPRESSION),
    compressionMinBytes: options?.compressionMinBytes ?? parseCacheCompressionMinBytes(process.env.CACHE_COMPRESSION_MIN_BYTES),
  }

  const baseStrategy = createStrategyForType(strategyType, options, defaultTtl, maxEntries, codecOptions)
  const resilientStrategy = withDependencyFallback(baseStrategy, strategyType, defaultTtl, maxEntries)
  const reportsBoundedCounters = strategyType === 'memory'

  return createTenantAwareWrapper(resilientStrategy, reportsBoundedCounters)
=======
  const codecOptions = resolveCodecOptions(options)
  if (!isCacheStrategyName(strategyType) || strategyType === 'memory') {
    return createMemoryTenantAwareStrategy(defaultTtl, maxEntries)
  }

  const createStrategy = stockProviderFactories[strategyType]
  const baseStrategy = createStrategy({ options, defaultTtl, maxEntries, codecOptions })
  const strategy = createTenantAwareWrapper(baseStrategy, { kind: 'split' })
  return withDependencyFallback(strategy, defaultTtl, maxEntries)
>>>>>>> ac7b7cb1db (fix(cache): keep retained memory entries discoverable (#11110) (#11162))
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
 * - CACHE_COMPRESSION: 'off' | 'zstd' | 'gzip' value compression for redis/sqlite (default: 'off')
 * - CACHE_COMPRESSION_MIN_BYTES: smallest serialized entry that gets compressed (default: 1024)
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

<<<<<<< HEAD
function createStrategyForType(strategyType: CacheStrategyName, options?: CacheServiceOptions, defaultTtl?: number, maxEntries?: number, codecOptions?: CacheCodecOptions): CacheStrategy {
  switch (strategyType) {
    case 'redis':
      return createRedisStrategy(options?.redisUrl, { defaultTtl, ...codecOptions })
    case 'sqlite':
      return createSqliteStrategy(options?.sqlitePath, { defaultTtl, ...codecOptions })
    case 'jsonfile':
      return createJsonFileStrategy(options?.jsonFilePath, { defaultTtl })
    case 'memory':
    default:
      return createMemoryStrategy({ defaultTtl, maxEntries })
  }
}
=======
type StockFactoryOptions = {
  defaultTtl?: number
  maxEntries?: number
  codecOptions: CacheCodecOptions
  options?: CacheServiceOptions
}

/** Stock npm factories are available even to synchronous pre-bootstrap callers. */
const stockProviderFactories = {
  memory: ({ defaultTtl, maxEntries }) => createMemoryStrategy({ defaultTtl, maxEntries }),
  redis: ({ defaultTtl, codecOptions, options }) => createRedisStrategy(options?.redisUrl, { defaultTtl, ...codecOptions }),
  sqlite: ({ defaultTtl, codecOptions, options }) => createSqliteStrategy(options?.sqlitePath, { defaultTtl, ...codecOptions }),
  jsonfile: ({ defaultTtl, options }) => createJsonFileStrategy(options?.jsonFilePath, { defaultTtl }),
} satisfies Record<CacheStrategyName, (config: StockFactoryOptions) => CacheStrategy>
>>>>>>> ac7b7cb1db (fix(cache): keep retained memory entries discoverable (#11110) (#11162))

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

function withDependencyFallback(strategy: TenantAwareCacheStrategy, defaultTtl?: number, maxEntries?: number): TenantAwareCacheStrategy {
  let activeStrategy = strategy
  let fallbackStrategy: TenantAwareCacheStrategy | null = null
  let warned = false

  const ensureFallback = (error: CacheDependencyUnavailableError) => {
    if (!fallbackStrategy) {
<<<<<<< HEAD
      fallbackStrategy = createMemoryStrategy({ defaultTtl, maxEntries })
=======
      fallbackStrategy = createMemoryTenantAwareStrategy(defaultTtl, maxEntries)
>>>>>>> ac7b7cb1db (fix(cache): keep retained memory entries discoverable (#11110) (#11162))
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

  const wrapMethod = <K extends keyof TenantAwareCacheStrategy>(method: K): TenantAwareCacheStrategy[K] => {
    type Method = NonNullable<TenantAwareCacheStrategy[K]>
    const handler = async (...args: Parameters<Method>) => {
      const fn = activeStrategy[method] as ((...methodArgs: Parameters<Method>) => ReturnType<Method>) | undefined
      if (!fn) {
        return undefined as Awaited<ReturnType<Method>>
      }

      try {
        return await fn(...args)
      } catch (error) {
        if (error instanceof CacheDependencyUnavailableError) {
          ensureFallback(error)
          const fallbackFn = activeStrategy[method] as typeof fn
          if (!fallbackFn) {
            return undefined as Awaited<ReturnType<Method>>
          }
          return fallbackFn(...args)
        }
        throw error
      }
    }

    return handler as TenantAwareCacheStrategy[K]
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
    deleteByPatternsAcrossScopes: wrapMethod('deleteByPatternsAcrossScopes'),
    healthcheck: typeof strategy.healthcheck === 'function'
      ? async () => strategy.healthcheck!()
      : undefined,
    cleanup: typeof strategy.cleanup === 'function' ? wrapMethod('cleanup') : undefined,
    close: typeof strategy.close === 'function' ? wrapMethod('close') : undefined,
  }
}
