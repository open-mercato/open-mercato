import type { SearchFieldPolicy } from '../../modules/search'

/**
 * Encryption map entry as stored in the database.
 * Matches the structure from entities/data/entities EncryptionMap.
 */
export type EncryptionMapEntry = {
  field: string
  hashField?: string | null
}

/**
 * Configuration for field extraction.
 */
export type FieldExtractionConfig = {
  /** Encryption map entries from the database */
  encryptedFields?: EncryptionMapEntry[]
  /** Additional field policy from entity search config */
  fieldPolicy?: SearchFieldPolicy
  /**
   * When true, `fields` is a map of unprefixed custom-field keys (such as
   * `buildCustomFields`), so bare keys also match `cf:` / `cf_` policy entries.
   */
  customFieldKeys?: boolean
}

function camelToSnakeCase(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
}

function snakeToCamelCase(value: string): string {
  return value.replace(/_([a-z0-9])/g, (_, char: string) => char.toUpperCase())
}

function addCaseVariants(target: Set<string>, prefix: string, base: string): void {
  target.add(`${prefix}${base}`)
  const snake = camelToSnakeCase(base)
  const camel = snakeToCamelCase(base)
  target.add(`${prefix}${snake}`)
  target.add(`${prefix}${camel}`)
}

function expandFieldAliases(field: string, includeUnprefixedCustomFieldAliases = false): string[] {
  const aliases = new Set<string>([field])
  const hasCustomPrefix = field.startsWith('cf:') || field.startsWith('cf_')
  if (hasCustomPrefix) {
    const raw = field.slice(3)
    addCaseVariants(aliases, 'cf:', raw)
    addCaseVariants(aliases, 'cf_', raw)
    if (includeUnprefixedCustomFieldAliases) {
      addCaseVariants(aliases, '', raw)
    }
  } else {
    addCaseVariants(aliases, '', field)
    if (includeUnprefixedCustomFieldAliases) {
      addCaseVariants(aliases, 'cf:', field)
      addCaseVariants(aliases, 'cf_', field)
    }
  }
  return Array.from(aliases)
}

function buildPolicyAliasSet(
  fields: readonly string[] | undefined,
  includeUnprefixedCustomFieldAliases = false,
): Set<string> {
  const set = new Set<string>()
  if (!fields) return set
  for (const field of fields) {
    for (const alias of expandFieldAliases(field, includeUnprefixedCustomFieldAliases)) {
      set.add(alias)
    }
  }
  return set
}

function matchesAliasSet(
  field: string,
  aliasSet: Set<string>,
  includeUnprefixedCustomFieldAliases = false,
): boolean {
  if (aliasSet.size === 0) return false
  if (aliasSet.has(field)) return true
  for (const alias of expandFieldAliases(field, includeUnprefixedCustomFieldAliases)) {
    if (aliasSet.has(alias)) return true
  }
  return false
}

/**
 * Extract only searchable (non-sensitive) fields from a record.
 * This ensures encrypted and sensitive fields are never sent to external search providers.
 *
 * Field filtering logic:
 * 1. Exclude fields in encryption map (they contain encrypted data)
 * 2. Exclude fields in fieldPolicy.excluded
 * 3. Exclude fields in fieldPolicy.hashOnly (should only use hash-based search)
 * 4. If fieldPolicy.searchable is defined, only include those fields (whitelist mode)
 *
 * Supported aliases (`snake_case` ↔ `camelCase`, `cf:` ↔ `cf_`, and bare custom-field
 * keys when `config.customFieldKeys` is true) are normalized consistently across all
 * four checks while preserving deny-before-allow precedence.
 *
 * @param fields - All fields from the record
 * @param config - Extraction configuration with encryption map and field policy
 * @returns Object containing only safe-to-index fields
 */
