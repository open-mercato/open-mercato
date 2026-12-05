import { Collection, OptionalProps } from '@mikro-orm/core'
import {
  Entity,
  Index,
  ManyToOne,
  OneToMany,
  PrimaryKey,
  Property,
} from '@mikro-orm/decorators/legacy'
import type { JsonValue } from '@open-mercato/shared/lib/json'

export type WarehouseLocationType = 'zone' | 'aisle' | 'rack' | 'bin' | 'slot' | 'dock' | 'staging'
export type InventoryStrategy = 'fifo' | 'lifo' | 'fefo'
export type InventoryLotStatus = 'available' | 'hold' | 'quarantine' | 'expired'
export type InventoryReservationSourceType = 'order' | 'transfer' | 'manual'
export type InventoryReservationStatus = 'active' | 'released' | 'fulfilled'
export type InventoryMovementType =
  | 'receipt'
  | 'putaway'
  | 'pick'
  | 'pack'
  | 'ship'
  | 'adjust'
  | 'transfer'
  | 'cycle_count'
  | 'return_receive'
export type InventoryMovementReferenceType = 'po' | 'so' | 'transfer' | 'manual' | 'qc' | 'rma'
export type AsnStatus = 'draft' | 'in_transit' | 'received' | 'closed'
export type ReceivingLineQcStatus = 'pending' | 'passed' | 'failed'
export type PutawayTaskStatus = 'open' | 'in_progress' | 'done' | 'cancelled'
export type PickWaveStatus = 'draft' | 'released' | 'in_progress' | 'completed' | 'cancelled'
export type PickTaskStatus = 'open' | 'in_progress' | 'done' | 'short' | 'cancelled'
export type PackingTaskStatus = 'open' | 'in_progress' | 'done' | 'shipped'
export type PackingLabelStatus = 'none' | 'requested' | 'printed' | 'failed'
type WmsOptionalProps = 'createdAt' | 'updatedAt' | 'deletedAt' | 'metadata'

abstract class WmsScopedEntity {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ type: 'jsonb', nullable: true })
  metadata?: JsonValue | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'wms_warehouses' })
@Index({ name: 'wms_warehouses_org_tenant_idx', properties: ['organizationId', 'tenantId'] })
@Index({
  name: 'wms_warehouses_org_code_unique_idx',
  expression:
    'create unique index "wms_warehouses_org_code_unique_idx" on "wms_warehouses" ("organization_id", "code") where deleted_at is null',
})
@Index({
  name: 'wms_warehouses_org_primary_unique_idx',
  expression:
    'create unique index "wms_warehouses_org_primary_unique_idx" on "wms_warehouses" ("organization_id") where deleted_at is null and is_primary = true',
})
export class Warehouse extends WmsScopedEntity {
  [OptionalProps]?: WmsOptionalProps | 'isActive' | 'isPrimary' | 'addressLine1' | 'city' | 'postalCode' | 'country' | 'timezone' | 'packLocationId'

  @Property({ type: 'text' })
  name!: string

  @Property({ type: 'text' })
  code!: string

