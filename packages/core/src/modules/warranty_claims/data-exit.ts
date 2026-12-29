import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Reviewed safe scalar/primitive-array leaf paths inside
 * `warranty_claim_settings.business_hours` (`BusinessHoursConfig`).
 *
 * Explicitly omits `week.*` (weekday interval object arrays
 * `Array<{ start, end }>` stripped by default-deny object-array projection)
 * and any unreviewed extension keys.
 */
const WARRANTY_BUSINESS_HOURS_ALLOWED_PATHS = [
  'timezone',
  'holidays',
]

/**
 * Reviewed safe scalar leaf paths inside `warranty_claim_lines.assessment_payload`,
 * matching `damageAssessmentSchema`, `proofExtractionSchema`, and
 * `mergeAssessmentPayload` in `api/ai/assess/route.ts`.
 *
 * Explicitly omits any arbitrary or unreviewed keys written to the open-ended
 * `assessment_payload` JSONB column.
 */
const WARRANTY_ASSESSMENT_PAYLOAD_ALLOWED_PATHS = [
  'generatedAt',
  'damage.damageType',
  'damage.severity',
  'damage.probableCause',
  'damage.misuseSuspected',
  'damage.confidence',
  'damage.summary',
  'proof.purchaseDate',
  'proof.serialNumber',
  'proof.amount',
  'proof.currency',
  'proof.merchant',
  'proof.confidence',
]

/**
 * Data Exit declaration for the Core `warranty_claims` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * exclusions, no tenant-shared opt-in, and defense-in-depth `denyFields` only
 * for `lease_token`, which is already globally denied by `DENIED_COLUMNS`).
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted across all projected entities as the scope root.
 * - `warranty_claims:warranty_claim.return_label_url`: carrier-hosted return
 *   label download URL that may carry signed provider tokens (safe
 *   `return_tracking_number` and `return_carrier` remain exported).
 * - `warranty_claims:warranty_claim_settings.business_hours.week.*`: weekday
 *   interval object arrays (`Array<{ start, end }>`) not expressible as flat
 *   scalar leaf paths (`timezone` and `holidays` are projected).
 * - `warranty_claims:warranty_claim_settings.escalation_tiers`: object array
 *   (`Array<{ atPct, action, toUserId? }>`) not expressible as flat scalar
 *   leaf paths.
 * - `warranty_claims:warranty_troubleshooting_guide.steps`: recursive decision
 *   tree containing nested `options[]` object arrays without a flat scalar
 *   leaf projection.
 * - `warranty_claims:warranty_claim_event.payload`: unbounded heterogeneous
 *   timeline event bag that may embed internal URLs or unreviewed metadata.
 * - `warranty_claims:warranty_claim_sla_signal.lease_token`: operational SLA
 *   worker claim lease token (denied in `denyFields` and global `DENIED_COLUMNS`).
 * - `warranty_claims:warranty_claim_sla_signal.payload`: operational outbox
 *   event payload duplicating claim fields alongside `tenantId`.
 *
 * Encryption, scoping & external-file notes:
 * - Encrypted scalar text columns (`warranty_claims.{notes,resolution_summary,contact_email}`,
 *   `warranty_claim_lines.{fault_description,inspection_notes}`,
 *   `warranty_claim_events.body`, `warranty_claim_registrations.notes`, and
 *   `warranty_claim_vendor_policies.contact_email`) are decrypted in plain mode
 *   by the Data Exit exporter before projection.
 * - All nine tables are strictly scoped by non-null `tenant_id` and non-null
 *   `organization_id`.
 * - Claim, line, and registration proof files are stored as `attachments:attachment`
 *   records (`proof_attachment_id` is exported as a reference) and enumerated
 *   by the `attachments` module's `attachments.files` external object source;
 *   this module owns no separate out-of-database file store.
 */
