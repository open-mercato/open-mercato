import { Migration20261119231459_assisted_selling } from '../Migration20261119231459_assisted_selling'
import { Migration20261218133805_assisted_selling } from '../Migration20261218133805_assisted_selling'
import { Migration20261218133900_assisted_selling } from '../Migration20261218133900_assisted_selling'

type MigrationClass =
  | typeof Migration20261218133805_assisted_selling
  | typeof Migration20261218133900_assisted_selling

async function collectSql(MigrationType: MigrationClass, direction: 'up' | 'down'): Promise<string[]> {
  const migration = Object.create(MigrationType.prototype) as InstanceType<MigrationClass>
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
  await migration[direction]()
  return statements
}

const timestampOf = (migrationName: string) => /^Migration(\d{14})/.exec(migrationName)?.[1] ?? ''

describe('assisted_selling conversation migrations', () => {
  it('creates the four conversation tables with the partial unique indexes', async () => {
    const up = (await collectSql(Migration20261218133805_assisted_selling, 'up')).join('\n')
    for (const table of ['assisted_selling_threads', 'assisted_selling_participants', 'assisted_selling_messages', 'assisted_selling_proposals']) {
      expect(up).toContain(`create table "${table}"`)
    }
    expect(up).toContain(
      `create unique index "assisted_selling_threads_open_buyer_cart_unique_idx" on "assisted_selling_threads" ("tenant_id", "buyer_cart_id") where "status" = 'open';`,
    )
    expect(up).toContain(
      'create unique index "assisted_selling_participants_thread_actor_unique_idx" on "assisted_selling_participants" ("thread_id", "actor_type", "actor_id") nulls not distinct where "deleted_at" is null;',
    )
    expect(up).toContain('"participant_id" uuid null')
    expect(up).toContain('"display_name" text null')
    expect(up).toContain('"published_at" timestamptz not null')
    expect(up).toContain('"response_snapshot" jsonb null')
    expect(up).not.toContain('assisted_selling_attributions')
  })

  it('drops the four conversation tables on down()', async () => {
    const down = await collectSql(Migration20261218133805_assisted_selling, 'down')
    expect(down).toEqual([
      'drop table if exists "assisted_selling_messages";',
      'drop table if exists "assisted_selling_participants";',
      'drop table if exists "assisted_selling_proposals";',
      'drop table if exists "assisted_selling_threads";',
    ])
  })

  it('backfills the three maps with their literal ids and fields only', async () => {
    const statements = await collectSql(Migration20261218133900_assisted_selling, 'up')
    expect(statements).toHaveLength(3)
    const expected: Array<[string, string]> = [
      ['assisted_selling:assisted_selling_message', 'body'],
      ['assisted_selling:assisted_selling_participant', 'displayName'],
      ['assisted_selling:assisted_selling_proposal', 'rejectionReason'],
    ]
    expected.forEach(([entityId, field], index) => {
      const sql = statements[index]
      expect(sql).toContain(`'${entityId}'`)
      expect([...new Set(sql.match(/"field":"[A-Za-z_]+"/g) ?? [])]).toEqual([`"field":"${field}"`])
      expect(sql).toContain("to_regclass('encryption_maps') is null")
      expect(sql).toContain('not exists')
    })
  })

  it('leaves the backfill down() empty and runs it after the schema migrations', async () => {
    expect(await collectSql(Migration20261218133900_assisted_selling, 'down')).toEqual([])
    const settings = timestampOf(Migration20261119231459_assisted_selling.name)
    const schema = timestampOf(Migration20261218133805_assisted_selling.name)
    const backfill = timestampOf(Migration20261218133900_assisted_selling.name)
    expect(schema).toHaveLength(14)
    expect(schema > settings).toBe(true)
    expect(backfill > schema).toBe(true)
  })
})
