import {
  getSearchModuleConfigs,
  getSearchModuleConfigsRevision,
  type SearchTokenParentSource,
} from '../../modules/search'
import {
  resolveSearchConfig,
  type ScopedFieldOverrides,
  type SearchConfig,
} from './config'

/**
 * Built-in exact-match field sets, intentionally kept strictly separate from the
 * substring-matching `DEFAULT_BLOCKLIST` in `config.ts`.
 */
export const DEFAULT_SEARCH_ENUM_FIELDS: readonly string[] = [
  'status',
  'lifecycle_stage',
  'source',
  'kind',
  'temperature',
  'activity_type',
  'interaction_type',
  'pipeline_stage',
  'body_format',
  'visibility',
  'priority',
  'direction',
  'ingest_status',
  'fulfillment_status',
  'payment_status',
  'totals_mode',
  'amounts_mode',
  'currency_code',
  'value_currency',
  'role',
  'channel',
  'severity',
  'scope',
  'document_kind',
  'context_type',
  'todo_source',
  'consent_type',
  'category',
  'commodity',
  'origin_country',
  'plot_type',
  'overall_tier',
  'conclusion',
  'action_type',
  'claim_type',
  'warranty_status',
  'quarantine_status',
  'disposition',
  'line_status',
  'qc_status',
  'theme_mode',
  'pricing_mode',
  'checkout_type',
  'default_locale',
  'default_currency_code',
  'product_type',
  'uom_rounding_mode',
  'excise_category',
  'primary_currency_code',
  'gtin_type',
  'display_mode',
  'schedule_type',
  'project_type',
  'author_kind',
  'grouping',
  'rounding_direction',
  'routed_via',
  'mime_type',
  'channel_provider_key',
  'recipient_type',
  'source_entity_type',
  'source_type',
  'reference_type',
  'actor_role',
  'provider_key',
]

export const DEFAULT_SEARCH_LONG_TEXT_FIELDS: readonly string[] = [
  'description',
  'body',
  'notes',
  'content',
  'summary',
  'comment',
  'comments',
  'internal_notes',
  'reason',
  'raw_text',
  'raw_html',
  'cleaned_text',
  'content_text',
  'content_html',
  'body_html',
  'loss_notes',
  'fault_description',
  'inspection_notes',
  'resolution_summary',
  'normalized_text',
  'seo_description',
  'decision_comment',
  'execution_error',
  'processing_error',
  'failure_reason',
  'error_message',
  'rejection_reason',
  'text',
]

export const DEFAULT_SEARCH_NON_SEARCHABLE_METADATA_FIELDS: readonly string[] = [
  'appearance_icon',
  'appearance_color',
  'next_interaction_icon',
  'next_interaction_color',
  'icon',
  'color',
  'primary_color',
  'secondary_color',
  'background_color',
  'capacity_unit_icon',
  'capacity_unit_color',
  'idempotency_key',
  'putaway_key',
  'source_key',
  'applied_receive_idempotency_keys',
]

export const DEFAULT_SEARCH_LITERAL_SEARCH_FIELDS: readonly string[] = []

export const DEFAULT_SEARCH_NUMERIC_FIELDS: readonly string[] = [
  'amount',
  'amount_currency',
  'debit',
  'credit',
  'quantity',
  'rate',
  'latitude',
  'longitude',
  'confidence',
  'annual_revenue',
  'approval_required_above',
  'area_ha',
  'cost_usd',
  'default_credit_limit',
  'max_budget',
  'reorder_point',
  'restocking_fee',
  'safety_stock',
  'capacity_units',
  'capacity_weight',
  'allocation_value',
  'budget_value',
  'min_order_value',
  'weight_value',
  'custom_amount_max',
  'custom_amount_min',
]

const DEFAULT_SEARCH_NUMERIC_FIELD_SET = new Set<string>(DEFAULT_SEARCH_NUMERIC_FIELDS)

const KNOWN_NUMERIC_FIELD_PATTERNS: readonly RegExp[] = [
  /(?:^|_)amount$/,
  /(?:^|_)amount_(?:net|gross|min|max)$/,
  /(?:^|_)quantity(?:_kg|_on_hand|_reserved|_allocated|_returned)?$/,
  /(?:^|_)qty$/,
  /^qty_/,
  /(?:^|_)price_(?:net|gross|amount|base_quantity)$/,
  /(?:^|_)rate(?:_net|_gross|_pct)?$/,
  /(?:^|_)percent$/,
  /(?:^|_)pct$/,
  /(?:^|_)factor$/,
  /(?:^|_)total_(?:net|gross)$/,
  /(?:^|_)value_(?:net|gross)$/,
  /(?:^|_)weight$/,
]