export const dataExit: DataExitModuleDeclaration = {
  denyFields: {
    'warranty_claims:warranty_claim_sla_signal': ['lease_token'],
    'warranty_claims:warranty_claim_return_label_operation': ['lease_token'],
  },
  gdprReturn: {
    entities: {
      'warranty_claims:warranty_claim': {
        allowFields: [
          'id',
          'organization_id',
          'claim_number',
          'claim_type',
          'status',
          'channel',
          'priority',
          'customer_id',
          'customer_name',
          'external_ref',
          'contact_email',
          'return_tracking_number',
          'return_carrier',
          'escalation_level',
          'escalated_at',
          'intake_message_ref',
          'entitlement_source',
          'vendor_name',
          'vendor_ref',
          'order_id',
          'order_number',
          'awaiting_staff_reply',
          'sales_return_id',
          'replacement_order_id',
          'credit_memo_id',
          'source_claim_id',
          'advance_replacement',
          'advance_shipped_at',
          'reason_code',
          'rejection_reason_code',
          'resolution_summary',
          'notes',
          'currency_code',
          'total_claimed_amount',
          'total_approved_amount',
          'total_recovered_amount',
          'sla_due_at',
          'sla_paused_at',
          'sla_at_risk_notified_at',
          'sla_breached_notified_at',
          'submitted_at',
          'resolved_at',
          'closed_at',
          'assignee_user_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'warranty_claims:warranty_claim_settings': {
        allowFields: [
          'id',
          'organization_id',
          'sla_hours',
          'sla_pause_on_info_requested',
          'sla_at_risk_threshold_pct',
          'auto_approve_enabled',
          'auto_approve_max_amount',
          'auto_approve_currency_code',
          'auto_approve_require_in_warranty',
          'default_warranty_months',
          'adjudication_use_rules',
          'quarantine_grades',
          'return_label_provider',
          'return_window_days',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          business_hours: [...WARRANTY_BUSINESS_HOURS_ALLOWED_PATHS],
        },
      },
      'warranty_claims:warranty_claim_line': {
        allowFields: [
          'id',
          'claim_id',
          'organization_id',
          'line_no',
          'product_id',
          'variant_id',
          'sku',
          'product_name',
          'order_line_id',
          'serial_number',
          'lot_number',
          'purchase_date',
          'warranty_months',
          'warranty_expires_at',
          'warranty_status',
          'fault_code',
          'fault_description',
          'qty_claimed',
          'qty_approved',
          'qty_received',
          'condition_on_receipt',
          'condition_grade',
          'quarantine_status',
          'inspection_notes',
          'disposition',
          'line_status',
          'credit_amount',
          'restocking_fee',
          'core_charge_amount',
          'core_credit_amount',
          'vendor_claim_line_id',
          'vendor_name',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          assessment_payload: [...WARRANTY_ASSESSMENT_PAYLOAD_ALLOWED_PATHS],
        },
      },
      'warranty_claims:warranty_claim_registration': {
        allowFields: [
          'id',
          'organization_id',
          'serial_number',
          'product_id',
          'variant_id',
          'sku',
          'product_name',
          'customer_id',
          'order_id',
          'purchase_date',
          'warranty_months',
          'warranty_expires_at',
          'coverage_type',
          'source',
          'proof_attachment_id',
          'notes',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'warranty_claims:warranty_vendor_policy': {
        allowFields: [
          'id',
          'organization_id',
          'vendor_name',
          'vendor_ref',
          'coverage_months',
          'claimable_reason_codes',
          'recovery_rate_pct',
          'contact_email',
          'auto_generate_recovery',
          'is_active',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'warranty_claims:warranty_troubleshooting_guide': {
        allowFields: [
          'id',
          'organization_id',
          'claim_type',
          'reason_code',
          'title',
          'is_active',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'warranty_claims:warranty_claim_event': {
        allowFields: [
          'id',
          'claim_id',
          'organization_id',
          'kind',
          'visibility',
          'body',
          'actor_user_id',
          'actor_customer_id',
          'created_at',
        ],
      },
      'warranty_claims:warranty_claim_sla_signal': {
        allowFields: [
          'id',
          'organization_id',
          'claim_id',
          'event_id',
          'cycle_key',
          'lease_expires_at',
          'published_at',
          'created_at',
        ],
      },
      'warranty_claims:warranty_claim_return_label_operation': {
        allowFields: [
          'id',
          'organization_id',
          'claim_id',
          'status',
          'provider_supports_idempotency',
          'expected_updated_at',
          'lease_expires_at',
          'tracking_number',
          'carrier',
          'external_label_id',
          'last_error_code',
          'completed_at',
          'created_at',
          'updated_at',
        ],
      },
      'warranty_claims:warranty_claim_sequence': {
        allowFields: [
          'id',
          'organization_id',
          'claim_type',
          'next_number',
          'created_at',
          'updated_at',
        ],
      },
    },
  },
}

export default dataExit
