import fs from 'node:fs'
import path from 'node:path'

const MIGRATIONS_DIR = path.join(__dirname, '..', '..', 'migrations')

/**
 * Reads and concatenates all `agent_orchestrator` migration files in chronological order.
 */
export function readAllMigrationsSql(): string {
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^Migration\d+.*\.ts$/.test(name))
    .sort()
  if (files.length === 0) {
    throw new Error(`[internal] expected at least one agent_orchestrator migration in ${MIGRATIONS_DIR}`)
  }
  return files.map((name) => fs.readFileSync(path.join(MIGRATIONS_DIR, name), 'utf8')).join('\n')
}
