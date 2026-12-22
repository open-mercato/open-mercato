import { sql, type QueryExecutorProvider } from 'kysely'
import { isTransactionalExecutor } from './locks'
import type {
  SearchTokenHostCallbacks,
  SearchTokenProbeExecutor,
  SearchTokenStorageMode,
} from './types'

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

function hasQueryExecutor(
  db: SearchTokenProbeExecutor | null | undefined,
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

export function isSchemaMismatchError(
  error: unknown,
  cachedMode?: SearchTokenStorageMode,
): boolean {
  const code = readPgErrorCode(error)
  if (code === null) return false
  if (SCHEMA_MISMATCH_PG_CODES.has(code)) return true
  if (code === '22P02' && cachedMode !== 'compact_v2') return true
  if (code === '42P01' && cachedMode === 'legacy_v1_with_shadow') return true
  return false
}

export function invalidateStorageModeCache(): void {
  getStorageModeState().entry = null
}

export function setStorageModeForTests(mode: SearchTokenStorageMode | null): void {
  const state = getStorageModeState()
  state.testOverride = mode
  state.entry = null
}

export function createPostgresStorageModeService(
  host: SearchTokenHostCallbacks,
  caches: {
    invalidateDictionaryCache: () => void
    invalidatePresenceCache: () => void
  },
) {
  const invalidateAllSchemaCaches = (): void => {
    invalidateStorageModeCache()
    caches.invalidateDictionaryCache()
    caches.invalidatePresenceCache()
  }

  const detectStorageMode = async (
    db: SearchTokenProbeExecutor,
    options?: { forceRefresh?: boolean; inCallerTx?: boolean },
  ): Promise<SearchTokenStorageMode> => {
    const state = getStorageModeState()
    if (state.testOverride !== null) {
      if (state.testOverride === 'compact_v2') host.onCompactV2Detected?.()
      return state.testOverride
    }

    const now = Date.now()
    if (!options?.forceRefresh && state.entry && state.entry.expiresAt > now) {
      return state.entry.mode
    }

    if (!hasQueryExecutor(db)) {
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
        return 'compact_v2'
      }
    } catch (error) {
      const inTransaction = options?.inCallerTx === true || isTransactionalExecutor(db)
      host.logger.warn(
        inTransaction
          ? 'Failed to probe search_tokens storage mode inside transaction; rethrowing'
          : 'Failed to probe search_tokens storage mode; defaulting to compact_v2',
        { err: error },
      )
      try {
        host.reportError(error, {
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
      host.onCompactV2Detected?.()
    }

    return mode
  }

  const withStorageModeRetry = async <T>(
    db: SearchTokenProbeExecutor,
    operation: (mode: SearchTokenStorageMode) => Promise<T>,
    options?: { inCallerTx?: boolean },
  ): Promise<T> => {
    const inTransaction = options?.inCallerTx === true || isTransactionalExecutor(db)
    const mode = await detectStorageMode(db, inTransaction ? { inCallerTx: true } : undefined)
    try {
      return await operation(mode)
    } catch (error) {
      if (!isSchemaMismatchError(error, mode)) throw error
      if (inTransaction) {
        invalidateAllSchemaCaches()
        throw error
      }
      const nextMode = await detectStorageMode(db, { forceRefresh: true })
      if (nextMode === mode) throw error
      caches.invalidateDictionaryCache()
      caches.invalidatePresenceCache()
      return operation(nextMode)
    }
  }

  return {
    detectStorageMode,
    isSchemaMismatchError,
    withStorageModeRetry,
    invalidateStorageModeCache,
    invalidateAllSchemaCaches,
    setStorageModeForTests,
  }
}
