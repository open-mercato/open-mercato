import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the opt-in `product_configurator` module.
 *
 * Both tables store tenant-scoped product configuration model definitions with
 * no personal data (matching `privacy.ts` `exemptTables`). Both tables carry
 * non-null `tenant_id` and non-null `organization_id` for strict isolation.
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted as the scope root.
 * - `draft_digest` / `digest`: internal content hashes.
 * - `draft_definition` / `definition` / `validation_report`: opaque JSON
 *   definitions without a personal-data projection schema.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'product_configurator:configuration_model': {
        allowFields: [
          'id',
          'organization_id',
          'product_id',
          'model_key',
          'title',
          'currency_code',
          'latest_version_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'product_configurator:configuration_model_version': {
        allowFields: [
          'id',
          'organization_id',
          'model_id',
          'version',
          'published_at',
        ],
      },
    },
  },
}

export default dataExit
