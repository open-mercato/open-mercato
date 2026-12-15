import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the `@open-mercato/marketing-automation`
 * (`marketing_automation`) module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * exclusions, no tenant-shared opt-in, and defense-in-depth `denyFields` only
 * for `marketing_campaign_runs.claim_token`, which is already globally denied
 * by `DENIED_COLUMNS`).
 *
 * Scoping & encryption notes:
 * - 22 of 23 tables carry non-null `tenant_id` and non-null `organization_id`
 *   for strict tenant+organization isolation.
 * - `marketing_dispatch_dead_letters` carries nullable `tenant_id` and nullable
 *   `organization_id` (malformed dispatches without tenant ownership have
 *   `tenant_id IS NULL` and are never selected by Data Exit's `tenant_id = ?`
 *   scope filter). Leaving `includeTenantSharedRowsInOrgScope` unset keeps
 *   organization-scoped runs strictly isolated to `organization_id = ?`.
 * - `marketing_survey_prompts.comment` is encrypted in `encryption.ts` and
 *   decrypted in plain mode by Data Exit before GDPR return projection.
 * - `marketing_campaign_runs.trigger_context` is encrypted in `encryption.ts`
 *   and omitted wholesale as an arbitrary unreviewed inbound/trigger payload.
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted across all 23 entities as the scope root.
 * - `marketing_automation:marketing_campaign.definition` and
 *   `marketing_automation:marketing_campaign_revision.definition`: recursive
 *   authored campaign graph (`ConditionExpression`, step trees, A/B split
 *   variant arrays, canvas layout) with no flat scalar leaf projection.
 * - `marketing_automation:marketing_campaign_revision.triggers`: array of
 *   trigger snapshot objects rejected fail-closed as an object array.
 * - `marketing_automation:marketing_campaign_trigger.sweep_params`: open-ended
 *   per-source knob bag (`Record<string, unknown>`) extensible by third-party
 *   sweep sources without a closed static leaf schema.
 * - `marketing_automation:marketing_campaign_run.claim_token`: operational
 *   worker lease token (denied in `denyFields` and global `DENIED_COLUMNS`).
 * - `marketing_automation:marketing_campaign_run.occurrence_key`: transient
 *   event-delivery deduplication key derived from raw delivered payloads.
 * - `marketing_automation:marketing_campaign_run.variant_choices`: dynamic
 *   `Record<string, string>` map keyed by arbitrary step IDs (no fixed static
 *   leaf keys).
 * - `marketing_automation:marketing_campaign_run.context`: unbounded operational
 *   dispatch context JSONB without a closed reviewed scalar leaf schema.
 * - `marketing_automation:marketing_campaign_run.trigger_context`: encrypted
 *   opaque partner/inbound trigger JSON payload copying arbitrary keys without
 *   a reviewed schema.
 * - `marketing_automation:marketing_campaign_run.step_log`: array of
 *   heterogeneous step-outcome objects (`Record<string, unknown>[]`).
 * - `marketing_automation:marketing_campaign_run.last_error`,
 *   `marketing_automation:marketing_dispatch_dead_letter.error`, and
 *   `marketing_automation:marketing_job_run.error`: operational runtime/step
 *   error diagnostics omitted to avoid leaking unredacted transport details.
 * - `marketing_automation:marketing_dispatch_dead_letter.payload`: arbitrary
 *   unreviewed failed-dispatch JSONB payload.
 * - `marketing_automation:marketing_job_run.counters`: dynamic per-job-kind
 *   `Record<string, number>` counter map without fixed static leaf keys.
 * - `marketing_automation:marketing_segment.expression` and
 *   `marketing_automation:marketing_score_rule.expression`: recursive
 *   `business_rules` `ConditionExpression` trees without flat scalar leaves.
 * - `marketing_automation:marketing_value_boundaries.boundaries`: evolving
 *   JSONB RFM boundary structure without a finalized write-side schema.
 *
 * Credential & external-files audit:
 * - Inbound hook URLs and message open/click/unsubscribe tracking tokens are
 *   HMAC-derived dynamically from server secrets and never persisted in module
 *   tables; only `marketing_campaign_runs.claim_token` persists an operational
 *   token and is denied above.
 * - `marketing_automation` owns no out-of-database files, attachments, or
 *   external object sources.
 */