  @Property({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean = true

  @Property({ name: 'is_primary', type: 'boolean', default: false })
  isPrimary: boolean = false

  @Property({ name: 'address_line1', type: 'text', nullable: true })
  addressLine1?: string | null

  @Property({ type: 'text', nullable: true })
  city?: string | null

  @Property({ name: 'postal_code', type: 'text', nullable: true })
  postalCode?: string | null

  @Property({ type: 'text', nullable: true })
  country?: string | null

  @Property({ type: 'text', nullable: true })
  timezone?: string | null

  @Property({ name: 'pack_location_id', type: 'uuid', nullable: true })
  packLocationId?: string | null

  @OneToMany(() => WarehouseZone, (zone) => zone.warehouse)
  zones = new Collection<WarehouseZone>(this)

  @OneToMany(() => WarehouseLocation, (location) => location.warehouse)
  locations = new Collection<WarehouseLocation>(this)
}

@Entity({ tableName: 'wms_warehouse_zones' })
@Index({ name: 'wms_warehouse_zones_org_tenant_idx', properties: ['organizationId', 'tenantId'] })
@Index({ name: 'wms_warehouse_zones_warehouse_idx', properties: ['warehouse'] })
@Index({
  name: 'wms_warehouse_zones_warehouse_code_unique_idx',
  expression:
    'create unique index "wms_warehouse_zones_warehouse_code_unique_idx" on "wms_warehouse_zones" ("warehouse_id", "code") where deleted_at is null',
})
export class WarehouseZone extends WmsScopedEntity {
  [OptionalProps]?: WmsOptionalProps | 'priority'

  @ManyToOne(() => Warehouse, { fieldName: 'warehouse_id' })
  warehouse!: Warehouse

  @Property({ type: 'text' })
  code!: string

  @Property({ type: 'text' })
  name!: string

  @Property({ type: 'integer', default: 0 })
  priority: number = 0
}

@Entity({ tableName: 'wms_warehouse_locations' })
@Index({ name: 'wms_warehouse_locations_org_tenant_idx', properties: ['organizationId', 'tenantId'] })
@Index({ name: 'wms_warehouse_locations_warehouse_idx', properties: ['warehouse'] })
@Index({ name: 'wms_warehouse_locations_parent_idx', properties: ['parent'] })
@Index({
  name: 'wms_warehouse_locations_warehouse_code_unique_idx',
  expression:
    'create unique index "wms_warehouse_locations_warehouse_code_unique_idx" on "wms_warehouse_locations" ("warehouse_id", "code") where deleted_at is null',
})
export class WarehouseLocation extends WmsScopedEntity {
  [OptionalProps]?: WmsOptionalProps | 'parent' | 'isActive' | 'capacityUnits' | 'capacityWeight' | 'constraints'

  @ManyToOne(() => Warehouse, { fieldName: 'warehouse_id' })
  warehouse!: Warehouse

  @Property({ type: 'text' })
  code!: string

  @Property({ type: 'text' })
  type!: WarehouseLocationType

  @ManyToOne(() => WarehouseLocation, { fieldName: 'parent_id', nullable: true })
  parent?: WarehouseLocation | null

  @OneToMany(() => WarehouseLocation, (location) => location.parent)
  children = new Collection<WarehouseLocation>(this)

  @Property({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean = true

  @Property({ name: 'capacity_units', type: 'numeric', precision: 16, scale: 4, nullable: true })
  capacityUnits?: string | null

  @Property({ name: 'capacity_weight', type: 'numeric', precision: 16, scale: 4, nullable: true })
  capacityWeight?: string | null

  @Property({ type: 'jsonb', nullable: true })
  constraints?: JsonValue | null
}

@Entity({ tableName: 'wms_product_inventory_profiles' })
@Index({ name: 'wms_inventory_profiles_org_tenant_idx', properties: ['organizationId', 'tenantId'] })
@Index({
  name: 'wms_inventory_profiles_variant_unique_idx',
  expression:
    'create unique index "wms_inventory_profiles_variant_unique_idx" on "wms_product_inventory_profiles" ("organization_id", "catalog_variant_id") where deleted_at is null and catalog_variant_id is not null',
})
@Index({
  name: 'wms_inventory_profiles_product_unique_idx',
  expression:
    'create unique index "wms_inventory_profiles_product_unique_idx" on "wms_product_inventory_profiles" ("organization_id", "catalog_product_id") where deleted_at is null and catalog_variant_id is null',
})
export class ProductInventoryProfile extends WmsScopedEntity {
  [OptionalProps]?: WmsOptionalProps | 'catalogVariantId' | 'trackLot' | 'trackSerial' | 'trackExpiration' | 'reorderPoint' | 'safetyStock'

  @Property({ name: 'catalog_product_id', type: 'uuid' })
  catalogProductId!: string

  @Property({ name: 'catalog_variant_id', type: 'uuid', nullable: true })
  catalogVariantId?: string | null

  @Property({ name: 'default_uom', type: 'text' })
  defaultUom!: string

  @Property({ name: 'track_lot', type: 'boolean', default: false })
  trackLot: boolean = false

  @Property({ name: 'track_serial', type: 'boolean', default: false })
  trackSerial: boolean = false

  @Property({ name: 'track_expiration', type: 'boolean', default: false })
  trackExpiration: boolean = false

  @Property({ name: 'default_strategy', type: 'text' })
  defaultStrategy!: InventoryStrategy

  @Property({ name: 'reorder_point', type: 'numeric', precision: 16, scale: 4, default: '0' })
  reorderPoint: string = '0'

  @Property({ name: 'safety_stock', type: 'numeric', precision: 16, scale: 4, default: '0' })
  safetyStock: string = '0'
}

@Entity({ tableName: 'wms_inventory_lots' })
@Index({ name: 'wms_inventory_lots_org_tenant_idx', properties: ['organizationId', 'tenantId'] })
@Index({ name: 'wms_inventory_lots_variant_idx', properties: ['catalogVariantId'] })
@Index({
  name: 'wms_inventory_lots_variant_lot_unique_idx',
  expression:
    'create unique index "wms_inventory_lots_variant_lot_unique_idx" on "wms_inventory_lots" ("organization_id", "catalog_variant_id", "lot_number") where deleted_at is null',
})
export class InventoryLot extends WmsScopedEntity {
  [OptionalProps]?: WmsOptionalProps | 'batchNumber' | 'manufacturedAt' | 'bestBeforeAt' | 'expiresAt'

  @Property({ name: 'catalog_variant_id', type: 'uuid' })
  catalogVariantId!: string

  @Property({ type: 'text' })
  sku!: string

  @Property({ name: 'lot_number', type: 'text' })
  lotNumber!: string

  @Property({ name: 'batch_number', type: 'text', nullable: true })
  batchNumber?: string | null

  @Property({ name: 'manufactured_at', type: Date, nullable: true })
  manufacturedAt?: Date | null

  @Property({ name: 'best_before_at', type: Date, nullable: true })
  bestBeforeAt?: Date | null

  @Property({ name: 'expires_at', type: Date, nullable: true })
  expiresAt?: Date | null

  @Property({ type: 'text', default: 'available' })
  status: InventoryLotStatus = 'available'
}

@Entity({ tableName: 'wms_inventory_balances' })
@Index({ name: 'wms_inventory_balances_org_tenant_idx', properties: ['organizationId', 'tenantId'] })
@Index({ name: 'wms_inventory_balances_org_warehouse_variant_idx', properties: ['organizationId', 'warehouse', 'catalogVariantId'] })
@Index({ name: 'wms_inventory_balances_org_location_variant_idx', properties: ['organizationId', 'location', 'catalogVariantId'] })
@Index({
  name: 'wms_inventory_balances_org_lot_idx',
  expression:
    'create index "wms_inventory_balances_org_lot_idx" on "wms_inventory_balances" ("organization_id", "lot_id") where lot_id is not null and deleted_at is null',
})
@Index({
  name: 'wms_inventory_balances_serial_unique_idx',
  expression:
    'create unique index "wms_inventory_balances_serial_unique_idx" on "wms_inventory_balances" ("organization_id", "warehouse_id", "location_id", "catalog_variant_id", "serial_number") where serial_number is not null and deleted_at is null',
})
export class InventoryBalance extends WmsScopedEntity {
  [OptionalProps]?: WmsOptionalProps | 'lot' | 'serialNumber' | 'quantityAvailable'

  @ManyToOne(() => Warehouse, { fieldName: 'warehouse_id' })
  warehouse!: Warehouse

  @ManyToOne(() => WarehouseLocation, { fieldName: 'location_id' })
  location!: WarehouseLocation

  @Property({ name: 'catalog_variant_id', type: 'uuid' })
  catalogVariantId!: string

  @ManyToOne(() => InventoryLot, { fieldName: 'lot_id', nullable: true })
  lot?: InventoryLot | null

  @Property({ name: 'serial_number', type: 'text', nullable: true })
  serialNumber?: string | null

  @Property({ name: 'quantity_on_hand', type: 'numeric', precision: 16, scale: 4, default: '0' })
  quantityOnHand: string = '0'

  @Property({ name: 'quantity_reserved', type: 'numeric', precision: 16, scale: 4, default: '0' })
  quantityReserved: string = '0'

  @Property({ name: 'quantity_allocated', type: 'numeric', precision: 16, scale: 4, default: '0' })
  quantityAllocated: string = '0'

  @Property({
    name: 'quantity_available',
    type: 'numeric',
    precision: 16,
    scale: 4,
    generated: (cols) => `(${cols.quantityOnHand} - ${cols.quantityReserved} - ${cols.quantityAllocated}) stored`,
    hidden: true,
  })
  quantityAvailable!: string
}

@Entity({ tableName: 'wms_inventory_reservations' })
@Index({ name: 'wms_inventory_reservations_org_tenant_idx', properties: ['organizationId', 'tenantId'] })
@Index({ name: 'wms_inventory_reservations_source_idx', properties: ['organizationId', 'sourceType', 'sourceId'] })
@Index({ name: 'wms_inventory_reservations_status_idx', properties: ['organizationId', 'warehouse', 'catalogVariantId', 'status'] })
@Index({
  name: 'wms_inventory_reservations_idempotency_unique_idx',
  expression:
    'create unique index "wms_inventory_reservations_idempotency_unique_idx" on "wms_inventory_reservations" ("organization_id", "idempotency_key") where idempotency_key is not null and deleted_at is null and status = \'active\'',
})
export class InventoryReservation extends WmsScopedEntity {
  [OptionalProps]?: WmsOptionalProps | 'lot' | 'serialNumber' | 'expiresAt' | 'idempotencyKey' | 'orderCancelledAt'

  @ManyToOne(() => Warehouse, { fieldName: 'warehouse_id' })
  warehouse!: Warehouse

  @Property({ name: 'catalog_variant_id', type: 'uuid' })
  catalogVariantId!: string

  @ManyToOne(() => InventoryLot, { fieldName: 'lot_id', nullable: true })
  lot?: InventoryLot | null

  @Property({ name: 'serial_number', type: 'text', nullable: true })
  serialNumber?: string | null

  @Property({ type: 'numeric', precision: 16, scale: 4 })
  quantity!: string

  @Property({ name: 'source_type', type: 'text' })
  sourceType!: InventoryReservationSourceType

  @Property({ name: 'source_id', type: 'uuid' })
  sourceId!: string

  @Property({ name: 'expires_at', type: Date, nullable: true })
  expiresAt?: Date | null

  @Property({ name: 'order_cancelled_at', type: Date, nullable: true })
  orderCancelledAt?: Date | null

  @Property({ type: 'text', default: 'active' })
  status: InventoryReservationStatus = 'active'

  @Property({ name: 'idempotency_key', type: 'text', nullable: true })
  idempotencyKey?: string | null
}

@Entity({ tableName: 'wms_sales_order_warehouse_assignments' })
@Index({ name: 'wms_sowa_org_tenant_idx', properties: ['organizationId', 'tenantId'] })
@Index({
  name: 'wms_sowa_warehouse_idx',
  expression:
    'create index "wms_sowa_warehouse_idx" on "wms_sales_order_warehouse_assignments" ("warehouse_id")',
})
@Index({
  name: 'wms_sowa_org_order_unique_idx',
  expression:
    'create unique index "wms_sowa_org_order_unique_idx" on "wms_sales_order_warehouse_assignments" ("organization_id", "sales_order_id") where deleted_at is null',
})
export class SalesOrderWarehouseAssignment extends WmsScopedEntity {
  [OptionalProps]?: WmsOptionalProps | 'assignedBy' | 'notes'

  @Property({ name: 'sales_order_id', type: 'uuid' })
  salesOrderId!: string

  @ManyToOne(() => Warehouse, { fieldName: 'warehouse_id' })
  warehouse!: Warehouse

  @Property({ name: 'assigned_by', type: 'uuid', nullable: true })
  assignedBy?: string | null

  @Property({ type: 'text', nullable: true })
  notes?: string | null
}

@Entity({ tableName: 'wms_inventory_movements' })
@Index({ name: 'wms_inventory_movements_org_tenant_idx', properties: ['organizationId', 'tenantId'] })
@Index({
  name: 'wms_inventory_movements_variant_received_at_idx',
  expression:
    'create index "wms_inventory_movements_variant_received_at_idx" on "wms_inventory_movements" ("organization_id", "catalog_variant_id", "received_at" desc) where deleted_at is null',
})
@Index({ name: 'wms_inventory_movements_reference_idx', properties: ['organizationId', 'referenceType', 'referenceId'] })
@Index({
  name: 'wms_inventory_movements_warehouse_performed_at_idx',
  expression:
    'create index "wms_inventory_movements_warehouse_performed_at_idx" on "wms_inventory_movements" ("organization_id", "warehouse_id", "performed_at" desc) where deleted_at is null',
})
@Index({
  name: 'wms_inventory_movements_idempotency_unique_idx',
  expression:
    'create unique index "wms_inventory_movements_idempotency_unique_idx" on "wms_inventory_movements" ("organization_id", "idempotency_key") where idempotency_key is not null and deleted_at is null',
})
export class InventoryMovement extends WmsScopedEntity {
  [OptionalProps]?: WmsOptionalProps | 'locationFrom' | 'locationTo' | 'lot' | 'serialNumber' | 'reason' | 'reasonCode' | 'idempotencyKey'

  @ManyToOne(() => Warehouse, { fieldName: 'warehouse_id' })
  warehouse!: Warehouse

  @ManyToOne(() => WarehouseLocation, { fieldName: 'location_from_id', nullable: true })
  locationFrom?: WarehouseLocation | null

  @ManyToOne(() => WarehouseLocation, { fieldName: 'location_to_id', nullable: true })
  locationTo?: WarehouseLocation | null

  @Property({ name: 'catalog_variant_id', type: 'uuid' })
  catalogVariantId!: string

  @ManyToOne(() => InventoryLot, { fieldName: 'lot_id', nullable: true })
  lot?: InventoryLot | null

  @Property({ name: 'serial_number', type: 'text', nullable: true })
  serialNumber?: string | null

  @Property({ type: 'numeric', precision: 16, scale: 4 })
  quantity!: string

  @Property({ type: 'text' })
  type!: InventoryMovementType

  @Property({ name: 'reference_type', type: 'text' })
  referenceType!: InventoryMovementReferenceType

  @Property({ name: 'reference_id', type: 'uuid' })
  referenceId!: string

  @Property({ name: 'performed_by', type: 'uuid' })
  performedBy!: string

  @Property({ name: 'performed_at', type: Date })
  performedAt!: Date

  @Property({ name: 'received_at', type: Date })
  receivedAt!: Date

  @Property({ type: 'text', nullable: true })
  reason?: string | null

  @Property({ name: 'reason_code', type: 'text', nullable: true })
  reasonCode?: string | null

  @Property({ name: 'idempotency_key', type: 'text', nullable: true })
  idempotencyKey?: string | null
}

@Entity({ tableName: 'wms_asns' })
@Index({ name: 'wms_asns_org_tenant_idx', properties: ['organizationId', 'tenantId'] })
@Index({
  name: 'wms_asns_org_warehouse_status_expected_idx',
  properties: ['organizationId', 'warehouse', 'status', 'expectedAt'],
})
@Index({
  name: 'wms_asns_org_vendor_expected_idx',
  expression:
    'create index "wms_asns_org_vendor_expected_idx" on "wms_asns" ("organization_id", "vendor_id", "expected_at" desc) where deleted_at is null',
})
@Index({
  name: 'wms_asns_org_source_key_unique_idx',
  expression:
    'create unique index "wms_asns_org_source_key_unique_idx" on "wms_asns" ("organization_id", "source_key") where source_key is not null and deleted_at is null',
})
export class Asn extends WmsScopedEntity {
  [OptionalProps]?: WmsOptionalProps | 'vendorId' | 'referenceNumber' | 'notes' | 'status' | 'sourceKey'

  @ManyToOne(() => Warehouse, { fieldName: 'warehouse_id' })
  warehouse!: Warehouse

  @Property({ name: 'vendor_id', type: 'uuid', nullable: true })
  vendorId?: string | null

  @Property({ type: 'text', default: 'draft' })
  status: AsnStatus = 'draft'

  @Property({ name: 'expected_at', type: Date })
  expectedAt!: Date

  @Property({ name: 'reference_number', type: 'text', nullable: true })
  referenceNumber?: string | null

  /** Stable external linkage key (e.g. procurement goods receipt) for find-or-create. */
  @Property({ name: 'source_key', type: 'text', nullable: true })
  sourceKey?: string | null

  @Property({ type: 'text', nullable: true })
  notes?: string | null

  @OneToMany(() => ReceivingLine, (line) => line.asn)
  lines = new Collection<ReceivingLine>(this)
}

@Entity({ tableName: 'wms_receiving_lines' })
@Index({ name: 'wms_receiving_lines_org_tenant_idx', properties: ['organizationId', 'tenantId'] })
@Index({ name: 'wms_receiving_lines_org_asn_idx', properties: ['organizationId', 'asn'] })
@Index({
  name: 'wms_receiving_lines_org_variant_qc_idx',
  properties: ['organizationId', 'catalogVariantId', 'qcStatus'],
})
export class ReceivingLine extends WmsScopedEntity {
  [OptionalProps]?:
    | WmsOptionalProps
    | 'lotNumber'
    | 'serialNumbers'
    | 'targetStagingLocationId'
    | 'rejectionReason'
    | 'receivedQty'
    | 'qcStatus'

  @ManyToOne(() => Asn, { fieldName: 'asn_id' })
  asn!: Asn

  @Property({ name: 'catalog_variant_id', type: 'uuid' })
  catalogVariantId!: string

  @Property({ name: 'expected_qty', type: 'numeric', precision: 16, scale: 4 })
  expectedQty!: string

  @Property({ name: 'received_qty', type: 'numeric', precision: 16, scale: 4, default: '0' })
  receivedQty: string = '0'

  @Property({ name: 'lot_number', type: 'text', nullable: true })
  lotNumber?: string | null

  @Property({ name: 'serial_numbers', type: 'jsonb', nullable: true })
  serialNumbers?: string[] | null

  @Property({ name: 'qc_status', type: 'text', default: 'pending' })
  qcStatus: ReceivingLineQcStatus = 'pending'

  @Property({ name: 'target_staging_location_id', type: 'uuid', nullable: true })
  targetStagingLocationId?: string | null

  @Property({ name: 'rejection_reason', type: 'text', nullable: true })
  rejectionReason?: string | null
}

@Entity({ tableName: 'wms_putaway_tasks' })
@Index({ name: 'wms_putaway_tasks_org_tenant_idx', properties: ['organizationId', 'tenantId'] })
@Index({
  name: 'wms_putaway_tasks_org_warehouse_status_priority_idx',
  properties: ['organizationId', 'warehouse', 'status', 'priority'],
})
@Index({
  name: 'wms_putaway_tasks_org_assigned_status_idx',
  properties: ['organizationId', 'assignedTo', 'status'],
})
@Index({
  name: 'wms_putaway_tasks_org_putaway_key_unique_idx',
  expression:
    'create unique index "wms_putaway_tasks_org_putaway_key_unique_idx" on "wms_putaway_tasks" ("organization_id", "putaway_key") where putaway_key is not null and deleted_at is null and status <> \'cancelled\'',
})
export class PutawayTask extends WmsScopedEntity {
  [OptionalProps]?:
    | WmsOptionalProps
    | 'targetLocationId'
    | 'lotId'
    | 'serialNumber'
    | 'assignedTo'
    | 'priority'
    | 'status'
    | 'putawayKey'

  @ManyToOne(() => Warehouse, { fieldName: 'warehouse_id' })
  warehouse!: Warehouse

  @Property({ name: 'source_location_id', type: 'uuid' })
  sourceLocationId!: string

  @Property({ name: 'target_location_id', type: 'uuid', nullable: true })
  targetLocationId?: string | null

  @Property({ name: 'catalog_variant_id', type: 'uuid' })
  catalogVariantId!: string

  @Property({ name: 'lot_id', type: 'uuid', nullable: true })
  lotId?: string | null

  /** Set on quantity-one tasks created for a serial-tracked receipt. Null for aggregate tasks. */
  @Property({ name: 'serial_number', type: 'text', nullable: true })
  serialNumber?: string | null

  @Property({ type: 'numeric', precision: 16, scale: 4 })
  quantity!: string

  @Property({ type: 'text', default: 'open' })
  status: PutawayTaskStatus = 'open'

  @Property({ name: 'assigned_to', type: 'uuid', nullable: true })
  assignedTo?: string | null

  @Property({ type: 'integer', default: 5 })
  priority: number = 5

  /** Stable ASN-receive attempt key for find-or-create without scanning newest-N metadata. */
  @Property({ name: 'putaway_key', type: 'text', nullable: true })
  putawayKey?: string | null
}

@Entity({ tableName: 'wms_pick_waves' })
@Index({ name: 'wms_pick_waves_org_tenant_idx', properties: ['organizationId', 'tenantId'] })
@Index({
  name: 'wms_pick_waves_org_warehouse_status_priority_idx',
  properties: ['organizationId', 'warehouse', 'status', 'priority'],
})
export class PickWave extends WmsScopedEntity {
  [OptionalProps]?: WmsOptionalProps | 'status' | 'priority'

  @ManyToOne(() => Warehouse, { fieldName: 'warehouse_id' })
  warehouse!: Warehouse

  @Property({ type: 'text' })
  name!: string

  @Property({ type: 'text', default: 'draft' })
  status: PickWaveStatus = 'draft'

  @Property({ type: 'integer', default: 0 })
  priority: number = 0
}

@Entity({ tableName: 'wms_pick_tasks' })
@Index({ name: 'wms_pick_tasks_org_tenant_idx', properties: ['organizationId', 'tenantId'] })
@Index({
  name: 'wms_pick_tasks_org_wave_status_idx',
  properties: ['organizationId', 'pickWave', 'status'],
})
@Index({
  name: 'wms_pick_tasks_org_assigned_status_idx',
  properties: ['organizationId', 'assignedTo', 'status'],
})
@Index({
  name: 'wms_pick_tasks_org_order_status_idx',
  properties: ['organizationId', 'salesOrderId', 'status'],
})
@Index({
  name: 'wms_pick_tasks_live_bucket_unique_idx',
  expression:
    'create unique index "wms_pick_tasks_live_bucket_unique_idx" on "wms_pick_tasks" ("organization_id", "reservation_id", "source_balance_id") where deleted_at is null and status in (\'open\', \'in_progress\')',
})
export class PickTask extends WmsScopedEntity {
  [OptionalProps]?:
    | WmsOptionalProps
    | 'lotId'
    | 'serialNumber'
    | 'quantityPicked'
    | 'zeroShortResult'
    | 'movementAttempt'
    | 'status'
    | 'assignedTo'

  @ManyToOne(() => PickWave, { fieldName: 'pick_wave_id' })
  pickWave!: PickWave

  @ManyToOne(() => Warehouse, { fieldName: 'warehouse_id' })
  warehouse!: Warehouse

  @Property({ name: 'reservation_id', type: 'uuid' })
  reservationId!: string

  @Property({ name: 'source_balance_id', type: 'uuid' })
  sourceBalanceId!: string

  @Property({ name: 'sales_order_id', type: 'uuid' })
  salesOrderId!: string

  @Property({ name: 'catalog_variant_id', type: 'uuid' })
  catalogVariantId!: string

  @Property({ name: 'source_location_id', type: 'uuid' })
  sourceLocationId!: string

  @Property({ name: 'pack_location_id', type: 'uuid' })
  packLocationId!: string

  @Property({ name: 'lot_id', type: 'uuid', nullable: true })
  lotId?: string | null

  @Property({ name: 'serial_number', type: 'text', nullable: true })
  serialNumber?: string | null

  @Property({ name: 'quantity_requested', type: 'numeric', precision: 16, scale: 4 })
  quantityRequested!: string

  @Property({ name: 'quantity_picked', type: 'numeric', precision: 16, scale: 4, default: '0' })
  quantityPicked: string = '0'

  @Property({ name: 'zero_short_result', type: 'jsonb', nullable: true })
  zeroShortResult?: JsonValue | null

  @Property({ name: 'movement_attempt', type: 'integer', default: 1 })
  movementAttempt: number = 1

  @Property({ type: 'text', default: 'open' })
  status: PickTaskStatus = 'open'

  @Property({ name: 'assigned_to', type: 'uuid', nullable: true })
  assignedTo?: string | null
}

@Entity({ tableName: 'wms_packing_tasks' })
@Index({ name: 'wms_packing_tasks_org_tenant_idx', properties: ['organizationId', 'tenantId'] })
@Index({
  name: 'wms_packing_tasks_org_warehouse_status_idx',
  properties: ['organizationId', 'warehouse', 'status'],
})
@Index({
  name: 'wms_packing_tasks_org_order_status_idx',
  properties: ['organizationId', 'salesOrderId', 'status'],
})
@Index({
  name: 'wms_packing_tasks_org_wave_order_unique_idx',
  expression:
    'create unique index "wms_packing_tasks_org_wave_order_unique_idx" on "wms_packing_tasks" ("organization_id", "pick_wave_id", "sales_order_id") where deleted_at is null',
})
@Index({
  name: 'wms_packing_tasks_org_shipment_unique_idx',
  expression:
    'create unique index "wms_packing_tasks_org_shipment_unique_idx" on "wms_packing_tasks" ("organization_id", "sales_shipment_id") where deleted_at is null and sales_shipment_id is not null',
})
export class PackingTask extends WmsScopedEntity {
  [OptionalProps]?: WmsOptionalProps | 'salesShipmentId' | 'status' | 'labelStatus' | 'labelRequestId'

  @ManyToOne(() => PickWave, { fieldName: 'pick_wave_id' })
  pickWave!: PickWave

  @ManyToOne(() => Warehouse, { fieldName: 'warehouse_id' })
  warehouse!: Warehouse

  @Property({ name: 'sales_order_id', type: 'uuid' })
  salesOrderId!: string

  @Property({ name: 'sales_shipment_id', type: 'uuid', nullable: true })
  salesShipmentId?: string | null

  @Property({ name: 'pack_location_id', type: 'uuid' })
  packLocationId!: string

  @Property({ type: 'text', default: 'open' })
  status: PackingTaskStatus = 'open'

  @Property({ name: 'label_status', type: 'text', default: 'none' })
  labelStatus: PackingLabelStatus = 'none'

  @Property({ name: 'label_request_id', type: 'uuid', nullable: true })
  labelRequestId?: string | null
}

@Entity({ tableName: 'wms_packing_task_lines' })
@Index({ name: 'wms_packing_task_lines_org_tenant_idx', properties: ['organizationId', 'tenantId'] })
@Index({
  name: 'wms_packing_task_lines_org_task_idx',
  properties: ['organizationId', 'packingTask'],
})
export class PackingTaskLine extends WmsScopedEntity {
  [OptionalProps]?: WmsOptionalProps | 'lotId' | 'serialNumber' | 'quantityPacked'

  @ManyToOne(() => PackingTask, { fieldName: 'packing_task_id' })
  packingTask!: PackingTask

  @Property({ name: 'pick_task_id', type: 'uuid' })
  pickTaskId!: string

  @Property({ name: 'catalog_variant_id', type: 'uuid' })
  catalogVariantId!: string

  @Property({ name: 'lot_id', type: 'uuid', nullable: true })
  lotId?: string | null

  @Property({ name: 'serial_number', type: 'text', nullable: true })
  serialNumber?: string | null

  @Property({ name: 'quantity_picked', type: 'numeric', precision: 16, scale: 4 })
  quantityPicked!: string

  @Property({ name: 'quantity_packed', type: 'numeric', precision: 16, scale: 4, default: '0' })
  quantityPacked: string = '0'
}
