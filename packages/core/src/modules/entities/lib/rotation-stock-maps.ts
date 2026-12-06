import type { EncryptedFieldRule } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'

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

export function isStaleSalesRotationField(entityId: string, rule: EncryptedFieldRule): boolean {
  return (entityId === 'sales:sales_order' || entityId === 'sales:sales_quote')
    && rule.field === 'catalog_snapshot' && !rule.hashField
}
