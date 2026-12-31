import { createHash } from 'node:crypto'
import type { CacheStrategy } from '@open-mercato/cache'
import type {
  AccessScopeQueryHook,
  AccessSubject,
  PrincipalAccessSubject,
  RowAccessDecision,
} from '@open-mercato/shared/lib/access'
import { buildAccessScopeDecisionTags } from '../lib/cacheTags'
import { resolveAccessSubjectPrincipalId } from '../lib/principal'
import { accessScopeRegistryDenialFor, getAccessScopeEntityBindings, type AccessScopeEntityBindings } from '../lib/registry'
import { featureFingerprint, normalizeRequiredFeatures } from '../lib/resolution'
import {
  buildRowAccessDecision,
  isEntityRowGoverned,
  type RelationshipAccess,
  type RelationshipHierarchyReach,
  type RelationshipShareAccess,
  type RowAccessScope,
} from '../lib/rowAccess'
import type { VisibilityPolicyRules } from '../lib/visibility'
import { runInAccessScopeCacheTenant } from './cacheContext'
import type { RelationshipBroadScope, RowAccessScopeResolution } from './enterpriseRbacService'

export type RowAccessRbac = {
  resolveRowAccessScope?: (
    principalId: string,
    required: readonly string[],
    input: { tenantId: string | null },
  ) => Promise<RowAccessScopeResolution>
  resolveRecordAccessScope?: (
    principalId: string,
    required: readonly string[],
    recordFeatures: readonly string[],
    input: { tenantId: string | null },
  ) => Promise<RowAccessScope | null>
  resolveRelationshipBroadScope?: (
    principalId: string,
    feature: string | null,
    input: { tenantId: string | null },
  ) => Promise<RelationshipBroadScope>
}

export type AccessScopeQueryHookDeps = {
  resolveRbac: () => RowAccessRbac | null | undefined
  resolveTable: (entityId: string) => string | null
  tableHasColumn?: (table: string, column: string) => boolean
  resolveCache?: () => CacheStrategy | null | undefined
  resolvePolicy?: (tenantId: string, entityId: string) => Promise<VisibilityPolicyRules | null>
  resolveReportingReach?: (tenantId: string, userId: string) => Promise<RelationshipHierarchyReach>
  bindingsOf?: (entityId: string) => AccessScopeEntityBindings | null
  registryDenialFor?: (entityId: string) => string | null
  resolveExcludedIndexFields?: (entityId: string, tenantId: string) => Promise<string[]>
  ttlMs?: number
}

export type RowAccessMode = 'read' | 'write' | 'delete'

export type AccessScopeRecordQueryHook = AccessScopeQueryHook & {
  decideWrite(entityId: string, subject: AccessSubject): Promise<RowAccessDecision>
  decideDelete?(entityId: string, subject: AccessSubject): Promise<RowAccessDecision>
}

export function isAccessScopeRecordQueryHook(value: unknown): value is AccessScopeRecordQueryHook {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<AccessScopeRecordQueryHook>
  return typeof candidate.governs === 'function' && typeof candidate.decide === 'function'
    && typeof candidate.decideWrite === 'function'
}

const DECISION_CACHE_PREFIX = 'access_scopes:row-decision:v4'
const DEFAULT_TTL_MS = 5 * 60 * 1000
const UNRESTRICTED: RowAccessDecision = { kind: 'unrestricted' }
const RBAC_UNAVAILABLE: RowAccessDecision = { kind: 'deny', reason: 'access_scopes.rbac_unavailable' }

function isRowAccessDecision(value: unknown): value is RowAccessDecision {
  if (typeof value !== 'object' || value === null) return false
  const record = value as { kind?: unknown; terms?: unknown; fingerprint?: unknown; reason?: unknown }
  if (record.kind === 'unrestricted') return true
  if (record.kind === 'deny') return typeof record.reason === 'string'
  return record.kind === 'terms' && Array.isArray(record.terms) && typeof record.fingerprint === 'string'
}

