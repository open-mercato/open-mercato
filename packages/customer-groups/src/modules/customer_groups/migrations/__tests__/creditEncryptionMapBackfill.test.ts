import { Migration20261212123300_customer_groups } from '../Migration20261212123300_customer_groups'
import { Migration20261212123400_customer_groups } from '../Migration20261212123400_customer_groups'
import { Migration20261212123230_customer_groups } from '../Migration20261212123230_customer_groups'

type MigrationClass = typeof Migration20261212123300_customer_groups

async function collectSql(MigrationType: MigrationClass, direction: 'up' | 'down'): Promise<string[]> {
  const migration = Object.create(MigrationType.prototype) as InstanceType<MigrationClass>
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
  await migration[direction]()
  return statements
}

const BACKFILLS: Array<{ name: string; migration: MigrationClass; entityId: string; field: string }> = [
  {
    name: Migration20261212123300_customer_groups.name,
    migration: Migration20261212123300_customer_groups,
    entityId: 'customer_groups:customer_credit_account',
    field: 'hold_reason',
  },
  {
    name: Migration20261212123400_customer_groups.name,
    migration: Migration20261212123400_customer_groups,
    entityId: 'customer_groups:customer_credit_ledger_entry',
    field: 'note',
  },
]

describe('customer_groups credit encryption map backfills', () => {
  it.each(BACKFILLS)('$name backfills $entityId.$field only', async ({ migration, entityId, field }) => {
    const statements = await collectSql(migration, 'up')
    const sql = statements.join('\n')

    expect(statements).toHaveLength(1)
    expect(sql).toContain(`'${entityId}'`)
    expect(sql).toContain(`"field":"${field}"`)
    expect(sql.match(/"field":"[a-z_]+"/g)?.every((match) => match === `"field":"${field}"`)).toBe(true)
  })

  it.each(BACKFILLS)('$name guards against a missing encryption_maps table and existing rules', async ({ migration }) => {
    const sql = (await collectSql(migration, 'up')).join('\n')

    expect(sql).toContain("to_regclass('encryption_maps') is null")
    expect(sql).toContain('not exists')
  })

  it.each(BACKFILLS)('$name leaves down() empty so seeded or admin-edited maps survive', async ({ migration }) => {
    expect(await collectSql(migration, 'down')).toEqual([])
  })

  it('runs after the schema migration that creates the credit tables', () => {
    const timestampOf = (migrationName: string) => /^Migration(\d{14})/.exec(migrationName)?.[1] ?? ''
    const schemaTimestamp = timestampOf(Migration20261212123230_customer_groups.name)
    expect(schemaTimestamp).toHaveLength(14)
    for (const { migration } of BACKFILLS) {
      expect(timestampOf(migration.name) > schemaTimestamp).toBe(true)
    }
  })
})
