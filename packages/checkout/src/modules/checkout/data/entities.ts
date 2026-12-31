import { OptionalProps } from '@mikro-orm/core'
import { Embedded, Entity, Index, PrimaryKey, Property, Unique } from '@mikro-orm/decorators/legacy'
import { ExactDecimalType } from '@open-mercato/shared/lib/db/exactDecimalType'
import { MoneyColumns } from '@open-mercato/shared/lib/db/moneyColumns'

@Entity({ tableName: 'checkout_link_templates' })
@Index({ properties: ['organizationId', 'tenantId', 'deletedAt'] })
export class CheckoutLinkTemplate {
  [OptionalProps]?:
    | 'title'
    | 'subtitle'
    | 'description'
    | 'logoAttachmentId'
    | 'logoUrl'
    | 'primaryColor'
    | 'secondaryColor'
    | 'backgroundColor'
    | 'themeMode'
    | 'fixedPriceAmount'
    | 'fixedPriceCurrencyCode'
    | 'fixedPriceIncludesTax'
    | 'fixedPriceOriginalAmount'
    | 'customAmountMin'
    | 'customAmountMax'
    | 'customAmountCurrencyCode'
    | 'priceListItems'
    | 'gatewayProviderKey'
    | 'gatewaySettings'
    | 'customFieldsetCode'
    | 'collectCustomerDetails'
    | 'customerFieldsSchema'
    | 'legalDocuments'
    | 'displayCustomFieldsOnPage'
    | 'successTitle'
    | 'successMessage'
    | 'cancelTitle'
    | 'cancelMessage'
    | 'errorTitle'
    | 'errorMessage'
    | 'successEmailSubject'
    | 'successEmailBody'
    | 'sendSuccessEmail'
    | 'errorEmailSubject'
    | 'errorEmailBody'
    | 'sendErrorEmail'
    | 'startEmailSubject'
    | 'startEmailBody'
    | 'sendStartEmail'
    | 'passwordHash'
    | 'maxCompletions'
    | 'status'
    | 'checkoutType'
    | 'salesChannelId'
    | 'flatRateShipping'
    | 'flatRateShippingLabel'
    | 'flatRateShippingTaxRate'
    | 'createdAt'
    | 'updatedAt'
    | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ type: 'text' })
  name!: string

  @Property({ type: 'text', nullable: true })
  title?: string | null

  @Property({ type: 'text', nullable: true })
  subtitle?: string | null

  @Property({ type: 'text', nullable: true })
  description?: string | null

  @Property({ name: 'logo_attachment_id', type: 'uuid', nullable: true })
  logoAttachmentId?: string | null

  @Property({ name: 'logo_url', type: 'text', nullable: true })
  logoUrl?: string | null

  @Property({ name: 'primary_color', type: 'text', nullable: true })
  primaryColor?: string | null

  @Property({ name: 'secondary_color', type: 'text', nullable: true })
  secondaryColor?: string | null

  @Property({ name: 'background_color', type: 'text', nullable: true })
  backgroundColor?: string | null

  @Property({ name: 'theme_mode', type: 'text', default: 'auto' })
  themeMode: 'light' | 'dark' | 'auto' = 'auto'

  @Property({ name: 'pricing_mode', type: 'text' })
  pricingMode!: 'fixed' | 'custom_amount' | 'price_list'

  @Property({ name: 'fixed_price_amount', type: ExactDecimalType, columnType: 'numeric', nullable: true })
  fixedPriceAmount?: string | null

  @Property({ name: 'fixed_price_currency_code', type: 'text', nullable: true })
  fixedPriceCurrencyCode?: string | null

  @Property({ name: 'fixed_price_includes_tax', type: 'boolean', default: true })
  fixedPriceIncludesTax: boolean = true

  @Property({ name: 'fixed_price_original_amount', type: ExactDecimalType, columnType: 'numeric', nullable: true })
  fixedPriceOriginalAmount?: string | null

  @Property({ name: 'custom_amount_min', type: ExactDecimalType, columnType: 'numeric', nullable: true })
  customAmountMin?: string | null

  @Property({ name: 'custom_amount_max', type: ExactDecimalType, columnType: 'numeric', nullable: true })
  customAmountMax?: string | null

  @Property({ name: 'custom_amount_currency_code', type: 'text', nullable: true })
  customAmountCurrencyCode?: string | null

  @Property({ name: 'price_list_items', type: 'jsonb', nullable: true })
  priceListItems?: Array<{ id: string; description: string; amount: number; amountExact?: string | null; currencyCode: string }> | null

  @Property({ name: 'gateway_provider_key', type: 'text', nullable: true })
  gatewayProviderKey?: string | null

  @Property({ name: 'gateway_settings', type: 'jsonb', nullable: true })
  gatewaySettings?: Record<string, unknown> | null

  @Property({ name: 'custom_fieldset_code', type: 'text', nullable: true })
  customFieldsetCode?: string | null

  @Property({ name: 'collect_customer_details', type: 'boolean', default: true })
  collectCustomerDetails: boolean = true

  @Property({ name: 'customer_fields_schema', type: 'jsonb', nullable: true })
  customerFieldsSchema?: Array<Record<string, unknown>> | null

  @Property({ name: 'legal_documents', type: 'jsonb', nullable: true })
  legalDocuments?: Record<string, unknown> | null

  @Property({ name: 'display_custom_fields_on_page', type: 'boolean', default: false })
  displayCustomFieldsOnPage: boolean = false

  @Property({ name: 'success_title', type: 'text', nullable: true })
  successTitle?: string | null

  @Property({ name: 'success_message', type: 'text', nullable: true })
  successMessage?: string | null

  @Property({ name: 'cancel_title', type: 'text', nullable: true })
  cancelTitle?: string | null

  @Property({ name: 'cancel_message', type: 'text', nullable: true })
  cancelMessage?: string | null

  @Property({ name: 'error_title', type: 'text', nullable: true })
  errorTitle?: string | null

  @Property({ name: 'error_message', type: 'text', nullable: true })
  errorMessage?: string | null

  @Property({ name: 'success_email_subject', type: 'text', nullable: true })
  successEmailSubject?: string | null

  @Property({ name: 'success_email_body', type: 'text', nullable: true })
  successEmailBody?: string | null

  @Property({ name: 'send_success_email', type: 'boolean', default: true })
  sendSuccessEmail: boolean = true

  @Property({ name: 'error_email_subject', type: 'text', nullable: true })
  errorEmailSubject?: string | null

  @Property({ name: 'error_email_body', type: 'text', nullable: true })
  errorEmailBody?: string | null

  @Property({ name: 'send_error_email', type: 'boolean', default: true })
  sendErrorEmail: boolean = true

  @Property({ name: 'start_email_subject', type: 'text', nullable: true })
  startEmailSubject?: string | null

  @Property({ name: 'start_email_body', type: 'text', nullable: true })
  startEmailBody?: string | null

  @Property({ name: 'send_start_email', type: 'boolean', default: true })
  sendStartEmail: boolean = true

  @Property({ name: 'password_hash', type: 'text', nullable: true })
  passwordHash?: string | null

  @Property({ name: 'max_completions', type: 'integer', nullable: true })
  maxCompletions?: number | null

  @Property({ type: 'text', default: 'draft' })
  status: 'draft' | 'active' | 'inactive' = 'draft'

  @Property({ name: 'checkout_type', type: 'text', default: 'pay_link' })
  checkoutType: 'pay_link' | 'simple_checkout' = 'pay_link'

  @Property({ name: 'sales_channel_id', type: 'uuid', nullable: true })
  salesChannelId?: string | null

  @Embedded(() => MoneyColumns, { prefix: 'flat_rate_shipping_', nullable: true })
  flatRateShipping?: MoneyColumns | null

  @Property({ name: 'flat_rate_shipping_label', type: 'text', nullable: true })
  flatRateShippingLabel?: string | null

  @Property({ name: 'flat_rate_shipping_tax_rate', type: ExactDecimalType, columnType: 'numeric', nullable: true })
  flatRateShippingTaxRate?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'checkout_links' })
