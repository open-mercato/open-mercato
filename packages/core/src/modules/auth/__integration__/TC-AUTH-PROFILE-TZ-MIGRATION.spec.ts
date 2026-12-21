import { expect, test } from '@playwright/test'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { Migration20261103120000_auth } from '../migrations/Migration20261103120000_auth'

test('TC-AUTH-PROFILE-TZ-MIGRATION: the nullable user timezone migration round-trips existing users', async () => {
  await withClient(async (client) => {
    await client.query('begin')
    try {
      await client.query('set local search_path to pg_temp')
      await client.query('create temporary table users (id integer primary key) on commit drop')
      await client.query('insert into pg_temp.users (id) values (1)')

      const migration = new Migration20261103120000_auth(
        {} as ConstructorParameters<typeof Migration20261103120000_auth>[0],
        {} as ConstructorParameters<typeof Migration20261103120000_auth>[1],
      )
      await migration.up()
      for (const statement of migration.getQueries()) await client.query(String(statement))

      await client.query('insert into pg_temp.users (id, timezone) values (2, $1)', ['America/Los_Angeles'])
      const migrated = await client.query('select id, timezone from pg_temp.users order by id')
      expect(migrated.rows).toEqual([
        { id: 1, timezone: null },
        { id: 2, timezone: 'America/Los_Angeles' },
      ])

      migration.reset()
      await migration.down()
      for (const statement of migration.getQueries()) await client.query(String(statement))

      const rolledBack = await client.query('select * from pg_temp.users order by id')
      expect(rolledBack.rows).toEqual([{ id: 1 }, { id: 2 }])
    } finally {
      await client.query('rollback')
    }
  })
})
