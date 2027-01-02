import {
  clearDisallowedHashRules,
  getDeclaredHashRules,
  isEncryptionSettingsLocked,
  normalizeEncryptionName,
} from '@open-mercato/shared/lib/encryption/mapSettings'
import type { EncryptedFieldRule } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'

/**
 * Writes to an entity with locked settings follow its module's declaration. Maintenance therefore
 * covers the declared fields next to the stored ones, and only the hash columns the module declares.
 */
export function withDeclaredLockedFields<TMap extends { entityId: string; fieldsJson?: EncryptedFieldRule[] | null }>(
  map: TMap,
  declaredMaps: readonly ModuleEncryptionMap[],
): TMap {
  if (!isEncryptionSettingsLocked(map.entityId)) return map
  const stored = clearDisallowedHashRules(
    Array.isArray(map.fieldsJson) ? map.fieldsJson : [],
    getDeclaredHashRules(map.entityId, declaredMaps),
  )
  const declared = declaredMaps.filter(({ entityId }) => entityId === map.entityId).flatMap(({ fields }) => fields)
  const rules = new Map<string, EncryptedFieldRule>()
  for (const { field, hashField } of [...stored, ...declared]) {
    const name = normalizeEncryptionName(field)
    const existing = rules.get(name)
    rules.set(name, { field: existing?.field ?? field, hashField: existing?.hashField ?? hashField ?? null })
  }
  return { ...map, fieldsJson: [...rules.values()] }
}

/** Fields of a locked entity that only a stored map lists. Ordinary writes leave them as they are. */
export function listStoredOnlyLockedFields(
  entityId: string,
  fields: readonly EncryptedFieldRule[],
  declaredMaps: readonly ModuleEncryptionMap[],
): ReadonlySet<string> {
  const declaration = declaredMaps.filter((map) => map.entityId === entityId)
  if (!isEncryptionSettingsLocked(entityId) || declaration.length === 0) return new Set()
  const declared = new Set(declaration.flatMap((map) => map.fields.map(({ field }) => normalizeEncryptionName(field))))
  return new Set(fields.map(({ field }) => field).filter((field) => !declared.has(normalizeEncryptionName(field))))
}

export const accessLogRotationEntityId = 'audit_logs:access_log'

const accessLogRotationColumns = new Set(['resource_id', 'fields_json', 'context_json'])

type ActiveRotationRule = {
  tenantId: string | null
  organizationId: string | null
  column: string
  hashColumn: string | null
}

export function resolveAccessLogOrganizationAggregate(rules: readonly ActiveRotationRule[]): Map<string, string[]> {
  const tenantRules = new Map<string, ActiveRotationRule[]>()
  const globalHashes = new Set<string>()
  for (const rule of rules) {
    if (rule.tenantId === null) {
      if (rule.organizationId === null && rule.hashColumn) {
        globalHashes.add(rule.column)
        globalHashes.add(rule.hashColumn)
      }
      continue
    }
    const group = tenantRules.get(rule.tenantId)
    if (group) group.push(rule)
    else tenantRules.set(rule.tenantId, [rule])
  }
  const aggregate = new Map<string, string[]>()
  for (const [tenantId, group] of tenantRules) {
    const excluded = new Set(group.flatMap(rule => {
      if (rule.hashColumn) return [rule.column, rule.hashColumn]
      return rule.organizationId === null ? [rule.column] : []
    }))
    const columns = [...new Set(group.map(rule => rule.column))].filter(column =>
      accessLogRotationColumns.has(column) && !excluded.has(column) && !globalHashes.has(column),
    )
    if (columns.length) aggregate.set(tenantId, columns.sort((left, right) => left < right ? -1 : left > right ? 1 : 0))
  }
  return aggregate
}

const vectorProjectionFields = new Set([
  'links', 'payload', 'result_title', 'result_subtitle', 'result_icon', 'result_badge',
  'result_snapshot', 'primary_link_href', 'primary_link_label',
])

export function rotationMapExclusion(
  entityId: string,
  fields: readonly EncryptedFieldRule[],
  tableName: string | undefined,
  hasTenantColumn: boolean,
): 'vector' | 'session' | undefined {
  if (!tableName && entityId === 'vector:vector_search'
    && fields.every(({ field, hashField }) => !hashField && vectorProjectionFields.has(field))) {
    return 'vector'
  }
  if (entityId === 'customer_accounts:customer_user_session'
    && tableName === 'customer_user_sessions' && !hasTenantColumn
    && fields.every(({ field, hashField }) => !hashField && (field === 'ip_address' || field === 'user_agent'))) {
    return 'session'
  }
  return undefined
}

const staleSalesRotationFields: Record<string, ReadonlySet<string>> = {
  'sales:sales_order': new Set(['catalog_snapshot', 'promotion_snapshot']),
  'sales:sales_quote': new Set(['catalog_snapshot', 'promotion_snapshot', 'internal_notes']),
}

export function isStaleSalesRotationField(entityId: string, rule: EncryptedFieldRule): boolean {
  return !rule.hashField && Boolean(staleSalesRotationFields[entityId]?.has(rule.field))
}
