import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the Core `shipping_carriers` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * exclusions, no extra `denyFields`, and no tenant-shared opt-in).
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted across all projected entities as the scope root.
 * - `shipping_carriers:carrier_shipment.label_url`: third-party carrier label
 *   download URL that may carry signed download tokens or presigned URLs.
 * - `shipping_carriers:carrier_shipment.label_data`: raw carrier-returned
 *   label payload (base64 PDF/ZPL document blob) with no reviewed safe export
 *   projection or external object source.
 * - `shipping_carriers:carrier_shipment.tracking_events`: provider tracking
 *   event object array (`Array<{ status, occurredAt, location? }>`) without a
 *   reviewed flat scalar leaf projection.
 * - `shipping_carriers:carrier_webhook_processed_event.idempotency_key`:
 *   internal webhook deduplication key.
 * - `shipping_carriers:carrier_shipment_idempotency_key.{idempotency_key,request_hash}`:
 *   internal shipment creation idempotency key and request fingerprint.
 *
 * Scoping & external-file notes:
 * - All three tables (`carrier_shipments`, `carrier_webhook_events`,
 *   `carrier_shipment_idempotency_keys`) are strictly scoped by non-null
 *   `tenant_id` and non-null `organization_id`.
 * - This module owns no external files or attachments in platform storage
 *   (carrier labels are stored inline as provider payloads in `label_data` or
 *   as remote carrier URLs in `label_url`, both omitted above).
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'shipping_carriers:carrier_shipment': {
        allowFields: [
          'id',
          'order_id',
          'provider_key',
          'carrier_shipment_id',
          'tracking_number',
          'unified_status',
          'carrier_status',
          'organization_id',
          'last_webhook_at',
          'last_polled_at',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'shipping_carriers:carrier_webhook_processed_event': {
        allowFields: [
          'id',
          'provider_key',
          'event_type',
          'organization_id',
          'processed_at',
        ],
      },
      'shipping_carriers:carrier_shipment_idempotency_key': {
        allowFields: [
          'id',
          'provider_key',
          'shipment_id',
          'organization_id',
          'created_at',
        ],
      },
    },
  },
}

export default dataExit
