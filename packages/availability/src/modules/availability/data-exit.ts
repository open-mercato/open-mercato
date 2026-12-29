import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the `@open-mercato/availability` (`availability`)
 * module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * exclusions, no `denyFields` because `availability_policies` holds no
 * credential/secret/token/hash columns, and no tenant-shared opt-in).
 *
 * Scoping notes:
 * - `availability_policies` carries non-null `tenant_id` and non-null
 *   `organization_id` for strict tenant+organization isolation.
 * - All non-scope columns are scalar stock-availability policy settings (store,
 *   product, and variant target references, backorder/preorder settings, order
 *   quantity bounds, visibility/active flags, and timestamps).
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted as the scope root.
 *
 * External files audit:
 * - `availability` owns no out-of-database files, attachments, or external object
 *   sources.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'availability:availability_policy': {
        allowFields: [
          'id',
          'organization_id',
          'store_id',
          'product_id',
          'variant_id',
          'is_stock_managed',
          'allow_backorder',
          'backorder_lead_time_days',
          'preorder_release_at',
          'low_stock_threshold',
          'min_order_quantity',
          'max_order_quantity',
          'quantity_increment',
          'hide_when_out_of_stock',
          'is_active',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'availability:availability_reservation': {
        allowFields: [
          'id',
          'organization_id',
          'source_type',
          'source_id',
          'status',
          'expires_at',
          'order_id',
          'status_reason',
          'created_at',
          'updated_at',
        ],
      },
    },
  },
}

export default dataExit
