import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Reviewed safe scalar leaf paths inside `action_logs.context_json`.
 *
 * Only non-sensitive attribution metadata is projected after decryption:
 * - `source`: channel origin (`ui` | `api` | `system` | `agent`)
 * - `systemActor`: automated principal identifier (`system:<component>`)
 * - `actorSubject`: canonical non-user actor identifier (e.g. `api_key:<uuid>`)
 *
 * Explicitly omits arbitrary module-defined context keys, `extensions`,
 * `correlation` object bags (safe ID-shaped tags are exported via
 * `correlation_keys`), and any unreviewed caller/operator metadata.
 */
const ACTION_LOG_CONTEXT_ALLOWED_PATHS = [
  'source',
  'systemActor',
  'actorSubject',
] as const

/**
 * Reviewed safe metadata leaf paths inside `access_logs.context_json`,
 * aligned with `ACCESS_LOG_CONTEXT_DETAIL_KEYS` (`lib/accessLogContext.ts`),
 * `outcome`, and `durationMs`.
 *
 * Explicitly omits `sessionKeyId` (internal session key reference) and any
 * arbitrary caller-supplied context keys (e.g. IP addresses, headers, raw
 * arguments, or operator notes).
 */
const ACCESS_LOG_CONTEXT_ALLOWED_PATHS = [
  'outcome',
  'durationMs',
  'principal',
  'channel',
  'mcpServer',
  'apiKeyId',
  'correlationId',
  'errorCode',
  'isMutation',
  'agentId',
  'agentRunId',
  'aiAgentRunId',
  'pendingActionIds',
  'argKeys',
] as const

/**
 * Data Exit declaration for the Core `audit_logs` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * exclusions, no tenant-shared opt-in, and defense-in-depth `denyFields` only
 * for `undo_token`, which is already globally denied by `DENIED_COLUMNS`).
 *
 * Statutory evidence classification:
 * - `audit_logs:action_log` (`action_logs`): statutory mutation and compliance
 *   audit trail (including protected `privacy.*` and `data_exit.*` evidence
 *   and `stripped_at` post-erasure proof). Exports only reviewed structural
 *   and attribution fields plus safe `context_json` leaf paths.
 * - `audit_logs:access_log` (`access_logs`): statutory resource-access audit
 *   log. Exports access metadata, field-name arrays (`fields_json`, names
 *   only — never values), and reviewed `context_json` leaf paths.
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted across both entities as the scope root.
 * - `action_logs.undo_token`: replay/undo token credential (also denied in
 *   `denyFields` and global `DENIED_COLUMNS`).
 * - `action_logs.command_payload`: unreviewed arbitrary command input payload.
 * - `action_logs.snapshot_before` & `action_logs.snapshot_after`: unreviewed
 *   pre/post-mutation entity snapshots that may carry sensitive or
 *   viewer-restricted content prior to stripping.
 * - `action_logs.changes_json`: unreviewed field-diff snapshot with raw
 *   before/after values (field names only are exported via `changed_fields`
 *   and `primary_changed_field`).
 * - `action_logs.context_json.*` outside `ACTION_LOG_CONTEXT_ALLOWED_PATHS`.
 * - `access_logs.context_json.sessionKeyId` and all unreviewed keys outside
 *   `ACCESS_LOG_CONTEXT_ALLOWED_PATHS`.
 *
 * Scoping & external-file notes:
 * - Both `action_logs` and `access_logs` carry nullable `tenant_id` and
 *   nullable `organization_id`. Instance-level operator audit rows
 *   (`tenant_id IS NULL`, e.g. `privacy.tenant.purge` operator records) are
 *   never selected by Data Exit's `tenant_id = ?` scope filter, and leaving
 *   `includeTenantSharedRowsInOrgScope` unset keeps organization-scoped runs
 *   strictly isolated to `organization_id = ?`.
 * - This module owns no out-of-database files or external object sources.
 */
export const dataExit: DataExitModuleDeclaration = {
  denyFields: {
    'audit_logs:action_log': ['undo_token'],
  },
  gdprReturn: {
    entities: {
      'audit_logs:action_log': {
        allowFields: [
          'id',
          'organization_id',
          'actor_user_id',
          'on_behalf_of_user_id',
          'command_id',
          'action_label',
          'action_type',
          'resource_kind',
          'resource_id',
          'parent_resource_kind',
          'parent_resource_id',
          'execution_state',
          'changed_fields',
          'primary_changed_field',
          'correlation_keys',
          'source_key',
          'related_resource_kind',
          'related_resource_id',
          'created_at',
          'updated_at',
          'deleted_at',
          'stripped_at',
        ],
        allowNestedPaths: {
          context_json: [...ACTION_LOG_CONTEXT_ALLOWED_PATHS],
        },
      },
      'audit_logs:access_log': {
        allowFields: [
          'id',
          'organization_id',
          'actor_user_id',
          'resource_kind',
          'resource_id',
          'access_type',
          'fields_json',
          'created_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          context_json: [...ACCESS_LOG_CONTEXT_ALLOWED_PATHS],
        },
      },
      'audit_logs:command_recovery_namespace': { allowFields: [] },
      'audit_logs:command_recovery_operation': { allowFields: [] },
    },
  },
}

export default dataExit
