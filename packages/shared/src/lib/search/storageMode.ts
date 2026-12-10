import { LEGACY_SHADOW_STORAGE_MODE_TTL_MS } from '@open-mercato/search-token-provider-postgres'
import {
  getActiveSearchTokenProvider,
  type SearchTokenProbeExecutor,
  type SearchTokenStorageMode,
} from './tokenProvider'

export { LEGACY_SHADOW_STORAGE_MODE_TTL_MS }
export type { SearchTokenStorageMode }
export type SearchTokenStorageModeExecutor = SearchTokenProbeExecutor

/**
 * Returns true when a PostgreSQL error indicates a live schema flip between
 * `legacy_v1_with_shadow` (`text` hash/entity_type/field) and `compact_v2`
 * (`bigint`/`uuid`/`smallint`), warranting cache invalidation and a single retry.
 */
export function isSearchTokenSchemaMismatchError(
  error: unknown,
  cachedMode?: SearchTokenStorageMode,
): boolean {
  return getActiveSearchTokenProvider().isSchemaMismatchError(error, cachedMode)
}

export function invalidateSearchTokenStorageModeCache(): void {
  getActiveSearchTokenProvider().invalidateStorageModeCache()
}

/**
 * Invalidates storage-mode, dictionary, and presence caches together on swap or
 * schema-mismatch recovery so the process converges cleanly to the new table layout.
 */
export function invalidateAllSearchTokenSchemaCaches(): void {
  getActiveSearchTokenProvider().invalidateAllSchemaCaches()
}

/** Test-only override for unit tests using mock/dummy Kysely drivers. */
export function setSearchTokenStorageModeForTests(mode: SearchTokenStorageMode | null): void {
  getActiveSearchTokenProvider().setStorageModeForTests(mode)
}

export async function detectSearchTokenStorageMode(
  db: SearchTokenStorageModeExecutor,
  options?: { forceRefresh?: boolean },
): Promise<SearchTokenStorageMode> {
  return getActiveSearchTokenProvider().detectStorageMode(db, options)
}

/**
 * Executes a `search_tokens` operation with transparent single-retry recovery when a
 * concurrent `search-tokens:swap` flips the active table schema under a cached mode.
 */
export async function withSearchTokenStorageModeRetry<T>(
  db: SearchTokenStorageModeExecutor,
  operation: (mode: SearchTokenStorageMode) => Promise<T>,
): Promise<T> {
  return getActiveSearchTokenProvider().withStorageModeRetry(db, operation)
}
