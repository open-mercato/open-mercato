import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the Core `resources` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies,
 * exclusions, denyFields, or tenant-shared opt-in; all 6 resource tables carry
 * non-null `tenant_id` and non-null `organization_id` for strict isolation).
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted across all 6 entities as the scope root.
 *
 * External files audit:
 * - `resources` owns no out-of-database storage objects of its own; attachments
 *   associated with resource records via the UI live in `attachments:attachment`
 *   and are enumerated by `attachments.files`.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'resources:resources_resource_type': {
        allowFields: [
          'id',
          'organization_id',
          'name',
          'description',
          'appearance_icon',
          'appearance_color',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'resources:resources_resource': {
        allowFields: [
          'id',
          'organization_id',
          'name',
          'description',
          'resource_type_id',
          'capacity',
          'capacity_unit_value',
          'capacity_unit_name',
          'capacity_unit_color',
          'capacity_unit_icon',
          'appearance_icon',
          'appearance_color',
          'is_active',
          'availability_rule_set_id',
          'custom_fieldset_code',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'resources:resources_resource_comment': {
        allowFields: [
          'id',
          'organization_id',
          'resource_id',
          'body',
          'author_user_id',
          'appearance_icon',
          'appearance_color',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'resources:resources_resource_activity': {
        allowFields: [
          'id',
          'organization_id',
          'resource_id',
          'activity_type',
          'subject',
          'body',
          'occurred_at',
          'author_user_id',
          'appearance_icon',
          'appearance_color',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'resources:resources_resource_tag': {
        allowFields: [
          'id',
          'organization_id',
          'slug',
          'label',
          'color',
          'description',
          'created_at',
          'updated_at',
        ],
      },
      'resources:resources_resource_tag_assignment': {
        allowFields: [
          'id',
          'organization_id',
          'tag_id',
          'resource_id',
          'created_at',
          'updated_at',
        ],
      },
    },
  },
}

export default dataExit
