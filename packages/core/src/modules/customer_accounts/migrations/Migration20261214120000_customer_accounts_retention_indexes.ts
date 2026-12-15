import { Migration } from '@mikro-orm/migrations'

export const CUSTOMER_ACCOUNTS_RETENTION_INDEXES = [
  {
    name: 'customer_user_sessions_expires_at_idx',
    createSql:
      'create index concurrently "customer_user_sessions_expires_at_idx" on "customer_user_sessions" ("expires_at");',
  },
  {
    name: 'customer_user_sessions_deleted_at_idx',
    createSql:
      'create index concurrently "customer_user_sessions_deleted_at_idx" on "customer_user_sessions" ("deleted_at") where "deleted_at" is not null;',
  },
  {
    name: 'customer_user_email_verifications_expires_at_idx',
    createSql:
      'create index concurrently "customer_user_email_verifications_expires_at_idx" on "customer_user_email_verifications" ("expires_at") where "used_at" is null;',
  },
  {
    name: 'customer_user_email_verifications_used_at_idx',
    createSql:
      'create index concurrently "customer_user_email_verifications_used_at_idx" on "customer_user_email_verifications" ("used_at") where "used_at" is not null;',
  },
  {
    name: 'customer_user_password_resets_expires_at_idx',
    createSql:
      'create index concurrently "customer_user_password_resets_expires_at_idx" on "customer_user_password_resets" ("expires_at") where "used_at" is null;',
  },
  {
    name: 'customer_user_password_resets_used_at_idx',
    createSql:
      'create index concurrently "customer_user_password_resets_used_at_idx" on "customer_user_password_resets" ("used_at") where "used_at" is not null;',
  },
  {
    name: 'customer_user_invitations_expires_at_idx',
    createSql:
      'create index concurrently "customer_user_invitations_expires_at_idx" on "customer_user_invitations" ("expires_at") where "accepted_at" is null and "cancelled_at" is null;',
  },
  {
    name: 'customer_user_invitations_accepted_at_idx',
    createSql:
      'create index concurrently "customer_user_invitations_accepted_at_idx" on "customer_user_invitations" ("accepted_at") where "accepted_at" is not null;',
  },
  {
    name: 'customer_user_invitations_cancelled_at_idx',
    createSql:
      'create index concurrently "customer_user_invitations_cancelled_at_idx" on "customer_user_invitations" ("cancelled_at") where "cancelled_at" is not null;',
  },
] as const

// Age-leading retention indexes for customer_accounts operational tables.
// Built CONCURRENTLY because auth/session/token tables take writes on live
// portal traffic, so isTransactional() => false, and each index is dropped
// first so retrying a failed concurrent build removes any INVALID stub.
export class Migration20261214120000_customer_accounts_retention_indexes extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void {
    for (const index of CUSTOMER_ACCOUNTS_RETENTION_INDEXES) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
      this.addSql(index.createSql)
    }
  }

  override down(): void {
    for (const index of [...CUSTOMER_ACCOUNTS_RETENTION_INDEXES].reverse()) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
    }
  }
}
