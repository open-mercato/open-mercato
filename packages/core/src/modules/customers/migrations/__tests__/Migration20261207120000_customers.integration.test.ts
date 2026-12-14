import { afterAll, beforeAll, describe, expect, it } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { Migration20261207120000_customers } from '../Migration20261207120000_customers'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('deal type migration against PostgreSQL', () => {
  let postgres: StartedTestContainer
  let client: Client

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'deal_types', POSTGRES_USER: 'deal_types', POSTGRES_PASSWORD: 'deal_types' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    client = new Client({
      host: postgres.getHost(), port: postgres.getMappedPort(5432),
      database: 'deal_types', user: 'deal_types', password: 'deal_types',
    })
    await client.connect()
    await client.query(`create table customer_deals (
      id uuid primary key, tenant_id uuid not null, organization_id uuid not null, deleted_at timestamptz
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
    const migration = Object.create(Migration20261207120000_customers.prototype) as Migration20261207120000_customers
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
    migration[direction]()
    for (const statement of statements) await client.query(statement)
  }

  async function readIndex() {
    const result = await client.query<{ valid: boolean; definition: string }>(
      `select indisvalid as valid, pg_get_indexdef(indexrelid) as definition
       from pg_index where indexrelid = to_regclass('customer_deals_type_idx')`,
    )
    return result.rows[0]
  }

  it('recovers an invalid index on retry and retains classified deals after rollback', async () => {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const legacyId = randomUUID()
    await client.query(
      'insert into customer_deals (id, tenant_id, organization_id) values ($1, $2, $3)',
      [legacyId, tenantId, organizationId],
    )
    await migrate('up')
    const expectedIndex = {
      valid: true,
      definition: 'CREATE INDEX customer_deals_type_idx ON public.customer_deals USING btree (tenant_id, organization_id, deal_type, id) WHERE (deleted_at IS NULL)',
    }
    expect(await readIndex()).toEqual(expectedIndex)
    expect((await client.query('select deal_type from customer_deals where id = $1', [legacyId])).rows)
      .toEqual([{ deal_type: null }])

    await client.query(
      `insert into customer_deals (id, tenant_id, organization_id, deal_type)
       values ($1, $3, $4, 'renewal'), ($2, $3, $4, 'renewal')`,
      [randomUUID(), randomUUID(), tenantId, organizationId],
    )
    await client.query('drop index concurrently customer_deals_type_idx')
    await expect(client.query('create unique index concurrently customer_deals_type_idx on customer_deals (deal_type)'))
      .rejects.toMatchObject({ code: '23505' })
    expect(await readIndex()).toMatchObject({ valid: false })

    await migrate('up')
    expect(await readIndex()).toEqual(expectedIndex)
    await migrate('down')
    expect(await readIndex()).toBeUndefined()
    await migrate('down')
    expect((await client.query('select deal_type from customer_deals order by deal_type nulls first')).rows)
      .toEqual([{ deal_type: null }, { deal_type: 'renewal' }, { deal_type: 'renewal' }])
  })
})