export type ResolvedEntitySearchFieldPolicy = {
  enumFields: ReadonlySet<string>
  longTextFields: ReadonlySet<string>
  literalSearchFields: ReadonlySet<string>
  nonSearchableMetadataFields: ReadonlySet<string>
  tokenExcludedFields?: ReadonlySet<string>
  jsonTokenPaths?: ReadonlyMap<string, readonly string[]>
  tokenParentSource?: SearchTokenParentSource
}

export type CompleteResolvedEntitySearchFieldPolicy = ResolvedEntitySearchFieldPolicy & {
  tokenExcludedFields: ReadonlySet<string>
  jsonTokenPaths: ReadonlyMap<string, readonly string[]>
}

type ModuleEntityPolicyEntry = {
  enumFields: Set<string>
  hashOnlyFields: Set<string>
  longTextFields: Set<string>
  literalSearchFields: Set<string>
  nonSearchableMetadataFields: Set<string>
  tokenExcludedFields: Set<string>
  jsonTokenPaths: Map<string, string[]>
  tokenParentSource?: SearchTokenParentSource
}

type GlobalFieldPolicyCacheState = {
  revision: number
  byEntity: Map<string, ModuleEntityPolicyEntry>
}

const FIELD_POLICY_CACHE_KEY = Symbol.for('@open-mercato/shared/search-field-policy-cache')
const PURE_DECIMAL_STRING_RE = /^[+-]?\d+\.\d+$/
const FORBIDDEN_JSON_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])

export function normalizeSearchPolicyFieldName(field: string): string {
  return field.trim().toLowerCase()
}

function toSnakeCasePolicyName(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/__/g, '_').toLowerCase()
}

function toCamelCasePolicyName(value: string): string {
  return value.replace(/_([a-z0-9])/g, (_, ch: string) => ch.toUpperCase())
}

function fieldPolicyNameVariants(field: string): string[] {
  const trimmed = String(field ?? '').trim()
  if (!trimmed) return []
  const lower = trimmed.toLowerCase()
  if (lower.startsWith('cf:')) {
    const bare = trimmed.slice(3).trim()
    if (!bare) return []
    const variants = [
      `cf:${bare.toLowerCase()}`,
      `cf:${toSnakeCasePolicyName(bare)}`,
      `cf:${toCamelCasePolicyName(bare).toLowerCase()}`,
    ]
    return Array.from(new Set(variants))
  }
  const variants = [
    lower,
    toSnakeCasePolicyName(trimmed),
    toCamelCasePolicyName(trimmed).toLowerCase(),
  ]
  return Array.from(new Set(variants))
}

function normalizeEntityType(entityType: string): string {
  return entityType.trim().toLowerCase()
}

function addNormalizedFields(target: Set<string>, fields: readonly string[] | undefined): void {
  if (!fields || !fields.length) return
  for (const field of fields) {
    const normalized = normalizeSearchPolicyFieldName(field)
    if (normalized.length > 0) target.add(normalized)
  }
}

function addNormalizedFieldVariants(target: Set<string>, fields: readonly string[] | undefined): void {
  if (!fields || !fields.length) return
  for (const field of fields) {
    for (const variant of fieldPolicyNameVariants(field)) {
      if (variant.length > 0) target.add(variant)
    }
  }
}

function mergeJsonTokenPaths(
  target: Map<string, string[]>,
  source: Record<string, readonly string[]> | undefined,
): void {
  if (!source) return
  for (const [rawField, rawPaths] of Object.entries(source)) {
    if (!Array.isArray(rawPaths)) continue
    const cleanedPaths: string[] = []
    for (const rawPath of rawPaths) {
      const trimmed = typeof rawPath === 'string' ? rawPath.trim() : ''
      if (!trimmed || cleanedPaths.includes(trimmed)) continue
      cleanedPaths.push(trimmed)
    }
    if (!cleanedPaths.length) continue
    for (const variant of fieldPolicyNameVariants(rawField)) {
      const existing = target.get(variant) ?? []
      const merged = [...existing]
      for (const entry of cleanedPaths) {
        if (!merged.includes(entry)) merged.push(entry)
      }
      target.set(variant, merged)
    }
  }
}

