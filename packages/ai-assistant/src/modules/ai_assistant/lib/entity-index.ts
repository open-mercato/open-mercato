import { reportAiAssistantError } from './report-ai-assistant-error'
/**
 * Entity Schema Index
 *
 * Indexes database entity schemas in Meilisearch for discovery
 * via the discover_schema MCP tool.
 */

import { createLogger } from '@open-mercato/shared/lib/logger'
import type { SearchService } from '@open-mercato/search/service'
import type { IndexableRecord } from '@open-mercato/search/types'
import type { EntityGraph } from './entity-graph'
import { inferModuleFromEntity } from './entity-graph'
import {
  entityToIndexableRecord,
  computeEntitiesChecksum,
  type IndexedEntity,
} from './entity-index-config'

const logger = createLogger('ai_assistant')

/**
 * Checksum from last indexing operation
 */
let lastIndexChecksum: string | null = null

/**
 * Index entity schemas for search discovery using hybrid search strategies.
 * Uses checksum-based change detection to avoid unnecessary re-indexing.
 *
 * @param searchService - The search service to use for indexing
 * @param graph - The entity graph containing all entities and relationships
 * @param force - Force re-indexing even if checksum hasn't changed
 * @returns Object with count of indexed entities
 */
export async function indexEntitiesForSearch(
  searchService: SearchService,
  graph: EntityGraph,
  force = false
): Promise<{ count: number }> {
  if (graph.nodes.length === 0) {
    logger.error('Entity Index — No entities to index')
    return { count: 0 }
  }

  // Build indexed entity records from graph
  const indexedEntities: IndexedEntity[] = graph.nodes.map((node) => {
    // Find all outgoing relationships for this entity
    const relationships = graph.edges
      .filter((edge) => edge.source === node.className)
      .map((edge) => ({
        relationship: edge.relationship,
        target: edge.target,
        property: edge.property,
        nullable: edge.nullable,
      }))

    return {
      className: node.className,
      tableName: node.tableName,
      module: inferModuleFromEntity(node.className, node.tableName),
      fields: node.properties,
      relationships,
    }
  })

  // Compute checksum to detect changes
  const checksum = computeEntitiesChecksum(
    indexedEntities.map((e) => ({
      className: e.className,
      tableName: e.tableName,
      fieldCount: e.fields.length,
    }))
  )

  // Skip if checksum matches and not forced
  if (!force && lastIndexChecksum === checksum) {
    logger.debug('Skipping entity indexing - entities unchanged', { count: indexedEntities.length })
    return { count: 0 }
  }

  // Convert to indexable records
  const records: IndexableRecord[] = indexedEntities.map((entity) =>
    entityToIndexableRecord(entity)
  )

  let deadline: ReturnType<typeof setTimeout> | undefined
  try {
    logger.info('Starting bulk index of entities', { count: records.length })

    // Bulk index using all available strategies (fulltext + vector)
    // Use Promise.race with timeout to prevent hanging
    const timeoutMs = 60000 // 60 second timeout
    const indexPromise = searchService.bulkIndex(records)
    const timeoutPromise = new Promise<never>((_, reject) => {
      deadline = setTimeout(() => reject(new Error(`Bulk index timed out after ${timeoutMs}ms`)), timeoutMs)
    })

    await Promise.race([indexPromise, timeoutPromise])
    lastIndexChecksum = checksum
    logger.info('Indexed entity schemas for hybrid search', { count: records.length })
    return { count: records.length }
  } catch (error) {
    logger.error('Entity Index — Failed to index entities', { err: error })
    reportAiAssistantError(error, 'ai_assistant.entity_index_failed')
    throw error
  } finally {
    clearTimeout(deadline)
  }
}

/**
 * Clear entity index cache (for testing)
 */
export function clearEntityIndexCache(): void {
  lastIndexChecksum = null
}
