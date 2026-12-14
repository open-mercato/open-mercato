import { MikroORM } from '@mikro-orm/postgresql'
import { EntityIndexRow } from '../data/entities'
import snapshot from '../migrations/.snapshot-open-mercato.json'
import { Migration20261128234200_query_index } from '../migrations/Migration20261128234200_query_index'

const customerEntities = ['customer_entity', 'customer_person_profile', 'customer_company_profile']
const customerScopes = [
  {
    suffix: 'doc_idx',
    columns: '"entity_id", "organization_id", "tenant_id"',
    organizationPredicate: 'organization_id is not null',
  },
  {
    suffix: 'tenant_doc_idx',
    columns: '"tenant_id", "entity_id"',
    organizationPredicate: 'organization_id is null',
  },
]

const customerIndexes = customerScopes.flatMap(({ suffix, columns, organizationPredicate }) =>
  customerEntities.map((entity) => {
    const name = `entity_indexes_${entity}_${suffix}`
    const target = `"${name}" on "entity_indexes" (${columns}) where deleted_at is null and entity_type = 'customers:${entity}' and ${organizationPredicate} and tenant_id is not null`
    return { name, target }
  }),
)

describe('customer query index schema', () => {
  let orm: MikroORM

  beforeAll(async () => {
    orm = await MikroORM.init({
      entities: [EntityIndexRow],
      dbName: 'query_index_schema',
      connect: false,
    })
  })

  afterAll(async () => {
    await orm?.close()
  })

  it('keeps the six scoped lookup indexes consistent in metadata and the schema snapshot', () => {
    const metadata = orm.getMetadata().get(EntityIndexRow)
    const snapshotTable = snapshot.tables.find(({ name }) => name === 'entity_indexes')
    const expectedIndexes = customerIndexes.map(({ name, target }) => ({
      name,
      expression: `create index ${target}`,
    }))

    const customerMetadata = metadata.indexes.filter(({ name }) => name?.startsWith('entity_indexes_customer_'))
    const customerSnapshot = snapshotTable?.indexes.filter(({ keyName }) => keyName.startsWith('entity_indexes_customer_'))
    expect(customerMetadata).toHaveLength(expectedIndexes.length)
    expect(customerSnapshot).toHaveLength(expectedIndexes.length)
    expect(customerMetadata).toEqual(expect.arrayContaining(expectedIndexes.map((index) => expect.objectContaining(index))))
    expect(customerSnapshot).toEqual(expect.arrayContaining(expectedIndexes.map(({ name, expression }) =>
      expect.objectContaining({ keyName: name, expression }),
    )))
    expect(snapshotTable?.columns.doc.type).toBe('jsonb')
  })

  it('drops any existing index before rebuilding it concurrently', () => {
    const migration = new Migration20261128234200_query_index(orm.em.getDriver(), orm.config)

    expect(migration.isTransactional()).toBe(false)
    migration.up()
    expect(migration.getQueries()).toEqual(customerIndexes.flatMap(({ name, target }) => [
      `drop index concurrently if exists "${name}";`,
      `create index concurrently ${target};`,
    ]))
  })
})
