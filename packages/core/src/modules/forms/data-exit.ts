import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Reviewed safe leaf paths inside `forms_form_submission.submit_metadata`.
 *
 * Arbitrary client-supplied metadata keys passed alongside submission are
 * intentionally omitted; only the server-derived audit metadata, locale hint,
 * and erasure markers are allowlisted.
 */
const FORM_SUBMIT_METADATA_PATHS = [
  'locale',
  'ip',
  'userAgent',
  'serverSubmittedAt',
  'anonymized_at',
  'erasure_mode',
]

/**
 * Reviewed safe leaf paths inside `forms_distribution.settings`.
 *
 * `distributionSettingsSchema` uses `.passthrough()`, so unreviewed keys in the
 * JSON bag are omitted by default. Only reviewed embed, completion copy, and
 * CAPTCHA boolean toggle leaves are exported.
 */
const FORM_DISTRIBUTION_SETTINGS_PATHS = [
  'embed.enabled',
  'embed.allowedDomains',
  'embed.theme',
  'embed.autoResize',
  'completion.title',
  'completion.message',
  'captcha',
]

/**
 * Data Exit declaration for the `forms` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies,
 * table exclusions, or tenant-shared opt-in). Child tables without `tenant_id`
 * (`forms_form_submission_actor`, `forms_form_submission_revision`,
 * `forms_form_access_audit`, `forms_form_attachment`) resolve scope through
 * their `submission_id -> forms_form_submission.id` parent rule.
 *
 * Policy exemptions & explicit GDPR return omissions requiring separate design:
 * - `forms:forms_encryption_key` (`forms_encryption_key`): intentionally absent
 *   from `gdprReturn.entities` because it is a policy-exempt credential table
 *   (`DENIED_TABLES` — KMS-wrapped per-organization envelope DEKs).
 * - `forms:form_submission_revision.data` and `encryption_key_version`: omitted
 *   because `data` is envelope-encrypted `bytea` managed by forms' own
 *   `EncryptionService` (not global `findWithDecryption`) and holds arbitrary
 *   user-defined submission answers without a reviewed field projection policy.
 * - `forms:form_attachment.payload_inline`: omitted raw `bytea` inline binary
 *   fallback; file-backed attachments (`file_id`) are returned via
 *   `attachments:attachment` and the `attachments.files` external object source.
 *   Inline binary export requires a separate reviewed external-object design.
 * - `forms:form_version.schema` and `ui_schema`: omitted opaque authored JSON
 *   schema trees without fixed leaf paths; require a separate reviewed schema
 *   projection design if exported under `gdpr_return`.
 * - `forms:form_invitation.token_hash`: denied via `denyFields` (defense in
 *   depth alongside `DENIED_COLUMNS`); `last_error` omitted to avoid leaking
 *   unredacted mail-transport error details.
 */
export const dataExit: DataExitModuleDeclaration = {
  denyFields: {
    'forms:form_invitation': ['token_hash'],
  },
  gdprReturn: {
    entities: {
      'forms:form': {
        allowFields: [
          'id',
          'organization_id',
          'key',
          'name',
          'description',
          'status',
          'current_published_version_id',
          'default_locale',
          'supported_locales',
          'created_by',
          'retention_days',
          'archived_at',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'forms:form_version': {
        allowFields: [
          'id',
          'form_id',
          'organization_id',
          'version_number',
          'status',
          'roles',
          'schema_hash',
          'registry_version',
          'published_at',
          'published_by',
          'changelog',
          'archived_at',
          'created_at',
          'updated_at',
        ],
      },
      'forms:form_submission': {
        allowFields: [
          'id',
          'organization_id',
          'form_version_id',
          'subject_type',
          'subject_id',
          'status',
          'current_revision_id',
          'started_by',
          'submitted_by',
          'first_saved_at',
          'submitted_at',
          'pdf_snapshot_attachment_id',
          'anonymized_at',
          'erased_at',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          submit_metadata: [...FORM_SUBMIT_METADATA_PATHS],
        },
      },
      'forms:form_submission_actor': {
        allowFields: [
          'id',
          'submission_id',
          'organization_id',
          'user_id',
          'role',
          'assigned_at',
          'revoked_at',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'forms:form_submission_revision': {
        allowFields: [
          'id',
          'submission_id',
          'organization_id',
          'revision_number',
          'saved_at',
          'saved_by',
          'saved_by_role',
          'change_source',
          'changed_field_keys',
          'change_summary',
          'anonymized_at',
        ],
      },
      'forms:form_access_audit': {
        allowFields: [
          'id',
          'organization_id',
          'submission_id',
          'accessed_by',
          'accessed_at',
          'access_purpose',
          'ip',
          'ua',
          'revision_id',
        ],
      },
      'forms:form_attachment': {
        allowFields: [
          'id',
          'submission_id',
          'organization_id',
          'field_key',
          'kind',
          'file_id',
          'content_type',
          'filename',
          'size_bytes',
          'uploaded_by',
          'uploaded_at',
          'removed_at',
        ],
      },
      'forms:form_distribution': {
        allowFields: [
          'id',
          'organization_id',
          'form_id',
          'pinned_version_id',
          'mode',
          'public_slug',
          'status',
          'title',
          'default_locale',
          'require_customer_auth',
          'allow_multiple_submissions',
          'max_responses',
          'response_count',
          'opens_at',
          'closes_at',
          'redirect_url',
          'created_by',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          settings: [...FORM_DISTRIBUTION_SETTINGS_PATHS],
        },
      },
      'forms:form_consent_record': {
        allowFields: [
          'id',
          'organization_id',
          'subject_type',
          'subject_id',
          'form_id',
          'form_version_id',
          'version_number',
          'submission_id',
          'consent_field_key',
          'clause_sha256',
          'signed_at',
          'status',
          'superseded_by_record_id',
          'superseded_at',
          'created_at',
          'updated_at',
        ],
      },
      'forms:form_invitation': {
        allowFields: [
          'id',
          'distribution_id',
          'organization_id',
          'recipient_email',
          'recipient_name',
          'recipient_ref',
          'role',
          'status',
          'submission_id',
          'locale',
          'expires_at',
          'sent_at',
          'opened_at',
          'started_at',
          'submitted_at',
          'send_count',
          'created_by',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
    },
  },
}

export default dataExit
