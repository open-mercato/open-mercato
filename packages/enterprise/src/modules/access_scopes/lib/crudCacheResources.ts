import type { AwilixContainer } from 'awilix'
import { deriveResourceFromCommandId, invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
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
