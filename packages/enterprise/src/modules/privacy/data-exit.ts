import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Reviewed safe scalar leaf paths inside `DataExitSubjectTarget` JSONB columns
 * (`privacy_requests.candidate_subject`, `privacy_requests.verified_subject`,
 * `privacy_request_actions.target_subject`).
 *
 * Matches the three public fields of `DataExitSubjectTarget`
 * (`packages/enterprise/src/lib/data-exit-subject-contract.ts`) and omits any
 * unexpected extra nested properties fail-closed after decryption.
 */
const PRIVACY_SUBJECT_TARGET_ALLOWED_PATHS = [
  'kind',
  'id',
  'maskedLabel',
] as const

/**
 * Reviewed safe scalar leaf paths inside
 * `privacy_governance_operations.counts_json`.
 *
 * Projects only the redacted tenant retention execution totals
 * (`PrivacyRetentionOperationCounts.totals`). Explicitly omits dynamic
 * per-class / per-table maps (`classes.*`, `tables.*`, `outsideInventory.*`,
 * `files.*`, `search.*`) and host-operator tenant-purge inventory totals
 * (`totals.rowsDeleted`, `totals.outsideInventoryRowsDeleted`,
 * `totals.filesDeleted`, `totals.filesFailed`).
 */
const PRIVACY_GOVERNANCE_COUNTS_ALLOWED_PATHS = [
  'totals.deleted',
  'totals.anonymized',
  'totals.classesProcessed',
  'totals.classesSkipped',
  'totals.classesIncomplete',
] as const

/**
 * Data Exit declaration for the Enterprise `privacy` governance module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * exclusions, no tenant-shared opt-in, and defense-in-depth `denyFields` only
 * for columns already globally denied by `DENIED_COLUMNS`:
 * `intake_payload_hash`, `review_token_hash`, `plan_reference`, and
 * `token_hash`).
 *
 * Statutory evidence & governance classification:
 * - `privacy:privacy_request` (`privacy_requests`): statutory GDPR Art. 5(2) /
 *   Art. 12 / Art. 15-20 DSR accountability register (receipts, requested
 *   rights, verification state, dispositions, timelines, scrub timestamps, and
 *   decrypted `DataExitSubjectTarget` leaf projections).
 * - `privacy:privacy_request_action` (`privacy_request_actions`): DSR action
 *   confirmation and execution accountability records linking requests to Data
 *   Exit runs (decrypted `target_subject` leaf projection, confirmation state,
 *   approval flags, run status).
 * - `privacy:privacy_request_event` (`privacy_request_events`): minimized
 *   append-only DSR decision trail (actor/decision codes, dispositions,
 *   timestamps).
 * - `privacy:privacy_governance_plan` (`privacy_governance_plans`): minimized
 *   non-secret governance preview lifecycle status only (no tokens, hashes,
 *   confirmation phrases, policy snapshots, or installation operator IDs).
 *   Tenant-only table (`tenant_only_in_organization_scope` policy exemption in
 *   organization-scoped runs).
 * - `privacy:privacy_governance_operation` (`privacy_governance_operations`):
 *   governance execution ledger for retention/purge runs with redacted status,
 *   timestamps, error codes, and retention execution totals only (no
 *   installation operator IDs, plan digests, leases, snapshots, or internal
 *   table/store inventories). Tenant-only table
 *   (`tenant_only_in_organization_scope` policy exemption in organization-
 *   scoped runs).
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted across all five entities as the scope root.
 * - `privacy_requests.source_ip`: restricted intake transport IP separately
 *   gated behind `privacy.requests.evidence.view` with live 90-day expiry
 *   enforcement (`source_ip_attribution`, `source_ip_expires_at`, and
 *   `source_ip_scrubbed_at` are exported as non-IP accountability metadata).
 * - `privacy_requests.{intake_idempotency_key,idempotency_actor_key,intake_payload_hash}`:
 *   internal intake deduplication keys and SHA-256 payload hash (`intake_payload_hash`
 *   is also in `denyFields` and global `DENIED_COLUMNS`).
 * - `privacy_request_actions.{plan_reference,review_token_hash,plan_digest,confirmation_phrase}`:
 *   ephemeral plan token, confirmation token hash, SHA-256 plan digest, and
 *   destructive confirmation challenge phrase (`plan_reference` and
 *   `review_token_hash` are also in `denyFields` and global `DENIED_COLUMNS`).
 * - `privacy_request_actions.{dispatch_origin_key,lease_id,lease_expires_at,dispatch_attempts}`:
 *   internal background worker dispatch deduplication and leasing state.
 * - `privacy_governance_plans.{token_hash,plan_digest,confirmation_phrase}`:
 *   single-use preview token hash (`token_hash` is also in `denyFields` and
 *   global `DENIED_COLUMNS`), SHA-256 plan digest, and operator confirmation
 *   challenge phrase.
 * - `privacy_governance_plans.{actor_user_id,actor_is_api_key,target_deleted_at,policy_snapshot_json}`:
 *   private installation-operator actor identifiers, host purge precondition
 *   timestamp, and unreviewed policy/database-inventory snapshot payload.
 * - `privacy_governance_operations.{actor_user_id,actor_is_api_key,plan_id,plan_digest,lease_id,lease_expires_at}`:
 *   private installation-operator actor identifiers, internal preview plan
 *   reference, SHA-256 plan digest, and worker lease state.
 * - `privacy_governance_operations.{policy_snapshot_json,unresolved_stores_json}`:
 *   unreviewed policy/database-inventory snapshot and object-array store
 *   diagnostics.
 * - `privacy_governance_operations.counts_json.*` outside
 *   `PRIVACY_GOVERNANCE_COUNTS_ALLOWED_PATHS` (omits dynamic class/table maps
 *   and host-operator purge inventory totals).
 *
 * Scoping & external-file notes:
 * - `privacy_requests`, `privacy_request_actions`, and `privacy_request_events`
 *   carry non-null `tenant_id` and nullable `organization_id`; leaving
 *   `includeTenantSharedRowsInOrgScope` unset keeps organization-scoped runs
 *   strictly isolated to `organization_id = ?`.
 * - `privacy_governance_plans` and `privacy_governance_operations` are
 *   tenant-scoped without `organization_id` (exported in tenant scope;
 *   policy-exempt as `tenant_only_in_organization_scope` in organization scope).
 * - This module owns no out-of-database files or external object sources
 *   (subject export archives are owned by Enterprise `data_exit`).
 */
