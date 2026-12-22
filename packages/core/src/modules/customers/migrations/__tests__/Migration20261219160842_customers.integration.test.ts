import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { getPgSessionConfig } from '@open-mercato/shared/lib/db/session'
import { Migration20261219160842_customers } from '../Migration20261219160842_customers'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const INDEXES = {
  customer_interactions_deal_last_contact_idx:
    "CREATE INDEX customer_interactions_deal_last_contact_idx ON {schema}.customer_interactions USING btree (tenant_id, organization_id, deal_id, occurred_at DESC) WHERE ((deleted_at IS NULL) AND (occurred_at IS NOT NULL) AND (status = ANY (ARRAY['done'::text, 'completed'::text])) AND (interaction_type = ANY (ARRAY['call'::text, 'email'::text, 'meeting'::text])) AND (deal_id IS NOT NULL))",
  customer_interactions_entity_last_contact_idx:
    "CREATE INDEX customer_interactions_entity_last_contact_idx ON {schema}.customer_interactions USING btree (tenant_id, organization_id, entity_id, occurred_at DESC) WHERE ((deleted_at IS NULL) AND (occurred_at IS NOT NULL) AND (status = ANY (ARRAY['done'::text, 'completed'::text])) AND (interaction_type = ANY (ARRAY['call'::text, 'email'::text, 'meeting'::text])))",
}

describeWithPostgres('latest-contact indexes migration against PostgreSQL', () => {
  let postgres: StartedTestContainer
  let client: Client
  const schema = `last_contact_${randomUUID().replaceAll('-', '')}`

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'last_contact_test', POSTGRES_USER: 'last_contact', POSTGRES_PASSWORD: 'last_contact' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    client = new Client({
      host: postgres.getHost(), port: postgres.getMappedPort(5432),
      database: 'last_contact_test', user: 'last_contact', password: 'last_contact',
      ...getPgSessionConfig(),
    })
    await client.connect()
    await client.query(`create schema "${schema}"`)
    await client.query(`set search_path to "${schema}"`)
    await client.query(`create table customer_interactions (
      id uuid primary key, tenant_id uuid not null, organization_id uuid not null,
      entity_id uuid, deal_id uuid, interaction_type text not null, status text not null,
      occurred_at timestamptz, deleted_at timestamptz
    )`)
  }, 120_000)

  afterAll(async () => {
    try {
      await client?.end()
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  async function migrate(direction: 'up' | 'down') {
    const migration = Object.create(Migration20261219160842_customers.prototype) as Migration20261219160842_customers
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
    await migration[direction]()
    for (const statement of statements) await client.query(statement)
  }

  async function installedIndexes(): Promise<Record<string, { definition: string; valid: boolean }>> {
    const result = await client.query<{ name: string; definition: string; valid: boolean }>(
      `select index_class.relname as name, pg_get_indexdef(index_class.oid) as definition, idx.indisvalid as valid
       from pg_index idx
       join pg_class index_class on index_class.oid = idx.indexrelid
       join pg_namespace ns on ns.oid = index_class.relnamespace
       where ns.nspname = $1 and index_class.relname = any($2)`,
      [schema, Object.keys(INDEXES)],
    )
    return Object.fromEntries(result.rows.map((row) => [row.name, { definition: row.definition, valid: row.valid }]))
  }

  async function planFor(sql: string, params: unknown[]): Promise<string> {
    await client.query('set enable_seqscan = off')
    try {
      const result = await client.query<{ 'QUERY PLAN': string }>(`explain ${sql}`, params)
      return result.rows.map((row) => row['QUERY PLAN']).join('\n')
    } finally {
      await client.query('reset enable_seqscan')
    }
  }

  beforeEach(async () => {
    await migrate('down')
  })

  it('builds both indexes outside a transaction as valid, exactly as declared', async () => {
    await migrate('up')
    const indexes = await installedIndexes()
    for (const [name, definition] of Object.entries(INDEXES)) {
      expect(indexes[name]).toEqual({ definition: definition.replace('{schema}', schema), valid: true })
    }
  })

  it('serves the per-parent latest-contact probe from the matching partial index', async () => {
    const probe = (parentColumn: 'entity_id' | 'deal_id') => `select parents.parent_id, latest.occurred_at
      from unnest($1::uuid[], $2::uuid[]) as parents(parent_id, organization_id)
      inner join lateral (
        select occurred_at from customer_interactions
        where tenant_id = $3 and organization_id = parents.organization_id and ${parentColumn} = parents.parent_id
          and deleted_at is null and interaction_type in ('call', 'email', 'meeting')
          and status in ('done', 'completed') and occurred_at is not null and occurred_at <= $4
          ${parentColumn === 'deal_id' ? 'and deal_id is not null' : ''}
        order by occurred_at desc limit 1
      ) latest on true`
    const params = [[randomUUID()], [randomUUID()], randomUUID(), new Date()]
    await migrate('up')
    expect(await planFor(probe('entity_id'), params)).toContain('customer_interactions_entity_last_contact_idx')
    expect(await planFor(probe('deal_id'), params)).toContain('customer_interactions_deal_last_contact_idx')
  })

  it('re-runs up() over existing indexes, as a retried deployment would', async () => {
    await migrate('up')
    await migrate('up')
    const indexes = await installedIndexes()
    expect(Object.keys(indexes).sort()).toEqual(Object.keys(INDEXES).sort())
    expect(Object.values(indexes).every((index) => index.valid)).toBe(true)
  })

  it('drops both indexes on down() and tolerates a repeated down()', async () => {
    await migrate('up')
    expect(Object.keys(await installedIndexes()).sort()).toEqual(Object.keys(INDEXES).sort())
    await migrate('down')
    expect(await installedIndexes()).toEqual({})
    await migrate('down')
    expect(await installedIndexes()).toEqual({})
  })
})
