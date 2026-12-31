import { OptionalProps } from '@mikro-orm/core'
import { Entity, Index, PrimaryKey, Property, Unique } from '@mikro-orm/decorators/legacy'
import { ExactDecimalType } from '@open-mercato/shared/lib/db/exactDecimalType'

@Entity({ tableName: 'gateway_transactions' })
@Index({ properties: ['paymentId', 'organizationId', 'tenantId'] })
@Index({ properties: ['providerKey', 'providerSessionId', 'organizationId'] })
@Index({ properties: ['organizationId', 'tenantId', 'unifiedStatus'] })
@Index({
  name: 'gateway_transactions_retention_clear_updated_at_idx',
  expression:
    'create index "gateway_transactions_retention_clear_updated_at_idx" on "gateway_transactions" ("updated_at") where "unified_status" in (\'failed\', \'cancelled\', \'expired\') and ("gateway_metadata" is not null or "client_secret" is not null or "redirect_url" is not null)',
})
export class GatewayTransaction {
  [OptionalProps]?: 'unifiedStatus' | 'gatewayStatus' | 'providerSessionId' | 'gatewayPaymentId' | 'gatewayRefundId' | 'redirectUrl' | 'clientSecret' | 'capturedAmount' | 'refundedAmount' | 'gatewayMetadata' | 'webhookLog' | 'lastWebhookAt' | 'lastPolledAt' | 'expiresAt' | 'createdAt' | 'updatedAt' | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'payment_id', type: 'uuid' })
  paymentId!: string

  @Property({ name: 'provider_key', type: 'text' })
  providerKey!: string

  @Property({ name: 'provider_session_id', type: 'text', nullable: true })
  providerSessionId?: string | null

  @Property({ name: 'gateway_payment_id', type: 'text', nullable: true })
  gatewayPaymentId?: string | null

  @Property({ name: 'gateway_refund_id', type: 'text', nullable: true })
  gatewayRefundId?: string | null

  @Property({ name: 'unified_status', type: 'text' })
  unifiedStatus: string = 'pending'

  @Property({ name: 'gateway_status', type: 'text', nullable: true })
  gatewayStatus?: string | null

  @Property({ name: 'redirect_url', type: 'text', nullable: true })
  redirectUrl?: string | null

  @Property({ name: 'client_secret', type: 'text', nullable: true })
  clientSecret?: string | null

  @Property({ name: 'amount', type: ExactDecimalType, columnType: 'numeric' })
  amount!: string

  @Property({ name: 'captured_amount', type: ExactDecimalType, columnType: 'numeric', default: '0' })
  capturedAmount: string = '0'

  @Property({ name: 'refunded_amount', type: ExactDecimalType, columnType: 'numeric', default: '0' })
  refundedAmount: string = '0'

  @Property({ name: 'currency_code', type: 'text' })
  currencyCode!: string

  @Property({ name: 'gateway_metadata', type: 'jsonb', nullable: true })
  gatewayMetadata?: Record<string, unknown> | null

  @Property({ name: 'webhook_log', type: 'jsonb', nullable: true })
  webhookLog?: Array<{ eventType: string; receivedAt: string; idempotencyKey: string; unifiedStatus: string; processed: boolean }> | null

  @Property({ name: 'last_webhook_at', type: Date, nullable: true })
  lastWebhookAt?: Date | null

  @Property({ name: 'last_polled_at', type: Date, nullable: true })
  lastPolledAt?: Date | null

  @Property({ name: 'expires_at', type: Date, nullable: true })
  expiresAt?: Date | null

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'gateway_payment_operations' })
@Unique({
  name: 'gateway_payment_operations_scope_operation_unique',
  properties: ['operationId', 'organizationId', 'tenantId'],
})
@Index({ properties: ['transactionId', 'operationType', 'organizationId', 'tenantId'] })
@Index({ properties: ['status', 'leaseExpiresAt'] })
export class GatewayPaymentOperation {
  [OptionalProps]?: 'status' | 'attemptCount' | 'result' | 'reservedAmount' | 'leaseExpiresAt' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'operation_id', type: 'text' })
  operationId!: string

  @Property({ name: 'transaction_id', type: 'uuid' })
  transactionId!: string

  @Property({ name: 'operation_type', type: 'text' })
  operationType!: string

  @Property({ name: 'provider_key', type: 'text' })
  providerKey!: string

  @Property({ name: 'request_hash', type: 'text' })
  requestHash!: string

  @Property({ name: 'provider_idempotency_key', type: 'text' })
  providerIdempotencyKey!: string

  @Property({ name: 'status', type: 'text' })
  status: string = 'in_progress'

  @Property({ name: 'attempt_token', type: 'text' })
  attemptToken!: string

  @Property({ name: 'attempt_count', type: 'integer' })
  attemptCount: number = 1

  @Property({ name: 'result', type: 'jsonb', nullable: true })
  result?: Record<string, unknown> | null

  @Property({ name: 'reserved_amount', type: ExactDecimalType, columnType: 'numeric', nullable: true })
  reservedAmount?: string | null

  @Property({ name: 'lease_expires_at', type: Date, nullable: true })
  leaseExpiresAt?: Date | null

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

@Entity({ tableName: 'gateway_session_initializations' })
@Unique({
  name: 'gateway_session_initializations_scope_operation_unique',
  properties: ['operationKey', 'providerKey', 'organizationId', 'tenantId'],
})
@Index({
  name: 'gateway_session_initializations_prune_idx',
  expression:
    'create index "gateway_session_initializations_prune_idx" on "gateway_session_initializations" ("tenant_id", "organization_id", "updated_at") where "gateway_transaction_id" is not null',
})
@Index({
  name: 'gateway_session_initializations_retention_idx',
  properties: ['tenantId', 'organizationId', 'updatedAt', 'id'],
})
export class GatewaySessionInitialization {
  [OptionalProps]?: 'claimToken' | 'claimedAt' | 'gatewayTransactionId' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'operation_key', type: 'text' })
  operationKey!: string

  @Property({ name: 'provider_key', type: 'text' })
  providerKey!: string

  @Property({ name: 'claim_token', type: 'uuid', nullable: true })
  claimToken?: string | null

  @Property({ name: 'claimed_at', type: Date, nullable: true })
  claimedAt?: Date | null

  @Property({ name: 'gateway_transaction_id', type: 'uuid', nullable: true })
  gatewayTransactionId?: string | null

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

@Entity({ tableName: 'gateway_webhook_events' })
@Unique({
  name: 'gateway_webhook_events_idempotency_unique',
  properties: ['idempotencyKey', 'providerKey', 'organizationId', 'tenantId'],
})
export class WebhookProcessedEvent {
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
