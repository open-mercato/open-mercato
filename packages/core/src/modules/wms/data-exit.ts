import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the Core `wms` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies,
 * exclusions, denyFields, or tenant-shared opt-in).
 *
 * Table classification (all 12 owned tables):
 * - Facility & configuration master data: `wms_warehouses`,
 *   `wms_warehouse_zones`, `wms_warehouse_locations`,
 *   `wms_product_inventory_profiles`.
 * - Inventory & lot/balance state: `wms_inventory_lots`,
 *   `wms_inventory_balances`, `wms_inventory_reservations`.
 * - Warehouse operations & staff-attributed movements/tasks:
 *   `wms_sales_order_warehouse_assignments`, `wms_inventory_movements`,
 *   `wms_asns`, `wms_receiving_lines`, `wms_putaway_tasks`.
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted across all 12 entities as the scope root.
 * - `metadata`: opaque unstructured JSONB metadata bag (`JsonValue`) inherited
 *   from `WmsScopedEntity` across all 12 entities without a fixed reviewed leaf
 *   schema (also stores internal operational keys such as `putawayKey`).
 * - `wms:warehouse_location.constraints`: opaque unstructured JSONB constraint
 *   bag (`z.record(z.string(), z.unknown())`) without a reviewed leaf schema.
 * - `wms:inventory_reservation.idempotency_key` and
 *   `wms:inventory_movement.idempotency_key`: internal operational request
 *   deduplication keys.
 * - `wms:putaway_task.putaway_key`: internal SHA-256-derived ASN-receive
 *   retry/deduplication key (`buildAsnReceivePutawayKey`).
 *
 * Primitive arrays retained in `allowFields`:
 * - `wms:receiving_line.serial_numbers`: JSONB primitive `string[]` array of
 *   received serial numbers.
 *
 * Scoping & external-file notes:
 * - All 12 tables carry non-null `tenant_id` and non-null `organization_id` for
 *   strict tenant and organization isolation (`includeTenantSharedRowsInOrgScope`
 *   remains unset).
 * - `wms` owns no out-of-database storage files or attachments; CSV inventory
 *   imports are validated and processed in memory and templates are generated
 *   on demand.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'wms:warehouse': {
        allowFields: [
          'id',
          'organization_id',
          'name',
          'code',
          'is_active',
          'is_primary',
          'address_line1',
          'city',
          'postal_code',
          'country',
          'timezone',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'wms:warehouse_zone': {
        allowFields: [
          'id',
          'organization_id',
          'warehouse_id',
          'code',
          'name',
          'priority',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'wms:warehouse_location': {
        allowFields: [
          'id',
          'organization_id',
          'warehouse_id',
          'code',
          'type',
          'parent_id',
          'is_active',
          'capacity_units',
          'capacity_weight',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'wms:product_inventory_profile': {
        allowFields: [
          'id',
          'organization_id',
          'catalog_product_id',
          'catalog_variant_id',
          'default_uom',
          'track_lot',
          'track_serial',
          'track_expiration',
          'default_strategy',
          'reorder_point',
          'safety_stock',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'wms:inventory_lot': {
        allowFields: [
          'id',
          'organization_id',
          'catalog_variant_id',
          'sku',
          'lot_number',
          'batch_number',
          'manufactured_at',
          'best_before_at',
          'expires_at',
          'status',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'wms:inventory_balance': {
        allowFields: [
          'id',
          'organization_id',
          'warehouse_id',
          'location_id',
          'catalog_variant_id',
          'lot_id',
          'serial_number',
          'quantity_on_hand',
          'quantity_reserved',
          'quantity_allocated',
          'quantity_available',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'wms:inventory_reservation': {
        allowFields: [
          'id',
          'organization_id',
          'warehouse_id',
          'catalog_variant_id',
          'lot_id',
          'serial_number',
          'quantity',
          'source_type',
          'source_id',
          'expires_at',
          'status',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'wms:sales_order_warehouse_assignment': {
        allowFields: [
          'id',
          'organization_id',
          'sales_order_id',
          'warehouse_id',
          'assigned_by',
          'notes',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'wms:inventory_movement': {
        allowFields: [
          'id',
          'organization_id',
          'warehouse_id',
          'location_from_id',
          'location_to_id',
          'catalog_variant_id',
          'lot_id',
          'serial_number',
          'quantity',
          'type',
          'reference_type',
          'reference_id',
          'performed_by',
          'performed_at',
          'received_at',
          'reason',
          'reason_code',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'wms:asn': {
        allowFields: [
          'id',
          'organization_id',
          'warehouse_id',
          'vendor_id',
          'status',
          'expected_at',
          'reference_number',
          'source_key',
          'notes',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'wms:receiving_line': {
        allowFields: [
          'id',
          'organization_id',
          'asn_id',
          'catalog_variant_id',
          'expected_qty',
          'received_qty',
          'lot_number',
          'serial_numbers',
          'qc_status',
          'target_staging_location_id',
          'rejection_reason',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'wms:putaway_task': {
        allowFields: [
          'id',
          'organization_id',
          'warehouse_id',
          'source_location_id',
          'target_location_id',
          'catalog_variant_id',
          'lot_id',
          'serial_number',
          'quantity',
          'status',
          'assigned_to',
          'priority',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
    },
  },
}

export default dataExit
