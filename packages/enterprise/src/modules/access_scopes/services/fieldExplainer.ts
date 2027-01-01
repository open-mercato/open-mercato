import type { AwilixContainer } from 'awilix'
import { isGuidShape } from '@open-mercato/shared/lib/crud/ids'
import type { PrincipalAccessSubject } from '@open-mercato/shared/lib/access'
import type {
  AccessScopeEffectiveAccessField,
  AccessScopeEffectiveAccessFieldsLayer,
} from '../data/validators'
import { resolveGovernedField, type FieldPolicyRules, type FieldUnlockScope } from '../lib/fieldAccess'
import { getAccessScopeEntityBindings, type AccessScopeEntityBindings } from '../lib/registry'
import { compareCodeUnits } from '../lib/resolution'
import type { FieldAccessResolver } from './accessScopeFieldHook'
import {
  createWritableIdsResolver,
  defaultLoadFieldWriteTargets,
  defaultResolveFieldAccess,
  type FieldAccessResolverFactory,
  type FieldWriteTargetLoader,
} from './fieldWrites'

export type FieldLayerInput = {
  tenantId: string
  userId: string
  entityId: string | null
  recordId: string | null
  organizationId: string | null
  field: string | null
  callerOrganizationIds?: readonly string[] | null
}

export type FieldLayerResult = { status: 'not_evaluated' } | AccessScopeEffectiveAccessFieldsLayer

export type FieldExplainerDeps = {
  bindingsOf: (entityId: string) => AccessScopeEntityBindings | null
  resolveFieldAccess: (entityId: string, tenantId: string, subject: PrincipalAccessSubject) => Promise<FieldAccessResolver | null>
  loadOrganization: (entityId: string, recordId: string, tenantId: string) => Promise<{ found: boolean; organizationId: string | null }>
  canWriteRecord: (entityId: string, subject: PrincipalAccessSubject, recordId: string) => Promise<boolean | null>
}

export function createFieldExplainerDeps(
  container: AwilixContainer,
  overrides: { resolveFieldAccess?: FieldAccessResolverFactory; loadTargets?: FieldWriteTargetLoader } = {},
): FieldExplainerDeps {
  const resolveFieldAccess = overrides.resolveFieldAccess ?? defaultResolveFieldAccess
  const loadTargets = overrides.loadTargets ?? defaultLoadFieldWriteTargets
  return {
    bindingsOf: getAccessScopeEntityBindings,
    resolveFieldAccess: (entityId, tenantId, subject) => resolveFieldAccess(container, entityId, tenantId, subject),
    loadOrganization: async (entityId, recordId, tenantId) => {
      if (!isGuidShape(recordId)) return { found: false, organizationId: null }
      const target = (await loadTargets(container, { entityId, ids: [recordId], tenantId, fields: [] })).get(recordId)
      return target ? { found: true, organizationId: target.organizationId } : { found: false, organizationId: null }
    },
    canWriteRecord: async (entityId, subject, recordId) => {
      const writable = await createWritableIdsResolver(container)(entityId, subject, [recordId])
      return writable ? writable.has(recordId) : null
    },
  }
}

function intersectScopes(scopes: readonly FieldUnlockScope[]): string[] | null {
  let result: string[] | null = null
  for (const scope of scopes) {
    if (scope === null) continue
    result = result === null ? [...scope] : result.filter((id) => scope.includes(id))
  }
  return result === null ? null : [...result].sort(compareCodeUnits)
}

function explainField(
  field: string,
  access: FieldAccessResolver,
  organizationId: string | null,
  recordWritable: boolean | null,
): AccessScopeEffectiveAccessField {
  const combined: readonly FieldPolicyRules[] = access.governed.get(field) ?? []
  const own = combined.find((policy) => policy.field === field) ?? null
  const derived = access.derived.has(field)
  const cell = access.cell(field, organizationId)
  const reveal = intersectScopes(combined.map((policy) => (
    policy.defaultAccess === 'read_only' ? null : access.unlockScopes(policy.field).reveal
  )))
  const edit = intersectScopes(combined.map((policy) => access.unlockScopes(policy.field).edit))
  let level = cell.level
  let reason: AccessScopeEffectiveAccessField['reason'] = 'policy'
  if (derived) reason = 'derived'
  else if (level === 'editable' && recordWritable === false) {
    level = 'read_only'
    reason = 'record_read_only'
  } else if (level === 'editable') reason = 'edit_feature'
  else if (level === 'read_only') reason = combined.every((policy) => policy.defaultAccess === 'read_only') ? 'policy' : 'reveal_feature'
  else if (combined.some((policy) => policy.revealRequiresAction) && access.canReveal(field, organizationId)) reason = 'requires_action'
  return {
    field,
    level,
    reason,
    defaultAccess: own?.defaultAccess ?? null,
    derivedFrom: derived ? combined.map((policy) => policy.field).filter((name) => name !== field).sort(compareCodeUnits) : null,
    policyFields: combined.map((policy) => policy.field).sort(compareCodeUnits),
    revealRequiresAction: combined.some((policy) => policy.revealRequiresAction),
    reveal: { organizationIds: reveal },
    edit: { organizationIds: edit },
  }
}

/**
 * Checker field layer: for a user and a field-bound record type, each governed field with its level and the reason
 * (the policy, a reveal or edit feature, reveal-requires-action, a derived source, or a record the user cannot change),
 * in the record's company (else the chosen company, else tenant-wide grants only), plus where the user holds the
 * reveal and edit features.
 */
export async function explainFieldLayer(input: FieldLayerInput, deps: FieldExplainerDeps): Promise<FieldLayerResult> {
  if (!input.entityId) return { status: 'not_evaluated' }
  const bindings = deps.bindingsOf(input.entityId)
  const base = { entityId: input.entityId, organizationId: input.organizationId, recordFound: null, items: [] }
  if (!bindings || bindings.fields.length === 0) return { ...base, status: 'not_applicable' }
  const readFeature = bindings.relationship?.recordFeatures?.read
  const subject: PrincipalAccessSubject = {
    kind: 'principal',
    userId: input.userId,
    tenantId: input.tenantId,
    apiKeyId: null,
    requiredFeatures: readFeature ? [readFeature] : [],
    effectiveOrganizationId: null,
  }
  const access = await deps.resolveFieldAccess(input.entityId, input.tenantId, subject)
  if (!access) return { ...base, status: 'open' }
  let organizationId = input.organizationId
  let recordFound: boolean | null = null
  let recordWritable: boolean | null = null
  if (input.recordId) {
    const record = await deps.loadOrganization(input.entityId, input.recordId, input.tenantId)
    const callerOrgs = input.callerOrganizationIds ?? null
    const visible = record.found && (
      callerOrgs === null || (record.organizationId !== null && callerOrgs.includes(record.organizationId))
    )
    recordFound = visible
    if (visible) {
      organizationId = record.organizationId
      recordWritable = await deps.canWriteRecord(input.entityId, subject, input.recordId)
    }
  }
  const requested = input.field ? resolveGovernedField(input.field, access.governed) : null
  const fields = [...access.governed.keys()]
    .filter((field) => !input.field || field === requested)
    .sort(compareCodeUnits)
  const items = fields.map((field) => explainField(field, access, organizationId, recordWritable))
  const restricted = items.some((item) => item.level !== 'editable')
  return { entityId: input.entityId, organizationId, recordFound, items, status: restricted ? 'restricted' : 'unrestricted' }
}