@Index({ properties: ['organizationId', 'tenantId', 'status', 'deletedAt'] })
@Unique({ name: 'checkout_links_slug_index', properties: ['slug'], where: 'deleted_at is null' })
export class CheckoutLink extends CheckoutLinkTemplate {
  @Property({ name: 'template_id', type: 'uuid', nullable: true })
  templateId?: string | null

  @Property({ type: 'text' })
  slug!: string

  @Property({ name: 'completion_count', type: 'integer', default: 0 })
  completionCount: number = 0

  @Property({ name: 'active_reservation_count', type: 'integer', default: 0 })
  activeReservationCount: number = 0

  @Property({ name: 'is_locked', type: 'boolean', default: false })
  isLocked: boolean = false
}

@Entity({ tableName: 'checkout_link_cart_templates' })
@Index({ properties: ['organizationId', 'tenantId', 'deletedAt'] })
@Index({ properties: ['linkId', 'sortOrder'] })
export class CheckoutLinkCartTemplate {
  [OptionalProps]?:
    | 'productId'
    | 'variantId'
    | 'description'
    | 'sku'
    | 'quantity'
    | 'unitPriceOverride'
    | 'imageUrl'
    | 'isQuantityEditable'
    | 'sortOrder'
    | 'createdAt'
    | 'updatedAt'
    | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'link_id', type: 'uuid' })
  linkId!: string

  @Property({ name: 'product_id', type: 'uuid', nullable: true })
  productId?: string | null

  @Property({ name: 'variant_id', type: 'uuid', nullable: true })
  variantId?: string | null

  @Property({ type: 'text' })
  name!: string

  @Property({ type: 'text', nullable: true })
  description?: string | null

  @Property({ type: 'text', nullable: true })
  sku?: string | null

  @Property({ type: 'integer', default: 1 })
  quantity: number = 1

  /** A gross unit price in the line's `currencyCode`; null resolves the buyer's catalog price (§4.3). */
  @Embedded(() => MoneyColumns, { prefix: 'unit_price_override_', nullable: true })
  unitPriceOverride?: MoneyColumns | null

  @Property({ name: 'currency_code', type: 'text' })
  currencyCode!: string

  @Property({ name: 'image_url', type: 'text', nullable: true })
  imageUrl?: string | null

  @Property({ name: 'is_quantity_editable', type: 'boolean', default: false })
  isQuantityEditable: boolean = false

  @Property({ name: 'sort_order', type: 'integer', default: 0 })
  sortOrder: number = 0

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'checkout_link_slug_owners' })
export class CheckoutLinkSlugOwner {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ type: 'text', unique: true })
  slug!: string

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null
}

