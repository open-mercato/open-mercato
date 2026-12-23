import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'
import { resolveCustomEntityStorageGdprReturnDynamicPaths } from './lib/custom-entity-privacy'

/**
 * Reviewed safe scalar and primitive-array leaf paths inside
 * `custom_entities.privacy_policy_json`.
 */
const CUSTOM_ENTITY_PRIVACY_POLICY_PATHS = [
  'classification',
  'reason',
  'ownerSubjectKind',
  'ownerFieldKey',
  'eraseMode',
  'exportFieldKeys',
  'retainedFieldKeys',
  'retentionDays',
  'gdprReturnFieldKeys',
] as const

/**
 * Reviewed safe scalar and primitive-array leaf paths inside
 * `custom_field_defs.config_json`.
 *
 * `upsertCustomFieldDefSchema` uses `.passthrough()`, so unreviewed passthrough
 * keys are omitted fail-closed. Also omits:
 * - `validation`: array of `{ rule, param, message }` validation-rule objects
 *   (rejected fail-closed by `projectGdprReturnRow` as an opaque object array).
 * - `sourceMetadata`: arbitrary module/provider metadata bag without a fixed
 *   scalar schema.
 *
 * Note: `options` and `defaultValue` export only primitive values or primitive
 * arrays; if a definition stores `{ value, label }` option objects or an object
 * default value, Data Exit's `projectGdprReturnRow` omits that leaf fail-closed.
 */
const CUSTOM_FIELD_DEF_CONFIG_PATHS = [
  'label',
  'description',
  'fieldset',
  'fieldsets',
  'group.code',
  'group.title',
  'group.hint',
  'options',
  'optionsUrl',
  'defaultValue',
  'required',
  'multi',
  'filterable',
  'formEditable',
  'sectionOnly',
  'listVisible',
  'indexed',
  'encrypted',
  'privacyIdentifierKind',
  'priority',
  'editor',
  'input',
  'relatedEntityId',
  'dictionaryId',
  'dictionaryInlineCreate',
  'maxAttachmentSizeMb',
  'acceptExtensions',
] as const

/**
 * Reviewed safe scalar leaf paths inside `custom_field_entity_configs.config_json`.
 *
 * Omits `fieldsets` (array of nested fieldset/group objects without a flat
 * scalar leaf projection) and any arbitrary unreviewed keys.
 */
const CUSTOM_FIELD_ENTITY_CONFIG_PATHS = [
  'singleFieldsetPerRecord',
] as const

/**
 * Data Exit declaration for the Core `entities` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * exclusions, no `denyFields`, and no tenant-shared opt-in).
 *
 * Ownership & table classification:
 * - `entities:custom_entity` (`custom_entities`): tenant/org-defined logical
 *   custom entity registry metadata.
 * - `entities:custom_field_def` (`custom_field_defs`): tenant/org-defined
 *   custom field schema definitions, including `encrypted` and
 *   `privacyIdentifierKind` flags inside `config_json`.
 * - `entities:custom_field_entity_config` (`custom_field_entity_configs`):
 *   entity fieldset layout configuration metadata.
 * - `entities:custom_entity_storage` (`custom_entities_storage`): document
 *   storage for tenant-defined and virtual (`ce.ts`) custom entity records.
 *   Exports structural identity/scope/timestamp metadata only while omitting
 *   `doc` fail-closed.
 * - `entities:custom_field_value` (`custom_field_values`): EAV custom field
 *   values for records across modules; in `mode: 'plain'`, Data Exit's
 *   `createCustomFieldDecryptor` decrypts `value_text` and `value_multiline`
 *   using scoped `custom_field_defs` before projection and verifies no
 *   ciphertext survives.
 * - `entities:encryption_map` (`encryption_maps`): tenant/org encryption policy
 *   registry metadata (no key material; `fields_json` omitted).
 *
 * Scoping & isolation notes:
 * - All six tables carry nullable `tenant_id` and nullable `organization_id`.
 * - Instance-global rows (`tenant_id IS NULL`) are never selected by Data
 *   Exit's `tenant_id = ?` scope filter.
 * - Leaving `includeTenantSharedRowsInOrgScope` unset keeps organization-scoped
 *   runs strictly isolated to `"organization_id" = ?` (never leaking
 *   tenant-shared `organization_id IS NULL` definitions, values, custom entity
 *   records, or encryption maps into a single-organization export).
 *
 * Explicit GDPR return omissions & follow-up gaps:
 * - `tenant_id`: omitted across all six entities as the scope root.
 * - `entities:custom_entity_storage.doc`: omitted fail-closed because `doc` is
 *   a dynamic tenant-defined JSONB document whose keys vary by `entity_type`
 *   (no fixed owning module and no static reviewed leaf schema; matches the
 *   stated privacy-coverage limit). Standard export continues to export and
 *   decrypt `doc` unchanged; exporting dynamic keys under `gdpr_return` or
 *   reporting non-empty `custom_entities_storage` scopes as unresolved requires
 *   a separate Data Exit dynamic-projection / row-level unresolved seam.
 * - `entities:custom_field_def.config_json.{validation,sourceMetadata}` and
 *   unreviewed `.passthrough()` keys: omitted fail-closed.
 * - `entities:custom_field_entity_config.config_json.fieldsets`: omitted
 *   fail-closed (nested object array without flat leaf projection).
 * - `entities:encryption_map.fields_json`: omitted fail-closed (object array
 *   containing internal `hashField` column names; active encryption policies
 *   are summarized in `encryption/maps.json` in encrypted mode).
 *
 * External files audit:
 * - `entities` owns no out-of-database storage-driver files or external object
 *   sources. Custom fields of `kind: 'attachment'` reference attachment IDs
 *   whose metadata and binaries are owned and enumerated by `attachments`
 *   (`attachments.files`).
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'entities:custom_entity': {
        allowFields: [
          'id',
          'entity_id',
          'label',
          'description',
          'label_field',
          'default_editor',
          'show_in_sidebar',
          'access_restricted',
          'organization_id',
          'is_active',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          privacy_policy_json: [...CUSTOM_ENTITY_PRIVACY_POLICY_PATHS],
        },
      },
      'entities:custom_field_def': {
        allowFields: [
          'id',
          'entity_id',
          'organization_id',
          'key',
          'kind',
          'is_active',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          config_json: [...CUSTOM_FIELD_DEF_CONFIG_PATHS],
        },
      },
      'entities:custom_field_entity_config': {
        allowFields: [
          'id',
          'entity_id',
          'organization_id',
          'is_active',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          config_json: [...CUSTOM_FIELD_ENTITY_CONFIG_PATHS],
        },
      },
      'entities:custom_entity_storage': {
        allowFields: [
          'id',
          'entity_type',
          'entity_id',
          'organization_id',
          'anonymized_at',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        dynamicNestedColumns: ['doc'],
        resolveDynamicNestedPaths: resolveCustomEntityStorageGdprReturnDynamicPaths,
      },
      'entities:custom_field_value': {
        allowFields: [
          'id',
          'entity_id',
          'record_id',
          'organization_id',
          'field_key',
          'value_text',
          'value_multiline',
          'value_int',
          'value_float',
          'value_bool',
          'created_at',
          'deleted_at',
        ],
      },
      'entities:encryption_map': {
        allowFields: [
          'id',
          'entity_id',
          'organization_id',
          'is_active',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
    },
  },
}

export default dataExit
