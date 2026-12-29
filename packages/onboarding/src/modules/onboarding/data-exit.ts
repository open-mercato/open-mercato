import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the `@open-mercato/onboarding` (`onboarding`) module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * tenant-shared opt-in, and defense-in-depth `denyFields` for hashes already
 * globally denied by `DENIED_COLUMNS`).
 *
 * Scoping & encryption notes:
 * - `onboarding_existing_account_notices` is excluded because it is an
 *   instance-wide anti-enumeration rate-limit table with no `tenant_id` column
 *   storing only `email_hash` and notice timestamps; rows are age-bounded by
 *   operational retention (`onboarding:retention-prune`) and excluded from
 *   tenant subject erasure to prevent cross-tenant account-existence disclosure.
 * - `onboarding_requests` carries nullable `tenant_id` and nullable
 *   `organization_id` (pending/expired pre-provisioning requests have
 *   `tenant_id IS NULL` and are never selected by Data Exit's `tenant_id = ?`
 *   scope filter). Leaving `includeTenantSharedRowsInOrgScope` unset keeps
 *   organization-scoped runs strictly isolated to `organization_id = ?`.
 * - `email`, `first_name`, `last_name`, `organization_name`, and
 *   `password_hash` are encrypted under `keyScope: 'system'` in `encryption.ts`.
 *   In plain-mode GDPR return runs, Data Exit decrypts the safe allowlisted
 *   scalar fields before projection while `password_hash` remains denied and
 *   omitted regardless of encryption state.
 * - `terms_document_content_hash` is a non-secret SHA-256 content digest of the
 *   accepted legal terms document (matching `auth:user_consent.document_content_hash`
 *   and `ALLOWED_SECRET_LIKE_COLUMNS`), not a hashed identity or credential.
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted as the scope root.
 * - `email_hash`: HMAC/lookup identity hash (`encryption.ts` `hashField`,
 *   denied in `denyFields` and global `DENIED_COLUMNS`).
 * - `token_hash`: SHA-256 hash of the signup verification/sign-in token
 *   (denied in `denyFields` and global `DENIED_COLUMNS`).
 * - `password_hash`: encrypted password credential hash held prior to workspace
 *   completion (denied in `denyFields` and global `DENIED_COLUMNS`).
 * - `marketing_label_hash`: SHA-256 digest of rendered marketing consent text
 *   retained as internal consent evidence, paired with the consent ledger's label digest.
 *
 * Credential & external-files audit:
 * - Status polling authorization uses a short-lived signed HTTP-only cookie
 *   (`om_onboarding_status`) and is never persisted in the database.
 * - `onboarding` owns no out-of-database files, attachments, or external object
 *   sources.
 */
export const dataExit: DataExitModuleDeclaration = {
  exclude: {
    'onboarding:onboarding_existing_account_notice': {
      reason:
        'Instance-wide anti-enumeration rate-limit table with no tenant_id column storing only email hashes and notice timestamps; age-bounded by operational retention and excluded from tenant exports and erasure.',
    },
  },
  denyFields: {
    'onboarding:onboarding_request': ['email_hash', 'token_hash', 'password_hash', 'marketing_label_hash'],
  },
  gdprReturn: {
    entities: {
      'onboarding:onboarding_request': {
        allowFields: [
          'id',
          'email',
          'status',
          'first_name',
          'last_name',
          'organization_name',
          'locale',
          'terms_accepted',
          'marketing_consent',
          'terms_document_id',
          'terms_document_version',
          'terms_document_content_hash',
          'processing_started_at',
          'expires_at',
          'completed_at',
          'organization_id',
          'user_id',
          'last_email_sent_at',
          'preparation_started_at',
          'preparation_completed_at',
          'ready_email_sent_at',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
    },
  },
}

export default dataExit
