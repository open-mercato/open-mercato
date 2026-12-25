import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { AgentPricingWatchedModel } from '../../data/entities'
import { createAgentRegistryService, type AgentRegistryService } from '../sdk/agentRegistry'

export type WatchScope = { tenantId: string; organizationId: string }

export type TrackedModelSets = {
  watchedKeys: Set<string>
  agentKeys: Set<string>
  agentModels: Set<string>
  overrideKeys: Set<string>
}

export async function listWatchedKeys(em: EntityManager, scope: WatchScope): Promise<Set<string>> {
  const rows = await findWithDecryption(
    em,
    AgentPricingWatchedModel,
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
    { limit: 1000 },
    scope,
  )
  return new Set(rows.map((row) => `${row.provider}/${row.model}`))
}

export async function watchModel(em: EntityManager, scope: WatchScope, input: { provider: string; model: string }, userId: string | null): Promise<void> {
  const now = new Date()
  await em.getConnection().execute(
    `insert into agent_pricing_watched_models (tenant_id, organization_id, provider, model, created_by, created_at, updated_at)
     values (?, ?, ?, ?, ?, ?, ?)
     on conflict on constraint agent_pricing_watched_models_key_uq do nothing`,
    [scope.tenantId, scope.organizationId, input.provider, input.model, userId, now, now],
  )
}

export async function unwatchModel(em: EntityManager, scope: WatchScope, input: { provider: string; model: string }): Promise<void> {
  await em.nativeDelete(AgentPricingWatchedModel, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    provider: input.provider,
    model: input.model,
  })
}

async function listOverrideKeys(
  em: EntityManager,
  tenantId: string,
  organizationId?: string | null,
): Promise<Set<string>> {
  const rows = (
    organizationId
      ? await em.getConnection().execute(
          `select distinct provider, model from agent_model_price_schedules
            where tenant_id = ? and (organization_id = ? or organization_id is null) and source = 'override' and deleted_at is null`,
          [tenantId, organizationId],
        )
      : await em.getConnection().execute(
          `select distinct provider, model from agent_model_price_schedules
            where tenant_id = ? and organization_id is null and source = 'override' and deleted_at is null`,
          [tenantId],
        )
  ) as Array<{ provider: string; model: string }>
  return new Set(rows.map((row) => `${row.provider}/${row.model}`))
}

async function agentModelSets(
  scope: WatchScope,
  agentRegistry?: AgentRegistryService,
): Promise<{ agentKeys: Set<string>; agentModels: Set<string> }> {
  const registry = agentRegistry ?? createAgentRegistryService()
  const entries = await registry.list(scope)
  const agentKeys = new Set<string>()
  const agentModels = new Set<string>()
  for (const entry of entries) {
    if (!entry.defaultModel) continue
    if (entry.defaultProvider) agentKeys.add(`${entry.defaultProvider}/${entry.defaultModel}`)
    else agentModels.add(entry.defaultModel)
  }
  return { agentKeys, agentModels }
}

export async function loadTrackedModelSets(
  em: EntityManager,
  scope: WatchScope,
  agentRegistry?: AgentRegistryService,
): Promise<TrackedModelSets> {
  const [watchedKeys, overrideKeys, agentSets] = await Promise.all([
    listWatchedKeys(em, scope),
    listOverrideKeys(em, scope.tenantId, scope.organizationId),
    agentModelSets(scope, agentRegistry),
  ])
  return { watchedKeys, overrideKeys, ...agentSets }
}

export function trackedModelIds(sets: TrackedModelSets, usedModels: Iterable<string>): string[] {
  const ids = new Set<string>(usedModels)
  for (const key of [...sets.watchedKeys, ...sets.agentKeys, ...sets.overrideKeys]) ids.add(key.slice(key.indexOf('/') + 1))
  for (const model of sets.agentModels) ids.add(model)
  return [...ids]
}

export function isTrackedItem(
  item: { key: string; model: string; source: string; available: boolean; usage: unknown },
  sets: TrackedModelSets,
): boolean {
  return (
    item.usage != null ||
    item.source === 'override' ||
    sets.watchedKeys.has(item.key) ||
    sets.agentKeys.has(item.key) ||
    (sets.agentModels.has(item.model) && item.available)
  )
}
