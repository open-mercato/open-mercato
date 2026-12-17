import type { EntityManager } from '@mikro-orm/postgresql'
import { getModules } from '@open-mercato/shared/lib/i18n/server'
import {
  CUSTOM_ENTITY_OWNER_SUBJECT_ENTITY_IDS,
  CUSTOM_ENTITY_OWNER_SUBJECT_IDENTIFIER_KINDS,
  type CustomEntityOwnerSubjectKind,
  type CustomEntityPrivacyPolicy,
  type CustomEntitySpec,
} from '@open-mercato/shared/modules/entities'
import { customEntityPrivacyPolicySchema } from '@open-mercato/shared/modules/entities/validators'
import type { DataExitGdprReturnDynamicResolution, DataExitScope } from '@open-mercato/shared/modules/data-exit'
import { CustomEntity, CustomFieldDef } from '../data/entities'

export const SECRET_FIELD_KEY_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/i

export const PARTY_RELATION_ENTITY_IDS: ReadonlySet<string> = new Set([
  'auth:user',
  'customers:customer_entity',
  'customers:customer_person_profile',
  'customers:customer_company_profile',
  'customer_accounts:customer_user',
  'staff:staff_team_member',
])

export type CustomFieldDefLike = {
  key: string
  kind: string
  configJson?: Record<string, unknown> | null
  isActive?: boolean
  deletedAt?: Date | null
  tenantId?: string | null
  organizationId?: string | null
  updatedAt?: Date | null
}

export type ResolvedCustomEntityPrivacyPolicy = {
  policy: CustomEntityPrivacyPolicy
  source: 'db' | 'ce' | 'default'
  invalidStoredPolicy?: boolean
}

export function normalizeCustomEntityPrivacyPolicy(raw: unknown): CustomEntityPrivacyPolicy | null {
  if (raw === null || raw === undefined) return null
  const parsed = customEntityPrivacyPolicySchema.safeParse(raw)
  if (!parsed.success) return null
  return parsed.data as CustomEntityPrivacyPolicy
}

function defScopeScore(def: CustomFieldDefLike): number {
  return (def.tenantId ? 2 : 0) + (def.organizationId ? 1 : 0)
}

function defTimestamp(def: CustomFieldDefLike & { createdAt?: Date | string | number | null }): number {
  const updated = def.updatedAt instanceof Date
    ? def.updatedAt.getTime()
    : (def.updatedAt ? new Date(def.updatedAt).getTime() : 0)
  if (updated) return updated
  const created = def.createdAt instanceof Date
    ? def.createdAt.getTime()
    : (def.createdAt ? new Date(def.createdAt).getTime() : 0)
  return created
}

function isInactiveOrTombstoned(def: CustomFieldDefLike): boolean {
  return def.isActive === false || def.deletedAt != null
}

export async function loadScopedActiveCustomFieldDefs(
  em: EntityManager,
  entityId: string,
  scope: { tenantId: string | null; organizationId: string | null },
): Promise<Map<string, CustomFieldDef>> {
  const andClauses: Array<Record<string, unknown>> = [
    scope.tenantId
      ? { $or: [{ tenantId: scope.tenantId }, { tenantId: null }] }
      : { tenantId: null },
  ]
  if (scope.organizationId) {
    andClauses.push({ $or: [{ organizationId: scope.organizationId }, { organizationId: null }] })
  } else {
    andClauses.push({ organizationId: null })
  }

  // Load all scoped rows (including tombstones and inactive overrides) before
  // resolving scope precedence so narrower tombstones/inactive rows shadow
  // broader active tenant/global definitions.
  const rows = await em.find(CustomFieldDef, {
    entityId,
    $and: andClauses,
  } as any)

  const winners = new Map<string, CustomFieldDef>()
  for (const def of rows) {
    const prev = winners.get(def.key)
    if (!prev) {
      winners.set(def.key, def)
      continue
    }
    const diff = defScopeScore(def) - defScopeScore(prev)
    if (diff > 0) {
      winners.set(def.key, def)
      continue
    }
    if (diff < 0) continue
    const timeDiff = defTimestamp(def) - defTimestamp(prev)
    if (timeDiff > 0) {
      winners.set(def.key, def)
      continue
    }
    if (timeDiff === 0 && (isInactiveOrTombstoned(def) || !isInactiveOrTombstoned(prev))) {
      winners.set(def.key, def)
    }
  }

  const active = new Map<string, CustomFieldDef>()
  for (const [key, def] of winners.entries()) {
    if (!isInactiveOrTombstoned(def)) {
      active.set(key, def)
    }
  }
  return active
}

