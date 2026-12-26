import { afterAll, beforeAll, describe, expect, it } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { Migration20261208120000_customers } from '../Migration20261208120000_customers'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
const contactPointEntity = 'customers:customer_contact_point'

describeWithPostgres('contact points migration against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let client: Client

  async function migrate(direction: 'up' | 'down') {
    const migration = Object.create(Migration20261208120000_customers.prototype) as Migration20261208120000_customers
    const statements: string[] = []
    Object.defineProperties(migration, {
      addSql: { value: (sql: string) => statements.push(sql) },
      execute: { value: async (sql: string) => (await client.query<Record<string, unknown>>(sql)).rows },
    })
    await client.query('begin')
    try {
      await migration[direction]()
      for (const sql of statements) await client.query(sql)
      await client.query('commit')
    } catch (error) {
      await client.query('rollback')
      throw error
    }
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'contact_points', POSTGRES_USER: 'migration_test', POSTGRES_PASSWORD: 'migration_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    client = new Client({
      host: postgres.getHost(), port: postgres.getMappedPort(5432), database: 'contact_points',
      user: 'migration_test', password: 'migration_test',
    })
    await client.connect()
    await client.query(`create table customer_entities (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null,
      tenant_id uuid not null,
      kind text not null,
      display_name text not null,
      primary_email text,
      primary_phone text,
      created_at timestamptz not null,
      updated_at timestamptz not null,
      deleted_at timestamptz
    )`)
    await client.query(`create table encryption_maps (
      id uuid primary key default gen_random_uuid(),
      entity_id text not null,
      tenant_id uuid,
      organization_id uuid,
      fields_json jsonb,
      is_active boolean not null default true,
      created_at timestamptz not null,
      updated_at timestamptz not null,
      deleted_at timestamptz
    )`)
  }, 120_000)

  afterAll(async () => {
    try {
      await client?.end()
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  it.each(['person', 'company'])('rejects a legacy %s delete before it can discard contact history', async (kind) => {
    const scope = [randomUUID(), randomUUID(), randomUUID()]
    const parent = 'where id = $1 and organization_id = $2 and tenant_id = $3'
    const contacts = 'where entity_id = $1 and organization_id = $2 and tenant_id = $3'
    const readContacts = async () => (await client.query('select * from customer_contact_points ' + contacts + ' order by id', scope)).rows
    await migrate('up')
    try {
      await client.query(`insert into customer_entities (id, organization_id, tenant_id, kind, display_name, created_at, updated_at)
        values ($1, $2, $3, $4, 'Contact owner', now(), now())`, [...scope, kind])
      await client.query(`insert into customer_contact_points
        (entity_id, organization_id, tenant_id, kind, value, is_primary, delivery_status, delivery_status_at, delivery_source, created_at, updated_at, deleted_at)
        values ($1, $2, $3, 'email', 'primary@example.org', true, 'deliverable', now(), 'provider', now(), now(), null),
               ($1, $2, $3, 'email', 'secondary@example.org', false, 'bounced', now(), 'provider', now(), now(), null),
               ($1, $2, $3, 'phone', '+12025550123', false, 'unknown', null, null, now(), now(), now())`, scope)
      const before = await readContacts()
      await expect(client.query('delete from customer_entities ' + parent, scope)).rejects.toMatchObject({
        code: '23503', constraint: 'customer_contact_points_entity_id_foreign',
      })
      expect((await client.query('select id from customer_entities ' + parent, scope)).rows).toEqual([{ id: scope[0] }])
      expect(await readContacts()).toEqual(before)
    } finally {
      await client.query('delete from customer_contact_points ' + contacts, scope)
      await client.query('delete from customer_entities ' + parent, scope)
      await migrate('down')
    }
  })

  it('backfills encrypting scopes, preserves parent data and refuses a populated rollback', async () => {
    const tenant = randomUUID()
    const otherTenant = randomUUID()
    const encryptedOrg = randomUUID()
    const otherEncryptedOrg = randomUUID()
    const inactiveOrg = randomUUID()
    const deletedOrg = randomUUID()
    const person = randomUUID()
    const company = randomUUID()
    await client.query(`
      insert into customer_entities (id, organization_id, tenant_id, kind, display_name, primary_email, primary_phone, created_at, updated_at)
      values ($1, $2, $3, 'person', 'Person', 'Person@Example.com', '+48 600 100 200', now(), now()),
             ($4, $5, $6, 'company', 'Company', 'Billing@Example.com', '+1 (415) 555-0123', now(), now())
    `, [person, encryptedOrg, tenant, company, otherEncryptedOrg, otherTenant])
    await client.query(`
      insert into encryption_maps (tenant_id, organization_id, entity_id, fields_json, is_active, created_at, updated_at, deleted_at)
      values ($1, $2, 'customers:customer_entity', '[{"field":"primary_email"}]', true, now(), now(), null),
             ($1, $2, 'customers:customer_person_profile', '[{"field":"first_name"}]', true, now(), now(), null),
             ($3, $4, 'customers:customer_entity', '[{"field":"primary_email"}]', true, now(), now(), null),
             ($1, $5, 'customers:customer_entity', '[{"field":"primary_email"}]', false, now(), now(), null),
             ($1, $6, 'customers:customer_entity', '[{"field":"primary_email"}]', true, now(), now(), now())
    `, [tenant, encryptedOrg, otherTenant, otherEncryptedOrg, inactiveOrg, deletedOrg])
    const parentSql = 'select * from customer_entities order by id'
    const mapsSql = 'select * from encryption_maps order by id'
    const parentsBefore = (await client.query(parentSql)).rows
    const originalMaps = (await client.query<{ entity_id: string }>(mapsSql)).rows

    await migrate('up')

    expect((await client.query(parentSql)).rows).toEqual(parentsBefore)
    expect((await client.query('select * from customer_contact_points')).rows).toEqual([])
    const mapsAfterUp = (await client.query<{ entity_id: string }>(mapsSql)).rows
    expect(mapsAfterUp.filter((row) => row.entity_id !== contactPointEntity)).toEqual(originalMaps)
    const contactMaps = mapsAfterUp.filter((row) => row.entity_id === contactPointEntity)
    expect(contactMaps).toHaveLength(2)
    const expectedFields = [{ field: 'value' }, { field: 'normalized_value' }, { field: 'delivery_source' }]
    for (const [tenantId, organizationId] of [[tenant, encryptedOrg], [otherTenant, otherEncryptedOrg]]) {
      expect(contactMaps).toContainEqual(expect.objectContaining({
        tenant_id: tenantId, organization_id: organizationId, fields_json: expectedFields, is_active: true, deleted_at: null,
      }))
    }
    const indexes = await client.query<{ indexname: string }>(`
      select indexname from pg_indexes
      where schemaname = 'public' and tablename = 'customer_contact_points'
      order by indexname
    `)
    expect(indexes.rows.map((row) => row.indexname)).toEqual([
      'customer_contact_points_entity_all_idx', 'customer_contact_points_entity_idx',
      'customer_contact_points_pkey', 'customer_contact_points_primary_uniq',
    ])

    const inserted = await client.query<{ id: string }>(`
      insert into customer_contact_points (entity_id, organization_id, tenant_id, kind, value, normalized_value, created_at, updated_at)
      values ($1, $2, $3, 'email', 'Other@Example.com', 'other@example.com', now(), now()) returning *
    `, [person, encryptedOrg, tenant])
    await expect(migrate('down')).rejects.toThrow(/^\[internal\].*1 row/)
    expect((await client.query('select * from customer_contact_points')).rows).toEqual(inserted.rows)

    await client.query('delete from customer_contact_points where id = $1', [inserted.rows[0].id])
    await client.query('create view contact_point_report as select id, kind from customer_contact_points')
    await expect(migrate('down')).rejects.toThrow(/depend/)
    expect((await client.query("select to_regclass('public.customer_contact_points')")).rows).toEqual([{ to_regclass: 'customer_contact_points' }])
    expect((await client.query("select to_regclass('public.contact_point_report')")).rows).toEqual([{ to_regclass: 'contact_point_report' }])
    await client.query('drop view contact_point_report')
    await migrate('down')
    expect((await client.query("select to_regclass('public.customer_contact_points')")).rows).toEqual([{ to_regclass: null }])
    expect((await client.query(mapsSql)).rows).toEqual(mapsAfterUp)
    expect((await client.query(parentSql)).rows).toEqual(parentsBefore)
  })
})
