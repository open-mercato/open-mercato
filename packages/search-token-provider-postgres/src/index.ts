import packageMetadata from '../package.json' with { type: 'json' }
import {
  clearPresenceCache,
  createPostgresAvailabilityService,
} from './availability'
import {
  SEARCH_TOKEN_DICTIONARY_MAX_ID,
  SEARCH_TOKEN_DICTIONARY_WARN_THRESHOLD,
  SEARCH_TOKEN_FIELD_DICTIONARY_MAX_ID,
  SEARCH_TOKEN_FIELD_DICTIONARY_WARN_THRESHOLD,
  SearchTokenDictionaryOverflowError,
  clearDictionaryCache,
  createPostgresDictionaryService,
  getSearchTokenDictionaryCapacity,
  type SearchTokenDictionaryDatabase,
} from './dictionary'
import {
  SEARCH_TOKEN_UUID_RE,
  acquireShadowLock,
  acquireShadowLocks,
  isSearchTokenUuid,
  normalizeSearchTokenUuid,
  runReadCommittedTransaction,
} from './locks'
import {
  LEGACY_SHADOW_STORAGE_MODE_TTL_MS,
  createPostgresStorageModeService,
  invalidateStorageModeCache,
  isSchemaMismatchError,
  setStorageModeForTests,
} from './storageMode'
import { createPostgresReadService } from './read'
import { createPostgresRankedService } from './ranked'
import { createPostgresWriteService } from './write'
import { createPostgresMaintenanceService } from './maintenance'
import type {
  SearchTokenHostCallbacks,
  SearchTokenPostgresSupport,
  SearchTokenProvider,
} from './types'

export {
  LEGACY_SHADOW_STORAGE_MODE_TTL_MS,
  SEARCH_TOKEN_DICTIONARY_MAX_ID,
  SEARCH_TOKEN_DICTIONARY_WARN_THRESHOLD,
  SEARCH_TOKEN_FIELD_DICTIONARY_MAX_ID,
  SEARCH_TOKEN_FIELD_DICTIONARY_WARN_THRESHOLD,
  SEARCH_TOKEN_UUID_RE,
  SearchTokenDictionaryOverflowError,
  acquireShadowLock,
  acquireShadowLocks,
  clearDictionaryCache,
  clearPresenceCache,
  getSearchTokenDictionaryCapacity,
  invalidateStorageModeCache,
  isSchemaMismatchError,
  isSearchTokenUuid,
  normalizeSearchTokenUuid,
  runReadCommittedTransaction,
  setStorageModeForTests,
  type SearchTokenDictionaryDatabase,
}

export type * from './types'

export const POSTGRES_SEARCH_TOKEN_PROVIDER_ID = 'open-mercato/postgres' as const
export const POSTGRES_SEARCH_TOKEN_PROVIDER_CONTRACT_VERSION = 1 as const
export const POSTGRES_SEARCH_TOKEN_PROVIDER_VERSION: string = packageMetadata.version

export type PostgresSearchTokenProviderSettings = Record<string, never>

type SettingsIssue = { path: string[]; code: string }
type SettingsParseResult =
  | { success: true; data: PostgresSearchTokenProviderSettings }
  | { success: false; error: { issues: SettingsIssue[] } }

/**
 * Strict empty-object settings parser (structurally compatible with Zod's `safeParse`).
 * Rejects unknown keys without echoing rejected values.
 */
export const postgresSearchTokenProviderSettingsSchema = {
  safeParse(input: unknown): SettingsParseResult {
    if (input === undefined) {
      return { success: true, data: {} as PostgresSearchTokenProviderSettings }
    }
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      return { success: false, error: { issues: [{ path: [], code: 'invalid_type' }] } }
    }
    const keys = Object.keys(input as Record<string, unknown>)
    if (keys.length > 0) {
      return {
        success: false,
        error: { issues: keys.map((key) => ({ path: [key], code: 'unrecognized_key' })) },
      }
    }
    return { success: true, data: {} as PostgresSearchTokenProviderSettings }
  },
}

