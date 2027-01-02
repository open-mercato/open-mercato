import type { SearchFieldPolicy } from '@open-mercato/shared/modules/search'
import { extractSearchableFields } from './field-policy'
import { isSecretFieldName } from './secret-fields'

const RECORD_IDENTITY_FIELDS = new Set([
  'id',
  'tenant_id', 'tenantId',
  'organization_id', 'organizationId',
  'created_at', 'createdAt',
  'updated_at', 'updatedAt',
])

function isCustomField(name: string): boolean {
  return name.startsWith('cf:') || name.startsWith('cf_')
}

/** Whether the module keeps this field out of search, or its name says that it holds a secret. */
export function isWithheldSearchField(name: string, policy: SearchFieldPolicy | undefined): boolean {
  return isSecretFieldName(name)
    || !matchesPolicy(name, { excluded: policy?.excluded, hashOnly: policy?.hashOnly }, true)
}

function matchesPolicy(name: string, policy: SearchFieldPolicy, customFieldKeys: boolean): boolean {
  return Object.keys(extractSearchableFields({ [name]: true }, { fieldPolicy: policy, customFieldKeys })).length > 0
}

/**
 * Whether a data-returning search surface may answer with this field of a record.
 *
 * Only what the owning module declares in `fieldPolicy.searchable` or `fieldPolicy.returnable` is
 * returned, next to the record's identity, scope and timestamps, so a module that declares nothing
 * exposes nothing else. `excluded`, `hashOnly` and secret-looking names always win. Tenant-defined
 * custom fields cannot be listed by a module and have no permission of their own beyond reading the
 * record, so they follow the record once the module has classified its fields.
 */
export function isReturnableSearchField(name: string, policy: SearchFieldPolicy | undefined): boolean {
  if (isWithheldSearchField(name, policy)) return false
  if (RECORD_IDENTITY_FIELDS.has(name)) return true
  const declared = [...(policy?.searchable ?? []), ...(policy?.returnable ?? [])]
  if (!declared.length) return false
  return isCustomField(name) || matchesPolicy(name, { searchable: declared }, false)
}

export function pickReturnableSearchFields(
  record: Record<string, unknown>,
  policy: SearchFieldPolicy | undefined,
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([name]) => isReturnableSearchField(name, policy)))
}
