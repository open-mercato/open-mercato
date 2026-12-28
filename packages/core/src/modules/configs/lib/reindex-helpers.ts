import type { EntityManager } from '@mikro-orm/postgresql'
import type { VectorIndexService } from '@open-mercato/search/vector'
import { isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { E } from '#generated/entities.ids.generated'

type ModuleId = keyof typeof E

type ReindexModulesOptions = {
  tenantId?: string | null
  organizationId?: string | null
  vectorService?: VectorIndexService | null
  onEntityStart?: (entityId: string) => void
}

export function moduleEntityIds(modules: ModuleId[]): string[] {
  const collected: string[] = []
  for (const moduleId of modules) {
    const entries = E[moduleId]
    if (!entries) continue
    for (const value of Object.values(entries)) {
      if (typeof value === 'string') collected.push(value)
    }
  }
  return Array.from(new Set(collected))
}

export async function reindexModules(
  em: EntityManager,
  modules: ModuleId[],
  options: ReindexModulesOptions = {},
): Promise<void> {
  if (!isModuleEnabled('query_index')) return
  const entityIds = moduleEntityIds(modules)
  if (!entityIds.length) return

  const { reindexEntity } = await import('@open-mercato/core/modules/query_index/lib/reindexer')
  for (const entityType of entityIds) {
    options.onEntityStart?.(entityType)
    await reindexEntity(em, {
      entityType,
      tenantId: options.tenantId,
      organizationId: options.organizationId,
      force: true,
      vectorService: options.vectorService ?? undefined,
    })
  }
}
