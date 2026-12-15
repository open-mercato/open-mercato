import fs from 'node:fs'
import path from 'node:path'

const MIGRATIONS_DIR = path.join(__dirname, '..', '..', 'migrations')

type Direction = 'up' | 'down'

type RecordingMigration = Record<Direction, () => unknown> & { addSql: (sql: string) => void }

type MigrationModule = Record<string, { prototype: RecordingMigration }>

/**
 * Runs `up()` or `down()` of every `agent_orchestrator` migration in chronological order
 * and returns the SQL it queued, so forward-schema assertions cannot be satisfied by rollback SQL.
 */
export function readMigrationsSql(direction: Direction): string {
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^Migration\d+.*\.ts$/.test(name))
    .sort()
  if (files.length === 0) {
    throw new Error(`[internal] expected at least one agent_orchestrator migration in ${MIGRATIONS_DIR}`)
  }
  const queries: string[] = []
  for (const file of files) {
    const [migrationClass] = Object.values(require(path.join(MIGRATIONS_DIR, file)) as MigrationModule)
    const migration: RecordingMigration = Object.create(migrationClass.prototype)
    migration.addSql = (sql) => queries.push(sql)
    if (migration[direction]() instanceof Promise) {
      throw new Error(`[internal] ${file} has an async ${direction}(), which this helper cannot collect synchronously`)
    }
  }
  return queries.join('\n')
}
