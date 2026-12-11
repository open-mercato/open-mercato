import type { Kysely, Transaction } from 'kysely'
import {
  SEARCH_TOKEN_DICTIONARY_MAX_ID,
  SEARCH_TOKEN_DICTIONARY_WARN_THRESHOLD,
  SEARCH_TOKEN_FIELD_DICTIONARY_MAX_ID,
  SEARCH_TOKEN_FIELD_DICTIONARY_WARN_THRESHOLD,
  SearchTokenDictionaryOverflowError,
  getSearchTokenDictionaryCapacity,
  type SearchTokenDictionaryDatabase,
  type SearchTokenDictionaryKind,
} from '@open-mercato/search-token-provider-postgres'
import {
  getActiveSearchTokenPostgresSupport,
  getActiveSearchTokenProvider,
  type SearchTokenDbExecutor,
} from './tokenProvider'

export {
  SEARCH_TOKEN_DICTIONARY_MAX_ID,
  SEARCH_TOKEN_DICTIONARY_WARN_THRESHOLD,
  SEARCH_TOKEN_FIELD_DICTIONARY_MAX_ID,
  SEARCH_TOKEN_FIELD_DICTIONARY_WARN_THRESHOLD,
  SearchTokenDictionaryOverflowError,
  getSearchTokenDictionaryCapacity,
  type SearchTokenDictionaryDatabase,
  type SearchTokenDictionaryKind,
}

export type SearchTokenDictionaryExecutor<DB = SearchTokenDictionaryDatabase> = Kysely<DB> | Transaction<DB>

export async function lookupSearchTokenEntityTypeIds<DB = SearchTokenDictionaryDatabase>(
  db: SearchTokenDictionaryExecutor<DB>,
  entityTypes: Iterable<string>,
): Promise<Map<string, number>> {
  return getActiveSearchTokenPostgresSupport().lookupEntityTypeIds(db as unknown as SearchTokenDbExecutor, entityTypes)
}

export async function lookupSearchTokenEntityTypeId<DB = SearchTokenDictionaryDatabase>(
  db: SearchTokenDictionaryExecutor<DB>,
  entityType: string,
  options?: { bypassNegativeCache?: boolean },
): Promise<number | null> {
  return getActiveSearchTokenPostgresSupport().lookupEntityTypeId(
    db as unknown as SearchTokenDbExecutor,
    entityType,
    options,
  )
}

export async function lookupSearchTokenEntityTypeNamesById<DB = SearchTokenDictionaryDatabase>(
  db: SearchTokenDictionaryExecutor<DB>,
  ids: Iterable<number>,
): Promise<Map<number, string>> {
  return getActiveSearchTokenPostgresSupport().lookupEntityTypeNamesById(db as unknown as SearchTokenDbExecutor, ids)
}

export async function lookupSearchTokenFieldIds<DB = SearchTokenDictionaryDatabase>(
  db: SearchTokenDictionaryExecutor<DB>,
  fields: Iterable<string>,
): Promise<Map<string, number>> {
  return getActiveSearchTokenPostgresSupport().lookupFieldIds(db as unknown as SearchTokenDbExecutor, fields)
}

export async function lookupSearchTokenFieldId<DB = SearchTokenDictionaryDatabase>(
  db: SearchTokenDictionaryExecutor<DB>,
  field: string,
): Promise<number | null> {
  return getActiveSearchTokenPostgresSupport().lookupFieldId(db as unknown as SearchTokenDbExecutor, field)
}

export async function ensureSearchTokenEntityTypeIds<DB = SearchTokenDictionaryDatabase>(
  db: SearchTokenDictionaryExecutor<DB>,
  entityTypes: Iterable<string>,
): Promise<Map<string, number>> {
  return getActiveSearchTokenPostgresSupport().ensureEntityTypeIds(db as unknown as SearchTokenDbExecutor, entityTypes)
}

export async function ensureSearchTokenEntityTypeId<DB = SearchTokenDictionaryDatabase>(
  db: SearchTokenDictionaryExecutor<DB>,
  entityType: string,
): Promise<number> {
  return getActiveSearchTokenPostgresSupport().ensureEntityTypeId(db as unknown as SearchTokenDbExecutor, entityType)
}

export async function ensureSearchTokenFieldIds<DB = SearchTokenDictionaryDatabase>(
  db: SearchTokenDictionaryExecutor<DB>,
  fields: Iterable<string>,
): Promise<Map<string, number>> {
  return getActiveSearchTokenPostgresSupport().ensureFieldIds(db as unknown as SearchTokenDbExecutor, fields)
}

export function clearSearchTokenDictionaryCache(): void {
  getActiveSearchTokenProvider().invalidateDictionaryCache()
}