export function createPostgresSearchTokenProvider(
  host: SearchTokenHostCallbacks,
): SearchTokenProvider {
  const dictionary = createPostgresDictionaryService(host)
  const storageMode = createPostgresStorageModeService(host, {
    invalidateDictionaryCache: clearDictionaryCache,
    invalidatePresenceCache: clearPresenceCache,
  })
  const availability = createPostgresAvailabilityService(host, {
    withStorageModeRetry: storageMode.withStorageModeRetry,
    lookupEntityTypeId: dictionary.lookupEntityTypeId,
  })
  const read = createPostgresReadService(host, {
    detectStorageMode: storageMode.detectStorageMode,
    withStorageModeRetry: storageMode.withStorageModeRetry,
    lookupEntityTypeId: dictionary.lookupEntityTypeId,
    lookupEntityTypeIds: dictionary.lookupEntityTypeIds,
    lookupFieldIds: dictionary.lookupFieldIds,
  })
  const ranked = createPostgresRankedService(host, {
    withStorageModeRetry: storageMode.withStorageModeRetry,
    lookupEntityTypeId: dictionary.lookupEntityTypeId,
    lookupEntityTypeIds: dictionary.lookupEntityTypeIds,
    lookupFieldIds: dictionary.lookupFieldIds,
  })
  const write = createPostgresWriteService(host, {
    withStorageModeRetry: storageMode.withStorageModeRetry,
    lookupEntityTypeId: dictionary.lookupEntityTypeId,
    lookupFieldIds: dictionary.lookupFieldIds,
    ensureEntityTypeId: dictionary.ensureEntityTypeId,
    ensureFieldIds: dictionary.ensureFieldIds,
  })
  const maintenance = createPostgresMaintenanceService({
    tableExists: availability.tableExists,
    withStorageModeRetry: storageMode.withStorageModeRetry,
    lookupEntityTypeId: dictionary.lookupEntityTypeId,
  })

  const postgresSupport: SearchTokenPostgresSupport = {
    lookupEntityTypeId: dictionary.lookupEntityTypeId,
    lookupEntityTypeIds: dictionary.lookupEntityTypeIds,
    lookupEntityTypeNamesById: dictionary.lookupEntityTypeNamesById,
    lookupFieldId: dictionary.lookupFieldId,
    lookupFieldIds: dictionary.lookupFieldIds,
    ensureEntityTypeId: dictionary.ensureEntityTypeId,
    ensureEntityTypeIds: dictionary.ensureEntityTypeIds,
    ensureFieldIds: dictionary.ensureFieldIds,
    acquireShadowLock,
    acquireShadowLocks,
  }

  return {
    id: POSTGRES_SEARCH_TOKEN_PROVIDER_ID,
    contractVersion: POSTGRES_SEARCH_TOKEN_PROVIDER_CONTRACT_VERSION,
    postgresSupport,

    detectStorageMode: storageMode.detectStorageMode,
    isSchemaMismatchError: storageMode.isSchemaMismatchError,
    withStorageModeRetry: storageMode.withStorageModeRetry,
    invalidateStorageModeCache: storageMode.invalidateStorageModeCache,
    invalidatePresenceCache: availability.invalidatePresenceCache,
    invalidateDictionaryCache: dictionary.clearDictionaryCache,
    invalidateAllSchemaCaches: storageMode.invalidateAllSchemaCaches,
    setStorageModeForTests: storageMode.setStorageModeForTests,

    tableExists: availability.tableExists,
    createAvailability: availability.createAvailability,
    hasTokens: availability.hasTokens,

    prepareReadContext: read.prepareReadContext,
    buildPositiveSubquery: read.buildPositiveSubquery,
    buildMultiFieldPositiveSubquery: read.buildMultiFieldPositiveSubquery,
    buildPositivePredicate: read.buildPositivePredicate,
    buildExclusionPredicate: read.buildExclusionPredicate,
    findEntityIds: read.findEntityIds,
    findEntityIdsAcrossSources: read.findEntityIdsAcrossSources,
    searchRankedCandidates: ranked.searchRankedCandidates,
    replaceForRecord: write.replaceForRecord,
    replaceForBatch: write.replaceForBatch,
    deleteForRecord: write.deleteForRecord,
    purgeEntity: ranked.purgeEntity,
    purgeOrphans: maintenance.purgeOrphans,
    retireScopedCatalogue: maintenance.retireScopedCatalogue,
  }
}

/**
 * Stock PostgreSQL search-token provider descriptor (`open-mercato/postgres`, contract version 1).
 * Structurally matches `SearchTokenProviderDefinition` from `@open-mercato/shared/lib/search/tokenProvider`
 * without importing `@open-mercato/shared` at runtime.
 */
export const searchTokenProvider = Object.freeze({
  contractVersion: POSTGRES_SEARCH_TOKEN_PROVIDER_CONTRACT_VERSION,
  id: POSTGRES_SEARCH_TOKEN_PROVIDER_ID,
  edition: 'oss' as const,
  packageVersion: POSTGRES_SEARCH_TOKEN_PROVIDER_VERSION,
  settingsSchema: postgresSearchTokenProviderSettingsSchema,
  create(_settings: PostgresSearchTokenProviderSettings, host: SearchTokenHostCallbacks): SearchTokenProvider {
    return createPostgresSearchTokenProvider(host)
  },
})
