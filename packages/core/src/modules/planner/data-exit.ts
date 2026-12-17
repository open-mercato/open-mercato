import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the Core `planner` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies,
 * exclusions, denyFields, or tenant-shared opt-in; both planner tables carry
 * non-null `tenant_id` and non-null `organization_id` for strict isolation).
 *
 * Explicit GDPR return omissions:
 * - `tenant_id` is omitted across both entities as the scope root.
 * - `planner_availability_rules.exdates` is a validated primitive ISO-date
 *   `string[]` JSONB array (fail-closed if opaque object elements appear).
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'planner:planner_availability_rule_set': {
        allowFields: [
          'id',
          'organization_id',
          'name',
          'description',
          'timezone',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'planner:planner_availability_rule': {
        allowFields: [
          'id',
          'organization_id',
          'subject_type',
          'subject_id',
          'timezone',
          'rrule',
          'exdates',
          'kind',
          'note',
          'unavailability_reason_entry_id',
          'unavailability_reason_value',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
    },
  },
}

export default dataExit