export function isValidOwnerFieldDef(
  def: CustomFieldDefLike,
  ownerSubjectKind: CustomEntityOwnerSubjectKind,
): { ok: true } | { ok: false; message: string } {
  if (def.isActive === false || def.deletedAt != null) {
    return { ok: false, message: `Owner field "${def.key}" is inactive or deleted` }
  }
  const cfg = (def.configJson ?? {}) as Record<string, unknown>
  if (cfg.multi === true) {
    return { ok: false, message: `Owner field "${def.key}" must be single-valued (multi=false)` }
  }

  const expectedEntityId = CUSTOM_ENTITY_OWNER_SUBJECT_ENTITY_IDS[ownerSubjectKind]
  const expectedIdKind = CUSTOM_ENTITY_OWNER_SUBJECT_IDENTIFIER_KINDS[ownerSubjectKind]

  if (def.kind === 'relation') {
    const relatedEntityId = typeof cfg.relatedEntityId === 'string' ? cfg.relatedEntityId.trim() : ''
    if (relatedEntityId === expectedEntityId) {
      return { ok: true }
    }
    return {
      ok: false,
      message: `Owner relation field "${def.key}" must target "${expectedEntityId}" for ownerSubjectKind "${ownerSubjectKind}"`,
    }
  }

  if (def.kind === 'text') {
    const identifierKind = typeof cfg.privacyIdentifierKind === 'string' ? cfg.privacyIdentifierKind.trim() : ''
    if (identifierKind === expectedIdKind) {
      return { ok: true }
    }
    return {
      ok: false,
      message: `Owner text field "${def.key}" must declare privacyIdentifierKind "${expectedIdKind}" for ownerSubjectKind "${ownerSubjectKind}"`,
    }
  }

  return {
    ok: false,
    message: `Owner field "${def.key}" must be a single-valued relation to "${expectedEntityId}" or text with privacyIdentifierKind "${expectedIdKind}"`,
  }
}