@Entity({ tableName: 'checkout_transactions' })
@Index({ properties: ['organizationId', 'tenantId', 'linkId', 'status'] })
@Index({ properties: ['organizationId', 'tenantId', 'createdAt'] })
@Index({ properties: ['gatewayTransactionId'] })
@Unique({
  name: 'checkout_transactions_organization_id_tenant_id_li_7548d_index',
  properties: ['organizationId', 'tenantId', 'linkId', 'idempotencyKey'],
})
export class CheckoutTransaction {
  [OptionalProps]?:
    | 'idempotencyKey'
    | 'customerData'
    | 'firstName'
    | 'lastName'
    | 'email'
    | 'phone'
    | 'gatewayTransactionId'
    | 'paymentStatus'
    | 'selectedPriceItemId'
    | 'acceptedLegalConsents'
    | 'ipAddress'
    | 'userAgent'
    | 'createdAt'
    | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'link_id', type: 'uuid' })
  linkId!: string

  @Property({ type: 'text' })
  status!: 'pending' | 'processing' | 'completed' | 'failed' | 'cancelled' | 'expired'

  @Property({ type: ExactDecimalType, columnType: 'numeric' })
  amount!: string

  @Property({ name: 'currency_code', type: 'text' })
  currencyCode!: string

  @Property({ name: 'idempotency_key', type: 'text' })
  idempotencyKey!: string

  @Property({ name: 'customer_data', type: 'jsonb', nullable: true })
  customerData?: Record<string, unknown> | null

  @Property({ name: 'first_name', type: 'text', nullable: true })
  firstName?: string | null

  @Property({ name: 'last_name', type: 'text', nullable: true })
  lastName?: string | null

  @Property({ type: 'text', nullable: true })
  email?: string | null

  @Property({ type: 'text', nullable: true })
  phone?: string | null

  @Property({ name: 'gateway_transaction_id', type: 'uuid', nullable: true })
  gatewayTransactionId?: string | null

  @Property({ name: 'payment_status', type: 'text', nullable: true })
  paymentStatus?: string | null

  @Property({ name: 'selected_price_item_id', type: 'text', nullable: true })
  selectedPriceItemId?: string | null

  @Property({ name: 'accepted_legal_consents', type: 'jsonb', nullable: true })
  acceptedLegalConsents?: Record<string, unknown> | null

  @Property({ name: 'ip_address', type: 'text', nullable: true })
  ipAddress?: string | null

  @Property({ name: 'user_agent', type: 'text', nullable: true })
  userAgent?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

