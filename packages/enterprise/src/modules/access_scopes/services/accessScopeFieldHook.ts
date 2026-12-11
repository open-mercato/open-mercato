import {
  AccessFieldQueryDeniedError,
  type AccessScopeFieldHook,
  type AccessSubject,
  type FieldUse,
  type PrincipalAccessSubject,
} from '@open-mercato/shared/lib/access'
import {
  ACCESS_SCOPE_FIELD_QUERY_DENIED,
  buildFieldBindingIndex,
  decidePolicyCell,
  fieldKeyVariants,
  governedFields,
  projectFieldRow,
  resolveGovernedField,
  scopeCovers,
  unlockFeaturesOf,
  type FieldPolicyRules,
  type FieldUnlock,
  type FieldUnlockScope,
  type FieldUnlockScopes,
} from '../lib/fieldAccess'
import { getAccessScopeEntityBindings, type AccessScopeEntityBindings } from '../lib/registry'
import { compareCodeUnits, normalizeRequiredFeatures } from '../lib/resolution'
import type { FieldPolicyLoader } from './fieldPolicies'

export type FieldAccessRbac = {
  resolveFeatureOrganizationScope?: (
    principalId: string,
    features: readonly string[],
    input: { tenantId: string | null },
  ) => Promise<{ subjectId: string | null; organizations: string[] | null }>
}

export type AccessScopeFieldHookDeps = {
  resolveRbac: () => FieldAccessRbac | null | undefined
  loadPolicies: FieldPolicyLoader
  bindingsOf?: (entityId: string) => AccessScopeEntityBindings | null
}

export type AccessScopeFieldAccessHook = AccessScopeFieldHook & {
  excludedIndexFields(entityId: string, tenantId: string): Promise<string[]>
}

export type AccessScopeFieldQueryDeniedError = AccessFieldQueryDeniedError & { accessScopeCode: typeof ACCESS_SCOPE_FIELD_QUERY_DENIED }

const QUERY_USES: ReadonlyArray<keyof FieldUse> = ['filter', 'sort', 'group', 'aggregate', 'search']

export function createFieldQueryDeniedError(entityId: string, fields: readonly string[]): AccessScopeFieldQueryDeniedError {
  return Object.assign(new AccessFieldQueryDeniedError(entityId, [...fields]), {
    accessScopeCode: ACCESS_SCOPE_FIELD_QUERY_DENIED,
  })
}

export function createAccessScopeFieldHook(deps: AccessScopeFieldHookDeps): AccessScopeFieldAccessHook {
  const bindingsOf = deps.bindingsOf ?? getAccessScopeEntityBindings
  const scopeMemo = new Map<string, Promise<FieldUnlockScope>>()

  const featureScope = (subject: PrincipalAccessSubject, features: readonly string[]): Promise<FieldUnlockScope> => {
    const key = JSON.stringify([subject.tenantId, subject.userId, subject.apiKeyId ?? null, features])
    const cached = scopeMemo.get(key)
    if (cached) return cached
    const pending = (async (): Promise<FieldUnlockScope> => {
      const rbac = deps.resolveRbac()
      if (typeof rbac?.resolveFeatureOrganizationScope !== 'function') return []
      const resolved = await rbac.resolveFeatureOrganizationScope(subject.userId, features, { tenantId: subject.tenantId })
      return resolved.organizations
    })()
    scopeMemo.set(key, pending)
    pending.catch(() => scopeMemo.delete(key))
    return pending
  }

  const unlockScope = async (
    entityId: string,
    subject: PrincipalAccessSubject,
    policy: FieldPolicyRules,
    unlock: FieldUnlock,
  ): Promise<FieldUnlockScope> => {
    const scopes = await Promise.all(unlockFeaturesOf(entityId, policy, unlock).map((feature) => featureScope(subject, [feature])))
    if (scopes.some((scope) => scope === null)) return null
    return Array.from(new Set(scopes.flatMap((scope) => scope ?? []))).sort(compareCodeUnits)
  }

  const governedFor = async (entityId: string, tenantId: string | null) => {
    const fieldBindings = bindingsOf(entityId)?.fields ?? []
    if (fieldBindings.length === 0 || !tenantId) return null
    const policies = await deps.loadPolicies(tenantId, entityId)
    if (policies.length === 0) return null
    const governed = governedFields(
      buildFieldBindingIndex(fieldBindings),
      new Map(policies.map((policy) => [policy.field, policy])),
    )
    return governed.size > 0 ? governed : null
  }

  const policiesOf = (governed: ReadonlyMap<string, FieldPolicyRules[]>): FieldPolicyRules[] => {
    const unique = new Map<string, FieldPolicyRules>()
    for (const combined of governed.values()) for (const policy of combined) unique.set(policy.field, policy)
    return [...unique.values()]
  }

  return {
    async validateQuery(entityId: string, subject: AccessSubject, use: FieldUse): Promise<void> {
      if (subject.kind === 'system') return
      const keys = Array.from(new Set(QUERY_USES.flatMap((kind) => use[kind] ?? [])))
      if (keys.length === 0) return
      const governed = await governedFor(entityId, subject.tenantId)
      if (!governed) return
      const used = keys
        .map((key) => ({ key, field: resolveGovernedField(key, governed) }))
        .filter((entry): entry is { key: string; field: string } => entry.field !== null)
      if (used.length === 0) return
      const reach = await featureScope(subject, normalizeRequiredFeatures(subject.requiredFeatures))
      const denied: string[] = []
      for (const { key, field } of used) {
        for (const policy of governed.get(field) ?? []) {
          if (policy.defaultAccess === 'read_only') continue
          const readable = !policy.revealRequiresAction
            && scopeCovers(await unlockScope(entityId, subject, policy, 'reveal'), reach)
          if (!readable) {
            denied.push(key)
            break
          }
        }
      }
      if (denied.length > 0) throw createFieldQueryDeniedError(entityId, denied.sort(compareCodeUnits))
    },

    async projectRows<T extends Record<string, unknown>>(entityId: string, subject: AccessSubject, rows: T[]): Promise<T[]> {
      if (rows.length === 0 || subject.kind === 'system') return rows
      const governed = await governedFor(entityId, subject.tenantId)
      if (!governed) return rows
      const scopes = new Map<string, FieldUnlockScopes>()
      for (const policy of policiesOf(governed)) {
        const [reveal, edit] = await Promise.all([
          policy.defaultAccess === 'read_only' ? Promise.resolve<FieldUnlockScope>([]) : unlockScope(entityId, subject, policy, 'reveal'),
          unlockScope(entityId, subject, policy, 'edit'),
        ])
        scopes.set(policy.field, { reveal, edit })
      }
      return rows.map((row) => projectFieldRow(row, governed, (policy, organizationId) => (
        decidePolicyCell(policy, scopes.get(policy.field) ?? { reveal: [], edit: [] }, organizationId)
      )))
    },

    async excludedIndexFields(entityId: string, tenantId: string): Promise<string[]> {
      const governed = await governedFor(entityId, tenantId)
      if (!governed) return []
      return Array.from(new Set([...governed.keys()].flatMap(fieldKeyVariants))).sort(compareCodeUnits)
    },
  }
}
