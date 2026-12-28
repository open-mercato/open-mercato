import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the standalone `@open-mercato/upgrade-actions`
 * (`upgrade_actions`) module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * exclusions, no `denyFields`, and no tenant-shared opt-in).
 *
 * Scoping notes:
 * - `upgrade_action_runs` is strictly scoped by non-null `tenant_id` and
 *   non-null `organization_id` (no tenant-shared rows).
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted as the scope root.
 *
 * External files audit:
 * - `upgrade_actions` owns no out-of-database files, attachments, or external
 *   object sources.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'upgrade_actions:upgrade_action_run': {
        allowFields: [
          'id',
          'version',
          'action_id',
          'organization_id',
          'completed_at',
          'created_at',
        ],
      },
    },
  },
}

export default dataExit
