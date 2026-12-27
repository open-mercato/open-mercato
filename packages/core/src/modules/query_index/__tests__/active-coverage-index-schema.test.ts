import { MikroORM } from '@mikro-orm/postgresql'
import { EntityIndexRow } from '../data/entities'
import snapshot from '../migrations/.snapshot-open-mercato.json'
import { Migration20261221200500_query_index } from '../migrations/Migration20261221200500_query_index'

const ACTIVE_INDEX_NAME = 'entity_indexes_type_tenant_org_active_idx'
const ACTIVE_INDEX_TARGET =
  `"${ACTIVE_INDEX_NAME}" on "entity_indexes" ("entity_type", "tenant_id", "organization_id") where "deleted_at" is null`

describe('active coverage query index schema (#13708)', () => {
  let orm: MikroORM

  beforeAll(async () => {
    orm = await MikroORM.init({
      entities: [EntityIndexRow],
      dbName: 'query_index_active_coverage_schema',
      connect: false,
    })
  })

  afterAll(async () => {
    await orm?.close()
  })

  it('keeps the partial active index consistent in EntityIndexRow metadata and the schema snapshot while retaining entity_indexes_type_tenant_idx', () => {
    const metadata = orm.getMetadata().get(EntityIndexRow)
    const snapshotTable = snapshot.tables.find(({ name }) => name === 'entity_indexes')
    const expectedExpression = `create index ${ACTIVE_INDEX_TARGET}`

    expect(metadata.indexes).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: ACTIVE_INDEX_NAME,
        expression: expectedExpression,
      }),
      expect.objectContaining({
        name: 'entity_indexes_type_tenant_idx',
        properties: ['entityType', 'tenantId'],
      }),
    ]))

    expect(snapshotTable?.indexes).toEqual(expect.arrayContaining([
      expect.objectContaining({
        keyName: ACTIVE_INDEX_NAME,
        expression: expectedExpression,
      }),
      expect.objectContaining({
        keyName: 'entity_indexes_type_tenant_idx',
        columnNames: ['entity_type', 'tenant_id'],
      }),
    ]))
  })

  it('builds and drops the partial active index concurrently outside a transaction', () => {
    const migration = new Migration20261221200500_query_index(orm.em.getDriver(), orm.config)

    expect(migration.isTransactional()).toBe(false)

    migration.up()
    expect(migration.getQueries()).toEqual([
      `drop index concurrently if exists "${ACTIVE_INDEX_NAME}";`,
      `create index concurrently ${ACTIVE_INDEX_TARGET};`,
    ])

    const downMigration = new Migration20261221200500_query_index(orm.em.getDriver(), orm.config)
    downMigration.down()
    expect(downMigration.getQueries()).toEqual([
      `drop index concurrently if exists "${ACTIVE_INDEX_NAME}";`,
    ])
  })
})
