import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the `@open-mercato/assisted-selling`
 * (`assisted_selling`) module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * exclusions, no `denyFields` because `assisted_selling_store_settings` holds
 * no credential/secret/token/hash columns, and no tenant-shared opt-in).
 *
 * Scoping notes:
 * - `assisted_selling_store_settings` carries non-null `tenant_id` and non-null
 *   `organization_id` for strict tenant+organization isolation.
 * - All non-scope columns are scalar store-level configuration fields (mode,
 *   proposal limits, rate caps, retention windows, optional `ai_agent_user_id`
 *   reference, and timestamps).
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted as the scope root.
 *
 * External files audit:
 * - `assisted_selling` owns no out-of-database files, attachments, or external
 *   object sources (conversation threads, attachments, and cart proposals are
 *   owned by `messages`, `attachments`, and `cart` respectively).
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
    },
  },
}

export default dataExit
