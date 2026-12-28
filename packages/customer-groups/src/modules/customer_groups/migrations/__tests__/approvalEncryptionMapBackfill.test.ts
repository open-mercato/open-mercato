import { Migration20261216091805_customer_groups } from '../Migration20261216091805_customer_groups'
import { Migration20261216091900_customer_groups } from '../Migration20261216091900_customer_groups'

type MigrationClass = typeof Migration20261216091805_customer_groups | typeof Migration20261216091900_customer_groups

async function collectSql(MigrationType: MigrationClass, direction: 'up' | 'down'): Promise<string[]> {
  const migration = Object.create(MigrationType.prototype) as InstanceType<MigrationClass>
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
  await migration[direction]()
  return statements
}

const timestampOf = (migrationName: string) => /^Migration(\d{14})/.exec(migrationName)?.[1] ?? ''

describe('customer_groups purchase approval migrations', () => {
  it('creates the approvals table with MoneyColumns and no e-mail columns, and drops it on down()', async () => {
    const up = (await collectSql(Migration20261216091805_customer_groups, 'up')).join('\n')
    expect(up).toContain('create table "customer_purchase_approvals"')
    expect(up).toContain('"amount_gross_amount" numeric not null')
    expect(up).toContain('"amount_gross_currency_code" text not null')
    expect(up).toContain('"amount_gross_currency_decimal_places" int not null')
    expect(up).not.toContain('"amount_gross" numeric')
    expect(up).not.toContain('"currency_code"')
    expect(up).not.toContain('email_sent_at')
    expect(up).toContain(`where "status" = 'pending'`)
    expect(await collectSql(Migration20261216091805_customer_groups, 'down')).toEqual([
      'drop table if exists "customer_purchase_approvals" cascade;',
    ])
  })

  it('backfills the decision-note map with both fields only', async () => {
    const statements = await collectSql(Migration20261216091900_customer_groups, 'up')
    const sql = statements.join('\n')
    expect(statements).toHaveLength(1)
    expect(sql).toContain(`'customer_groups:customer_purchase_approval'`)
    expect([...new Set(sql.match(/"field":"[a-z_]+"/g) ?? [])].sort()).toEqual(['"field":"buyer_decision_note"', '"field":"merchant_decision_note"'])
    expect(sql).toContain("to_regclass('encryption_maps') is null")
    expect(sql).toContain('not exists')
  })

  it('leaves the backfill down() empty and runs it after the schema migration', async () => {
    expect(await collectSql(Migration20261216091900_customer_groups, 'down')).toEqual([])
    const schema = timestampOf(Migration20261216091805_customer_groups.name)
    expect(schema).toHaveLength(14)
    expect(timestampOf(Migration20261216091900_customer_groups.name) > schema).toBe(true)
  })
})
