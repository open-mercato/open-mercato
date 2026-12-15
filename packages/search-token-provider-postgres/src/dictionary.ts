import type { Kysely } from 'kysely'
import { isTransactionalExecutor } from './locks'
import type {
  SearchTokenDbExecutor,
  SearchTokenDictionaryKind,
  SearchTokenHostCallbacks,
} from './types'

export const SEARCH_TOKEN_DICTIONARY_MAX_ID = 32_767
export const SEARCH_TOKEN_DICTIONARY_WARN_THRESHOLD = 25_000
export const SEARCH_TOKEN_FIELD_DICTIONARY_MAX_ID = 2_147_483_647
export const SEARCH_TOKEN_FIELD_DICTIONARY_WARN_THRESHOLD = 1_500_000_000

export function getSearchTokenDictionaryCapacity(kind: SearchTokenDictionaryKind): {
  maxId: number
  warnThreshold: number
  sqlType: 'smallint' | 'integer'
} {
  if (kind === 'field') {
    return {
      maxId: SEARCH_TOKEN_FIELD_DICTIONARY_MAX_ID,
      warnThreshold: SEARCH_TOKEN_FIELD_DICTIONARY_WARN_THRESHOLD,
      sqlType: 'integer',
    }
  }
  return {
    maxId: SEARCH_TOKEN_DICTIONARY_MAX_ID,
    warnThreshold: SEARCH_TOKEN_DICTIONARY_WARN_THRESHOLD,
    sqlType: 'smallint',
  }
}

const DICTIONARY_CACHE_KEY = Symbol.for('@open-mercato/shared/search-token-dictionary-cache')
const DICTIONARY_NEGATIVE_CACHE_TTL_MS = 5_000
const DICTIONARY_NEGATIVE_CACHE_MAX_ENTRIES = 4_096

export class SearchTokenDictionaryOverflowError extends Error {
  readonly code = 'SEARCH_TOKEN_DICTIONARY_OVERFLOW'
  readonly dictionaryKind: SearchTokenDictionaryKind

  constructor(kind: SearchTokenDictionaryKind, cause?: unknown) {
    const { maxId, sqlType } = getSearchTokenDictionaryCapacity(kind)
    super(
      `[internal] Search token ${kind} dictionary exceeded ${sqlType} capacity (${maxId})`,
      cause !== undefined ? { cause } : undefined,
    )
    this.name = 'SearchTokenDictionaryOverflowError'
    this.dictionaryKind = kind
  }
}

type DictionaryTableName = 'search_token_entity_types' | 'search_token_fields'

type DictionaryBucket = {
  byName: Map<string, number>
  byId: Map<number, string>
  missingUntil: Map<string, number>
}

type GlobalDictionaryCacheState = {
  entity_type: DictionaryBucket
  field: DictionaryBucket
  warnedCapacity: Set<SearchTokenDictionaryKind>
}

type DictionaryTableSchema = {
  id: number
  name: string
}

export type SearchTokenDictionaryDatabase = {
  search_token_entity_types: DictionaryTableSchema
  search_token_fields: DictionaryTableSchema
}

function asDictionaryDb(db: SearchTokenDbExecutor): Kysely<SearchTokenDictionaryDatabase> {
  return db as unknown as Kysely<SearchTokenDictionaryDatabase>
}

function getDictionaryCacheState(): GlobalDictionaryCacheState {
  const g = globalThis as Record<symbol, unknown>
  let state = g[DICTIONARY_CACHE_KEY] as GlobalDictionaryCacheState | undefined
  if (!state) {
    state = {
      entity_type: { byName: new Map<string, number>(), byId: new Map<number, string>(), missingUntil: new Map<string, number>() },
      field: { byName: new Map<string, number>(), byId: new Map<number, string>(), missingUntil: new Map<string, number>() },
      warnedCapacity: new Set<SearchTokenDictionaryKind>(),
    }
    g[DICTIONARY_CACHE_KEY] = state
  }
  return state
}

function tableNameForKind(kind: SearchTokenDictionaryKind): DictionaryTableName {
  return kind === 'entity_type' ? 'search_token_entity_types' : 'search_token_fields'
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

function isPgSmallintOverflowError(error: unknown): boolean {
  const code = readPgErrorCode(error)
  return code === '22003' || code === '2200H'
}

function normalizeNames(names: Iterable<string>): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of names) {
    if (typeof raw !== 'string' || raw.length === 0) continue
    if (!seen.has(raw)) {
      seen.add(raw)
      result.push(raw)
    }
  }
  return result
}

