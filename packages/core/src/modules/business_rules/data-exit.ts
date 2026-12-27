import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the Core `business_rules` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies,
 * exclusions, denyFields, or tenant-shared opt-in) and leaves operational
 * retention pruning of `rule_execution_logs` untouched.
 *
 * Command history and replay payloads for rules, sets and memberships belong
 * to the audit module and are outside the business rules export.
 *
 * Scoping notes:
 * - `business_rules`, `rule_sets`, and `rule_set_members` are strictly scoped
 *   by non-null `tenant_id` and non-null `organization_id`.
 * - `rule_execution_logs` carries non-null `tenant_id` and nullable
 *   `organization_id`; leaving `includeTenantSharedRowsInOrgScope` unset keeps
 *   organization-scoped runs strictly isolated to `"organization_id" = ?`
 *   (never leaking tenant-shared `organization_id IS NULL` logs into an
 *   organization export).
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted across all projected entities as the scope root.
 * - `business_rules:business_rule.condition_expression`: recursive condition
 *   expression tree (`AND`/`OR`/`NOT` groups with nested `rules[]` object
 *   arrays and arbitrary field/value literals) without a flat scalar leaf
 *   projection.
 * - `business_rules:business_rule.{success_actions,failure_actions}`: object
 *   arrays (`Array<{ type, config?: Record<string, unknown> }>`) that may embed
 *   webhook URLs, HTTP headers, API key profile references, or unreviewed
 *   action config payloads.
 * - `business_rules:rule_execution_log.{input_context,output_context}`: opaque
 *   arbitrary runtime evaluation input snapshots and action execution output
 *   bags without a reviewed projection schema.
 * - `business_rules:rule_execution_log.error_message`: unredacted runtime
 *   error text produced during rule or action evaluation.
 *
 * External files audit:
 * - `business_rules` owns no out-of-database files, attachments, or external
 *   object sources.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'business_rules:business_rule': {
        allowFields: [
          'id',
          'rule_id',
          'rule_name',
          'description',
          'rule_type',
          'rule_category',
          'entity_type',
          'event_type',
          'enabled',
          'priority',
          'version',
          'effective_from',
          'effective_to',
          'organization_id',
          'created_by',
          'updated_by',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'business_rules:rule_execution_log': {
        allowFields: [
          'id',
          'rule_id',
          'entity_id',
          'entity_type',
          'execution_result',
          'execution_time_ms',
          'executed_at',
          'organization_id',
          'executed_by',
        ],
      },
      'business_rules:rule_set': {
        allowFields: [
          'id',
          'set_id',
          'set_name',
          'description',
          'enabled',
          'organization_id',
          'created_by',
          'updated_by',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'business_rules:rule_set_member': {
        allowFields: [
          'id',
          'rule_set_id',
          'rule_id',
          'sequence',
          'enabled',
          'organization_id',
          'created_at',
        ],
      },
    },
  },
}

export default dataExit