export function validateCustomEntityPrivacyPolicyAgainstDefs(
  policy: CustomEntityPrivacyPolicy,
  defsByKey: ReadonlyMap<string, CustomFieldDefLike>,
): { ok: true } | { ok: false; errors: Record<string, string> } {
  const parsed = customEntityPrivacyPolicySchema.safeParse(policy)
  if (!parsed.success) {
    const errors: Record<string, string> = {}
    for (const issue of parsed.error.issues) {
      const path = issue.path.join('.') || 'privacyPolicy'
      errors[path] = issue.message
    }
    return { ok: false, errors }
  }

  const normalized = parsed.data as CustomEntityPrivacyPolicy
  const errors: Record<string, string> = {}

  if (normalized.classification === 'no_personal_data') {
    for (const def of defsByKey.values()) {
      if (def.isActive === false || def.deletedAt != null) continue
      const idKind = typeof def.configJson?.privacyIdentifierKind === 'string'
        ? def.configJson.privacyIdentifierKind.trim()
        : ''
      if (idKind.length > 0) {
        errors.classification = `Entity cannot be classified as no_personal_data while field "${def.key}" declares privacyIdentifierKind "${idKind}"`
        break
      }
    }
  }

  if (normalized.ownerSubjectKind && normalized.ownerFieldKey) {
    const ownerDef = defsByKey.get(normalized.ownerFieldKey)
    if (!ownerDef) {
      errors.ownerFieldKey = `Owner field "${normalized.ownerFieldKey}" does not exist as an active custom field definition`
    } else {
      const ownerCheck = isValidOwnerFieldDef(ownerDef, normalized.ownerSubjectKind)
      if (!ownerCheck.ok) {
        errors.ownerFieldKey = ownerCheck.message
      }
    }
  }

  for (const key of normalized.exportFieldKeys ?? []) {
    const def = defsByKey.get(key)
    if (!def || def.isActive === false || def.deletedAt != null) {
      errors[`exportFieldKeys.${key}`] = `Export field "${key}" does not exist as an active custom field definition`
      continue
    }
    if (SECRET_FIELD_KEY_PATTERN.test(key)) {
      errors[`exportFieldKeys.${key}`] = `Export field "${key}" matches a restricted secret-key pattern`
    }
  }

  for (const key of normalized.retainedFieldKeys ?? []) {
    const def = defsByKey.get(key)
    if (!def || def.isActive === false || def.deletedAt != null) {
      errors[`retainedFieldKeys.${key}`] = `Retained field "${key}" does not exist as an active custom field definition`
      continue
    }
    if (normalized.classification === 'subject_owned' && key === normalized.ownerFieldKey) {
      errors[`retainedFieldKeys.${key}`] = `Retained field "${key}" cannot be the ownerFieldKey on subject_owned anonymization`
      continue
    }
    if (SECRET_FIELD_KEY_PATTERN.test(key)) {
      errors[`retainedFieldKeys.${key}`] = `Retained field "${key}" matches a restricted secret-key pattern`
      continue
    }
    const cfg = (def.configJson ?? {}) as Record<string, unknown>
    if (cfg.encrypted === true) {
      errors[`retainedFieldKeys.${key}`] = `Retained field "${key}" cannot be an encrypted personal-data field`
      continue
    }
    if (typeof cfg.privacyIdentifierKind === 'string' && cfg.privacyIdentifierKind.trim().length > 0) {
      errors[`retainedFieldKeys.${key}`] = `Retained field "${key}" cannot carry a privacyIdentifierKind`
      continue
    }
    if (def.kind === 'relation' || def.kind === 'attachment') {
      errors[`retainedFieldKeys.${key}`] = `Retained field "${key}" cannot be a relation or attachment field`
    }
  }

  for (const key of normalized.gdprReturnFieldKeys ?? []) {
    const def = defsByKey.get(key)
    if (!def || def.isActive === false || def.deletedAt != null) {
      errors[`gdprReturnFieldKeys.${key}`] = `GDPR return field "${key}" does not exist as an active custom field definition`
      continue
    }
    if (SECRET_FIELD_KEY_PATTERN.test(key)) {
      errors[`gdprReturnFieldKeys.${key}`] = `GDPR return field "${key}" matches a restricted secret-key pattern`
      continue
    }
    if (def.kind === 'attachment') {
      errors[`gdprReturnFieldKeys.${key}`] = `GDPR return field "${key}" cannot be an attachment field`
    }
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors }
  }
  return { ok: true }
}

export function getDeclaredCustomEntitySpec(entityId: string): CustomEntitySpec | null {
  try {
    const modules = getModules() as Array<{ customEntities?: CustomEntitySpec[] }>
    for (const mod of modules ?? []) {
      for (const spec of mod?.customEntities ?? []) {
        if (spec?.id === entityId) return spec
      }
    }
  } catch {
    // Modules registry may be uninitialized in isolated unit tests
  }
  return null
}

