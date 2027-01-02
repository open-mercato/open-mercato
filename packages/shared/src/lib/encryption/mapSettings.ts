import type { ModuleEncryptionFieldRule, ModuleEncryptionMap } from '../../modules/encryption'

export const ENCRYPTION_SETTINGS_LOCKED_ERROR_CODE = 'encryption_settings_locked'
export const ENCRYPTION_HASH_FIELD_NOT_ALLOWED_ERROR_CODE = 'encryption_hash_field_not_allowed'

/**
 * Modules whose encryption settings follow their own declaration only. The audit trail records what
 * administrators do, so no tenant setting may change how its rows are written.
 */
const LOCKED_MODULE_IDS: ReadonlySet<string> = new Set(['audit_logs'])

type EncryptionRule = Pick<ModuleEncryptionFieldRule, 'field' | 'hashField'>

/** Column and property spellings of one name (`emailHash`, `email_hash`) normalize to the same value. */
export function normalizeEncryptionName(value: string): string {
  return value
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .replace(/__+/g, '_')
    .toLowerCase()
}

/** True when a tenant may not change the encryption settings of `entityId`. */
export function isEncryptionSettingsLocked(entityId: string): boolean {
  const moduleId = entityId.split(':', 1)[0] ?? ''
  return LOCKED_MODULE_IDS.has(normalizeEncryptionName(moduleId))
}

/**
 * The rules a write to a locked entity follows. Stored rules decide only whether the scope encrypts
 * at all; which fields and hash columns are written comes from the module's declaration. Without a
 * registered declaration the stored fields stay encrypted and no hash column is written.
 */
export function resolveLockedEntityWriteRules(
  stored: readonly EncryptionRule[],
  declared: readonly EncryptionRule[] | undefined,
): Array<{ field: string; hashField: string | null }> {
  return declared
    ? declared.map(({ field, hashField }) => ({ field, hashField: hashField ?? null }))
    : stored.map(({ field }) => ({ field, hashField: null }))
}

/** The `field` → `hashField` pairs the owning modules declare for `entityId`. */
export function getDeclaredHashRules(
  entityId: string,
  declaredMaps: readonly ModuleEncryptionMap[],
): Array<{ field: string; hashField: string }> {
  return declaredMaps
    .filter((map) => map.entityId === entityId)
    .flatMap((map) => map.fields)
    .flatMap(({ field, hashField }) => (hashField ? [{ field, hashField }] : []))
}

function hashRuleKey(field: string, hashField: string): string {
  return `${normalizeEncryptionName(field)}>${normalizeEncryptionName(hashField)}`
}

/**
 * The submitted rules whose hash column is not one of `allowed` for exactly that field. A hash column
 * receives a derived value on every write, so it may only be a column declared for that purpose.
 */
export function findDisallowedHashRules<TRule extends EncryptionRule>(
  submitted: readonly TRule[],
  allowed: readonly EncryptionRule[],
): TRule[] {
  const allowedKeys = new Set(
    allowed.flatMap(({ field, hashField }) => (hashField ? [hashRuleKey(field, hashField)] : [])),
  )
  return submitted.filter(({ field, hashField }) => Boolean(hashField?.trim()) && !allowedKeys.has(hashRuleKey(field, hashField!)))
}

/** The same rules, without the hash columns {@link findDisallowedHashRules} reports. */
export function clearDisallowedHashRules(
  rules: readonly EncryptionRule[],
  allowed: readonly EncryptionRule[],
): Array<{ field: string; hashField: string | null }> {
  const disallowed = new Set(findDisallowedHashRules(rules, allowed))
  return rules.map((rule) => ({ field: rule.field, hashField: disallowed.has(rule) ? null : rule.hashField ?? null }))
}
