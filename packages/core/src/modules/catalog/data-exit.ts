import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Reviewed safe scalar leaf paths inside `catalog_products.dimensions` and
 * `catalog_product_variants.dimensions`.
 */
const CATALOG_DIMENSIONS_ALLOWED_PATHS = [
  'width',
  'height',
  'depth',
  'unit',
] as const

/**
 * Reviewed top-level scalar leaf paths inside `catalog_product_option_schemas.schema`.
 *
 * `schema.options` is an array of nested option-definition objects (each with
 * nested `choices` object arrays) that cannot be projected by flat leaf paths
 * and is fail-closed omitted by the GDPR return row projector.
 */
const CATALOG_OPTION_SCHEMA_ALLOWED_PATHS = [
  'version',
  'name',
  'description',
] as const

/**
 * Reviewed scalar audit leaf paths inside `catalog_price_history_entries.metadata`.
 *
 * Matches the write-side Omnibus/command keys written by `commands/prices.ts`,
 * `commands/products.ts`, `commands/variants.ts`, and `lib/omnibus.ts`
 * (`undoneCommand`, `redoneCommand`, `closedBy`, `reason`).
 */
const CATALOG_PRICE_HISTORY_METADATA_ALLOWED_PATHS = [
  'undoneCommand',
  'redoneCommand',
  'closedBy',
  'reason',
] as const

