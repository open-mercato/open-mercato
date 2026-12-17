import type { ResolvedCacheProvider } from './provider'

export type { CacheEntry, CacheGetOptions, CacheOptions, CacheSetOptions, CacheStrategy, CacheValue } from '@open-mercato/cache-provider-kit'

export type CacheObservedOperation = 'get' | 'set' | 'delete' | 'delete_by_tags'

export type CacheOperationOutcome = 'hit' | 'miss' | 'ok' | 'error'

export type CacheOperationEvent = {
  op: CacheObservedOperation
  outcome: CacheOperationOutcome
  strategy: string
  durationMs: number
}

export type CacheFallbackChangeEvent = {
  strategy: string
  active: boolean
}

export type CacheOperationObserver = {
  /**
   * Optional cheap gate checked before timing an operation. When omitted, the
   * observer is treated as enabled; when returning `false`, timing and
   * `onOperation` calls are skipped for that operation.
   */
  isEnabled?(): boolean
  onOperation(event: CacheOperationEvent): void
  onFallbackChange?(event: CacheFallbackChangeEvent): void
}

export type CacheRecordSealer = {
  seal(tenantId: string, plaintext: string): Promise<string | null>
  open(tenantId: string, ciphertext: string): Promise<string | null>
}

/**
 * A persistent fill that was not sealed (and so not stored) or a sealed record
 * that could not be opened (and so became a miss). Carries no keys, tenant ids
 * or values; `error` is set only when the sealer threw.
 */
export type CacheSealingIssue = {
  operation: 'seal' | 'open'
  reason: 'unscoped' | 'key_unavailable' | 'too_large' | 'unreadable' | 'error'
  strategy: string
  error?: unknown
}

export type CacheServiceOptions = {
  strategy?: 'memory' | 'redis' | 'sqlite' | 'jsonfile'
  /**
   * Explicitly resolved npm cache provider (see `@open-mercato/cache/provider`).
   * Takes precedence over the ambient `CACHE_PROVIDER` selection; combining it
   * with an explicit `strategy` is a `conflicting_selection` error.
   */
  provider?: ResolvedCacheProvider
  redisUrl?: string
  sqlitePath?: string
  jsonFilePath?: string
  defaultTtl?: number
  /**
   * Upper bound on retained logical entries across all scopes for the in-memory
   * strategy, including the dependency fallback. Each value and its lookup
   * metadata use one LRU slot and count as one eviction. Defaults to
   * `CACHE_MEMORY_MAX_ENTRIES` or 50,000; a non-positive value disables the cap.
   */
  maxEntries?: number
  /**
   * Value compression for the redis and sqlite strategies. Falls back to
   * `CACHE_COMPRESSION`, then `off`. Reads detect the stored format, so
   * entries written under any setting stay readable.
   */
  compression?: 'off' | 'zstd' | 'gzip'
  /**
   * Smallest serialized entry, in bytes, that gets compressed. Falls back to
   * `CACHE_COMPRESSION_MIN_BYTES`, then 1024.
   */
  compressionMinBytes?: number
  /**
   * Optional exception-safe observer notified once per caller-level cache
   * operation (`get`, `set`, `delete`, `delete_by_tags`) and on dependency
   * fallback transitions. When omitted, no timing or observer overhead is
   * incurred.
   */
  observer?: CacheOperationObserver
  recordSealer?: CacheRecordSealer
  /**
   * Logical key patterns (`*` / `?` globs) that keep the legacy, unsealed format
   * when written with no cache tenant while `CACHE_PERSISTENCE_ENCRYPTION_MODE`
   * is `write`. Other unscoped writes are skipped. List only callers whose
   * values carry no personal or tenant business data.
   */
  unsealedGlobalKeyPatterns?: string[]
  /**
   * Called for every skipped seal and failed open on a persistent backend while
   * `CACHE_PERSISTENCE_ENCRYPTION_MODE` is not `off`. Never gated by the
   * observer; a throwing hook is ignored.
   */
  onSealingIssue?(issue: CacheSealingIssue): void
}
