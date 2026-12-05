import { afterAll, beforeAll, describe, expect, it } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { Migration20261125160000_customers } from '../Migration20261125160000_customers'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('employment history migration against PostgreSQL', () => {
  let postgres: StartedTestContainer
  let client: Client

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    client = new Client({ host: postgres.getHost(), port: postgres.getMappedPort(5432), user: 'postgres', database: 'postgres', password })
    await client.connect()
  }, 120_000)

  afterAll(async () => {
    try {
      await client?.end()
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  async function migrate(direction: 'up' | 'down') {
    const migration = Object.create(Migration20261125160000_customers.prototype) as Migration20261125160000_customers
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (statement: string) => statements.push(statement) })
    migration[direction]()
    for (const statement of statements) await client.query(statement)
  }

  it('preserves live and deleted links and their unique index through upgrade and rollback', async () => {
    await client.query(`create table customer_person_company_links (
      id uuid primary key default gen_random_uuid(), person_entity_id uuid not null,
      company_entity_id uuid not null, deleted_at timestamptz
    )`)
    await client.query(`create unique index customer_person_company_links_active_unique
      on customer_person_company_links (person_entity_id, company_entity_id) where deleted_at is null`)

    const person = randomUUID()
    const company = randomUUID()
    const insertLink = 'insert into customer_person_company_links (person_entity_id, company_entity_id) values ($1, $2)'
    await client.query(`insert into customer_person_company_links (person_entity_id, company_entity_id, deleted_at)
      values ($1, $2, now()), ($1, $2, null)`, [person, company])
    const links = 'select * from customer_person_company_links where person_entity_id = $1 order by id'
    const original = (await client.query(links, [person])).rows

    await migrate('up')
    expect((await client.query(links, [person])).rows).toEqual(original.map(row => ({
      ...row, employment_ended_on: null, employment_status: 'active',
    })))
    const added = await client.query(`${insertLink} returning *`, [randomUUID(), company])
    expect(added.rows[0]).toMatchObject({ employment_ended_on: null, employment_status: 'active' })
    await client.query(`update customer_person_company_links set employment_status = 'ended',
      employment_ended_on = date '2026-02-01' where person_entity_id = $1 and deleted_at is null`, [person])
    const uniqueViolation = { code: '23505', constraint: 'customer_person_company_links_active_unique' }
    await expect(client.query(insertLink, [person, company])).rejects.toMatchObject(uniqueViolation)

    await migrate('down')
    const restored = await client.query(links, [person])
    expect(restored.rows).toEqual(original)
    expect(await client.query('select id from customer_person_company_links where id = $1', [added.rows[0].id]))
      .toMatchObject({ rowCount: 1 })
    await expect(client.query(insertLink, [person, company])).rejects.toMatchObject(uniqueViolation)
  })
})
