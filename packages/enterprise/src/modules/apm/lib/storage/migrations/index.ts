import { migration001Init, type ApmSqlMigration } from './001_init'
import { migration002RateLimitOverruns, RL_MIGRATION_VERSION } from './002_rate_limit_overruns'

export type { ApmSqlMigration }
export { RL_MIGRATION_VERSION }

export const APM_SQL_MIGRATIONS: readonly ApmSqlMigration[] = [
  migration001Init,
  migration002RateLimitOverruns,
]