export type CheckoutSessionStatus =
  | 'open'
  | 'awaiting_approval'
  | 'submitting'
  | 'awaiting_payment'
  | 'completed'
  | 'failed'
  | 'canceled'
  | 'expired'

export type CheckoutSessionStep = 'contact' | 'addresses' | 'delivery' | 'payment' | 'review'
export type CheckoutSessionInvalidationReason = 'address_changed' | 'cart_changed'

export type CheckoutSessionChannel = 'storefront' | 'pos' | 'pay_link' | 'agent' | 'api'

export type CheckoutSessionPendingEvent = { eventId: string; payload: Record<string, unknown> }

/**
 * One live session per cart (§9.0): the partial unique index keeps that exclusion after the cart
 * lock lapses, including a `failed` session whose order cancellation is still unresolved.
 */
@Entity({ tableName: 'checkout_sessions' })
@Unique({ name: 'checkout_sessions_token_hash_unique', properties: ['tokenHash'] })
@Index({ properties: ['tenantId', 'status', 'expiresAt'] })
@Index({ properties: ['tenantId', 'cartId', 'status'] })
@Unique({
  name: 'checkout_sessions_live_cart_unique',
  properties: ['tenantId', 'organizationId', 'cartId'],
  where: "status in ('open', 'awaiting_approval', 'submitting', 'awaiting_payment') or (status = 'failed' and submit_progress = 'compensating')",
})
@Index({
  name: 'checkout_sessions_pending_events_index',
  properties: ['tenantId', 'updatedAt'],
  where: 'pending_events is not null',
})
export class CheckoutSession {
  [OptionalProps]?:
    | 'storeId'
    | 'linkId'
    | 'status'
    | 'step'
    | 'email'
    | 'phone'
    | 'customerId'
    | 'customerUserId'
    | 'shippingAddress'
    | 'billingAddress'
    | 'billingSameAsShipping'
    | 'shippingMethod'
    | 'quotedTotals'
    | 'invalidationReason'
    | 'deliveryWindowId'
    | 'paymentMethodCode'
    | 'paymentIntentRef'
    | 'paymentExpiresAt'
    | 'purchaseOrderNumber'
    | 'creditReservationKey'
    | 'stockReservationKey'
    | 'submitIdempotencyKey'
    | 'submitAttempt'
    | 'submitProgress'
    | 'linkSlotAttempt'
    | 'submitStartedAt'
    | 'outcomeKind'
    | 'salesOrderId'
    | 'salesQuoteId'
    | 'termsAcceptedAt'
    | 'consentFlags'
    | 'failureCode'
    | 'failureDetail'
    | 'completedAt'
    | 'pendingEvents'
    | 'createdAt'
    | 'updatedAt'
    | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  /** SHA-256 hex of the session token; the plaintext token is never stored (C4). */
  @Property({ name: 'token_hash', type: 'text' })
  tokenHash!: string

