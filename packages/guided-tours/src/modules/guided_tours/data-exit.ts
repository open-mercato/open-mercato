import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the `@open-mercato/guided-tours` (`guided_tours`)
 * module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * exclusions, no `denyFields` because `guided_tour_states` holds no
 * credential/secret/token/hash columns, and no tenant-shared opt-in).
 *
 * Scoping & privacy notes:
 * - `guided_tour_states` carries non-null `tenant_id` and non-null
 *   `organization_id` for strict tenant+organization isolation.
 * - All non-scope columns are scalar per-user tour progress fields (`user_id`,
 *   `tour_id`, `tour_version`, `status`, `step_key`, lifecycle timestamps),
 *   matching the existing `guided_tours.tour_states` subject-export class in
 *   `privacy.ts` / `lib/privacy.ts`.
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted as the scope root.
 *
 * External files audit:
 * - `guided_tours` owns no out-of-database files, attachments, or external
 *   object sources (`lib/anchor-coverage.ts` uses `node:fs` only for static
 *   build/test-time inspection of source-code `data-tour` anchors).
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'guided_tours:guided_tour_state': {
        allowFields: [
          'id',
          'organization_id',
          'user_id',
          'tour_id',
          'tour_version',
          'status',
          'step_key',
          'started_at',
          'completed_at',
          'dismissed_at',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
    },
  },
}

export default dataExit
