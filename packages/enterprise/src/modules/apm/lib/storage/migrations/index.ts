import { migration001Init, type ApmSqlMigration } from './001_init'

export type { ApmSqlMigration }

export const APM_SQL_MIGRATIONS: readonly ApmSqlMigration[] = [
  migration001Init,
]