  @Property({ name: 'cart_id', type: 'uuid' })
  cartId!: string

  @Property({ name: 'store_id', type: 'uuid', nullable: true })
  storeId?: string | null

  @Property({ name: 'link_id', type: 'uuid', nullable: true })
  linkId?: string | null

  @Property({ type: 'text' })
  channel!: CheckoutSessionChannel

  @Property({ type: 'text', default: 'open' })
  status: CheckoutSessionStatus = 'open'

  @Property({ type: 'text', default: 'contact' })
  step: CheckoutSessionStep = 'contact'

  @Property({ name: 'currency_code', type: 'text' })
  currencyCode!: string

  @Property({ type: 'text' })
  locale!: string

  @Property({ type: 'text', nullable: true })
  email?: string | null

  @Property({ type: 'text', nullable: true })
  phone?: string | null

  @Property({ name: 'customer_id', type: 'uuid', nullable: true })
  customerId?: string | null

  /** Creation-time copy for the audit trail; buyer binding always reads the live cart (§9.0). */
  @Property({ name: 'customer_user_id', type: 'uuid', nullable: true })
  customerUserId?: string | null

  @Property({ name: 'shipping_address', type: 'jsonb', nullable: true })
  shippingAddress?: Record<string, unknown> | null

  @Property({ name: 'billing_address', type: 'jsonb', nullable: true })
  billingAddress?: Record<string, unknown> | null

  @Property({ name: 'billing_same_as_shipping', type: 'boolean', default: false })
  billingSameAsShipping: boolean = false

  @Property({ name: 'shipping_method', type: 'jsonb', nullable: true })
  shippingMethod?: Record<string, unknown> | null

  @Property({ name: 'quoted_totals', type: 'jsonb', nullable: true })
  quotedTotals?: Record<string, unknown> | null

  /** §5.2: why `shipping_method` or `quoted_totals` was last cleared; reset by the next write that stores `quoted_totals`. */
  @Property({ name: 'invalidation_reason', type: 'text', nullable: true })
  invalidationReason?: CheckoutSessionInvalidationReason | null

  @Property({ name: 'delivery_window_id', type: 'uuid', nullable: true })
  deliveryWindowId?: string | null

  @Property({ name: 'payment_method_code', type: 'text', nullable: true })
  paymentMethodCode?: string | null

  @Property({ name: 'payment_intent_ref', type: 'text', nullable: true })
  paymentIntentRef?: string | null

  @Property({ name: 'payment_expires_at', type: Date, nullable: true })
  paymentExpiresAt?: Date | null

  @Property({ name: 'purchase_order_number', type: 'text', nullable: true })
  purchaseOrderNumber?: string | null

  @Property({ name: 'credit_reservation_key', type: 'text', nullable: true })
  creditReservationKey?: string | null

  @Property({ name: 'stock_reservation_key', type: 'text', nullable: true })
  stockReservationKey?: string | null

  @Property({ name: 'submit_idempotency_key', type: 'text', nullable: true })
  submitIdempotencyKey?: string | null

  @Property({ name: 'submit_attempt', type: 'integer', default: 0 })
  submitAttempt: number = 0

  @Property({ name: 'submit_progress', type: 'text', nullable: true })
  submitProgress?: string | null

  @Property({ name: 'link_slot_attempt', type: 'integer', nullable: true })
  linkSlotAttempt?: number | null

