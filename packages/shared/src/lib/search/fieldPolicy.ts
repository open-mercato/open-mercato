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
]

export const DEFAULT_SEARCH_LITERAL_SEARCH_FIELDS: readonly string[] = []

export type ResolvedEntitySearchFieldPolicy = {
  tokenExcludedFields?: ReadonlySet<string>
  enumFields: ReadonlySet<string>
  longTextFields: ReadonlySet<string>
  literalSearchFields: ReadonlySet<string>
  nonSearchableMetadataFields: ReadonlySet<string>
  tokenParentSource?: SearchTokenParentSource
}

type ModuleEntityPolicyEntry = {
  tokenExcludedFields: Set<string>
  enumFields: Set<string>
  hashOnlyFields: Set<string>
  longTextFields: Set<string>
  literalSearchFields: Set<string>
  nonSearchableMetadataFields: Set<string>
  tokenParentSource?: SearchTokenParentSource
}

type GlobalFieldPolicyCacheState = {
  revision: number
  byEntity: Map<string, ModuleEntityPolicyEntry>
}

const FIELD_POLICY_CACHE_KEY = Symbol.for('@open-mercato/shared/search-field-policy-cache')

export function normalizeSearchPolicyFieldName(field: string): string {
  return field.trim().toLowerCase()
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
          tokenExcludedFields: new Set<string>(),
          enumFields: new Set<string>(),
          hashOnlyFields: new Set<string>(),
          longTextFields: new Set<string>(),
          literalSearchFields: new Set<string>(),
          nonSearchableMetadataFields: new Set<string>(),
        }
        byEntity.set(entityKey, entry)
      }
      if (entity.fieldPolicy) {
        addNormalizedFields(entry.tokenExcludedFields, entity.fieldPolicy.tokenExcludedFields)
        addNormalizedFields(entry.enumFields, entity.fieldPolicy.enumFields)
        addNormalizedFields(entry.hashOnlyFields, entity.fieldPolicy.hashOnly)
        addNormalizedFields(entry.longTextFields, entity.fieldPolicy.longTextFields)
        addNormalizedFields(entry.literalSearchFields, entity.fieldPolicy.literalSearchFields)
        addNormalizedFields(entry.nonSearchableMetadataFields, entity.fieldPolicy.nonSearchableMetadataFields)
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
): ResolvedEntitySearchFieldPolicy {
  const cfg = config ?? resolveSearchConfig()
  const entityKey = normalizeEntityType(entityType)
  const moduleEntry = entityKey ? getModulePolicyMap().get(entityKey) : undefined

  return {
    tokenExcludedFields: moduleEntry?.tokenExcludedFields ?? new Set<string>(),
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
