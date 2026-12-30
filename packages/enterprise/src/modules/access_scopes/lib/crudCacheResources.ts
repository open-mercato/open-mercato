import type { AwilixContainer } from 'awilix'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import {
  buildCollectionTags,
  deriveResourceFromCommandId,
  expandResourceAliases,
  invalidateCrudCache,
  isCrudCacheEnabled,
  resolveCrudCache,
} from '@open-mercato/shared/lib/crud/cache'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { deleteAccessScopeCacheByTags } from '../services/cacheContext'
import { getAccessScopeRegistry } from './registry'
import { compareCodeUnits } from './resolution'

export function crudCacheResourcesFor(entityId: string): string[] {
  const resources = new Set<string>([entityId.replace(':', '.')])
  for (const [commandId, declaration] of getAccessScopeRegistry().commands) {
    if (declaration.entityId !== entityId) continue
    const resource = deriveResourceFromCommandId(commandId)
    if (resource) resources.add(resource)
  }
  return Array.from(resources).sort(compareCodeUnits)
}

export function parentBoundDescendantsOf(entityId: string): string[] {
  const entities = getAccessScopeRegistry().entities
  const found = new Set<string>()
  let frontier = [entityId]
  while (frontier.length > 0) {
    const next: string[] = []
    for (const bindings of entities.values()) {
      const parentId = bindings.parent?.parent.entityId
      if (!parentId || !frontier.includes(parentId) || found.has(bindings.entityId) || bindings.entityId === entityId) continue
      found.add(bindings.entityId)
      next.push(bindings.entityId)
    }
    frontier = next
  }
  return Array.from(found).sort(compareCodeUnits)
}

export function hierarchyGovernedEntityIds(): string[] {
  const entities = new Set<string>()
  for (const bindings of getAccessScopeRegistry().entities.values()) {
    if (bindings.relationship?.hierarchy !== true) continue
    entities.add(bindings.entityId)
    for (const descendant of parentBoundDescendantsOf(bindings.entityId)) {
      entities.add(descendant)
    }
  }
  return Array.from(entities).sort(compareCodeUnits)
}

/**
 * Invalidates CRUD collection caches for every `hierarchy: true` bound entity
 * (and its parent-bound children) across all organizations in `tenantId`, since
 * reporting-line closure edits do not alter the `EXISTS` query fingerprint.
 */
export async function invalidateHierarchyCrudCaches(
  container: SoftResolver,
  tenantId: string,
): Promise<void> {
  if (!tenantId || !isCrudCacheEnabled()) return
  const cache = resolveCrudCache(container as AwilixContainer)
  if (!cache) return
  const entities = hierarchyGovernedEntityIds()
  if (entities.length === 0) return
  const organizationIds: Array<string | null> = [null]
  const em = tryResolve<EntityManager>(container, 'em')
  if (em) {
    const rows = await findWithDecryption(
      em.fork(),
      Organization,
      { tenant: tenantId, deletedAt: null } as FilterQuery<Organization>,
      { fields: ['id'] },
      { tenantId, organizationId: null },
    )
    for (const row of Array.isArray(rows) ? rows : []) {
      if (row?.id) organizationIds.push(String(row.id))
    }
  }
  const tags = new Set<string>()
  for (const entityId of entities) {
    const [primary, ...aliases] = crudCacheResourcesFor(entityId)
    for (const target of expandResourceAliases(primary, aliases)) {
      for (const tag of buildCollectionTags(target, tenantId, organizationIds)) {
        tags.add(tag)
      }
    }
  }
  if (tags.size === 0) return
  await deleteAccessScopeCacheByTags(cache, Array.from(tags), [tenantId])
}

export async function invalidateRecordCrudCaches(
  container: AwilixContainer,
  input: { tenantId: string; organizationId: string | null; entityId: string; recordId: string },
  reason: string,
): Promise<void> {
  const [primary, ...aliases] = crudCacheResourcesFor(input.entityId)
  await invalidateCrudCache(
    container,
    primary,
    { id: input.recordId, organizationId: input.organizationId, tenantId: input.tenantId },
    input.tenantId,
    reason,
    aliases,
  )
  for (const childEntityId of parentBoundDescendantsOf(input.entityId)) {
    const [childPrimary, ...childAliases] = crudCacheResourcesFor(childEntityId)
    await invalidateCrudCache(
      container,
      childPrimary,
      { organizationId: input.organizationId, tenantId: input.tenantId },
      input.tenantId,
      reason,
      childAliases,
    )
  }
}