  @Property({ name: 'submit_started_at', type: Date, nullable: true })
  submitStartedAt?: Date | null

  @Property({ name: 'outcome_kind', type: 'text', nullable: true })
  outcomeKind?: 'order' | 'quote' | null

  @Property({ name: 'sales_order_id', type: 'uuid', nullable: true })
  salesOrderId?: string | null

  @Property({ name: 'sales_quote_id', type: 'uuid', nullable: true })
  salesQuoteId?: string | null

  @Property({ name: 'terms_accepted_at', type: Date, nullable: true })
  termsAcceptedAt?: Date | null

  @Property({ name: 'consent_flags', type: 'jsonb', nullable: true })
  consentFlags?: Record<string, boolean> | null

  @Property({ name: 'failure_code', type: 'text', nullable: true })
  failureCode?: string | null

  /** Never holds PII (§4.1). */
  @Property({ name: 'failure_detail', type: 'text', nullable: true })
  failureDetail?: string | null

  @Property({ name: 'expires_at', type: Date })
  expiresAt!: Date

  @Property({ name: 'completed_at', type: Date, nullable: true })
  completedAt?: Date | null

  @Property({ name: 'pending_events', type: 'jsonb', nullable: true })
  pendingEvents?: CheckoutSessionPendingEvent[] | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

/** Append-only audit trail (§4.2): never updated or deleted; `payload` is redacted at write time. */
@Entity({ tableName: 'checkout_session_events' })
@Index({ properties: ['tenantId', 'organizationId', 'sessionId', 'createdAt'] })
export class CheckoutSessionEvent {
  [OptionalProps]?: 'payload' | 'createdAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'session_id', type: 'uuid' })
  sessionId!: string

  @Property({ type: 'text' })
  kind!: string

  @Property({ type: 'jsonb', nullable: true })
  payload?: Record<string, unknown> | null

  @Property({ type: 'text' })
  actor!: 'buyer' | 'system' | 'merchant' | 'agent'

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}

export type CheckoutSessionAttemptOutcome = 'in_flight' | 'awaiting_payment' | 'completed' | 'failed' | 'interrupted'

/**
 * The replay record of one submit attempt (§4.5): inserted `in_flight` with the step 0 CAS, and
 * given its outcome and PII-free `terminal_result` in the transaction that ends or hands off the
 * attempt. Ownership stays on the session's attempt-pinned checkpoint writes.
 */
@Entity({ tableName: 'checkout_session_attempts' })
@Unique({
  name: 'checkout_session_attempts_idempotency_key_unique',
  properties: ['tenantId', 'organizationId', 'sessionId', 'idempotencyKey'],
})
@Unique({ name: 'checkout_session_attempts_attempt_unique', properties: ['tenantId', 'sessionId', 'attempt'] })
export class CheckoutSessionAttempt {
  [OptionalProps]?: 'outcome' | 'salesOrderId' | 'salesQuoteId' | 'terminalResult' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'session_id', type: 'uuid' })
  sessionId!: string

  @Property({ type: 'integer' })
  attempt!: number

  @Property({ name: 'idempotency_key', type: 'text' })
  idempotencyKey!: string

  @Property({ type: 'text', default: 'in_flight' })
  outcome: CheckoutSessionAttemptOutcome = 'in_flight'

  @Property({ name: 'sales_order_id', type: 'uuid', nullable: true })
  salesOrderId?: string | null

  @Property({ name: 'sales_quote_id', type: 'uuid', nullable: true })
  salesQuoteId?: string | null

  /** The `SubmitResponse` or the definitive failure (code, HTTP status, details); no PII, no `clientSecret`. */
  @Property({ name: 'terminal_result', type: 'jsonb', nullable: true })
  terminalResult?: Record<string, unknown> | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

export default [CheckoutLinkTemplate, CheckoutLink, CheckoutLinkCartTemplate, CheckoutTransaction, CheckoutSession, CheckoutSessionEvent, CheckoutSessionAttempt]
