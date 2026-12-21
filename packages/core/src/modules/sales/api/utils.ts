import { createScopedApiHelpers } from '@open-mercato/shared/lib/api/scoped'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'

const {
  withScopedPayload,
  parseScopedCommandInput,
  requireRecordId,
  resolveCrudRecordId,
} = createScopedApiHelpers({
  messages: {
    tenantRequired: { key: 'sales.configuration.errors.tenant_required', fallback: 'Tenant context is required.' },
    organizationRequired: { key: 'sales.configuration.errors.organization_required', fallback: 'Organization context is required.' },
    idRequired: { key: 'sales.configuration.errors.id_required', fallback: 'Record identifier is required.' },
  },
})

export { withScopedPayload, parseScopedCommandInput, requireRecordId, resolveCrudRecordId }

export function buildFieldSearchFilter(
  search: string | null | undefined,
  fields: readonly string[],
): Record<string, unknown> | null {
  const term = typeof search === 'string' ? search.trim() : ''
  if (!term || !fields.length) return null
  const pattern = `%${escapeLikePattern(term)}%`
  return {
    $or: fields.map((field) => ({ [field]: { $ilike: pattern } })),
  }
}

/**
 * @deprecated earliest-removal=0.13.0 Use {@link buildFieldSearchFilter} with explicit entity columns instead of synthetic `search_text`.
 */
export function buildAggregateSearchFilter(search?: string | null): Record<string, unknown> | null {
  const term = typeof search === 'string' ? search.trim() : ''
  if (!term) return null
  return {
    search_text: { $ilike: `%${escapeLikePattern(term)}%` },
  }
}
