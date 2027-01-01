import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { AccessScopeFieldPolicy } from '../data/entities'
import type { AccessScopeFieldPolicyItem } from '../data/validators'
import { ACCESS_SCOPE_ALL_CACHE_TAG, buildAccessScopeTenantCacheTag } from '../lib/cacheTags'
import { runInAccessScopeCacheTenant } from './cacheContext'
import {
  ACCESS_SCOPE_FIELD_ACCESS_MODES,
  fieldUnlockFeatureId,
  type AccessScopeFieldAccessMode,
  type FieldPolicyRules,
} from '../lib/fieldAccess'
import { readMaskRule } from '../lib/fieldMasks'
import { getAccessScopeRegistry, getAccessScopeEntityBindings } from '../lib/registry'
import { compareCodeUnits } from '../lib/resolution'

const POLICY_CACHE_PREFIX = 'access_scopes:field-policies:v1'
const DEFAULT_TTL_MS = 5 * 60 * 1000

function readFeatureList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return Array.from(new Set(value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)))
    .sort(compareCodeUnits)
}

function readAccessMode(value: unknown): AccessScopeFieldAccessMode {
  return (ACCESS_SCOPE_FIELD_ACCESS_MODES as readonly string[]).includes(String(value))
    ? value as AccessScopeFieldAccessMode
    : 'hidden'
}

export function toFieldPolicyRules(policy: Pick<AccessScopeFieldPolicy,
  'field' | 'defaultAccess' | 'maskRule' | 'revealFeatures' | 'editFeatures' | 'revealRequiresAction'>): FieldPolicyRules {
  const defaultAccess = readAccessMode(policy.defaultAccess)
  return {
    field: policy.field,
    defaultAccess,
    maskRule: defaultAccess === 'masked' ? readMaskRule(policy.maskRule) : null,
    revealFeatures: readFeatureList(policy.revealFeatures),
    editFeatures: readFeatureList(policy.editFeatures),
    revealRequiresAction: policy.revealRequiresAction === true,
  }
}

function isFieldPolicyRules(value: unknown): value is FieldPolicyRules {
  if (!value || typeof value !== 'object') return false
  const rules = value as Partial<FieldPolicyRules>
  return typeof rules.field === 'string'
    && (ACCESS_SCOPE_FIELD_ACCESS_MODES as readonly string[]).includes(String(rules.defaultAccess))
    && Array.isArray(rules.revealFeatures)
    && Array.isArray(rules.editFeatures)
    && typeof rules.revealRequiresAction === 'boolean'
}

export async function findFieldPolicy(
  em: EntityManager,
  tenantId: string,
  entityId: string,
  field: string,
): Promise<AccessScopeFieldPolicy | null> {
  return findOneWithDecryption(
    em,
    AccessScopeFieldPolicy,
    { tenantId, entityId, field, deletedAt: null } as FilterQuery<AccessScopeFieldPolicy>,
    {},
    { tenantId, organizationId: null },
  )
}

export async function findFieldPolicies(
  em: EntityManager,
  tenantId: string,
  entityIds: readonly string[],
): Promise<AccessScopeFieldPolicy[]> {
  if (entityIds.length === 0) return []
  return findWithDecryption(
    em,
    AccessScopeFieldPolicy,
    { tenantId, deletedAt: null, entityId: { $in: [...entityIds] } } as FilterQuery<AccessScopeFieldPolicy>,
    {},
    { tenantId, organizationId: null },
  )
}

export function fieldPolicyCacheKey(tenantId: string, entityId: string): string {
  return `${POLICY_CACHE_PREFIX}:${tenantId}:${entityId}`
}

export type FieldPolicyLoader = (tenantId: string, entityId: string) => Promise<FieldPolicyRules[]>