function getModulePolicyMap(): Map<string, ModuleEntityPolicyEntry> {
  const revision = getSearchModuleConfigsRevision()
  const g = globalThis as Record<symbol, unknown>
  const cached = g[FIELD_POLICY_CACHE_KEY] as GlobalFieldPolicyCacheState | undefined
  if (cached && cached.revision === revision) {
    return cached.byEntity
  }

  const byEntity = new Map<string, ModuleEntityPolicyEntry>()
  for (const moduleConfig of getSearchModuleConfigs()) {
    for (const entity of moduleConfig.entities) {
      // Read ALL declared entity policies regardless of `enabled: false` so policy-only
      // entries (e.g. phone_calls:phone_call, customers:customer_entity) take effect
      // without leaking into global Cmd+K / fulltext / vector search.
      const entityKey = normalizeEntityType(entity.entityId)
      if (!entityKey.length) continue
      let entry = byEntity.get(entityKey)
      if (!entry) {
        entry = {
          enumFields: new Set<string>(),
          hashOnlyFields: new Set<string>(),
          longTextFields: new Set<string>(),
          literalSearchFields: new Set<string>(),
          nonSearchableMetadataFields: new Set<string>(),
          tokenExcludedFields: new Set<string>(),
          jsonTokenPaths: new Map<string, string[]>(),
        }
        byEntity.set(entityKey, entry)
      }
      if (entity.fieldPolicy) {
        addNormalizedFields(entry.enumFields, entity.fieldPolicy.enumFields)
        addNormalizedFields(entry.hashOnlyFields, entity.fieldPolicy.hashOnly)
        addNormalizedFields(entry.longTextFields, entity.fieldPolicy.longTextFields)
        addNormalizedFields(entry.literalSearchFields, entity.fieldPolicy.literalSearchFields)
        addNormalizedFields(entry.nonSearchableMetadataFields, entity.fieldPolicy.nonSearchableMetadataFields)
        addNormalizedFieldVariants(entry.tokenExcludedFields, entity.fieldPolicy.tokenExcluded)
        addNormalizedFieldVariants(entry.tokenExcludedFields, entity.fieldPolicy.tokenExcludedFields)
        mergeJsonTokenPaths(entry.jsonTokenPaths, entity.fieldPolicy.jsonTokenPaths)
      }
      if (entity.tokenParentSource) {
        entry.tokenParentSource = entity.tokenParentSource
      }
    }
  }

  g[FIELD_POLICY_CACHE_KEY] = { revision, byEntity } satisfies GlobalFieldPolicyCacheState
  return byEntity
}

function applyScopedFieldOverrides(
  base: Iterable<string>,
  moduleFields: Iterable<string> | undefined,
  entityKey: string,
  overrides: ScopedFieldOverrides | undefined,
): Set<string> {
  const result = new Set<string>()
  for (const field of base) result.add(field)
  if (moduleFields) {
    for (const field of moduleFields) result.add(field)
  }
  if (!overrides) return result

  for (const field of overrides.includeGlobal) result.add(field)
  for (const field of overrides.excludeGlobal) result.delete(field)

  const entityIncludes = overrides.includeByEntity[entityKey]
  if (entityIncludes) {
    for (const field of entityIncludes) result.add(field)
  }
  const entityExcludes = overrides.excludeByEntity[entityKey]
  if (entityExcludes) {
    for (const field of entityExcludes) result.delete(field)
  }

  return result
}

export function resolveEntitySearchFieldPolicy(
  entityType: string,
  config?: SearchConfig,
): CompleteResolvedEntitySearchFieldPolicy {
  const cfg = config ?? resolveSearchConfig()
  const entityKey = normalizeEntityType(entityType)
  const moduleEntry = entityKey ? getModulePolicyMap().get(entityKey) : undefined

  return {
    enumFields: applyScopedFieldOverrides(
      DEFAULT_SEARCH_ENUM_FIELDS,
      moduleEntry?.enumFields,
      entityKey,
      cfg.enumFieldOverrides,
    ),
    longTextFields: applyScopedFieldOverrides(
      DEFAULT_SEARCH_LONG_TEXT_FIELDS,
      moduleEntry?.longTextFields,
      entityKey,
      cfg.longTextFieldOverrides,
    ),
    literalSearchFields: applyScopedFieldOverrides(
      DEFAULT_SEARCH_LITERAL_SEARCH_FIELDS,
      moduleEntry?.literalSearchFields,
      entityKey,
      cfg.literalSearchFieldOverrides,
    ),
    nonSearchableMetadataFields: new Set<string>([
      ...DEFAULT_SEARCH_NON_SEARCHABLE_METADATA_FIELDS,
      ...(moduleEntry?.nonSearchableMetadataFields ?? []),
    ]),
    tokenExcludedFields: new Set<string>(moduleEntry?.tokenExcludedFields ?? []),
    jsonTokenPaths: new Map<string, readonly string[]>(
      Array.from(moduleEntry?.jsonTokenPaths.entries() ?? [], ([key, paths]) => [key, [...paths]]),
    ),
    tokenParentSource: moduleEntry?.tokenParentSource,
  }
}

