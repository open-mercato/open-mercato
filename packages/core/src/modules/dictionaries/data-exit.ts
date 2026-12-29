import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the `dictionaries` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies,
 * exclusions, or tenant-shared opt-in; both tables are strictly scoped by
 * `tenant_id` and non-null `organization_id`).
 *
 * Under `profile: 'gdpr_return'`, both tables project only their reviewed
 * non-secret scalar columns (`tenant_id` is omitted as the scope root).
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'dictionaries:dictionary': {
        allowFields: [
          'id',
          'organization_id',
          'key',
          'name',
          'description',
          'is_system',
          'is_active',
          'manager_visibility',
          'entry_sort_mode',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'dictionaries:dictionary_entry': {
        allowFields: [
          'id',
          'dictionary_id',
          'organization_id',
          'value',
          'normalized_value',
          'label',
          'color',
          'icon',
          'position',
          'is_default',
          'created_at',
          'updated_at',
        ],
      },
    },
  },
}

export default dataExit
