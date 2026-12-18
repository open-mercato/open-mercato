import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the `content` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * table exclusions, no `denyFields`, and no tenant-shared opt-in).
 *
 * Scoping & policy-exemption notes:
 * - `legal_documents` carries nullable `tenant_id` and nullable
 *   `organization_id`. Instance-level rows (`tenant_id IS NULL`) are never
 *   selected by any tenant export (`tenant_id = :tenantId`). Tenant-owned
 *   legal policy versions are stored with `organization_id IS NULL`; leaving
 *   `includeTenantSharedRowsInOrgScope` unset keeps tenant-scope runs
 *   exporting all tenant rows while organization-scoped runs strictly match
 *   `organization_id = :org` and report `organization_id IS NULL` rows in
 *   `excludedTenantShared` (preventing tenant-shared rows from leaking into a
 *   single organization's export).
 * - `legal_document_domains` carries non-null `tenant_id` and no
 *   `organization_id`: rows export cleanly in tenant scope and are
 *   policy-exempt as `tenant_only_in_organization_scope` in organization scope.
 *
 * Explicit GDPR return omissions requiring separate reviewed designs:
 * - `tenant_id`: omitted across both entities as the scope root.
 * - `content:legal_document.locales` and
 *   `content:legal_document.published_locales`: dynamic BCP-47 locale-keyed
 *   JSONB maps (`Record<string, { title: string; markdown: string }>`) whose
 *   keys are unbounded user-chosen locale codes (including hyphenated tags
 *   such as `en-US` or `pt-BR` that cannot be expressed as static dot-path
 *   identifiers in `allowNestedPaths`). Omitted fail-closed under the static
 *   leaf-path projection contract; exporting localized policy text under
 *   `gdpr_return` requires a separate reviewed dynamic-map projection design.
 *
 * Secret-like column & external-file audit:
 * - `content:legal_document.content_hash` is a SHA-256 content integrity
 *   fingerprint of published legal policy text, explicitly permitted in Data
 *   Exit's `ALLOWED_SECRET_LIKE_COLUMNS` (not a secret or lookup hash).
 * - `content` owns no out-of-database storage-driver files or attachments
 *   (`lib/importer.ts` only reads operator-supplied local markdown files
 *   during CLI import into PostgreSQL).
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'content:legal_document': {
        allowFields: [
          'id',
          'organization_id',
          'kind',
          'version',
          'status',
          'content_hash',
          'effective_at',
          'published_at',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'content:legal_document_domain': {
        allowFields: [
          'id',
          'hostname',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
    },
  },
}

export default dataExit