export async function resolveEffectiveCustomEntityPrivacyPolicy(
  em: EntityManager,
  entityId: string,
  scope: { tenantId: string; organizationId: string | null },
): Promise<ResolvedCustomEntityPrivacyPolicy> {
  const candidates: Array<{ entityId: string; tenantId: string | null; organizationId: string | null }> = []
  if (scope.organizationId) {
    candidates.push({ entityId, tenantId: scope.tenantId, organizationId: scope.organizationId })
  }
  candidates.push({ entityId, tenantId: scope.tenantId, organizationId: null })
  candidates.push({ entityId, tenantId: null, organizationId: null })

  for (const where of candidates) {
    const row = await em.findOne(CustomEntity, { ...where, deletedAt: null } as any)
    if (!row || row.privacyPolicyJson === null || row.privacyPolicyJson === undefined) continue
    const normalized = normalizeCustomEntityPrivacyPolicy(row.privacyPolicyJson)
    if (!normalized) {
      return {
        policy: { classification: 'unclassified' },
        source: 'db',
        invalidStoredPolicy: true,
      }
    }
    return { policy: normalized, source: 'db' }
  }

  const declared = getDeclaredCustomEntitySpec(entityId)
  if (declared?.privacy !== undefined && declared?.privacy !== null) {
    const normalized = normalizeCustomEntityPrivacyPolicy(declared.privacy)
    if (!normalized) {
      return {
        policy: { classification: 'unclassified' },
        source: 'ce',
        invalidStoredPolicy: true,
      }
    }
    return { policy: normalized, source: 'ce' }
  }

  return {
    policy: { classification: 'unclassified' },
    source: 'default',
  }
}

export async function resolveCustomEntityStorageGdprReturnDynamicPaths(ctx: {
  em?: EntityManager | null
  scope: DataExitScope
  row: Record<string, unknown>
}): Promise<DataExitGdprReturnDynamicResolution | null> {
  const entityType = typeof ctx.row.entity_type === 'string' ? ctx.row.entity_type.trim() : ''
  if (!entityType) return null
  if (!ctx.em) {
    return {
      unresolved: {
        target: `entities:custom_entity_storage:${entityType}`,
        reason: 'unclassified_custom_entity_doc',
      },
    }
  }

  const rowOrgId = typeof ctx.row.organization_id === 'string' ? ctx.row.organization_id : ctx.scope.organizationId
  const resolved = await resolveEffectiveCustomEntityPrivacyPolicy(ctx.em, entityType, {
    tenantId: ctx.scope.tenantId,
    organizationId: rowOrgId,
  })

  if (resolved.invalidStoredPolicy || resolved.policy.classification === 'unclassified') {
    return {
      unresolved: {
        target: `entities:custom_entity_storage:${entityType}`,
        reason: 'unclassified_custom_entity_doc',
      },
    }
  }

  const declaredReturnKeys = resolved.policy.gdprReturnFieldKeys ?? []
  if (declaredReturnKeys.length === 0) {
    return null
  }

  const defsByKey = await loadScopedActiveCustomFieldDefs(ctx.em, entityType, {
    tenantId: ctx.scope.tenantId,
    organizationId: rowOrgId,
  })
  const safeKeys = declaredReturnKeys.filter((key) => {
    if (SECRET_FIELD_KEY_PATTERN.test(key)) return false
    const def = defsByKey.get(key)
    if (!def || def.isActive === false || def.deletedAt != null) return false
    if (def.kind === 'attachment') return false
    return true
  })

  if (safeKeys.length === 0) {
    return null
  }

  const docObj =
    ctx.row.doc && typeof ctx.row.doc === 'object' && !Array.isArray(ctx.row.doc)
      ? (ctx.row.doc as Record<string, unknown>)
      : null
  const resolvedDocPaths: string[] = []
  const seenPaths = new Set<string>()
  const pushPath = (candidate: string) => {
    if (!seenPaths.has(candidate)) {
      seenPaths.add(candidate)
      resolvedDocPaths.push(candidate)
    }
  }
  for (const key of safeKeys) {
    if (docObj) {
      let matchedAlias = false
      for (const candidate of [key, `cf:${key}`, `cf_${key}`]) {
        if (Object.prototype.hasOwnProperty.call(docObj, candidate)) {
          pushPath(candidate)
          matchedAlias = true
        }
      }
      if (!matchedAlias) pushPath(key)
    } else {
      pushPath(key)
    }
  }

  return {
    allowNestedPaths: {
      doc: resolvedDocPaths,
    },
  }
}
