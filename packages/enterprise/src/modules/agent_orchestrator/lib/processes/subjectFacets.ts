import { parseDecryptedFieldValue } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'

/**
 * `process_instances.subject_facets` is an encrypted jsonb column. A raw or
 * query-engine read decrypts it to its JSON text (the ORM load hook is the only
 * path that parses it back), so every non-ORM reader normalizes it here.
 */
export function readSubjectFacets(value: unknown): Record<string, unknown> | null {
  const parsed = typeof value === 'string' ? parseDecryptedFieldValue(value) : value
  if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  return parsed as Record<string, unknown>
}