export const dataExit: DataExitModuleDeclaration = {
  denyFields: {
    'privacy:privacy_request': ['intake_payload_hash'],
    'privacy:privacy_request_action': ['review_token_hash', 'plan_reference'],
    'privacy:privacy_governance_plan': ['token_hash'],
  },
  gdprReturn: {
    entities: {
      'privacy:privacy_request': {
        allowFields: [
          'id',
          'receipt',
          'organization_id',
          'requested_right',
          'source',
          'requester_actor_kind',
          'requester_actor_id',
          'recorder_actor_kind',
          'recorded_by_user_id',
          'approved_by_user_id',
          'identity_assurance_state',
          'controller_reference',
          'verification_method',
          'verified_by_user_id',
          'verified_at',
          'source_ip_attribution',
          'source_ip_expires_at',
          'source_ip_scrubbed_at',
          'state',
          'active_action_id',
          'linked_run_id',
          'linked_run_status',
          'linked_run_action',
          'applied_destructive_effect',
          'disposition',
          'closed_by_user_id',
          'closed_at',
          'response_recorded_at',
          'evidence_scrubbed_at',
          'retention_expires_at',
          'received_at',
          'review_target_at',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          candidate_subject: [...PRIVACY_SUBJECT_TARGET_ALLOWED_PATHS],
          verified_subject: [...PRIVACY_SUBJECT_TARGET_ALLOWED_PATHS],
        },
      },
      'privacy:privacy_request_action': {
        allowFields: [
          'id',
          'request_id',
          'attempt_id',
          'organization_id',
          'actor_user_id',
          'actor_is_api_key',
          'action',
          'request_version',
          'requires_independent_approval',
          'confirmation_state',
          'expires_at',
          'confirmed_at',
          'consumed_at',
          'linked_run_id',
          'linked_run_status',
          'applied_effects',
          'delivery_expired_at',
          'last_error_code',
          'created_at',
          'updated_at',
        ],
        allowNestedPaths: {
          target_subject: [...PRIVACY_SUBJECT_TARGET_ALLOWED_PATHS],
        },
      },
      'privacy:privacy_request_event': {
        allowFields: [
          'id',
          'request_id',
          'organization_id',
          'transition_id',
          'actor_user_id',
          'actor_kind',
          'decision_code',
          'action',
          'attempt_id',
          'linked_run_id',
          'disposition',
          'created_at',
        ],
      },
      'privacy:privacy_governance_plan': {
        allowFields: [
          'id',
          'kind',
          'can_apply',
          'status',
          'expires_at',
          'consumed_at',
          'consumed_operation_id',
          'created_at',
          'updated_at',
        ],
      },
      'privacy:privacy_governance_operation': {
        allowFields: [
          'id',
          'kind',
          'trigger_source',
          'status',
          'attempt_count',
          'last_error_code',
          'started_at',
          'completed_at',
          'created_at',
          'updated_at',
        ],
        allowNestedPaths: {
          counts_json: [...PRIVACY_GOVERNANCE_COUNTS_ALLOWED_PATHS],
        },
      },
    },
  },
}

export default dataExit
