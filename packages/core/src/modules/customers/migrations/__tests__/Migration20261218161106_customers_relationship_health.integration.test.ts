import { randomUUID } from 'node:crypto'
import { MigrationRunner } from '@mikro-orm/migrations'
import { MikroORM } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { CustomFieldValue, EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import * as customerEntities from '../../data/entities'
import { Migration20261218161106_customers_relationship_health } from '../Migration20261218161106_customers_relationship_health'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
const indexName = 'customer_entities_relationship_health_hash_idx'

describeWithPostgres('customer relationship health migration against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'health_test', POSTGRES_USER: 'health_test', POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      entities: [...Object.values(customerEntities), CustomFieldValue, EncryptionMap],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'health_test',
      user: 'health_test',
      password,
    })
    await orm.schema.refresh()
    await orm.em.fork().execute('alter table customer_entities drop column relationship_health, drop column relationship_health_hash')
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  it('adds scoped health storage without reconciling existing rows and keeps the migrated schema and data on down', async () => {
    const em = orm.em.fork()
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const personId = randomUUID()
    const companyId = randomUUID()
    const profileId = randomUUID()
    const mapId = randomUUID()
    const originalRules = [{ field: 'display_name' }, { field: 'primary_email', hashField: 'primary_email_hash' }]
    await em.execute(
      `insert into customer_entities (id, tenant_id, organization_id, kind, display_name, status, created_at, updated_at)
       values (?, ?, ?, 'person', 'Existing person', 'active', now(), now()),
              (?, ?, ?, 'company', 'Existing company', 'prospect', now(), now())`,
      [personId, tenantId, organizationId, companyId, tenantId, organizationId],
    )
    await em.execute(
      `insert into customer_people (tenant_id, organization_id, entity_id, first_name, created_at, updated_at)
       values (?, ?, ?, 'Existing', now(), now())`,
      [tenantId, organizationId, personId],
    )
    await em.execute(
      `insert into customer_companies (id, tenant_id, organization_id, entity_id, domain, created_at, updated_at)
       values (?, ?, ?, ?, 'existing.example.test', now(), now())`,
      [profileId, tenantId, organizationId, companyId],
    )
    await em.execute(
      `insert into custom_field_values (entity_id, record_id, tenant_id, organization_id, field_key, value_text, created_at)
       values ('customers:customer_company_profile', ?, ?, ?, 'relationship_health', 'monitor', now()),
              ('customers:customer_company_profile', ?, ?, ?, 'renewal_quarter', 'Q3', now())`,
      [profileId, tenantId, organizationId, profileId, tenantId, organizationId],
    )
    await em.execute(
      `insert into encryption_maps (id, entity_id, tenant_id, organization_id, fields_json, is_active, created_at, updated_at)
       values (?, 'customers:customer_entity', ?, ?, ?::jsonb, true, now(), now())`,
      [mapId, tenantId, organizationId, JSON.stringify(originalRules)],
    )

    const readCustomers = async () => ({
      entities: await em.execute(`select to_jsonb(customer_entities) - 'relationship_health' - 'relationship_health_hash' as original
                                    from customer_entities order by id`),
      people: await em.execute('select * from customer_people'),
      companies: await em.execute('select * from customer_companies'),
      customFields: await em.execute('select * from custom_field_values order by field_key'),
    })
    const readColumns = () => em.execute(
      `select column_name, data_type, is_nullable from information_schema.columns
        where table_schema = current_schema() and table_name = 'customer_entities'
          and column_name in ('relationship_health', 'relationship_health_hash') order by column_name`,
    )
    const readIndex = () => em.execute(
      `select idx.indisunique as "unique", idx.indisvalid as valid,
              array(select pg_get_indexdef(idx.indexrelid, key_position, true)
                      from generate_series(1, idx.indnkeyatts) as key_position order by key_position) as columns
         from pg_index idx join pg_class index_class on index_class.oid = idx.indexrelid
        where idx.indrelid = 'customer_entities'::regclass and index_class.relname = ?`,
      [indexName],
    )
    const readMaps = () => em.execute('select * from encryption_maps')
    const before = await readCustomers()
    expect(await readColumns()).toEqual([])
    expect(await readIndex()).toEqual([])
    expect(await readMaps()).toEqual([expect.objectContaining({ fields_json: originalRules, is_active: true })])

    const driver = em.getDriver()
    const runner = new MigrationRunner(driver, { transactional: true }, orm.config)
    const migrate = (direction: 'up' | 'down') =>
      runner.run(new Migration20261218161106_customers_relationship_health(driver, orm.config), direction)
    const expectMigrated = async () => {
      expect(await readColumns()).toEqual([
        { column_name: 'relationship_health', data_type: 'text', is_nullable: 'YES' },
        { column_name: 'relationship_health_hash', data_type: 'text', is_nullable: 'YES' },
      ])
      expect(await readIndex()).toEqual([{
        unique: false, valid: true, columns: ['tenant_id', 'organization_id', 'relationship_health_hash'],
      }])
      expect(await readCustomers()).toEqual(before)
      const diff = await orm.schema.getUpdateSchemaSQL({ wrap: false })
      expect(diff.split(';').filter((statement) => statement.includes('customer_entities'))).toEqual([])
    }

    await migrate('up')
    await expectMigrated()
    expect(await em.execute('select distinct relationship_health, relationship_health_hash from customer_entities'))
      .toEqual([{ relationship_health: null, relationship_health_hash: null }])
    const migratedMaps = await readMaps()
    expect(migratedMaps).toEqual([expect.objectContaining({
      id: mapId, tenant_id: tenantId, organization_id: organizationId, entity_id: 'customers:customer_entity', is_active: true,
      fields_json: [...originalRules, { field: 'relationship_health', hashField: 'relationship_health_hash' }],
    })])

    await em.execute('update customer_entities set relationship_health = ?, relationship_health_hash = ? where id = ?',
      ['healthy', 'existing-lookup-hash', companyId])
    const rowsAfterWrite = await em.execute('select * from customer_entities order by id')
    await migrate('down')
    await expectMigrated()
    expect(await em.execute('select * from customer_entities order by id')).toEqual(rowsAfterWrite)
    expect(await readMaps()).toEqual(migratedMaps)
  })
})