export function isPlaintextBypassField(
  policy: ResolvedEntitySearchFieldPolicy,
  field: string,
): boolean {
  const normalized = normalizeSearchPolicyFieldName(field)
  if (!normalized.length) return false
  return policy.enumFields.has(normalized) || policy.literalSearchFields.has(normalized)
}

export function isLongTextSearchField(
  policy: ResolvedEntitySearchFieldPolicy,
  field: string,
): boolean {
  const normalized = normalizeSearchPolicyFieldName(field)
  if (!normalized.length) return false
  return policy.longTextFields.has(normalized)
}

export function isTokenExcludedSearchField(
  policy: ResolvedEntitySearchFieldPolicy | undefined,
  field: string,
): boolean {
  const excluded = policy?.tokenExcludedFields
  if (!excluded || excluded.size === 0) return false
  for (const variant of fieldPolicyNameVariants(field)) {
    if (excluded.has(variant)) return true
  }
  return false
}

export function resolveJsonTokenPathsForField(
  policy: ResolvedEntitySearchFieldPolicy | undefined,
  field: string,
): readonly string[] | undefined {
  const map = policy?.jsonTokenPaths
  if (!map || map.size === 0) return undefined
  for (const variant of fieldPolicyNameVariants(field)) {
    const paths = map.get(variant)
    if (paths && paths.length > 0) return paths
  }
  return undefined
}

export function isKnownNumericSearchField(
  field: string,
  policy?: ResolvedEntitySearchFieldPolicy,
): boolean {
  const trimmed = String(field ?? '').trim()
  if (!trimmed) return false
  const lower = trimmed.toLowerCase()
  if (lower.startsWith('cf:')) return false
  if (policy?.literalSearchFields) {
    for (const variant of fieldPolicyNameVariants(trimmed)) {
      if (policy.literalSearchFields.has(variant)) return false
    }
  }
  const snake = toSnakeCasePolicyName(trimmed)
  if (DEFAULT_SEARCH_NUMERIC_FIELD_SET.has(snake)) return true
  return KNOWN_NUMERIC_FIELD_PATTERNS.some((pattern) => pattern.test(snake))
}

/**
 * Returns `true` for PostgreSQL `numeric`/`decimal` string representations such as
 * `"0.0000"`, `"23.00"`, or `"-12.50"`. Requires a single decimal point between ASCII
 * digits so integers, postal codes, phone numbers, SKUs, document numbers, and
 * multi-dot versions (`"1.2.3"`) are never suppressed.
 */
export function isNumericDecimalString(value: string): boolean {
  return PURE_DECIMAL_STRING_RE.test(value.trim())
}

export function parseStructuredJsonString(
  value: string,
): { isJson: true; parsed: Record<string, unknown> | unknown[] } | { isJson: false } {
  const trimmed = value.trim()
  if (trimmed.length < 2) return { isJson: false }
  const first = trimmed[0]
  const last = trimmed[trimmed.length - 1]
  if (!((first === '{' && last === '}') || (first === '[' && last === ']'))) {
    return { isJson: false }
  }
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed !== null && typeof parsed === 'object') {
      return { isJson: true, parsed: parsed as Record<string, unknown> | unknown[] }
    }
  } catch {
    // Plain text that starts with `{` or `[` but is not valid JSON.
  }
  return { isJson: false }
}

export type ExtractSearchTokenTextsOptions = {
  /**
   * When `true`, suppresses pure PostgreSQL `numeric`/`decimal` strings (`"0.0000"`, `"199.99"`).
   * Callers should enable this only for known numeric columns (`isKnownNumericSearchField`) so
   * decimal-shaped text or literal identifiers (e.g. document number `"123.456"`) stay searchable.
   */
  suppressDecimalStrings?: boolean
}

