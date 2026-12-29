import type { EncryptedFieldRule } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'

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
