import { sql, type QueryExecutorProvider } from 'kysely'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { clearSearchTokenPresenceCache } from './availability'
import { warnDeprecatedSearchConfigForCompactV2 } from './config'
import { clearSearchTokenDictionaryCache } from './dictionary'

const logger = createLogger('search').child({ component: 'storage-mode' })

export type SearchTokenStorageMode = 'compact_v2' | 'legacy_v1_with_shadow' | 'legacy_v1'

export const LEGACY_SHADOW_STORAGE_MODE_TTL_MS = 5_000

const STORAGE_MODE_CACHE_KEY = Symbol.for('@open-mercato/shared/search-token-storage-mode-cache')

const SCHEMA_MISMATCH_PG_CODES = new Set(['42883', '42703', '42804'])

type StorageModeCacheEntry = {
  mode: SearchTokenStorageMode
  expiresAt: number
}

type GlobalStorageModeState = {
  entry: StorageModeCacheEntry | null
  testOverride: SearchTokenStorageMode | null
}

export type SearchTokenStorageModeExecutor = Partial<QueryExecutorProvider> & { isTransaction?: boolean }

function hasQueryExecutor(
  db: SearchTokenStorageModeExecutor | null | undefined,
): db is QueryExecutorProvider & { isTransaction?: boolean } {
  return typeof db?.getExecutor === 'function'
}

function getStorageModeState(): GlobalStorageModeState {
  const g = globalThis as Record<symbol, unknown>
  let state = g[STORAGE_MODE_CACHE_KEY] as GlobalStorageModeState | undefined
  if (!state) {
    state = { entry: null, testOverride: null }
    g[STORAGE_MODE_CACHE_KEY] = state
  }
  return state
}

function readPgErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null
  const direct = (error as { code?: unknown }).code
  if (typeof direct === 'string' && direct.length > 0) return direct
  const cause = (error as { cause?: unknown }).cause
  if (cause && typeof cause === 'object') {
    const nested = (cause as { code?: unknown }).code
    if (typeof nested === 'string' && nested.length > 0) return nested
  }
  return null
}

/**
 * Returns true when a PostgreSQL error indicates a live schema flip between
 * `legacy_v1_with_shadow` (`text` hash/entity_type/field) and `compact_v2`
 * (`bigint`/`uuid`/`smallint`), warranting cache invalidation and a single retry.
 */
export function isSearchTokenSchemaMismatchError(
  error: unknown,
  cachedMode?: SearchTokenStorageMode,
): boolean {
  const code = readPgErrorCode(error)
  if (code === null) return false
  if (SCHEMA_MISMATCH_PG_CODES.has(code)) return true
  // Invalid text representation (`22P02`) occurs when a legacy query sends `text`
  // hashes/entity_types/fields against a table that just swapped to `compact_v2`
  // (`bigint`/`smallint`/`uuid`). When already in `compact_v2`, `22P02` reflects a
  // caller/query input error (e.g. malformed UUID), not a schema flip.
  if (code === '22P02' && cachedMode !== 'compact_v2') return true
  // During `legacy_v1_with_shadow`, a concurrent `search-tokens:swap` renames
  // `search_tokens_v2` -> `search_tokens`, so an in-flight dual-write/delete sees 42P01.
  if (code === '42P01' && cachedMode === 'legacy_v1_with_shadow') return true
  return false
}

export function invalidateSearchTokenStorageModeCache(): void {
  getStorageModeState().entry = null
}

/**
 * Invalidates storage-mode, dictionary, and presence caches together on swap or
 * schema-mismatch recovery so the process converges cleanly to the new table layout.
 */
export function invalidateAllSearchTokenSchemaCaches(): void {
  invalidateSearchTokenStorageModeCache()
  clearSearchTokenDictionaryCache()
  clearSearchTokenPresenceCache()
}

/** Test-only override for unit tests using mock/dummy Kysely drivers. */
export function setSearchTokenStorageModeForTests(mode: SearchTokenStorageMode | null): void {
  const state = getStorageModeState()
  state.testOverride = mode
  state.entry = null
}