function collectJsonPathLeafValues(
  node: unknown,
  segments: readonly string[],
  index: number,
  out: string[],
  seen: Set<string>,
  suppressDecimalStrings: boolean,
): void {
  if (node === null || node === undefined) return
  if (index >= segments.length) {
    if (typeof node === 'string') {
      const trimmed = node.trim()
      if (!trimmed || (suppressDecimalStrings && isNumericDecimalString(trimmed))) return
      if (parseStructuredJsonString(trimmed).isJson) return
      if (!seen.has(trimmed)) {
        seen.add(trimmed)
        out.push(trimmed)
      }
      return
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        if (typeof item !== 'string') continue
        const trimmed = item.trim()
        if (!trimmed || (suppressDecimalStrings && isNumericDecimalString(trimmed))) continue
        if (parseStructuredJsonString(trimmed).isJson) continue
        if (!seen.has(trimmed)) {
          seen.add(trimmed)
          out.push(trimmed)
        }
      }
    }
    return
  }

  if (Array.isArray(node)) {
    for (const item of node) {
      collectJsonPathLeafValues(item, segments, index, out, seen, suppressDecimalStrings)
    }
    return
  }

  if (typeof node !== 'object') return
  const segment = segments[index]
  if (!segment || FORBIDDEN_JSON_PATH_SEGMENTS.has(segment)) return
  if (!Object.prototype.hasOwnProperty.call(node, segment)) return
  collectJsonPathLeafValues(
    (node as Record<string, unknown>)[segment],
    segments,
    index + 1,
    out,
    seen,
    suppressDecimalStrings,
  )
}

export function extractJsonPathValues(
  source: unknown,
  paths: readonly string[],
  options?: ExtractSearchTokenTextsOptions,
): string[] {
  if (!source || typeof source !== 'object' || !paths.length) return []
  const suppressDecimalStrings = options?.suppressDecimalStrings === true
  const out: string[] = []
  const seen = new Set<string>()
  for (const rawPath of paths) {
    const segments = rawPath.split('.').map((segment) => segment.trim()).filter(Boolean)
    if (!segments.length) continue
    collectJsonPathLeafValues(source, segments, 0, out, seen, suppressDecimalStrings)
  }
  return out
}

function collectPrimitiveJsonArrayStrings(
  entries: readonly unknown[],
  out: string[],
  seen: Set<string>,
  suppressDecimalStrings: boolean,
): void {
  for (const entry of entries) {
    if (typeof entry !== 'string') continue
    if (!entry.length || (suppressDecimalStrings && isNumericDecimalString(entry))) continue
    if (parseStructuredJsonString(entry).isJson) continue
    if (!seen.has(entry)) {
      seen.add(entry)
      out.push(entry)
    }
  }
}

/**
 * Extracts tokenizable string values from a document field value while preventing
 * raw JSON object keys and (when `options.suppressDecimalStrings` is enabled for known
 * numeric columns) PostgreSQL decimal strings (`"0.0000"`) from entering `search_tokens`
 * or `search_text`.
 *
 * Works uniformly for both decrypted encrypted JSON strings and unencrypted JS objects.
 */
export function extractSearchTokenTexts(
  value: unknown,
  jsonPaths?: readonly string[],
  options?: ExtractSearchTokenTextsOptions,
): string[] {
  if (value === null || value === undefined) return []
  const hasJsonPaths = Boolean(jsonPaths && jsonPaths.length > 0)
  const suppressDecimalStrings = options?.suppressDecimalStrings === true

  if (typeof value === 'string') {
    const structured = parseStructuredJsonString(value)
    if (structured.isJson) {
      if (hasJsonPaths) {
        return extractJsonPathValues(structured.parsed, jsonPaths!, options)
      }
      if (Array.isArray(structured.parsed)) {
        const out: string[] = []
        collectPrimitiveJsonArrayStrings(structured.parsed, out, new Set<string>(), suppressDecimalStrings)
        return out
      }
      return []
    }
    if (suppressDecimalStrings && isNumericDecimalString(value)) return []
    return value.length > 0 ? [value] : []
  }

  if (Array.isArray(value)) {
    if (hasJsonPaths) {
      return extractJsonPathValues(value, jsonPaths!, options)
    }
    const out: string[] = []
    const seen = new Set<string>()
    for (const entry of value) {
      if (typeof entry !== 'string') continue
      for (const extracted of extractSearchTokenTexts(entry, undefined, options)) {
        if (!seen.has(extracted)) {
          seen.add(extracted)
          out.push(extracted)
        }
      }
    }
    return out
  }

  if (typeof value === 'object') {
    return hasJsonPaths ? extractJsonPathValues(value, jsonPaths!, options) : []
  }

  return []
}

export function isHashOnlySearchField(entityType: string, field: string): boolean {
  return getModulePolicyMap()
    .get(normalizeEntityType(entityType))
    ?.hashOnlyFields.has(normalizeSearchPolicyFieldName(field)) ?? false
}

export function resolveEntityTokenParentSource(entityType: string): SearchTokenParentSource | undefined {
  const entityKey = normalizeEntityType(entityType)
  if (!entityKey.length) return undefined
  return getModulePolicyMap().get(entityKey)?.tokenParentSource
}

export function clearSearchFieldPolicyCache(): void {
  const g = globalThis as Record<symbol, unknown>
  delete g[FIELD_POLICY_CACHE_KEY]
}
