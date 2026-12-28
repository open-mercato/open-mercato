import { randomBytes, randomUUID } from 'node:crypto'
import { MigrationRunner } from '@mikro-orm/migrations'
import { MikroORM } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { EntityIndexRow } from '../data/entities'
import { Migration20261128234200_query_index } from '../migrations/Migration20261128234200_query_index'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
const customerEntities = ['customer_entity', 'customer_person_profile', 'customer_company_profile']
const scopes = [
  { suffix: 'doc_idx', columns: '"entity_id", "organization_id", "tenant_id"', organizationId: randomUUID() },
  { suffix: 'tenant_doc_idx', columns: '"tenant_id", "entity_id"', organizationId: null },
]
const fixtures = scopes.flatMap((scope) => customerEntities.map((entity) => ({
  ...scope,
  id: randomUUID(),
  entityId: randomUUID(),
  entityType: `customers:${entity}`,
  indexName: `entity_indexes_${entity}_${scope.suffix}`,
})))

type IndexState = { name: string; valid: boolean; ready: boolean; key_count: number; total_columns: number; definition: string }
type StoredRow = { id: string; entity_type: string; entity_id: string; organization_id: string | null; tenant_id: string; doc: unknown }

describeWithPostgres('customer lookup index migration against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM | undefined
  const tenantId = randomUUID()

  function database(): MikroORM {
    if (!orm) throw new Error('[internal] Customer index migration test database is unavailable')
    return orm
  }

  async function indexes(): Promise<IndexState[]> {
    return database().em.getConnection().execute<IndexState[]>(
      `select index_class.relname as name, index_state.indisvalid as valid, index_state.indisready as ready,
              index_state.indnkeyatts as key_count, index_state.indnatts as total_columns,
              pg_get_indexdef(index_state.indexrelid) as definition
         from pg_index index_state join pg_class index_class on index_class.oid = index_state.indexrelid
        where index_state.indrelid = 'entity_indexes'::regclass
          and index_class.relname like 'entity_indexes_customer_%'
        order by index_class.relname`,
    )
  }

  async function rows(): Promise<StoredRow[]> {
    return database().em.getConnection().execute<StoredRow[]>(
      'select id, entity_type, entity_id, organization_id, tenant_id, doc from entity_indexes order by id',
    )
  }

  async function migrate(direction: 'up' | 'down'): Promise<void> {
    const current = database()
    const driver = current.em.getDriver()
    const runner = new MigrationRunner(driver, { transactional: true }, current.config)
    await runner.run(new Migration20261128234200_query_index(driver, current.config), direction)
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'customer_index_migration', POSTGRES_USER: 'index_test', POSTGRES_PASSWORD: 'index_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'customer_index_migration',
      user: 'index_test',
      password: 'index_test',
      entities: [EntityIndexRow],
      pool: { min: 0, max: 4 },
    })
    await orm.schema.create()
    const connection = orm.em.getConnection()
    for (const fixture of fixtures) {
      await connection.execute(`drop index "${fixture.indexName}"`)
      await connection.execute(
        `create index "${fixture.indexName}" on entity_indexes (${fixture.columns}) include ("doc")
          where deleted_at is null and entity_type = '${fixture.entityType}'
            and organization_id is ${fixture.organizationId === null ? '' : 'not '}null and tenant_id is not null`,
      )
      await connection.execute(
        `insert into entity_indexes
           (id, entity_type, entity_id, organization_id, tenant_id, doc, index_version, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?::jsonb, 1, now(), now())`,
        [fixture.id, fixture.entityType, fixture.entityId, fixture.organizationId, tenantId, JSON.stringify({ payload: 'small' })],
      )
    }
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  }, 60_000)

  it('rebuilds all six indexes outside a transaction and preserves oversized documents after rollback refusal', async () => {
    const connection = database().em.getConnection()
    const oversizedDocument = { payload: randomBytes(24_000).toString('hex') }
    const serializedDocument = JSON.stringify(oversizedDocument)
    const before = await rows()
    const legacy = await indexes()
    expect(legacy).toHaveLength(6)
    expect(legacy.every((index) => index.total_columns === index.key_count + 1)).toBe(true)

    for (const fixture of fixtures) {
      await expect(connection.execute('update entity_indexes set doc = ?::jsonb where id = ?', [serializedDocument, fixture.id]))
        .rejects.toThrow(/index row (requires|size)/)
    }
    expect(await rows()).toEqual(before)

    await migrate('up')

    const rebuilt = await indexes()
    expect(rebuilt.map((index) => index.name)).toEqual(fixtures.map((fixture) => fixture.indexName).sort())
    for (const index of rebuilt) {
      const fixture = fixtures.find((candidate) => candidate.indexName === index.name)!
      expect(index).toMatchObject({ valid: true, ready: true, total_columns: fixture.organizationId === null ? 2 : 3 })
      expect(index.total_columns).toBe(index.key_count)
      expect(index.definition).not.toContain('INCLUDE')
      expect(index.definition).toContain(fixture.entityType)
      expect(index.definition).toContain(fixture.organizationId === null ? 'organization_id IS NULL' : 'organization_id IS NOT NULL')
    }
    expect(await rows()).toEqual(before)

    for (const fixture of fixtures) {
      await connection.execute('update entity_indexes set doc = ?::jsonb where id = ?', [serializedDocument, fixture.id])
    }
    const migratedRows = await rows()
    expect(migratedRows).toHaveLength(6)
    expect(migratedRows.every((row) => JSON.stringify(row.doc) === serializedDocument)).toBe(true)

    await expect(migrate('down')).rejects.toThrow('Restoring the covering customer indexes can prevent valid documents')
    expect(await rows()).toEqual(migratedRows)
    expect(await indexes()).toEqual(rebuilt)

    await migrate('up')
    expect(await rows()).toEqual(migratedRows)
    expect(await indexes()).toEqual(rebuilt)
  }, 60_000)
})
