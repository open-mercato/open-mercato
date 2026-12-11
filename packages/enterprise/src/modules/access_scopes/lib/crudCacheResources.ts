import { deriveResourceFromCommandId } from '@open-mercato/shared/lib/crud/cache'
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
