import { OptionalProps } from '@mikro-orm/core'
import { Entity, Index, PrimaryKey, Property, Unique } from '@mikro-orm/decorators/legacy'

@Entity({ tableName: 'carrier_shipments' })
@Index({ properties: ['orderId', 'organizationId', 'tenantId'] })
@Index({ properties: ['providerKey', 'carrierShipmentId', 'organizationId'] })
@Index({ properties: ['organizationId', 'tenantId', 'unifiedStatus'] })
export class CarrierShipment {
  [OptionalProps]?: 'labelUrl' | 'labelData' | 'trackingEvents' | 'carrierStatus' | 'lastWebhookAt' | 'lastPolledAt' | 'createdAt' | 'updatedAt' | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'order_id', type: 'uuid' })
  orderId!: string

  @Property({ name: 'provider_key', type: 'text' })
  providerKey!: string

  @Property({ name: 'carrier_shipment_id', type: 'text' })
  carrierShipmentId!: string

  @Property({ name: 'tracking_number', type: 'text' })
  trackingNumber!: string

  @Property({ name: 'unified_status', type: 'text' })
  unifiedStatus: string = 'label_created'

  @Property({ name: 'carrier_status', type: 'text', nullable: true })
  carrierStatus?: string | null

  @Property({ name: 'label_url', type: 'text', nullable: true })
  labelUrl?: string | null

  @Property({ name: 'label_data', type: 'text', nullable: true })
  labelData?: string | null

  @Property({ name: 'tracking_events', type: 'jsonb', nullable: true })
  trackingEvents?: Array<{ status: string; occurredAt: string; location?: string }> | null

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'last_webhook_at', type: Date, nullable: true })
  lastWebhookAt?: Date | null

  @Property({ name: 'last_polled_at', type: Date, nullable: true })
  lastPolledAt?: Date | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'carrier_webhook_events' })
@Unique({
  name: 'carrier_webhook_events_idempotency_unique',
  properties: ['idempotencyKey', 'providerKey', 'organizationId', 'tenantId'],
})
export class CarrierWebhookProcessedEvent {
  [OptionalProps]?: 'processedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'provider_key', type: 'text' })
  providerKey!: string

  @Property({ name: 'idempotency_key', type: 'text' })
  idempotencyKey!: string

  @Property({ name: 'event_type', type: 'text' })
  eventType!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'processed_at', type: Date, onCreate: () => new Date() })
  processedAt: Date = new Date()
}

@Entity({ tableName: 'carrier_shipment_idempotency_keys' })
@Unique({
  name: 'carrier_shipment_idempotency_keys_unique',
  properties: ['idempotencyKey', 'providerKey', 'organizationId', 'tenantId'],
})
export class CarrierShipmentIdempotencyKey {
  [OptionalProps]?: 'shipmentId' | 'createdAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'provider_key', type: 'text' })
  providerKey!: string

  @Property({ name: 'idempotency_key', type: 'text' })
  idempotencyKey!: string

  @Property({ name: 'request_hash', type: 'text' })
  requestHash!: string

  @Property({ name: 'shipment_id', type: 'uuid', nullable: true })
  shipmentId?: string | null

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}

export type LabelPurchaseOutcome = 'claimed' | 'completed' | 'declined' | 'ambiguous'

@Entity({ tableName: 'carrier_label_purchase_attempts' })
@Unique({
  name: 'carrier_label_purchase_attempts_scope_unique',
  properties: ['organizationId', 'tenantId', 'packingTaskId', 'labelRequestId'],
})
export class CarrierLabelPurchaseAttempt {
  [OptionalProps]?: 'providerKey' | 'requestInput' | 'shipmentId' | 'outcome' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'packing_task_id', type: 'uuid' })
  packingTaskId!: string

  @Property({ name: 'label_request_id', type: 'uuid' })
  labelRequestId!: string

  @Property({ name: 'provider_key', type: 'text', nullable: true })
  providerKey?: string | null

  @Property({ name: 'request_input', type: 'jsonb', nullable: true })
  requestInput?: Record<string, unknown> | null

  @Property({ name: 'shipment_id', type: 'uuid', nullable: true })
  shipmentId?: string | null

  @Property({ name: 'outcome', type: 'text', default: 'claimed' })
  outcome: LabelPurchaseOutcome = 'claimed'

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}