/**
 * Data Exit declaration for the Core `catalog` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies,
 * exclusions, denyFields, or tenant-shared opt-in).
 * Batch price writes use the same price and history rows and metadata as single writes.
 *
 * Scoping notes:
 * - 16 of 17 catalog tables carry non-null `tenant_id` and non-null
 *   `organization_id` for strict tenant+organization isolation.
 * - `catalog_price_kinds` carries non-null `tenant_id` and nullable
 *   `organization_id` (tenant-global price kinds are stored with
 *   `organization_id IS NULL`). Leaving `includeTenantSharedRowsInOrgScope`
 *   unset preserves standard Data Exit isolation: tenant-scope runs export all
 *   tenant price kinds cleanly, while organization-scoped runs strictly match
 *   `organization_id = :org` and report `organization_id IS NULL` rows in
 *   `excludedTenantShared`.
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted across all 17 entities as the scope root.
 * - Opaque arbitrary `metadata` JSONB columns across 11 entities
 *   (`catalog_product_option_schemas`, `catalog_products`, `catalog_services`,
 *   `catalog_service_media`, `catalog_service_work_requirements`,
 *   `catalog_product_unit_conversions`, `catalog_product_categories`,
 *   `catalog_product_offers`, `catalog_product_variants`,
 *   `catalog_product_variant_relations`, `catalog_product_variant_prices`) and
 *   unreviewed keys inside `catalog_price_history_entries.metadata`.
 * - `catalog_product_option_schemas.schema.options`: structured array of
 *   option-definition objects (with nested `choices` arrays) not expressible as
 *   flat scalar leaf paths.
 * - `catalog_product_variants.option_values`: dynamic tenant-defined key/value
 *   map (`Record<string, string>`) with no fixed static leaf allowlist.
 * - `catalog_product_category_suggestions.levels`: structured array of
 *   suggestion-level objects (with nested `alternatives` arrays), fail-closed
 *   omitted as an object array.
 *
 * Primitive arrays retained in `allowFields`:
 * - `catalog_products.gtu_codes` (`text[]` of GTU codes).
 * - `catalog_product_categories.ancestor_ids`, `child_ids`, `descendant_ids`
 *   (validated UUID `string[]` JSONB arrays).
 * - `catalog_product_category_suggestions.category_path_ids` (validated UUID
 *   `string[]` JSONB array).
 *
 * External files audit:
 * - `catalog` owns no out-of-database storage driver files of its own. Uploaded
 *   product, variant, offer, and service media referenced by `default_media_id`
 *   or `file_id` live in `attachments:attachment` and are enumerated by
 *   `attachments.files`. Merchant-supplied external URL strings in
 *   `default_media_url` / `catalog_service_media.url` are exported as URL text
 *   metadata only (remote third-party URLs are never fetched or mirrored).
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'catalog:catalog_option_schema_template': {
        allowFields: [
          'id',
          'organization_id',
          'name',
          'code',
          'description',
          'is_active',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          schema: [...CATALOG_OPTION_SCHEMA_ALLOWED_PATHS],
        },
      },
      'catalog:catalog_product': {
        allowFields: [
          'id',
          'organization_id',
          'title',
          'subtitle',
          'description',
          'sku',
          'handle',
          'tax_rate_id',
          'tax_rate',
          'product_type',
          'status_entry_id',
          'primary_currency_code',
          'default_unit',
          'default_sales_unit',
          'default_sales_unit_quantity',
          'uom_rounding_scale',
          'uom_rounding_mode',
          'unit_price_enabled',
          'unit_price_reference_unit',
          'unit_price_base_quantity',
          'default_media_id',
          'default_media_url',
          'weight_value',
          'weight_unit',
          'country_of_origin_code',
          'pkwiu_code',
          'cn_code',
          'hs_code',
          'tax_classification_code',
          'gtu_codes',
          'age_min',
          'is_excise_good',
          'excise_category',
          'requires_prescription',
          'hazmat_class',
          'un_number',
          'hazmat_packing_group',
          'contains_lithium_battery',
          'launch_at',
          'end_of_life_at',
          'available_from',
          'available_until',
          'min_order_qty',
          'max_order_qty',
          'order_qty_increment',
          'requires_shipping',
          'is_quote_only',
          'omnibus_exempt',
          'first_listed_at',
          'seo_title',
          'seo_description',
          'canonical_url',
          'custom_fieldset_code',
          'option_schema_id',
          'is_configurable',
          'is_active',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          dimensions: [...CATALOG_DIMENSIONS_ALLOWED_PATHS],
        },
      },
      'catalog:catalog_service': {
        allowFields: [
          'id',
          'organization_id',
          'title',
          'description',
          'scope',
          'category_id',
          'default_price_amount',
          'default_price_currency_code',
          'default_media_id',
          'default_media_url',
          'is_active',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'catalog:catalog_service_media': {
        allowFields: [
          'id',
          'service_id',
          'organization_id',
          'file_id',
          'url',
          'alt',
          'content_type',
          'sort_order',
          'is_default',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'catalog:catalog_service_work_requirement': {
        allowFields: [
          'id',
          'service_id',
          'organization_id',
          'target_type',
          'target_id',
          'label_snapshot',
          'allocation_mode',
          'allocation_value',
          'sort_order',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'catalog:catalog_product_unit_conversion': {
        allowFields: [
          'id',
          'product_id',
          'organization_id',
          'unit_code',
          'to_base_factor',
          'sort_order',
          'is_active',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'catalog:catalog_product_category': {
        allowFields: [
          'id',
          'organization_id',
          'name',
          'slug',
          'description',
          'parent_id',
          'root_id',
          'tree_path',
          'depth',
          'ancestor_ids',
          'child_ids',
          'descendant_ids',
          'is_active',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'catalog:catalog_product_category_assignment': {
        allowFields: [
          'id',
          'product_id',
          'category_id',
          'organization_id',
          'position',
          'created_at',
          'updated_at',
        ],
      },
      'catalog:catalog_product_category_suggestion': {
        allowFields: [
          'id',
          'product_id',
          'organization_id',
          'outcome',
          'category_id',
          'category_path_ids',
          'confidence',
          'status',
          'trigger',
          'provider',
          'model',
          'prompt_version',
          'cost_usd',
          'duration_ms',
          'requested_by_user_id',
          'reviewed_by_user_id',
          'reviewed_at',
          'created_at',
          'updated_at',
        ],
      },
      'catalog:catalog_product_tag': {
        allowFields: [
          'id',
          'organization_id',
          'label',
          'slug',
          'created_at',
          'updated_at',
        ],
      },
      'catalog:catalog_product_tag_assignment': {
        allowFields: [
          'id',
          'product_id',
          'tag_id',
          'organization_id',
          'created_at',
          'updated_at',
        ],
      },
      'catalog:catalog_offer': {
        allowFields: [
          'id',
          'product_id',
          'organization_id',
          'channel_id',
          'title',
          'description',
          'default_media_id',
          'default_media_url',
          'is_active',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'catalog:catalog_product_variant': {
        allowFields: [
          'id',
          'product_id',
          'organization_id',
          'name',
          'sku',
          'barcode',
          'gtin_type',
          'hs_code',
          'status_entry_id',
          'is_default',
          'is_active',
          'omnibus_exempt',
          'weight_value',
          'weight_unit',
          'tax_rate_id',
          'tax_rate',
          'default_media_id',
          'default_media_url',
          'custom_fieldset_code',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          dimensions: [...CATALOG_DIMENSIONS_ALLOWED_PATHS],
        },
      },
      'catalog:catalog_product_variant_relation': {
        allowFields: [
          'id',
          'parent_variant_id',
          'child_variant_id',
          'child_product_id',
          'organization_id',
          'relation_type',
          'is_required',
          'min_quantity',
          'max_quantity',
          'position',
          'created_at',
          'updated_at',
        ],
      },
      'catalog:catalog_price_kind': {
        allowFields: [
          'id',
          'organization_id',
          'code',
          'title',
          'display_mode',
          'currency_code',
          'is_promotion',
          'is_active',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'catalog:catalog_product_price': {
        allowFields: [
          'id',
          'variant_id',
          'product_id',
          'offer_id',
          'price_kind_id',
          'organization_id',
          'currency_code',
          'kind',
          'min_quantity',
          'max_quantity',
          'unit_price_net',
          'unit_price_gross',
          'tax_rate',
          'tax_amount',
          'channel_id',
          'user_id',
          'user_group_id',
          'customer_id',
          'customer_group_id',
          'starts_at',
          'ends_at',
          'created_at',
          'updated_at',
        ],
      },
      'catalog:catalog_price_history_entry': {
        allowFields: [
          'id',
          'organization_id',
          'price_id',
          'product_id',
          'variant_id',
          'offer_id',
          'channel_id',
          'price_kind_id',
          'price_kind_code',
          'currency_code',
          'unit_price_net',
          'unit_price_gross',
          'tax_rate',
          'tax_amount',
          'min_quantity',
          'max_quantity',
          'starts_at',
          'ends_at',
          'recorded_at',
          'change_type',
          'source',
          'is_announced',
          'idempotency_key',
        ],
        allowNestedPaths: {
          metadata: [...CATALOG_PRICE_HISTORY_METADATA_ALLOWED_PATHS],
        },
      },
    },
  },
}

export default dataExit
