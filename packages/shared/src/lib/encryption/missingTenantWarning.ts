import { createLogger, type Logger } from '../logger'

const logger = createLogger('shared').child({ component: 'encryption' })

const EMPTY_SERIALIZED_VALUES = new Set(['', '{}', '[]'])
const MISSING_TENANT_CONTEXT_WARN_CAP = 5000
const missingTenantContextWarnings = new Set<string>()

const toSnakeCase = (value: string): string =>
  value.replace(/([A-Z])/g, '_$1').replace(/__/g, '_').toLowerCase()

const toCamelCase = (value: string): string =>
  value.replace(/_([a-z])/g, (_, char: string) => char.toUpperCase())

function findPayloadKey(payload: Record<string, unknown>, field: string): string | null {
  if (Object.prototype.hasOwnProperty.call(payload, field)) return field
  const snake = toSnakeCase(field)
  if (snake !== field && Object.prototype.hasOwnProperty.call(payload, snake)) return snake
  const camel = toCamelCase(field)
  if (camel !== field && camel !== snake && Object.prototype.hasOwnProperty.call(payload, camel)) return camel
  return null
}

export function carriesEncryptedFieldContent(value: unknown): boolean {
  if (value === null || value === undefined) return false
  if (typeof value === 'string') return !EMPTY_SERIALIZED_VALUES.has(value.trim())
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object' && !(value instanceof Date) && !Buffer.isBuffer(value)) {
    return Object.keys(value).length > 0
  }
  return true
}

export function collectPopulatedEncryptedFieldNames(
  payload: Record<string, unknown>,
  fields: readonly (string | { field: string })[],
): string[] {
  const populated: string[] = []
  for (const entry of fields) {
    const fieldName = typeof entry === 'string' ? entry : entry.field
    const key = findPayloadKey(payload, fieldName)
    if (key !== null && carriesEncryptedFieldContent(payload[key])) {
      populated.push(fieldName)
    }
  }
  return populated
}

/**
 * @internal Emits a throttled structured warning when an entity has declared encrypted fields with
 * non-empty values that cannot be encrypted because no tenant context resolved (`keyId === null`).
 * Field values are never logged — only the entity id and field names.
 */
export function warnMissingTenantContextForEncryption(
  entityId: string,
  fields: readonly string[],
  log: Pick<Logger, 'warn'> = logger,
): void {
  if (!fields.length) return
  if (missingTenantContextWarnings.has(entityId)) return
  if (missingTenantContextWarnings.size >= MISSING_TENANT_CONTEXT_WARN_CAP) {
    const oldest = missingTenantContextWarnings.values().next().value
    if (oldest !== undefined) missingTenantContextWarnings.delete(oldest)
  }
  missingTenantContextWarnings.add(entityId)
  log.warn('Declared encrypted fields were stored without encryption because tenant context is missing', {
    entityId,
    fields: [...fields],
    reason: 'missing_tenant_context',
    hint: 'Populate tenant_id on the entity or declare keyScope: "system" on its encryption map so values are encrypted at rest.',
  })
}

/** Test seam for the process-global missing-tenant-context encryption warning throttle. */
export function resetMissingTenantContextWarningsForTests(): void {
  missingTenantContextWarnings.clear()
}
