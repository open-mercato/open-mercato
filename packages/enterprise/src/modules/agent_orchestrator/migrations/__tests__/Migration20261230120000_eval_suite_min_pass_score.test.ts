import fs from 'node:fs'
import path from 'node:path'
import { Migration20261230120000_eval_suite_min_pass_score } from '../Migration20261230120000_eval_suite_min_pass_score'

function collectSql(direction: 'up' | 'down'): string[] {
  const migration = Object.create(
    Migration20261230120000_eval_suite_min_pass_score.prototype,
  ) as Migration20261230120000_eval_suite_min_pass_score
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: (sql: string) => statements.push(sql),
  })
  migration[direction]()
  return statements
}

describe('Migration20261230120000_eval_suite_min_pass_score', () => {
  it('up() adds nullable real min_pass_score column idempotently to agent_eval_suite_runs', () => {
    const statements = collectSql('up')

    expect(statements).toEqual([
      'alter table "agent_eval_suite_runs" add column if not exists "min_pass_score" real null;',
    ])
  })

  it('down() drops min_pass_score column idempotently from agent_eval_suite_runs', () => {
    const statements = collectSql('down')

    expect(statements).toEqual([
      'alter table "agent_eval_suite_runs" drop column if exists "min_pass_score";',
    ])
  })

  it('keeps .snapshot-open-mercato.json aligned with pass_score column metadata', () => {
    const snapshotPath = path.resolve(__dirname, '..', '.snapshot-open-mercato.json')
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as {
      tables: Array<{ name: string; columns: Record<string, Record<string, unknown>> }>
    }
    const table = snapshot.tables.find((entry) => entry.name === 'agent_eval_suite_runs')
    expect(table).toBeDefined()
    expect(table!.columns.min_pass_score).toEqual({
      ...table!.columns.pass_score,
      name: 'min_pass_score',
    })
  })
})
