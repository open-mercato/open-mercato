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
  canWriteField,
  combineCells,
  decidePolicyCell,
  fieldKeyVariants,
  governedFields,
  isScopeUnlocked,
  projectFieldRow,
  resolveGovernedField,
  scopeCovers,
  unlockFeaturesOf,
  type FieldBindingIndex,
  type FieldCellDecision,
  type FieldPolicyRules,
  type FieldUnlock,
  type FieldUnlockScope,
  type FieldUnlockScopes,
} from '../lib/fieldAccess'
import { applyFieldWritePlan, hasGovernedValues, planFieldWrites, type FieldWriteTarget } from '../lib/fieldWrites'
import { resolveAccessSubjectPrincipalId } from '../lib/principal'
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

/** Ids of `ids` the subject may change, or null when the record type has no row-level write rule to report. */
export type WritableIdsResolver = (
  entityId: string,
  subject: PrincipalAccessSubject,
  ids: readonly string[],
) => Promise<ReadonlySet<string> | null>

/** Organization and stored (decrypted) values of the governed `fields` of the records `ids`; missing records are absent. */
export type FieldWriteTargetsLoader = (query: {
  entityId: string
  ids: readonly string[]
  tenantId: string
  fields: readonly string[]
}) => Promise<ReadonlyMap<string, FieldWriteTarget>>

export type AccessScopeFieldHookDeps = {
  resolveRbac: () => FieldAccessRbac | null | undefined
  loadPolicies: FieldPolicyLoader
  bindingsOf?: (entityId: string) => AccessScopeEntityBindings | null
  resolveWritableIds?: WritableIdsResolver
  /** Verifies row readability before loading stored field values in `stripUnchangedFields`. */
  canReadRecord?: (entityId: string, subject: PrincipalAccessSubject, recordId: string) => Promise<boolean>
  /** Enables `stripUnchangedFields`; without it the CRUD body is returned unchanged. */
  loadWriteTargets?: FieldWriteTargetsLoader
}

/** Per-field decisions of one subject on one record type in one tenant. Only governed fields are listed. */
export type FieldAccessResolver = {
  entityId: string
  governed: ReadonlyMap<string, FieldPolicyRules[]>
  derived: ReadonlySet<string>
  cell(field: string, organizationId: string | null): FieldCellDecision
  policyCell(policy: FieldPolicyRules, organizationId: string | null): FieldCellDecision
  canWrite(field: string, organizationId: string | null): boolean
  /** Whether the subject may read the plain value in a company: read-only policies always, others with a reveal feature (also when `revealRequiresAction`). */
  canReveal(field: string, organizationId: string | null): boolean
  /** Companies where the subject holds the reveal and edit features of the policy stored on `policyField`. */
  unlockScopes(policyField: string): FieldUnlockScopes
}

export type AccessScopeFieldAccessHook = AccessScopeFieldHook & {
  excludedIndexFields(entityId: string, tenantId: string): Promise<string[]>
  /**
   * Field decisions for writes, history and sibling payloads. `subject` null = no unlocking feature anywhere
   * (fail closed). Returns null when nothing is governed (no binding or no stored policy).
   */
  resolveFieldAccess(entityId: string, tenantId: string, subject: PrincipalAccessSubject | null): Promise<FieldAccessResolver | null>
}

const LOCKED_SCOPES: FieldUnlockScopes = { reveal: [], edit: [] }

const QUERY_USES: ReadonlyArray<keyof FieldUse> = ['filter', 'sort', 'group', 'aggregate', 'search']

export function createFieldQueryDeniedError(entityId: string, fields: readonly string[]): AccessFieldQueryDeniedError {
  return new AccessFieldQueryDeniedError(entityId, [...fields], { providerCode: ACCESS_SCOPE_FIELD_QUERY_DENIED })
}

