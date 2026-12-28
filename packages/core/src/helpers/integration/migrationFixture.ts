import { randomUUID } from 'node:crypto'
import type { Migration } from '@mikro-orm/migrations'
import { withClient, type IntegrationDbClient } from './dbFixtures'

type MigrationFixture = {
  client: IntegrationDbClient
  execute: (migration: Migration, direction: 'up' | 'down') => Promise<void>
  readColumns: (table: string) => Promise<string[]>
}

export async function withMigrationSchema(run: (fixture: MigrationFixture) => Promise<void>): Promise<void> {
  await withClient(async (client) => {
    const schema = `migration_${randomUUID().replace(/-/g, '')}`
    await client.query('begin')
    try {
      await client.query(`create schema "${schema}"`)
      await client.query("select set_config('search_path', $1, true)", [schema])
      await run({
        client,
        async execute(migration, direction) {
          migration.reset()
          await migration[direction]()
          for (const sql of migration.getQueries()) await client.query(String(sql))
        },
        async readColumns(table) {
          const result = await client.query<{ column_name: string }>(
            'select column_name from information_schema.columns where table_schema = $1 and table_name = $2 order by ordinal_position',
            [schema, table],
          )
          return result.rows.map((row) => row.column_name)
        },
      })
    } finally {
      await client.query('rollback')
    }
  })
}
