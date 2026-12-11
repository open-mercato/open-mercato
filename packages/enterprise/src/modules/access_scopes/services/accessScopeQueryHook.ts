import { createHash } from 'node:crypto'
import type { CacheStrategy } from '@open-mercato/cache'
import type {
  AccessScopeQueryHook,
  AccessSubject,
  PrincipalAccessSubject,
  RowAccessDecision,
} from '@open-mercato/shared/lib/access'
import { buildAccessScopeDecisionTags } from '../lib/cacheTags'
import { getAccessScopeEntityBindings, type AccessScopeEntityBindings } from '../lib/registry'
import { featureFingerprint, normalizeRequiredFeatures } from '../lib/resolution'
import { buildRowAccessDecision, isEntityRowGoverned } from '../lib/rowAccess'
import type { RowAccessScopeResolution } from './enterpriseRbacService'

export type RowAccessRbac = {
  resolveRowAccessScope?: (
    principalId: string,
    required: readonly string[],
    input: { tenantId: string | null },
  ) => Promise<RowAccessScopeResolution>
}

export type AccessScopeQueryHookDeps = {
  resolveRbac: () => RowAccessRbac | null | undefined
  resolveTable: (entityId: string) => string | null
  resolveCache?: () => CacheStrategy | null | undefined
  bindingsOf?: (entityId: string) => AccessScopeEntityBindings | null
  ttlMs?: number
}

const DECISION_CACHE_PREFIX = 'access_scopes:row-decision:v1'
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

function decisionCacheKey(subject: PrincipalAccessSubject, entityId: string, features: readonly string[]): string {
  const fingerprint = createHash('sha256').update(featureFingerprint(features)).digest('hex').slice(0, 32)
  return [DECISION_CACHE_PREFIX, subject.tenantId, subject.userId, subject.apiKeyId ?? '-', entityId, fingerprint].join(':')
}

export function createAccessScopeQueryHook(deps: AccessScopeQueryHookDeps): AccessScopeQueryHook {
  const bindingsOf = deps.bindingsOf ?? getAccessScopeEntityBindings
  const ttl = deps.ttlMs ?? DEFAULT_TTL_MS

  const decidePrincipal = async (entityId: string, subject: PrincipalAccessSubject): Promise<RowAccessDecision> => {
    const rbac = deps.resolveRbac()
    if (!rbac || typeof rbac.resolveRowAccessScope !== 'function') return RBAC_UNAVAILABLE
    const features = normalizeRequiredFeatures(subject.requiredFeatures)
    const cache = deps.resolveCache?.() ?? null
    const cacheKey = decisionCacheKey(subject, entityId, features)
    if (cache) {
      const cached = await cache.get(cacheKey)
      if (isRowAccessDecision(cached)) return cached
    }
    const resolution = await rbac.resolveRowAccessScope(subject.userId, features, { tenantId: subject.tenantId })
    const decision = buildRowAccessDecision(entityId, {
      scope: resolution.scope,
      bindingsOf,
      tableOf: deps.resolveTable,
    })
    if (cache) {
      const tagUserIds = Array.from(new Set([subject.userId, resolution.subjectId].filter((id): id is string => !!id)))
      await cache.set(cacheKey, decision, {
        ttl,
        tags: Array.from(new Set(tagUserIds.flatMap((userId) => buildAccessScopeDecisionTags(userId, subject.tenantId)))),
      })
    }
    return decision
  }

  return {
    governs(entityId) {
      return isEntityRowGoverned(bindingsOf(entityId))
    },
    async decide(entityId: string, subject: AccessSubject) {
      if (!isEntityRowGoverned(bindingsOf(entityId))) return UNRESTRICTED
      if (subject.kind === 'system') return UNRESTRICTED
      return decidePrincipal(entityId, subject)
    },
    async excludedIndexFields() {
      return []
    },
  }
}