export function createAccessScopeFieldHook(deps: AccessScopeFieldHookDeps): AccessScopeFieldAccessHook {
  const bindingsOf = deps.bindingsOf ?? getAccessScopeEntityBindings
  const scopeMemo = new Map<string, Promise<FieldUnlockScope>>()

  const featureScope = (subject: PrincipalAccessSubject, features: readonly string[]): Promise<FieldUnlockScope> => {
    const principalId = resolveAccessSubjectPrincipalId(subject)
    const key = JSON.stringify([subject.tenantId, principalId, features])
    const cached = scopeMemo.get(key)
    if (cached) return cached
    const pending = (async (): Promise<FieldUnlockScope> => {
      const rbac = deps.resolveRbac()
      if (typeof rbac?.resolveFeatureOrganizationScope !== 'function') return []
      const resolved = await rbac.resolveFeatureOrganizationScope(principalId, features, { tenantId: subject.tenantId })
      return resolved.organizations
    })()
    scopeMemo.set(key, pending)
    pending.catch(() => scopeMemo.delete(key))
    return pending
  }

  const readFeaturesOf = (entityId: string): string[] => {
    const visited = new Set<string>()
    let current: string | undefined = entityId
    while (current && !visited.has(current)) {
      visited.add(current)
      const bindings = bindingsOf(current)
      if (!bindings) break
      const relationshipRead = bindings.relationship?.recordFeatures?.read
      if (relationshipRead) return [relationshipRead]
      const fieldRead = bindings.fields.find((binding) => typeof binding.readFeature === 'string' && binding.readFeature.trim().length > 0)?.readFeature
      if (fieldRead) return [fieldRead]
      current = bindings.parent?.parent.entityId
    }
    return []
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

  const governedIndexFor = async (
    entityId: string,
    tenantId: string | null,
  ): Promise<{ governed: Map<string, FieldPolicyRules[]>; index: FieldBindingIndex } | null> => {
    const fieldBindings = bindingsOf(entityId)?.fields ?? []
    if (fieldBindings.length === 0 || !tenantId) return null
    const policies = await deps.loadPolicies(tenantId, entityId)
    if (policies.length === 0) return null
    const index = buildFieldBindingIndex(fieldBindings)
    const governed = governedFields(index, new Map(policies.map((policy) => [policy.field, policy])))
    return governed.size > 0 ? { governed, index } : null
  }

  const governedFor = async (entityId: string, tenantId: string | null) => (await governedIndexFor(entityId, tenantId))?.governed ?? null

  const policiesOf = (governed: ReadonlyMap<string, FieldPolicyRules[]>): FieldPolicyRules[] => {
    const unique = new Map<string, FieldPolicyRules>()
    for (const combined of governed.values()) for (const policy of combined) unique.set(policy.field, policy)
    return [...unique.values()]
  }

  const unlockScopesOf = async (
    entityId: string,
    subject: PrincipalAccessSubject | null,
    governed: ReadonlyMap<string, FieldPolicyRules[]>,
  ): Promise<Map<string, FieldUnlockScopes>> => {
    const scopes = new Map<string, FieldUnlockScopes>()
    if (!subject) return scopes
    for (const policy of policiesOf(governed)) {
      const [reveal, edit] = await Promise.all([
        policy.defaultAccess === 'read_only' ? Promise.resolve<FieldUnlockScope>([]) : unlockScope(entityId, subject, policy, 'reveal'),
        unlockScope(entityId, subject, policy, 'edit'),
      ])
      scopes.set(policy.field, { reveal, edit })
    }
    return scopes
  }

  const resolveFieldAccess = async (
    entityId: string,
    tenantId: string,
    subject: PrincipalAccessSubject | null,
  ): Promise<FieldAccessResolver | null> => {
    const resolved = await governedIndexFor(entityId, tenantId)
    if (!resolved) return null
    const { governed, index } = resolved
    const scopes = await unlockScopesOf(entityId, subject && subject.tenantId === tenantId ? subject : null, governed)
    const scopesOf = (policy: FieldPolicyRules) => scopes.get(policy.field) ?? LOCKED_SCOPES
    const derived = new Set([...governed.keys()].filter((field) => index.derived.has(field)))
    return {
      entityId,
      governed,
      derived,
      cell(field, organizationId) {
        const combined = governed.get(field)
        if (!combined) return { level: 'editable', mask: null }
        const decision = combineCells(field, combined, (policy) => decidePolicyCell(policy, scopesOf(policy), organizationId))
        return derived.has(field) && decision.level === 'editable' ? { level: 'read_only', mask: null } : decision
      },
      policyCell(policy, organizationId) {
        return decidePolicyCell(policy, scopesOf(policy), organizationId)
      },
      canWrite(field, organizationId) {
        const combined = governed.get(field)
        if (!combined) return true
        return canWriteField(combined, derived.has(field), (policy) => scopesOf(policy).edit, organizationId)
      },
      canReveal(field, organizationId) {
        const combined = governed.get(field)
        if (!combined) return true
        return combined.every((policy) => policy.defaultAccess === 'read_only' || isScopeUnlocked(scopesOf(policy).reveal, organizationId))
      },
      unlockScopes(policyField) {
        return scopes.get(policyField) ?? LOCKED_SCOPES
      },
    }
  }

  const writableIdsOf = async <T extends Record<string, unknown>>(
    entityId: string,
    subject: PrincipalAccessSubject,
    rows: readonly T[],
  ): Promise<ReadonlySet<string> | null> => {
    if (!deps.resolveWritableIds) return null
    const ids = Array.from(new Set(rows.map((row) => row.id).filter((id): id is string => typeof id === 'string' && id.length > 0)))
    if (ids.length === 0) return null
    return deps.resolveWritableIds(entityId, subject, ids)
  }

  return {
    resolveFieldAccess,

    governs(entityId: string): boolean {
      return (bindingsOf(entityId)?.fields ?? []).length > 0
    },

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
      const resolved = await governedIndexFor(entityId, subject.tenantId)
      if (!resolved) return rows
      const { governed, index } = resolved
      const derived = new Set([...governed.keys()].filter((field) => index.derived.has(field)))
      const [scopes, writable] = await Promise.all([
        unlockScopesOf(entityId, subject, governed),
        writableIdsOf(entityId, subject, rows),
      ])
      return rows.map((row) => projectFieldRow(row, governed, (policy, organizationId) => (
        decidePolicyCell(policy, scopes.get(policy.field) ?? LOCKED_SCOPES, organizationId)
      ), writable && typeof row.id === 'string' ? { canEdit: writable.has(row.id), derived } : { derived }))
    },

    /**
     * Mask round-trips before schema validation (CRUD POST/PUT). On an update, a governed value equal to the mask
     * recomputed from the stored value with the policy rule and the caller's decision in the record's company is
     * removed, and so is a value equal to the stored one of a visible field the caller cannot edit (the 7.2 write
     * semantics). Nothing is denied here: other values pass on to the declared-command check. Creates
     * (`recordId` null) and bodies without governed values are returned as they are.
     */
    async stripUnchangedFields(
      entityId: string,
      subject: AccessSubject,
      recordId: string | null,
      body: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
      if (!recordId || subject.kind === 'system' || !deps.loadWriteTargets) return body
      const access = await resolveFieldAccess(entityId, subject.tenantId, subject)
      if (!access || !hasGovernedValues(body, access.governed)) return body
      const readFeatures = readFeaturesOf(entityId)
      const writeFeatures = normalizeRequiredFeatures(subject.requiredFeatures)
      if (readFeatures.length === 0 && writeFeatures.length === 0) return body
      const [readOrgs, writeOrgs] = await Promise.all([
        readFeatures.length > 0 ? featureScope(subject, readFeatures) : Promise.resolve<FieldUnlockScope>([]),
        writeFeatures.length > 0 ? featureScope(subject, writeFeatures) : Promise.resolve<FieldUnlockScope | undefined>(undefined),
      ])
      if (readFeatures.length > 0 && readOrgs !== null && readOrgs.length === 0) return body
      if (writeOrgs !== undefined && writeOrgs !== null && writeOrgs.length === 0) return body
      if (deps.canReadRecord) {
        if (readFeatures.length === 0) return body
        const readable = await deps.canReadRecord(entityId, { ...subject, requiredFeatures: readFeatures }, recordId)
        if (!readable) return body
      }
      const fields = [...access.governed.keys()].filter((field) => !access.derived.has(field)).sort(compareCodeUnits)
      const targets = await deps.loadWriteTargets({ entityId, ids: [recordId], tenantId: subject.tenantId, fields })
      const target = targets.get(recordId)
      if (!target) return body
      if (readFeatures.length > 0 && !isScopeUnlocked(readOrgs, target.organizationId)) return body
      if (writeOrgs !== undefined && !isScopeUnlocked(writeOrgs, target.organizationId)) return body
      return applyFieldWritePlan(body, planFieldWrites(body, access, target).rewrites)
    },

    async excludedIndexFields(entityId: string, tenantId: string): Promise<string[]> {
      const governed = await governedFor(entityId, tenantId)
      if (!governed) return []
      return Array.from(new Set([...governed.keys()].flatMap(fieldKeyVariants))).sort(compareCodeUnits)
    },
  }
}
