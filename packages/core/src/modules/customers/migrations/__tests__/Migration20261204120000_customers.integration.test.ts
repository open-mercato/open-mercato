import { afterAll, beforeAll, describe, expect, it } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { Migration20261204120000_customers } from '../Migration20261204120000_customers'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const INDEXES = {
  customer_interactions_deal_idx:
    'CREATE INDEX customer_interactions_deal_idx ON {schema}.customer_interactions USING btree (tenant_id, organization_id, deal_id) WHERE ((deal_id IS NOT NULL) AND (deleted_at IS NULL))',
  customer_addresses_located_idx:
    'CREATE INDEX customer_addresses_located_idx ON {schema}.customer_addresses USING btree (tenant_id, organization_id, entity_id) WHERE ((latitude IS NOT NULL) AND (longitude IS NOT NULL))',
}

describeWithPostgres('deal lookup indexes migration against PostgreSQL', () => {
  let postgres: StartedTestContainer
  let client: Client
  const schema = `deal_lookup_${randomUUID().replaceAll('-', '')}`

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'deal_lookup_test', POSTGRES_USER: 'deal_lookup', POSTGRES_PASSWORD: 'deal_lookup' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    client = new Client({
      host: postgres.getHost(), port: postgres.getMappedPort(5432),
      database: 'deal_lookup_test', user: 'deal_lookup', password: 'deal_lookup',
    })
    await client.connect()
    await client.query(`create schema "${schema}"`)
    await client.query(`set search_path to "${schema}"`)
    await client.query(`create table customer_interactions (
      id uuid primary key, tenant_id uuid not null, organization_id uuid not null,
      deal_id uuid, status text not null, deleted_at timestamptz
    )`)
    await client.query(`create table customer_addresses (
      id uuid primary key, tenant_id uuid not null, organization_id uuid not null,
      entity_id uuid not null, latitude double precision, longitude double precision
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
    const migration = Object.create(Migration20261204120000_customers.prototype) as Migration20261204120000_customers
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

  async function planUses(sql: string, params: unknown[]): Promise<string> {
    await client.query('set enable_seqscan = off')
    try {
      const result = await client.query<{ 'QUERY PLAN': string }>(`explain ${sql}`, params)
      return result.rows.map((row) => row['QUERY PLAN']).join('\n')
    } finally {
      await client.query('reset enable_seqscan')
    }
  }

  it('builds both indexes outside a transaction as valid, exactly as declared', async () => {
    await migrate('up')
    const indexes = await installedIndexes()
    for (const [name, definition] of Object.entries(INDEXES)) {
      expect(indexes[name]).toEqual({ definition: definition.replace('{schema}', schema), valid: true })
    }
  })

  it('serves the deal interaction count and located-address lookups from the partial indexes', async () => {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const interactionPlan = await planUses(
      `select deal_id, count(*) from customer_interactions
       where deal_id = any($1::uuid[]) and organization_id = $2 and tenant_id = $3
         and deleted_at is null and status <> 'done'
       group by deal_id`,
      [[randomUUID(), randomUUID()], organizationId, tenantId],
    )
    expect(interactionPlan).toContain('customer_interactions_deal_idx')

    const addressPlan = await planUses(
      `select distinct entity_id from customer_addresses
       where latitude is not null and longitude is not null and tenant_id = $1
         and organization_id = any($2::uuid[]) and entity_id = any($3::uuid[])`,
      [tenantId, [organizationId], [randomUUID()]],
    )
    expect(addressPlan).toContain('customer_addresses_located_idx')
  })

  it('re-runs up() over existing indexes, as a retried deployment would', async () => {
    await migrate('up')
    const indexes = await installedIndexes()
    expect(Object.keys(indexes).sort()).toEqual(Object.keys(INDEXES).sort())
    expect(Object.values(indexes).every((index) => index.valid)).toBe(true)
  })

  it('drops both indexes on down() and tolerates a repeated down()', async () => {
    await migrate('down')
    expect(await installedIndexes()).toEqual({})
    await migrate('down')
    expect(await installedIndexes()).toEqual({})
  })
})
