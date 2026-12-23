import { createLogger } from '@open-mercato/shared/lib/logger'
import { parseCommaSeparatedList } from '@open-mercato/shared/lib/string'
import { isQueryIndexExcludedEntityType } from './excluded-entity-types'

const logger = createLogger('query_index').child({ component: 'entity-exclusions' })
let cached: { setting: string; entityTypes: Set<string> } | undefined
const loggedEntityTypes = new Set<string>()

function resolveExcludedQueryIndexEntitySet(): ReadonlySet<string> | null {
  const setting = process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST ?? ''
  if (!setting) return null
  if (cached?.setting !== setting) {
    cached = { setting, entityTypes: new Set(parseCommaSeparatedList(setting)) }
  }
  return cached.entityTypes
}

export function getExcludedQueryIndexEntities(): string[] {
  const entityTypes = resolveExcludedQueryIndexEntitySet()
  return entityTypes ? Array.from(entityTypes) : []
}

export function isQueryIndexEntityExcluded(entityType: string): boolean {
  if (isQueryIndexExcludedEntityType(entityType)) return true
  return resolveExcludedQueryIndexEntitySet()?.has(entityType) ?? false
}

export function skipExcludedQueryIndexEntity(entityType: string): boolean {
  if (!isQueryIndexEntityExcluded(entityType)) return false
  if (!loggedEntityTypes.has(entityType)) {
    loggedEntityTypes.add(entityType)
    logger.info('Skipped query indexing for an excluded entity type', { entityType })
  }
  return true
}