function decisionCacheKey(
  subject: PrincipalAccessSubject,
  entityId: string,
  features: readonly string[],
  mode: RowAccessMode,
): string {
  const fingerprint = createHash('sha256').update(featureFingerprint(features)).digest('hex').slice(0, 32)
  return [DECISION_CACHE_PREFIX, subject.tenantId, subject.userId, subject.apiKeyId ?? '-', entityId, mode, fingerprint].join(':')
}

function bindingChain(
  entityId: string,
  bindingsOf: (entityId: string) => AccessScopeEntityBindings | null,
): AccessScopeEntityBindings[] {
  const chain: AccessScopeEntityBindings[] = []
  const visited = new Set<string>()
  let current: string | undefined = entityId
  while (current && !visited.has(current)) {
    visited.add(current)
    const bindings = bindingsOf(current)
    if (!bindings) break
    chain.push(bindings)
    current = bindings.parent?.parent.entityId
  }
  return chain
}

function ownRecordFeatures(bindings: AccessScopeEntityBindings, mode: RowAccessMode): string[] {
  const declared = bindings.relationship?.recordFeatures
  const read = declared?.read ?? bindings.fields.find((binding) => binding.readFeature)?.readFeature
  return normalizeRequiredFeatures(mode === 'read' ? [read] : [read, declared?.write])
}

export function shareAccessFor(sharing: boolean, mode: RowAccessMode, ownEntity: boolean): RelationshipShareAccess | null {
  if (!sharing) return null
  if (mode === 'read') return 'read'
  if (mode === 'write') return 'edit'
  return ownEntity ? null : 'edit'
}

