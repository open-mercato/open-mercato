import { OptionalProps } from '@mikro-orm/core'
import { Entity, Index, PrimaryKey, Property, Unique } from '@mikro-orm/decorators/legacy'
import type {
  AvailabilityReservationItemSnapshotInput,
  AvailabilityReservationLineOutcomeInput,
  AvailabilityReservationSourceTypeInput,
  AvailabilityReservationStatusInput,
  AvailabilityShortfallLine,
} from './validators'

@Entity({ tableName: 'availability_policies' })
@Index({ name: 'availability_policies_scope_idx', properties: ['tenantId', 'organizationId'] })
@Index({
  // Exactly one policy row per (store, product, variant) combination — nullable columns mean
  // "applies to all stores" / "product-level" / "store-level default". Postgres treats NULLs as
  // distinct by default, so the index is declared NULLS NOT DISTINCT (mirrors user_devices).
  name: 'availability_policies_scope_target_unique',
  expression:
    'create unique index "availability_policies_scope_target_unique" on "availability_policies" ("tenant_id", "organization_id", "store_id", "product_id", "variant_id") nulls not distinct where deleted_at is null',
})
export class AvailabilityPolicy {
  [OptionalProps]?:
    | 'storeId'
    | 'productId'
    | 'variantId'
    | 'isStockManaged'
    | 'allowBackorder'
    | 'backorderLeadTimeDays'
    | 'preorderReleaseAt'
    | 'lowStockThreshold'
    | 'minOrderQuantity'
    | 'maxOrderQuantity'
    | 'quantityIncrement'
    | 'hideWhenOutOfStock'
    | 'isActive'
    | 'createdAt'
    | 'updatedAt'
    | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  /** `catalog.EcommerceStore`-shaped id (not yet a real entity in this repo) — null = all stores. */
  @Property({ name: 'store_id', type: 'uuid', nullable: true })
  storeId?: string | null

  /** `catalog.CatalogProduct.id`. */
  @Property({ name: 'product_id', type: 'uuid', nullable: true })
  productId?: string | null

  /** `catalog.CatalogProductVariant.id`. Non-null requires `productId` non-null (validated). */
  @Property({ name: 'variant_id', type: 'uuid', nullable: true })
  variantId?: string | null

  /** `null` = inherit from the next less-specific row, then the §5.2 module default. */
  @Property({ name: 'is_stock_managed', type: 'boolean', nullable: true })
  isStockManaged?: boolean | null

  @Property({ name: 'allow_backorder', type: 'boolean', default: false })
  allowBackorder: boolean = false

  @Property({ name: 'backorder_lead_time_days', type: 'integer', nullable: true })
  backorderLeadTimeDays?: number | null

  @Property({ name: 'preorder_release_at', type: Date, nullable: true })
  preorderReleaseAt?: Date | null

  @Property({ name: 'low_stock_threshold', type: 'integer', nullable: true })
  lowStockThreshold?: number | null

  @Property({ name: 'min_order_quantity', type: 'integer', nullable: true })
  minOrderQuantity?: number | null

  @Property({ name: 'max_order_quantity', type: 'integer', nullable: true })
  maxOrderQuantity?: number | null

  @Property({ name: 'quantity_increment', type: 'integer', nullable: true })
  quantityIncrement?: number | null

  @Property({ name: 'hide_when_out_of_stock', type: 'boolean', default: false })
  hideWhenOutOfStock: boolean = false

  @Property({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean = true

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

export type AvailabilityReservationSourceType = AvailabilityReservationSourceTypeInput
/** `stock_lost` is terminal (§5.3). */
export type AvailabilityReservationStatus = AvailabilityReservationStatusInput
export type AvailabilityReservationLineOutcome = AvailabilityReservationLineOutcomeInput
/** One line of the `items` snapshot. Quantities are decimals with at most 4 places (§4.1 "Validation"). */
export type AvailabilityReservationItemSnapshot = AvailabilityReservationItemSnapshotInput

/**
 * One checkout hold (§5.3). Every transition is a conditional update on the expected `status`.
 * Not user-editable, so `updated_at` records transitions only and there is no optimistic-lock header;
 * no `deleted_at`, because the rows are the audit trail of the hold.
 */
@Entity({ tableName: 'availability_reservations' })
@Unique({
  name: 'availability_reservations_tenant_org_idempotency_unique',
  properties: ['tenantId', 'organizationId', 'idempotencyKey'],
})
@Index({
  name: 'availability_reservations_active_expiry_idx',
  expression:
    'create index "availability_reservations_active_expiry_idx" on "availability_reservations" ("expires_at") where "status" = \'active\'',
})
@Index({
  name: 'availability_reservations_source_idx',
  properties: ['tenantId', 'organizationId', 'sourceType', 'sourceId'],
})
export class AvailabilityReservation {
  [OptionalProps]?:
    | 'status'
    | 'warehouseIds'
    | 'wmsReservationIds'
    | 'orderId'
    | 'shortfall'
    | 'statusReason'
    | 'createdAt'
    | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  /** The caller's key (checkout `stock_reservation_key`), never the `wms` derived key. */
  @Property({ name: 'idempotency_key', type: 'text' })
  idempotencyKey!: string

  @Property({ name: 'source_type', type: 'text' })
  sourceType!: AvailabilityReservationSourceType

  /** Checkout session id. */
  @Property({ name: 'source_id', type: 'text' })
  sourceId!: string

  @Property({ type: 'text', default: 'active' })
  status: AvailabilityReservationStatus = 'active'

  /** `now() + ttlSeconds` at reserve; kept on `committed` rows for the record, ignored by the sweep. */
  @Property({ name: 'expires_at', type: Date })
  expiresAt!: Date

  @Property({ type: 'jsonb' })
  items!: AvailabilityReservationItemSnapshot[]

  /** The `warehouseIds` of the reserve call; `null` means every warehouse of the organization. */
  @Property({ name: 'warehouse_ids', type: 'jsonb', nullable: true })
  warehouseIds?: string[] | null

  /** `wms_inventory_reservations` ids the hold owns; empty when no line holds stock. */
  @Property({ name: 'wms_reservation_ids', type: 'jsonb', default: [] })
  wmsReservationIds: string[] = []

  /** Set by `commit`, also on `stock_lost`. */
  @Property({ name: 'order_id', type: 'uuid', nullable: true })
  orderId?: string | null

  /** Set only with `stock_lost`. */
  @Property({ type: 'jsonb', nullable: true })
  shortfall?: AvailabilityShortfallLine[] | null

  /** Reason of the last transition: the `release` reason, `ttl`, `reconciled`, `stock_lost_after_payment`. */
  @Property({ name: 'status_reason', type: 'text', nullable: true })
  statusReason?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}
