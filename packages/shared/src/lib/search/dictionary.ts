import { type Kysely, type Transaction } from 'kysely'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('search').child({ component: 'dictionary' })

export const SEARCH_TOKEN_DICTIONARY_MAX_ID = 32_767
export const SEARCH_TOKEN_DICTIONARY_WARN_THRESHOLD = 25_000

const DICTIONARY_CACHE_KEY = Symbol.for('@open-mercato/shared/search-token-dictionary-cache')

export type SearchTokenDictionaryKind = 'entity_type' | 'field'

export class SearchTokenDictionaryOverflowError extends Error {
  readonly code = 'SEARCH_TOKEN_DICTIONARY_OVERFLOW'
  readonly dictionaryKind: SearchTokenDictionaryKind

  constructor(kind: SearchTokenDictionaryKind, cause?: unknown) {
    super(
      `[internal] Search token ${kind} dictionary exceeded smallint capacity (${SEARCH_TOKEN_DICTIONARY_MAX_ID})`,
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

type DictionaryExecutor = Kysely<any> | Transaction<any>

function asDictionaryDb(db: DictionaryExecutor): Kysely<SearchTokenDictionaryDatabase> {
  return db as Kysely<SearchTokenDictionaryDatabase>
}

function getDictionaryCacheState(): GlobalDictionaryCacheState {
  const g = globalThis as Record<symbol, unknown>
  let state = g[DICTIONARY_CACHE_KEY] as GlobalDictionaryCacheState | undefined
  if (!state) {
    state = {
      entity_type: { byName: new Map<string, number>(), byId: new Map<number, string>() },
      field: { byName: new Map<string, number>(), byId: new Map<number, string>() },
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

function recordEntry(kind: SearchTokenDictionaryKind, name: string, rawId: number | string): number {
  const id = typeof rawId === 'number' ? rawId : Number(rawId)
  if (!Number.isInteger(id) || id < 1 || id > SEARCH_TOKEN_DICTIONARY_MAX_ID) {
    const err = new SearchTokenDictionaryOverflowError(kind)
    reportTelemetryError(err, {
      module: 'search',
      code: 'search.dictionary_overflow',
      attributes: { kind, id },
    })
    throw err
  }
  const state = getDictionaryCacheState()
  const bucket = state[kind]
  bucket.byName.set(name, id)
  bucket.byId.set(id, name)

  if (id >= SEARCH_TOKEN_DICTIONARY_WARN_THRESHOLD && !state.warnedCapacity.has(kind)) {
    state.warnedCapacity.add(kind)
    logger.warn('Search token dictionary approaching smallint capacity', {
      kind,
      highestId: id,
      maxCapacity: SEARCH_TOKEN_DICTIONARY_MAX_ID,
      warnThreshold: SEARCH_TOKEN_DICTIONARY_WARN_THRESHOLD,
    })
  }
  return id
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

async function lookupDictionaryIds(
  db: DictionaryExecutor,
  kind: SearchTokenDictionaryKind,
  names: Iterable<string>,
): Promise<Map<string, number>> {
  const normalized = normalizeNames(names)
  const resolved = new Map<string, number>()
  if (!normalized.length) return resolved

  const bucket = getDictionaryCacheState()[kind]
  const missing: string[] = []
  for (const name of normalized) {
    const cached = bucket.byName.get(name)
    if (cached !== undefined) resolved.set(name, cached)
    else missing.push(name)
  }

  if (!missing.length) return resolved

  const rows = await asDictionaryDb(db)
    .selectFrom(tableNameForKind(kind))
    .select(['id', 'name'])
    .where('name', 'in', missing)
    .execute()

  for (const row of rows) {
    if (typeof row?.name !== 'string') continue
    const id = recordEntry(kind, row.name, row.id)
    resolved.set(row.name, id)
  }

  return resolved
}

async function ensureDictionaryIds(
  db: DictionaryExecutor,
  kind: SearchTokenDictionaryKind,
  names: Iterable<string>,
): Promise<Map<string, number>> {
  const normalized = normalizeNames(names)
  const resolved = await lookupDictionaryIds(db, kind, normalized)
  const missing = normalized.filter((name) => !resolved.has(name))
  if (!missing.length) return resolved

  const tableName = tableNameForKind(kind)
  const typedDb = asDictionaryDb(db)
  try {
    await typedDb
      .insertInto(tableName)
      .values(missing.map((name) => ({ name }) as unknown as DictionaryTableSchema))
      .onConflict((oc) => oc.column('name').doNothing())
      .execute()
  } catch (error) {
    if (isPgSmallintOverflowError(error)) {
      const overflowErr = new SearchTokenDictionaryOverflowError(kind, error)
      reportTelemetryError(overflowErr, {
        module: 'search',
        code: 'search.dictionary_overflow',
        attributes: { kind },
      })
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
    const id = recordEntry(kind, row.name, row.id)
    resolved.set(row.name, id)
  }

  for (const name of missing) {
    if (!resolved.has(name)) {
      throw new Error(`[internal] Failed to resolve search token ${kind} dictionary id for "${name}"`)
    }
  }

  return resolved
}

export async function lookupSearchTokenEntityTypeIds(
  db: DictionaryExecutor,
  entityTypes: Iterable<string>,
): Promise<Map<string, number>> {
  return lookupDictionaryIds(db, 'entity_type', entityTypes)
}

export async function lookupSearchTokenEntityTypeId(
  db: DictionaryExecutor,
  entityType: string,
): Promise<number | null> {
  if (!entityType) return null
  const resolved = await lookupDictionaryIds(db, 'entity_type', [entityType])
  return resolved.get(entityType) ?? null
}

export async function lookupSearchTokenEntityTypeNamesById(
  db: DictionaryExecutor,
  ids: Iterable<number>,
): Promise<Map<number, string>> {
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

  const rows = await asDictionaryDb(db)
    .selectFrom('search_token_entity_types')
    .select(['id', 'name'])
    .where('id', 'in', missing)
    .execute()

  for (const row of rows) {
    if (typeof row?.name !== 'string') continue
    const id = recordEntry('entity_type', row.name, row.id)
    resolved.set(id, row.name)
  }

  return resolved
}

export async function lookupSearchTokenFieldIds(
  db: DictionaryExecutor,
  fields: Iterable<string>,
): Promise<Map<string, number>> {
  return lookupDictionaryIds(db, 'field', fields)
}

export async function lookupSearchTokenFieldId(
  db: DictionaryExecutor,
  field: string,
): Promise<number | null> {
  if (!field) return null
  const resolved = await lookupDictionaryIds(db, 'field', [field])
  return resolved.get(field) ?? null
}

export async function ensureSearchTokenEntityTypeIds(
  db: DictionaryExecutor,
  entityTypes: Iterable<string>,
): Promise<Map<string, number>> {
  return ensureDictionaryIds(db, 'entity_type', entityTypes)
}

export async function ensureSearchTokenEntityTypeId(
  db: DictionaryExecutor,
  entityType: string,
): Promise<number> {
  const resolved = await ensureDictionaryIds(db, 'entity_type', [entityType])
  const id = resolved.get(entityType)
  if (id === undefined) {
    throw new Error(`[internal] Failed to allocate search token entity_type dictionary id for "${entityType}"`)
  }
  return id
}

export async function ensureSearchTokenFieldIds(
  db: DictionaryExecutor,
  fields: Iterable<string>,
): Promise<Map<string, number>> {
  return ensureDictionaryIds(db, 'field', fields)
}

export function clearSearchTokenDictionaryCache(): void {
  const state = getDictionaryCacheState()
  state.entity_type.byName.clear()
  state.entity_type.byId.clear()
  state.field.byName.clear()
  state.field.byId.clear()
  state.warnedCapacity.clear()
}
