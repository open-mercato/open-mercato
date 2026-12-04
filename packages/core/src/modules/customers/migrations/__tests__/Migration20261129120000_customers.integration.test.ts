import { afterAll, beforeAll, describe, expect, it } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { Migration20261129120000_customers } from '../Migration20261129120000_customers'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('company hierarchy migration against PostgreSQL', () => {
  let postgres: StartedTestContainer
  let client: Client
  const schema = `hierarchy_${randomUUID().replaceAll('-', '')}`

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'hierarchy_test', POSTGRES_USER: 'hierarchy', POSTGRES_PASSWORD: 'hierarchy' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    client = new Client({
      host: postgres.getHost(), port: postgres.getMappedPort(5432),
      database: 'hierarchy_test', user: 'hierarchy', password: 'hierarchy',
    })
    await client.connect()
    await client.query(`create schema "${schema}"`)
    await client.query(`set search_path to "${schema}"`)
    await client.query('create table customer_entities (id uuid primary key)')
    await client.query(`create table customer_companies (
      id uuid primary key,
      entity_id uuid not null unique references customer_entities(id),
      tenant_id uuid,
      organization_id uuid,
      legal_name text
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
    const migration = Object.create(Migration20261129120000_customers.prototype) as Migration20261129120000_customers
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
    await migration[direction]()
    await client.query('begin')
    try {
      for (const statement of statements) await client.query(statement)
      await client.query('commit')
    } catch (error) {
      await client.query('rollback')
      throw error
    }
  }

  async function hierarchySchema() {
    const column = await client.query(
      `select data_type, is_nullable from information_schema.columns
       where table_schema = $1 and table_name = 'customer_companies' and column_name = 'parent_company_id'`, [schema],
    )
    const foreignKey = await client.query(
      `select delete_rule, update_rule from information_schema.referential_constraints
       where constraint_schema = $1 and constraint_name = 'customer_companies_parent_company_id_foreign'`, [schema],
    )
    const index = await client.query(
      `select indexname from pg_indexes where schemaname = $1 and tablename = 'customer_companies'
       and indexname = 'customer_companies_parent_company_idx'`, [schema],
    )
    return { column: column.rows, foreignKey: foreignKey.rows, index: index.rows }
  }

  it('upgrades existing companies, preserves them on rollback and upgrades again', async () => {
    const parent = randomUUID()
    const child = randomUUID()
    await client.query('insert into customer_entities (id) values ($1), ($2)', [parent, child])
    await client.query(
      `insert into customer_companies (id, entity_id, legal_name)
       values ($1, $2, 'Parent'), ($3, $4, 'Child')`,
      [randomUUID(), parent, randomUUID(), child],
    )
    const profilesSql = 'select id, entity_id, legal_name from customer_companies order by id'
    const entitiesSql = 'select id from customer_entities order by id'
    const profiles = (await client.query(profilesSql)).rows
    const entities = (await client.query(entitiesSql)).rows
    const upgraded = {
      column: [{ data_type: 'uuid', is_nullable: 'YES' }],
      foreignKey: [{ delete_rule: 'RESTRICT', update_rule: 'CASCADE' }],
      index: [{ indexname: 'customer_companies_parent_company_idx' }],
    }

    await migrate('up')
    expect(await hierarchySchema()).toEqual(upgraded)
    expect((await client.query('select parent_company_id from customer_companies')).rows).toEqual([
      { parent_company_id: null }, { parent_company_id: null },
    ])
    await client.query('update customer_companies set parent_company_id = $1 where entity_id = $2', [parent, child])
    await client.query('begin')
    try {
      await client.query('delete from customer_companies where entity_id = $1', [parent])
      await expect(client.query('delete from customer_entities where id = $1', [parent])).rejects.toMatchObject({
        code: '23503', constraint: 'customer_companies_parent_company_id_foreign',
      })
    } finally {
      await client.query('rollback')
    }

    await migrate('down')
    expect(await hierarchySchema()).toEqual({ column: [], foreignKey: [], index: [] })
    expect((await client.query(profilesSql)).rows).toEqual(profiles)
    expect((await client.query(entitiesSql)).rows).toEqual(entities)

    await migrate('up')
    expect(await hierarchySchema()).toEqual(upgraded)
  })
})
