import { Migration } from '@mikro-orm/migrations'

export const BUSINESS_RULES_RETENTION_INDEXES = [
  {
    name: 'rule_execution_logs_executed_at_idx',
    createSql:
      'create index concurrently "rule_execution_logs_executed_at_idx" on "rule_execution_logs" ("executed_at");',
  },
] as const

// Operational retention prunes rule_execution_logs installation-wide by executed_at.
// Existing indexes lead with rule_id, (entity_type, entity_id), (execution_result, executed_at),
// or (tenant_id, organization_id), so add an executed_at-leading index concurrently without
// blocking live rule evaluations (isTransactional() => false). Drop first so retrying a failed
// concurrent build clears any INVALID index stub left by PostgreSQL.
export class Migration20261214234000_business_rules_retention_indexes extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void {
    for (const index of BUSINESS_RULES_RETENTION_INDEXES) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
      this.addSql(index.createSql)
    }
  }

  override down(): void {
    for (const index of [...BUSINESS_RULES_RETENTION_INDEXES].reverse()) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
    }
  }
}
