import type { SearchEntityConfig, SearchOptions, SearchResult, SearchServiceOptions } from '../types'
import { canReadSearchEntity } from '@open-mercato/shared/lib/search/entityAccess'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { searchError } from './debug'

export function resolveConfiguredResultFilter(config: SearchEntityConfig | undefined): SearchEntityConfig['filterResults'] {
  const valid = canReadSearchEntity(config?.entityId ?? '', {
    getEntityConfig: () => config,
    getAllEntityConfigs: () => config ? [config] : [],
  }, { grantedFeatures: [], isSuperAdmin: true })
  return valid ? config?.filterResults : () => []
}

export async function filterResultsByVisibility(
  results: SearchResult[],
  options: SearchOptions,
  resolveResultFilter: SearchServiceOptions['resolveResultFilter'],
): Promise<SearchResult[]> {
  if (!resolveResultFilter || results.length === 0) return results
  const resultsByEntity = new Map<string, SearchResult[]>()
  for (const result of results) {
    const bucket = resultsByEntity.get(result.entityId)
    if (bucket) bucket.push(result)
    else resultsByEntity.set(result.entityId, [result])
  }
  const denied = new Set<SearchResult>()
  for (const [entityId, entityResults] of resultsByEntity) {
    const filterResults = resolveResultFilter(entityId)
    if (!filterResults) continue
    if (!options.viewer) {
      for (const result of entityResults) denied.add(result)
      continue
    }
    try {
      const allowed = new Set(await filterResults({
        entityId,
        results: entityResults,
        tenantId: options.tenantId,
        organizationId: options.organizationId ?? null,
        organizationIds: options.organizationIds ?? null,
        viewer: options.viewer,
      }))
      for (const result of entityResults) {
        if (!allowed.has(result)) denied.add(result)
      }
    } catch (error) {
      if (isEncryptionUnavailableError(error)) throw error
      searchError('SearchService', 'Result visibility filter failed', {
        entityId,
        error: error instanceof Error ? error.message : error,
      })
      for (const result of entityResults) denied.add(result)
    }
  }
  return denied.size ? results.filter((result) => !denied.has(result)) : results
}
