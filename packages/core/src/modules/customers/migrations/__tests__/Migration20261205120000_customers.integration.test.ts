import { afterAll, beforeAll, describe, expect, it } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { Migration20261205120000_customers } from '../Migration20261205120000_customers'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('company relationship type migration against PostgreSQL', () => {
  let postgres: StartedTestContainer
  let client: Client

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'crm_test', POSTGRES_USER: 'crm', POSTGRES_PASSWORD: 'crm' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    client = new Client({
      host: postgres.getHost(), port: postgres.getMappedPort(5432), database: 'crm_test', user: 'crm', password: 'crm',
    })
    await client.connect()
    await client.query(`create table customer_entities (
      id uuid primary key, kind text not null, organization_id uuid not null, tenant_id uuid not null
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
    const migration = Object.create(Migration20261205120000_customers.prototype) as Migration20261205120000_customers
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
    await migration[direction]()
    await client.query(statements.join('\n'))
  }

  it('starts existing companies empty, enforces per-company uniqueness and cascades only the deleted company', async () => {
    const firstCompany = randomUUID()
    const secondCompany = randomUUID()
    const organizationId = randomUUID()
    const tenantId = randomUUID()
    await client.query(
      `insert into customer_entities (id, kind, organization_id, tenant_id)
       values ($1, 'company', $3, $4), ($2, 'company', $3, $4)`,
      [firstCompany, secondCompany, organizationId, tenantId],
    )
    const assignments = 'select company_entity_id, relationship_type from customer_company_relationship_types'
    const assign = (companyId: string, value: string) => client.query(
      `insert into customer_company_relationship_types (company_entity_id, relationship_type, organization_id, tenant_id)
       values ($1, $2, $3, $4)`,
      [companyId, value, organizationId, tenantId],
    )

    await migrate('up')
    expect((await client.query(assignments)).rows).toEqual([])
    await assign(firstCompany, 'partner')
    await assign(firstCompany, 'supplier')
    await assign(secondCompany, 'partner')
    await expect(assign(firstCompany, 'partner')).rejects.toMatchObject({
      code: '23505', constraint: 'customer_company_relationship_types_company_value_uq',
    })

    await client.query('delete from customer_entities where id = $1', [firstCompany])
    expect((await client.query(assignments)).rows).toEqual([{ company_entity_id: secondCompany, relationship_type: 'partner' }])

    await migrate('down')
    expect((await client.query("select to_regclass('customer_company_relationship_types') as relation")).rows)
      .toEqual([{ relation: null }])
    expect((await client.query('select id from customer_entities')).rows).toEqual([{ id: secondCompany }])

    await migrate('up')
    expect((await client.query(assignments)).rows).toEqual([])
    await assign(secondCompany, 'partner')
    expect((await client.query(assignments)).rows).toEqual([{ company_entity_id: secondCompany, relationship_type: 'partner' }])
  })
})
