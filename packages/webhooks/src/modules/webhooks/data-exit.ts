import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the standalone `@open-mercato/webhooks`
 * (`webhooks`) module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * exclusions, no tenant-shared opt-in) while denying secret-bearing columns
 * across both standard and GDPR return exports:
 * - globally denied signing/claim columns (`secret`, `previous_secret`,
 *   `delivery_claim_token`, `claim_token`),
 * - `webhooks.secrets`-gated webhook destination and credential configuration
 *   (`url`, `custom_headers`, `strategy_config`), and
 * - `webhooks.secrets`-gated delivery destination and unredacted remote
 *   response/error columns (`target_url`, `response_body`, `response_headers`,
 *   `error_message`).
 * Leaves operational retention pruning of terminal `webhook_deliveries` and
 * `webhook_ingestions` untouched.
 *
 * Scoping notes:
 * - `webhooks`, `webhook_deliveries`, `webhook_ingestions`, and
 *   `webhook_inbound_configs` are strictly scoped by non-null `tenant_id` and
 *   non-null `organization_id`.
 * - `webhook_inbound_receipts` carries nullable `tenant_id` and nullable
 *   `organization_id`. Unscoped receipts (`tenant_id IS NULL`) are never
 *   selected by Data Exit's `tenant_id = ?` scope filter, and leaving
 *   `includeTenantSharedRowsInOrgScope` unset keeps organization-scoped runs
 *   strictly isolated to `"organization_id" = ?` (never leaking tenant-shared
 *   `organization_id IS NULL` receipts into an organization export).
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted across all five projected entities as the scope root.
 * - `webhooks:webhook_entity.{secret,previous_secret}`: encrypted HMAC signing
 *   secrets (`encryption.ts`), also denied in `denyFields` and global
 *   `DENIED_COLUMNS`. (`previous_secret_set_at` is a rotation timestamp only
 *   and is explicitly permitted in `ALLOWED_SECRET_LIKE_COLUMNS`.)
 * - `webhooks:webhook_entity.url` and `webhooks:webhook_delivery_entity.target_url`:
 *   destination URLs separately gated behind `webhooks.secrets` (redacted to
 *   `WEBHOOK_REDACTED_URL` in API responses) because webhook URLs frequently
 *   embed bearer tokens, API keys, or signed query credentials.
 * - `webhooks:webhook_entity.custom_headers`: secret-gated (`webhooks.secrets`)
 *   dynamic HTTP header map (`Record<string, string>`) that may hold
 *   `Authorization` or API-key credential headers and unbounded header names.
 * - `webhooks:webhook_entity.strategy_config`: secret-gated (`webhooks.secrets`)
 *   opaque strategy configuration JSON (`Record<string, unknown>`) without a
 *   reviewed scalar leaf schema.
 * - `webhooks:webhook_delivery_entity.payload`: opaque arbitrary outbound event
 *   payload JSON (`Record<string, unknown>`) without a fixed reviewed leaf
 *   schema.
 * - `webhooks:webhook_delivery_entity.{response_body,response_headers,error_message}`:
 *   secret-gated (`webhooks.secrets`) unredacted remote HTTP response bodies,
 *   arbitrary remote response headers, and transport error diagnostics that may
 *   echo credentials, cookies, URLs, or third-party PII.
 * - `webhooks:webhook_inbound_receipt_entity.{delivery_claim_token,delivery_claim_stage,delivery_claim_expires_at}`:
 *   ephemeral worker dispatch/event-publish claim lease token (`denyFields` +
 *   `DENIED_COLUMNS`), claim stage, and lease expiration.
 * - `webhooks:webhook_ingestion_entity.{payload,headers}`: encrypted external
 *   HTTP webhook payloads and arbitrary inbound headers (`encryption.ts`) that
 *   may carry webhook signatures, `Authorization`, cookies, bearer tokens, or
 *   unreviewed personal data without a fixed scalar leaf schema.
 * - `webhooks:webhook_ingestion_entity.{handler_results,error_message}`:
 *   object array (`WebhookHandlerResult[]`, rejected fail-closed by the GDPR
 *   return row projector) and unredacted runtime processing error text.
 * - `webhooks:webhook_ingestion_entity.{claim_token,claim_expires_at}`:
 *   ephemeral worker processing claim lease token (`denyFields` +
 *   `DENIED_COLUMNS`) and lease expiration.
 *
 * Reviewed scalar array notes:
 * - `webhooks:webhook_entity.subscribed_events` holds a validated primitive
 *   `string[]` list of subscribed event IDs (`webhookFieldsSchema`) and passes
 *   GDPR return projection while rejecting any opaque object array fail-closed.
 *
 * External files audit:
 * - `webhooks` owns no out-of-database files, attachments, or external object
 *   sources (delivery/ingestion queues are transient background queues and
 *   remote webhook endpoints are external systems).
 */
export const dataExit: DataExitModuleDeclaration = {
  denyFields: {
    'webhooks:webhook_entity': [
      'secret',
      'previous_secret',
      'url',
      'custom_headers',
      'strategy_config',
    ],
    'webhooks:webhook_delivery_entity': [
      'target_url',
      'response_body',
      'response_headers',
      'error_message',
    ],
    'webhooks:webhook_inbound_receipt_entity': ['delivery_claim_token'],
    'webhooks:webhook_ingestion_entity': ['claim_token'],
  },
  gdprReturn: {
    entities: {
      'webhooks:webhook_entity': {
        allowFields: [
          'id',
          'name',
          'description',
          'previous_secret_set_at',
          'subscribed_events',
          'http_method',
          'is_active',
          'delivery_strategy',
          'max_retries',
          'timeout_ms',
          'rate_limit_per_minute',
          'consecutive_failures',
          'auto_disable_threshold',
          'last_success_at',
          'last_failure_at',
          'integration_id',
          'organization_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'webhooks:webhook_delivery_entity': {
        allowFields: [
          'id',
          'webhook_id',
          'event_type',
          'message_id',
          'status',
          'response_status',
          'attempt_number',
          'max_attempts',
          'next_retry_at',
          'duration_ms',
          'enqueued_at',
          'last_attempt_at',
          'delivered_at',
          'organization_id',
          'created_at',
          'updated_at',
        ],
      },
      'webhooks:webhook_inbound_receipt_entity': {
        allowFields: [
          'id',
          'endpoint_id',
          'message_id',
          'provider_key',
          'event_type',
          'ingestion_id',
          'dispatch_queued',
          'received_event_published',
          'organization_id',
          'created_at',
        ],
      },
      'webhooks:webhook_ingestion_entity': {
        allowFields: [
          'id',
          'source_key',
          'event_type',
          'external_message_id',
          'status',
          'processed_at',
          'handler_count',
          'duration_ms',
          'organization_id',
          'created_at',
          'updated_at',
        ],
      },
      'webhooks:inbound_endpoint_config_entity': {
        allowFields: [
          'id',
          'source_key',
          'is_active',
          'integration_id',
          'organization_id',
          'created_at',
          'updated_at',
        ],
      },
    },
  },
}

export default dataExit