export function clearDictionaryCache(): void {
  const state = getDictionaryCacheState()
  state.entity_type.byName.clear()
  state.entity_type.byId.clear()
  state.entity_type.missingUntil.clear()
  state.field.byName.clear()
  state.field.byId.clear()
  state.field.missingUntil.clear()
  state.warnedCapacity.clear()
}

export function createPostgresDictionaryService(host: SearchTokenHostCallbacks) {
  const safeReportDictionaryError = (
    error: unknown,
    attributes: Record<string, string | number | boolean>,
  ): void => {
    try {
      host.reportError(error, {
        module: 'search',
        code: 'search.dictionary_overflow',
        attributes,
      })
    } catch {
      // Telemetry faults must never mask domain errors or fallback paths.
    }
  }

  const recordEntry = (
    kind: SearchTokenDictionaryKind,
    name: string,
    rawId: number | string,
    cacheEntry = true,
  ): number => {
    const { maxId, warnThreshold, sqlType } = getSearchTokenDictionaryCapacity(kind)
    const id = typeof rawId === 'number' ? rawId : Number(rawId)
    if (!Number.isInteger(id) || id < 1 || id > maxId) {
      const err = new SearchTokenDictionaryOverflowError(kind)
      safeReportDictionaryError(err, { kind, id })
      throw err
    }
    const state = getDictionaryCacheState()
    const bucket = state[kind]
    bucket.missingUntil.delete(name)
    if (cacheEntry) {
      bucket.byName.set(name, id)
      bucket.byId.set(id, name)
    }

    if (id >= warnThreshold && !state.warnedCapacity.has(kind)) {
      state.warnedCapacity.add(kind)
      host.logger.warn(`Search token dictionary approaching ${sqlType} capacity`, {
        kind,
        highestId: id,
        maxCapacity: maxId,
        warnThreshold,
      })
    }
    return id
  }

  const lookupDictionaryIds = async (
    db: SearchTokenDbExecutor,
    kind: SearchTokenDictionaryKind,
    names: Iterable<string>,
    options?: { bypassNegativeCache?: boolean; inCallerTx?: boolean },
  ): Promise<Map<string, number>> => {
    const normalized = normalizeNames(names)
    const resolved = new Map<string, number>()
    if (!normalized.length) return resolved

    const bucket = getDictionaryCacheState()[kind]
    const transactional = options?.inCallerTx === true || isTransactionalExecutor(db)
    const useNegativeCache = !transactional && !options?.bypassNegativeCache
    const now = useNegativeCache ? Date.now() : 0
    const missing: string[] = []
    for (const name of normalized) {
      const cached = bucket.byName.get(name)
      if (cached !== undefined) {
        resolved.set(name, cached)
        continue
      }
      if (useNegativeCache) {
        const expiresAt = bucket.missingUntil.get(name)
        if (expiresAt !== undefined) {
          if (expiresAt > now) continue
          bucket.missingUntil.delete(name)
        }
      }
      missing.push(name)
    }

    if (!missing.length) return resolved

    const cacheEntry = !transactional
    const rows = await asDictionaryDb(db)
      .selectFrom(tableNameForKind(kind))
      .select(['id', 'name'])
      .where('name', 'in', missing)
      .execute()

    for (const row of rows) {
      if (typeof row?.name !== 'string') continue
      const id = recordEntry(kind, row.name, row.id, cacheEntry)
      resolved.set(row.name, id)
    }

    if (useNegativeCache) {
      const expiresAt = now + DICTIONARY_NEGATIVE_CACHE_TTL_MS
      for (const name of missing) {
        if (resolved.has(name)) continue
        if (bucket.missingUntil.size >= DICTIONARY_NEGATIVE_CACHE_MAX_ENTRIES && !bucket.missingUntil.has(name)) {
          bucket.missingUntil.clear()
        }
        bucket.missingUntil.set(name, expiresAt)
      }
    }

    return resolved
  }

  const ensureDictionaryIds = async (
    db: SearchTokenDbExecutor,
    kind: SearchTokenDictionaryKind,
    names: Iterable<string>,
    options?: { inCallerTx?: boolean },
  ): Promise<Map<string, number>> => {
    const normalized = normalizeNames(names)
    const resolved = await lookupDictionaryIds(db, kind, normalized, {
      bypassNegativeCache: true,
      inCallerTx: options?.inCallerTx,
    })
    const missing = normalized
      .filter((name) => !resolved.has(name))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    if (!missing.length) return resolved

    const tableName = tableNameForKind(kind)
    const typedDb = asDictionaryDb(db)
    const cacheEntry = !(options?.inCallerTx === true || isTransactionalExecutor(db))
    try {
      await typedDb
        .insertInto(tableName)
        .values(missing.map((name) => ({ name }) as unknown as DictionaryTableSchema))
        .onConflict((oc) => oc.column('name').doNothing())
        .execute()
    } catch (error) {
      if (isPgSmallintOverflowError(error)) {
        const overflowErr = new SearchTokenDictionaryOverflowError(kind, error)
        safeReportDictionaryError(overflowErr, { kind })
        throw overflowErr
      }
      throw error
    }

    const rows = await typedDb
      .selectFrom(tableName)
      .select(['id', 'name'])
      .where('name', 'in', missing)
      .execute()

    for (const row of rows) {
      if (typeof row?.name !== 'string') continue
      const id = recordEntry(kind, row.name, row.id, cacheEntry)
      resolved.set(row.name, id)
    }

    for (const name of missing) {
      if (!resolved.has(name)) {
        throw new Error(`[internal] Failed to resolve search token ${kind} dictionary id for "${name}"`)
      }
    }

    return resolved
  }

  const lookupEntityTypeIds = (
    db: SearchTokenDbExecutor,
    entityTypes: Iterable<string>,
    options?: { inCallerTx?: boolean },
  ): Promise<Map<string, number>> => lookupDictionaryIds(db, 'entity_type', entityTypes, options)

  const lookupEntityTypeId = async (
    db: SearchTokenDbExecutor,
    entityType: string,
    options?: { bypassNegativeCache?: boolean; inCallerTx?: boolean },
  ): Promise<number | null> => {
    if (!entityType) return null
    const resolved = await lookupDictionaryIds(db, 'entity_type', [entityType], options)
    return resolved.get(entityType) ?? null
  }

  const lookupEntityTypeNamesById = async (
    db: SearchTokenDbExecutor,
    ids: Iterable<number>,
    options?: { inCallerTx?: boolean },
  ): Promise<Map<number, string>> => {
    const uniqueIds = Array.from(new Set(
      Array.from(ids).filter((id) => Number.isInteger(id) && id > 0),
    ))
    const resolved = new Map<number, string>()
    if (!uniqueIds.length) return resolved

    const bucket = getDictionaryCacheState().entity_type
    const missing: number[] = []
    for (const id of uniqueIds) {
      const cached = bucket.byId.get(id)
      if (cached !== undefined) resolved.set(id, cached)
      else missing.push(id)
    }

    if (!missing.length) return resolved

    const cacheEntry = !(options?.inCallerTx === true || isTransactionalExecutor(db))
    const rows = await asDictionaryDb(db)
      .selectFrom('search_token_entity_types')
      .select(['id', 'name'])
      .where('id', 'in', missing)
      .execute()

    for (const row of rows) {
      if (typeof row?.name !== 'string') continue
      const id = recordEntry('entity_type', row.name, row.id, cacheEntry)
      resolved.set(id, row.name)
    }

    return resolved
  }

  const lookupFieldIds = (
    db: SearchTokenDbExecutor,
    fields: Iterable<string>,
    options?: { inCallerTx?: boolean },
  ): Promise<Map<string, number>> => lookupDictionaryIds(db, 'field', fields, options)

  const lookupFieldId = async (
    db: SearchTokenDbExecutor,
    field: string,
    options?: { inCallerTx?: boolean },
  ): Promise<number | null> => {
    if (!field) return null
    const resolved = await lookupDictionaryIds(db, 'field', [field], options)
    return resolved.get(field) ?? null
  }

  const ensureEntityTypeIds = (
    db: SearchTokenDbExecutor,
    entityTypes: Iterable<string>,
    options?: { inCallerTx?: boolean },
  ): Promise<Map<string, number>> => ensureDictionaryIds(db, 'entity_type', entityTypes, options)

  const ensureEntityTypeId = async (
    db: SearchTokenDbExecutor,
    entityType: string,
    options?: { inCallerTx?: boolean },
  ): Promise<number> => {
    const resolved = await ensureDictionaryIds(db, 'entity_type', [entityType], options)
    const id = resolved.get(entityType)
    if (id === undefined) {
      throw new Error(`[internal] Failed to allocate search token entity_type dictionary id for "${entityType}"`)
    }
    return id
  }

  const ensureFieldIds = (
    db: SearchTokenDbExecutor,
    fields: Iterable<string>,
    options?: { inCallerTx?: boolean },
  ): Promise<Map<string, number>> => ensureDictionaryIds(db, 'field', fields, options)

  return {
    lookupEntityTypeId,
    lookupEntityTypeIds,
    lookupEntityTypeNamesById,
    lookupFieldId,
    lookupFieldIds,
    ensureEntityTypeId,
    ensureEntityTypeIds,
    ensureFieldIds,
    clearDictionaryCache,
  }
}