export function createAccessScopeQueryHook(deps: AccessScopeQueryHookDeps): AccessScopeRecordQueryHook {
  const bindingsOf = deps.bindingsOf ?? getAccessScopeEntityBindings
  const registryDenialFor = deps.registryDenialFor ?? accessScopeRegistryDenialFor
  const ttl = deps.ttlMs ?? DEFAULT_TTL_MS

  const resolveRelationships = async (
    entityId: string,
    subject: PrincipalAccessSubject,
    rbac: RowAccessRbac,
    mode: RowAccessMode,
    fallbackUserId: string | null,
  ): Promise<Map<string, RelationshipAccess>> => {
    const relationships = new Map<string, RelationshipAccess>()
    if (!deps.resolvePolicy) return relationships
    for (const bindings of bindingChain(entityId, bindingsOf)) {
      const binding = bindings.relationship
      if (!binding) continue
      const policy = await deps.resolvePolicy(subject.tenantId, bindings.entityId)
      if (!policy) continue
      const ownEntity = bindings.entityId === entityId
      const writing = mode !== 'read'
      const rule = writing ? policy.write : policy.read
      if (!rule.restricted) continue
      const broadFeature = (writing ? binding.broadGrant?.write : binding.broadGrant?.read) ?? null
      const principalId = resolveAccessSubjectPrincipalId(subject)
      const broad: RelationshipBroadScope = typeof rbac.resolveRelationshipBroadScope === 'function'
        ? await rbac.resolveRelationshipBroadScope(principalId, broadFeature, { tenantId: subject.tenantId })
        : { subjectId: fallbackUserId, organizations: [] }
      if (broad.organizations === null) continue
      const userId = broad.subjectId ?? fallbackUserId
      const hierarchy = rule.subordinates && binding.hierarchy && userId && deps.resolveReportingReach
        ? await deps.resolveReportingReach(subject.tenantId, userId)
        : undefined
      relationships.set(bindings.entityId, {
        userId,
        tenantId: subject.tenantId,
        team: rule.team,
        subordinates: rule.subordinates,
        broadOrganizationIds: broad.organizations,
        shares: shareAccessFor(binding.sharing === true, mode, ownEntity),
        ...(hierarchy ? { hierarchy } : {}),
      })
    }
    return relationships
  }

  const resolveRecordScopes = async (
    entityId: string,
    subject: PrincipalAccessSubject,
    features: readonly string[],
    rbac: RowAccessRbac,
    mode: RowAccessMode,
  ): Promise<Map<string, RowAccessScope>> => {
    const scopes = new Map<string, RowAccessScope>()
    if (typeof rbac.resolveRecordAccessScope !== 'function') return scopes
    for (const bindings of bindingChain(entityId, bindingsOf)) {
      const recordFeatures = ownRecordFeatures(bindings, mode)
      if (recordFeatures.every((feature) => features.includes(feature))) continue
      const scope = await rbac.resolveRecordAccessScope(
        resolveAccessSubjectPrincipalId(subject),
        features,
        recordFeatures,
        { tenantId: subject.tenantId },
      )
      if (scope) scopes.set(bindings.entityId, scope)
    }
    return scopes
  }

  const decidePrincipal = async (
    entityId: string,
    subject: PrincipalAccessSubject,
    mode: RowAccessMode,
  ): Promise<RowAccessDecision> => {
    const rbac = deps.resolveRbac()
    if (!rbac || typeof rbac.resolveRowAccessScope !== 'function') return RBAC_UNAVAILABLE
    const features = normalizeRequiredFeatures(subject.requiredFeatures)
    const cache = deps.resolveCache?.() ?? null
    const cacheKey = decisionCacheKey(subject, entityId, features, mode)
    if (cache) {
      const cached = await runInAccessScopeCacheTenant(subject.tenantId, () => cache.get(cacheKey))
      if (isRowAccessDecision(cached)) return cached
    }
    const principalId = resolveAccessSubjectPrincipalId(subject)
    const resolution = await rbac.resolveRowAccessScope(principalId, features, { tenantId: subject.tenantId })
    const recordScopes = resolution.scope
      ? await resolveRecordScopes(entityId, subject, features, rbac, mode)
      : new Map<string, RowAccessScope>()
    const relationships = await resolveRelationships(entityId, subject, rbac, mode, resolution.subjectId)
    const decision = buildRowAccessDecision(entityId, {
      scope: resolution.scope,
      recordScopeOf: (candidate) => recordScopes.get(candidate) ?? null,
      tenantId: subject.tenantId,
      bindingsOf,
      tableOf: deps.resolveTable,
      tableHasColumn: deps.tableHasColumn,
      relationshipOf: (candidate) => relationships.get(candidate) ?? null,
    })
    if (cache) {
      const tagUserIds = Array.from(new Set([principalId, resolution.subjectId].filter((id): id is string => !!id)))
      await runInAccessScopeCacheTenant(subject.tenantId, () => cache.set(cacheKey, decision, {
        ttl,
        tags: Array.from(new Set(tagUserIds.flatMap((userId) => buildAccessScopeDecisionTags(userId, subject.tenantId)))),
      }))
    }
    return decision
  }

  const decideFor = async (entityId: string, subject: AccessSubject, mode: RowAccessMode): Promise<RowAccessDecision> => {
    const denial = registryDenialFor(entityId)
    if (!denial && !isEntityRowGoverned(bindingsOf(entityId))) return UNRESTRICTED
    if (subject.kind === 'system') return UNRESTRICTED
    if (denial) return { kind: 'deny', reason: denial }
    return decidePrincipal(entityId, subject, mode)
  }

  return {
    governs(entityId) {
      return registryDenialFor(entityId) !== null || isEntityRowGoverned(bindingsOf(entityId))
    },
    decide(entityId: string, subject: AccessSubject) {
      return decideFor(entityId, subject, 'read')
    },
    decideWrite(entityId: string, subject: AccessSubject) {
      return decideFor(entityId, subject, 'write')
    },
    decideDelete(entityId: string, subject: AccessSubject) {
      return decideFor(entityId, subject, 'delete')
    },
    async excludedIndexFields(entityId: string, tenantId: string) {
      if (!deps.resolveExcludedIndexFields || !tenantId) return []
      return deps.resolveExcludedIndexFields(entityId, tenantId)
    },
  }
}
