import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the `@open-mercato/assisted-selling`
 * (`assisted_selling`) module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * exclusions, no `denyFields` because no table holds credential, secret,
 * token or hash columns, and no tenant-shared opt-in).
 *
 * Scoping notes:
 * - Every table carries non-null `tenant_id` and non-null `organization_id`
 *   for strict tenant+organization isolation.
 * - `assisted_selling_store_settings` holds store-level configuration.
 * - `assisted_selling_threads`, `assisted_selling_participants`,
 *   `assisted_selling_messages` and `assisted_selling_proposals` hold the
 *   selling conversations: the thread about a basket, its participants (with
 *   an encrypted display-name snapshot), its messages (encrypted body) and the
 *   proposal metadata rows (ids, status and timestamps; lines and prices live
 *   on the proposal cart, which `cart` returns).
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted as the scope root.
 * - `assisted_selling_proposals.request_digest`: an internal idempotency
 *   digest of the authoring body.
 * - `assisted_selling_proposals.response_snapshot`: the replay copy of the
 *   authoring response (jsonb), derived from the cart.
 * - `assisted_selling_messages.ai_input_flagged_at` and `ai_read_by_turn_id`:
 *   Phase 3 AI bookkeeping, never written in Release 5.
 *
 * External files audit:
 * - `assisted_selling` owns no out-of-database files, attachments or external
 *   object sources; proposal carts are owned by `cart`.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'assisted_selling:assisted_selling_store_settings': {
        allowFields: [
          'id',
          'organization_id',
          'store_id',
          'mode',
          'ai_proposals_require_rep_approval',
          'proposal_ttl_seconds',
          'max_proposal_lines',
          'ai_max_proposals_per_thread_per_hour',
          'ai_max_turns_per_thread_per_hour',
          'conversation_retention_days',
          'idle_close_days',
          'ai_agent_user_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'assisted_selling:assisted_selling_thread': {
        allowFields: [
          'id',
          'organization_id',
          'store_id',
          'buyer_cart_id',
          'customer_id',
          'customer_user_id',
          'status',
          'mode_snapshot',
          'assigned_actor_id',
          'live_proposal_count',
          'last_activity_at',
          'closed_at',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'assisted_selling:assisted_selling_participant': {
        allowFields: [
          'id',
          'organization_id',
          'thread_id',
          'actor_type',
          'actor_id',
          'display_name',
          'joined_at',
          'left_at',
          'presence_state',
          'presence_updated_at',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'assisted_selling:assisted_selling_message': {
        allowFields: [
          'id',
          'organization_id',
          'thread_id',
          'participant_id',
          'body',
          'body_format',
          'proposal_id',
          'sent_at',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'assisted_selling:assisted_selling_proposal': {
        allowFields: [
          'id',
          'organization_id',
          'thread_id',
          'proposal_cart_id',
          'target_cart_id',
          'authored_by_actor_type',
          'authored_by_actor_id',
          'approved_by_actor_id',
          'status',
          'published_at',
          'expires_at',
          'idempotency_key',
          'resolved_at',
          'rejection_reason',
          'ai_pending_action_id',
          'superseded_by_proposal_id',
          'merge_log_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
    },
  },
}

export default dataExit
