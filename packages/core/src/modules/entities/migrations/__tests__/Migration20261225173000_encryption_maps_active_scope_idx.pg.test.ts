import { randomUUID } from 'node:crypto'
import { EntitySchema } from '@mikro-orm/core'
import { MikroORM } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import {
  ENCRYPTION_MAPS_ACTIVE_SCOPE_INDEX,
  Migration20261225173000_encryption_maps_active_scope_idx,
} from '../Migration20261225173000_encryption_maps_active_scope_idx'

const describePostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describePostgres('encryption map scope index migration lifecycle', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM | undefined

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'encryption_map_migration_test', POSTGRES_PASSWORD: 'test' })
      .withLabels({ 'open-mercato.test': 'encryption-map-index-migration' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'encryption_map_migration_test',
      user: 'postgres',
      password: 'test',
      entities: [new EntitySchema({
        name: 'MigrationEncryptionMap',
        tableName: 'encryption_maps',
        properties: {
          id: { type: 'uuid', primary: true },
          tenantId: { type: 'uuid', nullable: true },
          organizationId: { type: 'uuid', nullable: true },
          isActive: { type: 'boolean' },
          deletedAt: { type: 'Date', nullable: true },
          createdAt: { type: 'Date' },
        },
      })],
    })
    await orm.schema.create()
    await orm.em.execute('create index encryption_maps_existing_idx on encryption_maps (tenant_id)')
    await orm.em.execute(
      'insert into encryption_maps (id, tenant_id, organization_id, is_active, created_at) values (?, ?, ?, true, now())',
      [randomUUID(), randomUUID(), randomUUID()],
    )
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  it('preserves existing rows and indexes through idempotent up, down and reapply', async () => {
    if (!orm) throw new Error('[internal] PostgreSQL ORM was not initialized')
    const connection = orm.em.getConnection()
    const before = await connection.execute<Record<string, unknown>[]>('select * from encryption_maps')
    const runMigration = async (direction: 'up' | 'down') => {
      if (!orm) throw new Error('[internal] PostgreSQL ORM was not initialized')
      const migration = new Migration20261225173000_encryption_maps_active_scope_idx(orm.em.getDriver(), orm.config)
      await migration[direction]()
      for (const query of migration.getQueries()) await migration.execute(query)
      migration.reset()
    }
    const indexes = () => connection.execute<{ indexname: string; indexdef: string }[]>(
      'select indexname, indexdef from pg_indexes where tablename = ? order by indexname',
      ['encryption_maps'],
    )
    await runMigration('up')
    await runMigration('up')
    const installed = await indexes()
    expect(installed.find((index) => index.indexname === ENCRYPTION_MAPS_ACTIVE_SCOPE_INDEX)?.indexdef)
      .toMatch(/\(tenant_id, organization_id, created_at, id\) WHERE \(\(is_active = true\) AND \(deleted_at IS NULL\)\)/)
    expect(installed.some((index) => index.indexname === 'encryption_maps_existing_idx')).toBe(true)
    await runMigration('down')
    await runMigration('down')
    expect((await indexes()).map((index) => index.indexname)).toEqual([
      'encryption_maps_existing_idx',
      'encryption_maps_pkey',
    ])
    expect(await connection.execute('select * from encryption_maps')).toEqual(before)
    await runMigration('up')
    expect((await indexes()).some((index) => index.indexname === ENCRYPTION_MAPS_ACTIVE_SCOPE_INDEX)).toBe(true)
    expect(await connection.execute('select * from encryption_maps')).toEqual(before)
  })
})