export async function detectSearchTokenStorageMode(
  db: SearchTokenStorageModeExecutor,
  options?: { forceRefresh?: boolean },
): Promise<SearchTokenStorageMode> {
  const state = getStorageModeState()
  if (state.testOverride !== null) {
    if (state.testOverride === 'compact_v2') warnDeprecatedSearchConfigForCompactV2()
    return state.testOverride
  }

  const now = Date.now()
  if (!options?.forceRefresh && state.entry && state.entry.expiresAt > now) {
    return state.entry.mode
  }

  if (!hasQueryExecutor(db)) {
    // Non-Postgres / partial mock Kysely objects used in unit tests default to compact_v2.
    return 'compact_v2'
  }

  let mode: SearchTokenStorageMode = 'compact_v2'
  let observedTableType = false
  try {
    const probe = await sql<{
      token_hash_type: string | null
      has_shadow: boolean
    }>`
      select
        (
          select pg_catalog.format_type(a.atttypid, a.atttypmod)
          from pg_catalog.pg_class c
          join pg_catalog.pg_namespace n on n.oid = c.relnamespace
          join pg_catalog.pg_attribute a on a.attrelid = c.oid
          where n.nspname = current_schema()
            and c.relname = 'search_tokens'
            and c.relkind in ('r', 'p')
            and a.attname = 'token_hash'
            and not a.attisdropped
          limit 1
        ) as token_hash_type,
        exists (
          select 1
          from pg_catalog.pg_class c
          join pg_catalog.pg_namespace n on n.oid = c.relnamespace
          where n.nspname = current_schema()
            and c.relname = 'search_tokens_v2'
            and c.relkind in ('r', 'p')
        ) as has_shadow
    `.execute(db)

    const row = probe.rows[0]
    if (row?.token_hash_type === 'bigint') {
      mode = 'compact_v2'
      observedTableType = true
    } else if (row?.token_hash_type === 'text') {
      mode = row.has_shadow ? 'legacy_v1_with_shadow' : 'legacy_v1'
      observedTableType = true
    } else {
      // No rows returned (e.g. unit-test DummyDriver or pre-migration empty DB) — do not pin POSITIVE_INFINITY.
      return 'compact_v2'
    }
  } catch (error) {
    const inTransaction = db.isTransaction === true
    logger.warn(
      inTransaction
        ? 'Failed to probe search_tokens storage mode inside transaction; rethrowing'
        : 'Failed to probe search_tokens storage mode; defaulting to compact_v2',
      { err: error },
    )
    try {
      reportTelemetryError(error, {
        module: 'search',
        code: 'search.storage_mode_probe_failed',
      })
    } catch {
      // Telemetry faults must never mask database errors or break the fallback return.
    }
    if (inTransaction) throw error
    return 'compact_v2'
  }

  if (observedTableType) {
    const expiresAt = mode === 'compact_v2'
      ? Number.POSITIVE_INFINITY
      : now + LEGACY_SHADOW_STORAGE_MODE_TTL_MS
    state.entry = { mode, expiresAt }
  }

  if (mode === 'compact_v2') {
    warnDeprecatedSearchConfigForCompactV2()
  }

  return mode
}

/**
 * Executes a `search_tokens` operation with transparent single-retry recovery when a
 * concurrent `search-tokens:swap` flips the active table schema under a cached mode.
 */
export async function withSearchTokenStorageModeRetry<T>(
  db: SearchTokenStorageModeExecutor,
  operation: (mode: SearchTokenStorageMode) => Promise<T>,
): Promise<T> {
  const mode = await detectSearchTokenStorageMode(db)
  try {
    return await operation(mode)
  } catch (error) {
    if (!isSearchTokenSchemaMismatchError(error, mode)) throw error
    if (db.isTransaction) {
      invalidateAllSearchTokenSchemaCaches()
      throw error
    }
    const nextMode = await detectSearchTokenStorageMode(db, { forceRefresh: true })
    if (nextMode === mode) throw error
    clearSearchTokenDictionaryCache()
    clearSearchTokenPresenceCache()
    return operation(nextMode)
  }
}
