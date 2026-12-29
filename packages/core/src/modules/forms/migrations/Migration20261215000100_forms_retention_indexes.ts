import { Migration } from '@mikro-orm/migrations'

export const FORMS_RETENTION_INDEXES = [
  {
    name: 'forms_access_audit_accessed_at_idx',
    createSql:
      'create index concurrently "forms_access_audit_accessed_at_idx" on "forms_form_access_audit" ("accessed_at");',
  },
  {
    name: 'forms_form_retention_scope_idx',
    createSql:
      'create index concurrently "forms_form_retention_scope_idx" on "forms_form" ("tenant_id", "organization_id") where "retention_days" > 0;',
  },
  {
    name: 'forms_form_submission_retention_candidates_idx',
    createSql:
      'create index concurrently "forms_form_submission_retention_candidates_idx" on "forms_form_submission" ("organization_id", "tenant_id", "form_version_id", "id") where "erased_at" is null;',
  },
] as const

// Operational retention prunes forms_form_access_audit installation-wide by accessed_at,
// discovers distinct (tenant_id, organization_id) pairs from forms_form where
// retention_days > 0 (including soft-deleted forms), and keyset-scans unerased
// submissions (including soft-deleted rows and previously sensitive-only anonymized rows).
// Built CONCURRENTLY so live form writes and admin reads are not blocked
// (isTransactional() => false); drop first so retrying a failed concurrent build
// removes any INVALID index stub left by PostgreSQL.
export class Migration20261215000100_forms_retention_indexes extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void {
    for (const index of FORMS_RETENTION_INDEXES) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
      this.addSql(index.createSql)
    }
  }

  override down(): void {
    for (const index of [...FORMS_RETENTION_INDEXES].reverse()) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
    }
  }
}