export const dataExit: DataExitModuleDeclaration = {
  denyFields: {
    'marketing_automation:marketing_campaign_run': ['claim_token'],
  },
  gdprReturn: {
    entities: {
      'marketing_automation:marketing_campaign': {
        allowFields: [
          'id',
          'organization_id',
          'name',
          'description',
          'breaker_reset_at',
          'breaker_tripped_at',
          'is_enabled',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'marketing_automation:marketing_campaign_trigger': {
        allowFields: [
          'id',
          'campaign_id',
          'organization_id',
          'kind',
          'event_id',
          'schedule_value',
          'reentry_after_days',
          'sweep_source',
          'last_swept_at',
          'created_at',
          'updated_at',
        ],
      },
      'marketing_automation:marketing_campaign_run': {
        allowFields: [
          'id',
          'campaign_id',
          'organization_id',
          'subject_entity_id',
          'trigger_event_id',
          'current_step_index',
          'current_step_id',
          'status',
          'resume_at',
          'claimed_at',
          'attempts',
          'next_retry_at',
          'started_at',
          'completed_at',
          'created_at',
          'updated_at',
        ],
      },
      'marketing_automation:marketing_dispatch_dead_letter': {
        allowFields: [
          'id',
          'organization_id',
          'source',
          'event_id',
          'campaign_id',
          'created_at',
          'updated_at',
        ],
      },
      'marketing_automation:marketing_message_send': {
        allowFields: [
          'id',
          'organization_id',
          'campaign_id',
          'run_id',
          'step_id',
          'subject_entity_id',
          'channel',
          'status',
          'suppression_reason',
          'sent_at',
          'created_at',
          'updated_at',
        ],
      },
      'marketing_automation:marketing_message_send_event': {
        allowFields: [
          'id',
          'organization_id',
          'campaign_id',
          'run_id',
          'step_id',
          'send_id',
          'type',
          'link_url',
          'occurred_at',
          'created_at',
        ],
      },
      'marketing_automation:marketing_customer_score_entry': {
        allowFields: [
          'id',
          'organization_id',
          'subject_entity_id',
          'points',
          'reason',
          'source',
          'campaign_id',
          'run_id',
          'step_id',
          'rule_sequence',
          'occurred_at',
          'created_at',
        ],
      },
      'marketing_automation:marketing_consent': {
        allowFields: [
          'id',
          'organization_id',
          'subject_entity_id',
          'channel',
          'state',
          'reason',
          'source',
          'created_at',
          'updated_at',
        ],
      },
      'marketing_automation:marketing_consent_event': {
        allowFields: [
          'id',
          'organization_id',
          'subject_entity_id',
          'channel',
          'state',
          'reason',
          'source',
          'campaign_id',
          'occurred_at',
        ],
      },
      'marketing_automation:marketing_survey_prompt': {
        allowFields: [
          'id',
          'organization_id',
          'subject_entity_id',
          'campaign_id',
          'run_id',
          'step_id',
          'question',
          'score',
          'comment',
          'asked_at',
          'sent_at',
          'answered_at',
        ],
      },
      'marketing_automation:marketing_content_block': {
        allowFields: [
          'id',
          'organization_id',
          'key',
          'name',
          'html',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'marketing_automation:marketing_inbound_hook': {
        allowFields: [
          'id',
          'organization_id',
          'campaign_id',
          'name',
          'revoked_at',
          'received_count',
          'last_received_at',
          'last_outcome',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'marketing_automation:marketing_campaign_revision': {
        allowFields: [
          'id',
          'organization_id',
          'campaign_id',
          'version',
          'name',
          'actor_id',
          'note',
          'created_at',
        ],
      },
      'marketing_automation:marketing_job_run': {
        allowFields: [
          'id',
          'organization_id',
          'kind',
          'campaign_id',
          'started_at',
          'finished_at',
          'status',
        ],
      },
      'marketing_automation:marketing_referral_code': {
        allowFields: [
          'id',
          'organization_id',
          'referrer_entity_id',
          'code',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'marketing_automation:marketing_referral_redemption': {
        allowFields: [
          'id',
          'organization_id',
          'code_id',
          'referrer_entity_id',
          'referred_entity_id',
          'status',
          'order_id',
          'order_total',
          'converted_at',
          'created_at',
        ],
      },
      'marketing_automation:marketing_segment': {
        allowFields: [
          'id',
          'organization_id',
          'slug',
          'name',
          'description',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'marketing_automation:marketing_segment_snapshot': {
        allowFields: [
          'id',
          'organization_id',
          'segment_id',
          'day',
          'size',
          'qualifier',
          'taken_at',
        ],
      },
      'marketing_automation:marketing_product_watch': {
        allowFields: [
          'id',
          'organization_id',
          'subject_entity_id',
          'sku',
          'currency_code',
          'watched_price_gross',
          'notified_at',
          'last_scanned_at',
          'notified_count',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'marketing_automation:marketing_contact_preference': {
        allowFields: [
          'id',
          'organization_id',
          'subject_entity_id',
          'max_per_week',
          'paused_until',
          'locale',
          'source',
          'created_at',
          'updated_at',
        ],
      },
      'marketing_automation:marketing_value_boundaries': {
        allowFields: [
          'id',
          'organization_id',
          'buyer_count',
          'computed_at',
          'created_at',
          'updated_at',
        ],
      },
      'marketing_automation:marketing_score_rule': {
        allowFields: [
          'id',
          'organization_id',
          'name',
          'description',
          'points',
          'is_enabled',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'marketing_automation:marketing_subject_erasure': {
        allowFields: [
          'id',
          'organization_id',
          'subject_entity_id',
          'erased_at',
        ],
      },
    },
  },
}

export default dataExit
