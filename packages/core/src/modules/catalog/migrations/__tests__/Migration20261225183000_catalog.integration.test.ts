import { randomUUID } from 'node:crypto'
import { EntitySchema } from '@mikro-orm/core'
import { MikroORM } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { Migration20261225183000_catalog } from '../Migration20261225183000_catalog'

const describePostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
const addedIndexes = [
  'catalog_products_scope_title_idx',
  'catalog_products_scope_sku_idx',
  'catalog_products_scope_updated_at_idx',
  'catalog_product_variant_prices_scope_filter_sort_idx',
  'catalog_product_variant_prices_scope_updated_at_idx',
]

describePostgres('catalog concurrent index migration lifecycle', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM | undefined

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'catalog_index_migration_test', POSTGRES_PASSWORD: 'test' })
      .withLabels({ 'open-mercato.test': 'catalog-index-migration' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'catalog_index_migration_test',
      user: 'postgres',
      password: 'test',
      entities: [
        new EntitySchema({
          name: 'MigrationCatalogProduct',
          tableName: 'catalog_products',
          properties: {
            id: { type: 'uuid', primary: true },
            tenantId: { type: 'uuid' },
            organizationId: { type: 'uuid' },
            title: { type: 'string' },
            sku: { type: 'string' },
            updatedAt: { type: 'Date' },
            deletedAt: { type: 'Date', nullable: true },
          },
        }),
        new EntitySchema({
          name: 'MigrationCatalogPrice',
          tableName: 'catalog_product_variant_prices',
          properties: {
            id: { type: 'uuid', primary: true },
            tenantId: { type: 'uuid' },
            organizationId: { type: 'uuid' },
            currencyCode: { type: 'string' },
            priceKindId: { type: 'uuid' },
            updatedAt: { type: 'Date' },
          },
        }),
      ],
    })
    await orm.schema.create()
    await orm.em.execute('create index catalog_products_existing_idx on catalog_products (tenant_id)')
    await orm.em.execute('create index catalog_prices_existing_idx on catalog_product_variant_prices (tenant_id)')
    await orm.em.execute(
      'insert into catalog_products (id, tenant_id, organization_id, title, sku, updated_at) values (?, ?, ?, ?, ?, now())',
      [randomUUID(), randomUUID(), randomUUID(), 'Existing product', 'EXISTING-SKU'],
    )
    await orm.em.execute(
      'insert into catalog_product_variant_prices (id, tenant_id, organization_id, currency_code, price_kind_id, updated_at) values (?, ?, ?, ?, ?, now())',
      [randomUUID(), randomUUID(), randomUUID(), 'EUR', randomUUID()],
    )
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  it('creates valid indexes concurrently and preserves data through retry, rollback and reapply', async () => {
    if (!orm) throw new Error('[internal] PostgreSQL ORM was not initialized')
    const connection = orm.em.getConnection()
    const readRows = async () => ({
      products: await connection.execute('select * from catalog_products'),
      prices: await connection.execute('select * from catalog_product_variant_prices'),
    })
    const before = await readRows()
    const readIndexes = () => connection.execute<{ name: string; valid: boolean }[]>(
      'select c.relname as name, i.indisvalid as valid from pg_index i join pg_class c on c.oid = i.indexrelid where i.indrelid in (?::regclass, ?::regclass) order by c.relname',
      ['catalog_products', 'catalog_product_variant_prices'],
    )
    const initialIndexes = await readIndexes()
    const runMigration = async (direction: 'up' | 'down') => {
      if (!orm) throw new Error('[internal] PostgreSQL ORM was not initialized')
      const migration = new Migration20261225183000_catalog(orm.em.getDriver(), orm.config)
      expect(migration.isTransactional()).toBe(false)
      await migration[direction]()
      for (const query of migration.getQueries()) await migration.execute(query)
      migration.reset()
    }
    await runMigration('up')
    await runMigration('up')
    const installed = await readIndexes()
    expect(installed.filter((index) => addedIndexes.includes(index.name))).toHaveLength(5)
    expect(installed.every((index) => index.valid)).toBe(true)
    expect(installed).toEqual(expect.arrayContaining(initialIndexes))
    expect(await readRows()).toEqual(before)
    await runMigration('down')
    await runMigration('down')
    expect(await readIndexes()).toEqual(initialIndexes)
    expect(await readRows()).toEqual(before)
    await runMigration('up')
    expect((await readIndexes()).filter((index) => addedIndexes.includes(index.name))).toHaveLength(5)
    expect(await readRows()).toEqual(before)
  })
})