/** Policies of one record type in one tenant, cached under the tenant's access scope tag. */
export function createFieldPolicyLoader(deps: {
  resolveEm: () => EntityManager | null | undefined
  resolveCache?: () => CacheStrategy | null | undefined
  ttlMs?: number
}): FieldPolicyLoader {
  return async (tenantId, entityId) => {
    const cache = deps.resolveCache?.() ?? null
    const cacheKey = fieldPolicyCacheKey(tenantId, entityId)
    if (cache) {
      const cached = await runInAccessScopeCacheTenant(tenantId, () => cache.get(cacheKey))
      if (Array.isArray(cached) && cached.every(isFieldPolicyRules)) return cached
    }
    const em = deps.resolveEm()
    if (!em) throw new Error('[internal] access_scopes field policies require an EntityManager')
    const rows = await findFieldPolicies(em.fork(), tenantId, [entityId])
    const rules = rows.map(toFieldPolicyRules).sort((left, right) => compareCodeUnits(left.field, right.field))
    if (cache) {
      await runInAccessScopeCacheTenant(tenantId, () => cache.set(cacheKey, rules, {
        ttl: deps.ttlMs ?? DEFAULT_TTL_MS,
        tags: [buildAccessScopeTenantCacheTag(tenantId), ACCESS_SCOPE_ALL_CACHE_TAG],
      }))
    }
    return rules
  }
}

type EligibleField = {
  entityId: string
  moduleId: string
  field: string
  derivedFrom: string[] | null
  sensitivity: AccessScopeFieldPolicyItem['sensitivity']
}

export function listEligibleFields(entityId?: string | null): EligibleField[] {
  const eligible: EligibleField[] = []
  for (const bindings of getAccessScopeRegistry().entities.values()) {
    if (entityId && bindings.entityId !== entityId) continue
    for (const binding of bindings.fields) {
      const derived = binding.derived ?? {}
      const names = [...binding.fields, ...Object.keys(derived)]
      for (const field of names) {
        eligible.push({
          entityId: bindings.entityId,
          moduleId: binding.moduleId,
          field,
          derivedFrom: derived[field] ? [...derived[field].derivedFrom] : null,
          sensitivity: binding.sensitivity?.[field] ?? null,
        })
      }
    }
  }
  return eligible.sort((left, right) => compareCodeUnits(left.entityId, right.entityId) || compareCodeUnits(left.field, right.field))
}

export function isEligibleField(entityId: string, field: string): boolean {
  const bindings = getAccessScopeEntityBindings(entityId)
  if (!bindings) return false
  return bindings.fields.some((binding) => binding.fields.includes(field) || Object.prototype.hasOwnProperty.call(binding.derived ?? {}, field))
}

export async function listFieldPolicyItems(
  em: EntityManager,
  tenantId: string,
  entityId?: string | null,
): Promise<AccessScopeFieldPolicyItem[]> {
  const eligible = listEligibleFields(entityId)
  if (eligible.length === 0) return []
  const rows = await findFieldPolicies(em, tenantId, Array.from(new Set(eligible.map((item) => item.entityId))))
  const byKey = new Map(rows.map((row) => [`${row.entityId}\u0000${row.field}`, row]))
  return eligible.map((item) => {
    const row = byKey.get(`${item.entityId}\u0000${item.field}`) ?? null
    const rules = row ? toFieldPolicyRules(row) : null
    return {
      ...item,
      configured: row !== null,
      id: row?.id ?? null,
      defaultAccess: rules?.defaultAccess ?? null,
      maskRule: rules?.maskRule ?? null,
      revealFeatures: rules?.revealFeatures ?? [],
      editFeatures: rules?.editFeatures ?? [],
      revealRequiresAction: rules?.revealRequiresAction ?? false,
      unlockFeatures: {
        reveal: fieldUnlockFeatureId(item.entityId, item.field, 'reveal'),
        edit: fieldUnlockFeatureId(item.entityId, item.field, 'edit'),
      },
      updatedAt: row ? row.updatedAt.toISOString() : null,
    }
  })
}
