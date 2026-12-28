import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Reviewed safe scalar leaf paths inside `exchange_rates.metadata`.
 *
 * Matches the write-side provider provenance written by `services/providers/nbp.ts`
 * (`table`, `tableNo`, `tradingDate`). Arbitrary user-supplied or future nested
 * keys inside `metadata` are omitted under default-deny projection.
 */
const EXCHANGE_RATE_METADATA_ALLOWED_PATHS = [
  'table',
  'tableNo',
  'tradingDate',
] as const

/**
 * Data Exit declaration for the Core `currencies` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies,
 * exclusions, denyFields, or tenant-shared opt-in; all three tables carry
 * non-null `tenant_id` and non-null `organization_id` for strict isolation).
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted across all 3 entities as the scope root.
 * - `exchange_rates.undo_lineage`: internal optimistic-lock / undo lineage
 *   marker (`hidden: true` on the ORM entity), not tenant business data.
 * - `exchange_rates.metadata.*`: arbitrary user-supplied JSON keys outside
 *   the reviewed NBP provider provenance leaves (`table`, `tableNo`,
 *   `tradingDate`) are omitted.
 * - `currency_fetch_configs.last_sync_message`: unredacted runtime HTTP /
 *   provider error text written directly from rate-fetching providers.
 * - `currency_fetch_configs.config`: opaque arbitrary JSONB custom provider
 *   configuration without a reviewed projection schema (could carry custom
 *   provider endpoints, headers, or credentials).
 *
 * External files audit:
 * - `currencies` owns no out-of-database files or external storage objects.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'currencies:currency': {
        allowFields: [
          'id',
          'organization_id',
          'code',
          'name',
          'symbol',
          'decimal_places',
          'thousands_separator',
          'decimal_separator',
          'is_base',
          'is_active',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'currencies:exchange_rate': {
        allowFields: [
          'id',
          'organization_id',
          'from_currency_code',
          'to_currency_code',
          'rate',
          'date',
          'source',
          'type',
          'external_reference',
          'is_active',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          metadata: [...EXCHANGE_RATE_METADATA_ALLOWED_PATHS],
        },
      },
      'currencies:currency_fetch_config': {
        allowFields: [
          'id',
          'organization_id',
          'provider',
          'is_enabled',
          'sync_time',
          'last_sync_at',
          'last_sync_status',
          'last_sync_count',
          'created_at',
          'updated_at',
        ],
      },
    },
  },
}

export default dataExit
