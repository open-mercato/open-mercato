import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { AccessScopeVisibilityPolicy } from '../data/entities'
import type { AccessScopeVisibilityPolicyItem } from '../data/validators'
import { ACCESS_SCOPE_ALL_CACHE_TAG, buildAccessScopeTenantCacheTag } from '../lib/cacheTags'
import { runInAccessScopeCacheTenant } from './cacheContext'
import { getAccessScopeRegistry } from '../lib/registry'
import { compareCodeUnits } from '../lib/resolution'
import {
  resolveVisibilityPolicyRules,
  ruleToPreset,
  type VisibilityPolicyRules,
} from '../lib/visibility'

const POLICY_CACHE_PREFIX = 'access_scopes:visibility-policy:v1'
const DEFAULT_TTL_MS = 5 * 60 * 1000
const NO_POLICY = 'none'

export async function findVisibilityPolicy(
  em: EntityManager,
  tenantId: string,
  entityId: string,
): Promise<AccessScopeVisibilityPolicy | null> {
  return findOneWithDecryption(
    em,
    AccessScopeVisibilityPolicy,
    { tenantId, entityId, deletedAt: null } as FilterQuery<AccessScopeVisibilityPolicy>,
    {},
    { tenantId, organizationId: null },
  )
}

function isRelationshipRule(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const rule = value as { restricted?: unknown; team?: unknown; subordinates?: unknown }
  if (rule.restricted === false) return true
  return rule.restricted === true && typeof rule.team === 'boolean' && typeof rule.subordinates === 'boolean'
}

function isVisibilityPolicyRules(value: unknown): value is VisibilityPolicyRules {
  if (!value || typeof value !== 'object') return false
  const rules = value as { read?: unknown; write?: unknown }
  return isRelationshipRule(rules.read) && isRelationshipRule(rules.write)
}

export type VisibilityPolicyLoader = (tenantId: string, entityId: string) => Promise<VisibilityPolicyRules | null>

export function createVisibilityPolicyLoader(deps: {
  resolveEm: () => EntityManager | null | undefined
  resolveCache?: () => CacheStrategy | null | undefined
  ttlMs?: number
}): VisibilityPolicyLoader {
  return async (tenantId, entityId) => {
    const cache = deps.resolveCache?.() ?? null
    const cacheKey = `${POLICY_CACHE_PREFIX}:${tenantId}:${entityId}`
    if (cache) {
      const cached = await runInAccessScopeCacheTenant(tenantId, () => cache.get(cacheKey))
      if (cached === NO_POLICY) return null
      if (isVisibilityPolicyRules(cached)) return cached
    }
    const em = deps.resolveEm()
    if (!em) throw new Error('[internal] access_scopes visibility policies require an EntityManager')
    const policy = await findVisibilityPolicy(em.fork(), tenantId, entityId)
    const rules = policy ? resolveVisibilityPolicyRules(policy) : null
    if (cache) {
      await runInAccessScopeCacheTenant(tenantId, () => cache.set(cacheKey, rules ?? NO_POLICY, {
        ttl: deps.ttlMs ?? DEFAULT_TTL_MS,
        tags: [buildAccessScopeTenantCacheTag(tenantId), ACCESS_SCOPE_ALL_CACHE_TAG],
      }))
    }
    return rules
  }
}

export async function listVisibilityPolicyItems(
  em: EntityManager,
  tenantId: string,
  entityId?: string | null,
): Promise<AccessScopeVisibilityPolicyItem[]> {
  const bound = [...getAccessScopeRegistry().entities.values()]
    .filter((bindings) => bindings.relationship !== null && (!entityId || bindings.entityId === entityId))
    .sort((left, right) => compareCodeUnits(left.entityId, right.entityId))
  if (bound.length === 0) return []
  const rows = await findWithDecryption(
    em,
    AccessScopeVisibilityPolicy,
    { tenantId, deletedAt: null, entityId: { $in: bound.map((bindings) => bindings.entityId) } } as FilterQuery<AccessScopeVisibilityPolicy>,
    {},
    { tenantId, organizationId: null },
  )
  const byEntity = new Map(rows.map((row) => [row.entityId, row]))
  return bound.map((bindings) => {
    const binding = bindings.relationship!
    const row = byEntity.get(bindings.entityId) ?? null
    const rules = resolveVisibilityPolicyRules(row)
    return {
      entityId: bindings.entityId,
      moduleId: binding.moduleId,
      readPreset: ruleToPreset(rules.read),
      writePreset: row && row.writeRule !== null ? ruleToPreset(rules.write) : null,
      effectiveWritePreset: ruleToPreset(rules.write),
      configured: row !== null,
      id: row?.id ?? null,
      updatedAt: row ? row.updatedAt.toISOString() : null,
      sources: {
        owner: [...(binding.owner ?? [])],
        assignee: [...(binding.assignee ?? [])],
        team: binding.team?.kind ?? null,
        hierarchy: binding.hierarchy === true,
        sharing: binding.sharing === true,
      },
      broadGrant: { read: binding.broadGrant?.read ?? null, write: binding.broadGrant?.write ?? null },
    }
  })
}