export function extractSearchableFields(
  fields: Record<string, unknown>,
  config?: FieldExtractionConfig,
): Record<string, unknown> {
  const cfMode = Boolean(config?.customFieldKeys)
  const encryptedFieldSet = buildPolicyAliasSet(
    config?.encryptedFields?.map((e) => e.field),
    cfMode,
  )

  const policy = config?.fieldPolicy
  const searchableWhitelist = policy?.searchable
    ? buildPolicyAliasSet(policy.searchable, cfMode)
    : null
  const excludedBlacklist = buildPolicyAliasSet(
    [...(policy?.excluded ?? []), ...(policy?.hashOnly ?? [])],
    cfMode,
  )

  const result: Record<string, unknown> = {}

  for (const [field, value] of Object.entries(fields)) {
    // Skip null/undefined values
    if (value == null) continue

    // Skip encrypted fields
    if (matchesAliasSet(field, encryptedFieldSet, cfMode)) continue

    // Skip explicitly excluded and hash-only fields
    if (matchesAliasSet(field, excludedBlacklist, cfMode)) continue

    // If whitelist is defined, only include whitelisted fields
    if (searchableWhitelist && !matchesAliasSet(field, searchableWhitelist, cfMode)) continue

    result[field] = value
  }

  return result
}

/**
 * Extract fields that should use hash-based search only.
 * These are typically encrypted fields that have corresponding hash columns.
 *
 * @param fields - All fields from the record
 * @param config - Extraction configuration with encryption map and field policy
 * @returns Object containing field values for hash-based search
 */
export function extractHashOnlyFields(
  fields: Record<string, unknown>,
  config?: FieldExtractionConfig,
): Record<string, unknown> {
  const cfMode = Boolean(config?.customFieldKeys)
  const hashOnlyFromPolicy = buildPolicyAliasSet(config?.fieldPolicy?.hashOnly, cfMode)

  // Fields with hashField in encryption map are also hash-searchable
  const hashFieldsFromEncryption = buildPolicyAliasSet(
    config?.encryptedFields?.filter((e) => e.hashField).map((e) => e.field),
    cfMode,
  )

  const result: Record<string, unknown> = {}

  for (const [field, value] of Object.entries(fields)) {
    if (value == null) continue

    if (
      matchesAliasSet(field, hashOnlyFromPolicy, cfMode)
      || matchesAliasSet(field, hashFieldsFromEncryption, cfMode)
    ) {
      result[field] = value
    }
  }

  return result
}

/**
 * Build a complete field classification for a record.
 * Useful for debugging and understanding how fields will be indexed.
 *
 * @param fields - All fields from the record
 * @param config - Extraction configuration
 * @returns Classification of each field
 */
export function classifyFields(
  fields: Record<string, unknown>,
  config?: FieldExtractionConfig,
): {
  searchable: string[]
  hashOnly: string[]
  excluded: string[]
} {
  const cfMode = Boolean(config?.customFieldKeys)
  const searchable: string[] = []
  const hashOnly: string[] = []
  const excluded: string[] = []

  const encryptedFieldSet = buildPolicyAliasSet(
    config?.encryptedFields?.map((e) => e.field),
    cfMode,
  )
  const hashFieldsFromEncryption = buildPolicyAliasSet(
    config?.encryptedFields?.filter((e) => e.hashField).map((e) => e.field),
    cfMode,
  )

  const policy = config?.fieldPolicy
  const searchableWhitelist = policy?.searchable
    ? buildPolicyAliasSet(policy.searchable, cfMode)
    : null
  const hashOnlyFromPolicy = buildPolicyAliasSet(policy?.hashOnly, cfMode)
  const excludedFromPolicy = buildPolicyAliasSet(policy?.excluded, cfMode)

  for (const field of Object.keys(fields)) {
    // Check explicit exclusions
    if (matchesAliasSet(field, excludedFromPolicy, cfMode)) {
      excluded.push(field)
      continue
    }

    // Check hash-only
    if (
      matchesAliasSet(field, hashOnlyFromPolicy, cfMode)
      || matchesAliasSet(field, hashFieldsFromEncryption, cfMode)
    ) {
      hashOnly.push(field)
      continue
    }

    // Check encrypted (without hash)
    if (
      matchesAliasSet(field, encryptedFieldSet, cfMode)
      && !matchesAliasSet(field, hashFieldsFromEncryption, cfMode)
    ) {
      excluded.push(field)
      continue
    }

    // Check whitelist if defined
    if (searchableWhitelist && !matchesAliasSet(field, searchableWhitelist, cfMode)) {
      excluded.push(field)
      continue
    }

    searchable.push(field)
  }

  return { searchable, hashOnly, excluded }
}
