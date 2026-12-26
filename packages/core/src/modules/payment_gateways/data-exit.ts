import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the Core `payment_gateways` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * exclusions, no tenant-shared opt-in, and defense-in-depth `denyFields` only
 * for `client_secret`, `attempt_token`, and `claim_token`, which are already
 * globally denied by `DENIED_COLUMNS`).
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted across all projected entities as the scope root.
 * - `payment_gateways:gateway_transaction.client_secret`: encrypted provider
 *   payment session secret (denied in `denyFields` and global `DENIED_COLUMNS`).
 * - `payment_gateways:gateway_transaction.redirect_url`: provider-hosted
 *   checkout/redirect URL that may embed signed session tokens or one-time
 *   payment credentials.
 * - `payment_gateways:gateway_transaction.gateway_metadata`: encrypted opaque
 *   provider payload (`providerData`, `clientSession`, `captureResult`,
 *   `refundResult`, `statusResult`) without a reviewed projection schema.
 * - `payment_gateways:gateway_transaction.webhook_log`: encrypted provider
 *   webhook event array without a reviewed scalar leaf projection.
 * - `payment_gateways:gateway_payment_operation.attempt_token`: operational
 *   lease token (denied in `denyFields` and global `DENIED_COLUMNS`).
 * - `payment_gateways:gateway_payment_operation.{request_hash,provider_idempotency_key}`:
 *   internal idempotency fingerprint and upstream provider idempotency key.
 * - `payment_gateways:gateway_payment_operation.result`: opaque JSONB adapter
 *   capture/refund/cancel result that carries raw `providerData` payloads.
 * - `payment_gateways:gateway_session_initialization.claim_token`: operational
 *   initialization claim token (denied in `denyFields` and global `DENIED_COLUMNS`).
 * - `payment_gateways:gateway_session_initialization.operation_key`: internal
 *   session initialization idempotency key.
 * - `payment_gateways:webhook_processed_event.idempotency_key`: internal
 *   webhook deduplication key.
 *
 * Scoping & external-file notes:
 * - All four tables (`gateway_transactions`, `gateway_payment_operations`,
 *   `gateway_session_initializations`, `gateway_webhook_events`) are strictly
 *   scoped by non-null `tenant_id` and non-null `organization_id`.
 * - This module owns no external files or attachments.
 */
export const dataExit: DataExitModuleDeclaration = {
  denyFields: {
    'payment_gateways:gateway_transaction': ['client_secret'],
    'payment_gateways:gateway_payment_operation': ['attempt_token'],
    'payment_gateways:gateway_session_initialization': ['claim_token'],
  },
  gdprReturn: {
    entities: {
      'payment_gateways:gateway_transaction': {
        allowFields: [
          'id',
          'payment_id',
          'provider_key',
          'provider_session_id',
          'gateway_payment_id',
          'gateway_refund_id',
          'unified_status',
          'gateway_status',
          'amount',
          'captured_amount',
          'refunded_amount',
          'currency_code',
          'last_webhook_at',
          'last_polled_at',
          'expires_at',
          'organization_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'payment_gateways:gateway_payment_operation': {
        allowFields: [
          'id',
          'operation_id',
          'transaction_id',
          'operation_type',
          'provider_key',
          'status',
          'attempt_count',
          'reserved_amount',
          'lease_expires_at',
          'organization_id',
          'created_at',
          'updated_at',
        ],
      },
      'payment_gateways:gateway_session_initialization': {
        allowFields: [
          'id',
          'provider_key',
          'claimed_at',
          'gateway_transaction_id',
          'organization_id',
          'created_at',
          'updated_at',
        ],
      },
      'payment_gateways:webhook_processed_event': {
        allowFields: [
          'id',
          'provider_key',
          'event_type',
          'organization_id',
          'processed_at',
        ],
      },
    },
  },
}

export default dataExit
