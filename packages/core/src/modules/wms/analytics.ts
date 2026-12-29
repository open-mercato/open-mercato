import type { AnalyticsModuleConfig } from '@open-mercato/shared/modules/analytics'

const SCOPE_FIELDS = ['tenant_id', 'organization_id']
const WAREHOUSE_LABEL = { table: 'wms_warehouses', idColumn: 'id', labelColumn: 'name' }
const VARIANT_LABEL = { table: 'catalog_product_variants', idColumn: 'id', labelColumn: 'name' }

/**
 * Warehouse data a dashboard can aggregate. Only event-like tables are registered: movements,
 * reservations and lots each have a date that the dashboard range can filter on. Stock balances are a
 * snapshot, not a series, so a date range would silently drop most of the stock; stock-level widgets
 * need their own endpoint and are not expressed here.
 */
export const analyticsConfig: AnalyticsModuleConfig = {
  entities: [
    {
      entityId: 'wms:inventory_movements',
      requiredFeatures: ['wms.view'],
      entityConfig: {
        tableName: 'wms_inventory_movements',
        dateField: 'performed_at',
        defaultScopeFields: SCOPE_FIELDS,
      },
      fieldMappings: {
        id: { dbColumn: 'id', type: 'uuid' },
        quantity: { dbColumn: 'quantity', type: 'numeric' },
        type: { dbColumn: 'type', type: 'text' },
        referenceType: { dbColumn: 'reference_type', type: 'text' },
        reasonCode: { dbColumn: 'reason_code', type: 'text' },
        warehouseId: { dbColumn: 'warehouse_id', type: 'uuid' },
        catalogVariantId: { dbColumn: 'catalog_variant_id', type: 'uuid' },
        performedAt: { dbColumn: 'performed_at', type: 'timestamp' },
        deletedAt: { dbColumn: 'deleted_at', type: 'timestamp' },
      },
      labelResolvers: {
        warehouseId: WAREHOUSE_LABEL,
        catalogVariantId: VARIANT_LABEL,
      },
    },
    {
      entityId: 'wms:inventory_reservations',
      requiredFeatures: ['wms.view'],
      entityConfig: {
        tableName: 'wms_inventory_reservations',
        dateField: 'created_at',
        defaultScopeFields: SCOPE_FIELDS,
      },
      fieldMappings: {
        id: { dbColumn: 'id', type: 'uuid' },
        quantity: { dbColumn: 'quantity', type: 'numeric' },
        status: { dbColumn: 'status', type: 'text' },
        sourceType: { dbColumn: 'source_type', type: 'text' },
        warehouseId: { dbColumn: 'warehouse_id', type: 'uuid' },
        catalogVariantId: { dbColumn: 'catalog_variant_id', type: 'uuid' },
        createdAt: { dbColumn: 'created_at', type: 'timestamp' },
        expiresAt: { dbColumn: 'expires_at', type: 'timestamp' },
        deletedAt: { dbColumn: 'deleted_at', type: 'timestamp' },
      },
      labelResolvers: {
        warehouseId: WAREHOUSE_LABEL,
        catalogVariantId: VARIANT_LABEL,
      },
    },
    {
      entityId: 'wms:inventory_lots',
      requiredFeatures: ['wms.view'],
      entityConfig: {
        tableName: 'wms_inventory_lots',
        dateField: 'created_at',
        defaultScopeFields: SCOPE_FIELDS,
      },
      fieldMappings: {
        id: { dbColumn: 'id', type: 'uuid' },
        status: { dbColumn: 'status', type: 'text' },
        sku: { dbColumn: 'sku', type: 'text' },
        catalogVariantId: { dbColumn: 'catalog_variant_id', type: 'uuid' },
        createdAt: { dbColumn: 'created_at', type: 'timestamp' },
        bestBeforeAt: { dbColumn: 'best_before_at', type: 'timestamp' },
        expiresAt: { dbColumn: 'expires_at', type: 'timestamp' },
        deletedAt: { dbColumn: 'deleted_at', type: 'timestamp' },
      },
      labelResolvers: {
        catalogVariantId: VARIANT_LABEL,
      },
    },
  ],
  attention: [
    {
      id: 'wms.lots.expiredAvailable',
      entityId: 'wms:inventory_lots',
      labelKey: 'wms.attention.lotsExpiredAvailable',
      labelFallback: 'Lots past their expiry date and still available: {count}',
      severity: 'high',
      filters: [
        { field: 'status', operator: 'eq', value: 'available' },
        { field: 'deletedAt', operator: 'is_null' },
      ],
      olderThan: { field: 'expiresAt', hours: 0 },
      href: '/backend/wms/lots',
    },
    {
      id: 'wms.reservations.stale',
      entityId: 'wms:inventory_reservations',
      labelKey: 'wms.attention.reservationsStale',
      labelFallback: 'Reservations still active after 2 days: {count}',
      severity: 'medium',
      filters: [
        { field: 'status', operator: 'eq', value: 'active' },
        { field: 'deletedAt', operator: 'is_null' },
      ],
      olderThan: { field: 'createdAt', hours: 48 },
      href: '/backend/wms/reservations',
    },
    {
      id: 'wms.reservations.pastExpiry',
      entityId: 'wms:inventory_reservations',
      labelKey: 'wms.attention.reservationsPastExpiry',
      labelFallback: 'Active reservations past their expiry: {count}',
      severity: 'medium',
      filters: [
        { field: 'status', operator: 'eq', value: 'active' },
        { field: 'deletedAt', operator: 'is_null' },
      ],
      olderThan: { field: 'expiresAt', hours: 0 },
      href: '/backend/wms/reservations',
    },
  ],
}

export const config = analyticsConfig

export default analyticsConfig
