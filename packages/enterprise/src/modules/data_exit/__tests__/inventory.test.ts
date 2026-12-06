import { getCachedPhysicalSchema, listUnmappedTenantTables, readPhysicalSchema, reconcileWithPhysicalSchema } from '../lib/inventory'
import type { TableDescriptor } from '../lib/scope'

const schemaRows = {
  columns: [
    { table: 'catalog_relations', column: 'id' },
    { table: 'catalog_relations', column: 'tenant_id' },
    { table: 'catalog_relations', column: 'parent_id' },
    { table: 'legacy_tenant_data', column: 'id' },
    { table: 'legacy_tenant_data', column: 'tenant_id' },
    { table: 'no_pk_table', column: 'tenant_id' },
    { table: 'global_lookup', column: 'id' },
    { table: 'mikro_orm_migrations', column: 'id' },
    { table: 'mikro_orm_migrations', column: 'tenant_id' },
  ],
  keys: [
    { table: 'catalog_relations', column: 'id' },
    { table: 'legacy_tenant_data', column: 'id' },
    { table: 'global_lookup', column: 'id' },
    { table: 'mikro_orm_migrations', column: 'id' },
  ],
}

async function loadSchema() {
  return readPhysicalSchema(async (sql) => (sql.includes('PRIMARY KEY') ? schemaRows.keys : schemaRows.columns))
}

const declared: TableDescriptor[] = [
  {
    entityId: 'catalog:relation',
    moduleId: 'catalog',
    tableName: 'catalog_relations',
    columns: ['id', 'tenant_id', 'parent_id', 'child_product_id'],
    primaryKey: ['id'],
    relations: [
      { fkColumns: ['parent_id'], targetTable: 'catalog_products', targetColumns: ['id'] },
      { fkColumns: ['child_product_id'], targetTable: 'catalog_products', targetColumns: ['id'] },
    ],
  },
  { entityId: 'catalog:ghost', moduleId: 'catalog', tableName: 'catalog_ghosts', columns: ['id', 'tenant_id'], primaryKey: ['id'], relations: [] },
]

describe('physical schema reconciliation', () => {
  it('shares concurrent and repeated physical probes per connection and schema version', async () => {
    const exec = jest.fn(async (sql: string) => sql.includes('PRIMARY KEY') ? schemaRows.keys : schemaRows.columns)
    const connection = {}
    await Promise.all([
      getCachedPhysicalSchema(connection, 'first', exec),
      getCachedPhysicalSchema(connection, 'first', exec),
    ])
    await getCachedPhysicalSchema(connection, 'first', exec)
    expect(exec).toHaveBeenCalledTimes(2)
    await getCachedPhysicalSchema(connection, 'second', exec)
    expect(exec).toHaveBeenCalledTimes(4)
    await getCachedPhysicalSchema({}, 'second', exec)
    expect(exec).toHaveBeenCalledTimes(6)
  })

  it('drops declared columns, relations and tables that do not exist in the database', async () => {
    const reconciled = reconcileWithPhysicalSchema(declared, await loadSchema())
    expect(reconciled).toHaveLength(1)
    expect(reconciled[0].columns).toEqual(['id', 'tenant_id', 'parent_id'])
    expect(reconciled[0].relations.map((relation) => relation.fkColumns[0])).toEqual(['parent_id'])
  })

  it('lists tenant tables without ORM metadata that have a primary key', async () => {
    const unmapped = listUnmappedTenantTables(await loadSchema(), new Set(declared.map((table) => table.tableName)))
    expect(unmapped.map((table) => table.tableName)).toEqual(['legacy_tenant_data'])
    expect(unmapped[0]).toMatchObject({ entityId: null, moduleId: '_unmapped', primaryKey: ['id'] })
  })
})
