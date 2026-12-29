import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Entity, PrimaryKey, Property } from '@mikro-orm/decorators/legacy'
import { registerDatabaseModuleDeclarations } from '@open-mercato/shared/lib/db/declarations'
import { clearOrmEntityOwnershipForTests, registerOrmEntityOwnership } from '@open-mercato/shared/lib/db/entityOwnership'
import { registerOrmEntities } from '@open-mercato/shared/lib/db/mikro'
import { assertTenantOrmInventory, assertTenantTableInventory, loadTenantTableManifest, type TenantCatalogTable } from '../manifest'

@Entity({ tableName: 'inventory_fixture_records', schema: 'extension' })
class AppRecord {
  @PrimaryKey({ type: 'uuid' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string
}

const customerTable = {
  schema: 'public', table: 'customer_entities', tenantColumn: 'tenant_id', tenantType: 'uuid', tenantNullable: false,
}
const appTable = { ...customerTable, schema: 'extension', table: 'inventory_fixture_records' }
const appCatalog: TenantCatalogTable = {
  schema: appTable.schema, table: appTable.table, oid: 83, kind: 'r', partitioned: false, inherited: false,
  row_security: false, force_row_security: false, tenant_type: 'uuid', tenant_not_null: true,
}
const fixtureModule = 'rls_inventory_fixture'
const storageTable = {
  ...appTable, table: 'inventory_fixture_storage', classification: 'deferred', reason: 'Standalone SQL storage',
} as const

function registerFixture(source: 'app' | 'package' = 'app', moduleId = fixtureModule) {
  registerOrmEntities([AppRecord])
  registerOrmEntityOwnership([{ moduleId, exportName: 'AppRecord', entity: AppRecord, source }])
}

afterEach(() => {
  clearOrmEntityOwnershipForTests()
  registerOrmEntities([])
  delete (globalThis as Record<symbol, unknown>)[Symbol.for('@open-mercato/shared.databaseModuleDeclarations.v1')]
})

it.each(['app', 'package'] as const)('discovers standalone %s entities from registered ORM ownership', async (source) => {
  registerFixture(source)
  const prototypeKeys = Reflect.ownKeys(AppRecord.prototype)
  const manifest = await loadTenantTableManifest({ schema: 'public' })
  expect(Reflect.ownKeys(AppRecord.prototype)).toEqual(prototypeKeys)
  expect(manifest.tables).toContainEqual(expect.objectContaining({
    ...appTable, owner: fixtureModule, classification: 'deferred', policyVersion: null,
  }))
  expect(manifest.tables.filter((table) => table.classification === 'enforced').map((table) => table.table)).toEqual(['customer_entities'])
  expect(() => assertTenantOrmInventory(manifest, [customerTable, appTable])).not.toThrow()
  expect(() => assertTenantTableInventory(manifest, [appCatalog], 'preflight')).not.toThrow()
  expect(() => assertTenantTableInventory(manifest, [{ ...appCatalog, tenant_not_null: false }], 'preflight')).toThrow('differs')
  expect(() => assertTenantOrmInventory(manifest, [customerTable, { ...appTable, tenantType: 'text' }])).toThrow('differs')
})

it('rejects a built-in ORM table that is missing from the checked-in inventory', async () => {
  registerFixture('package', 'sales')
  const manifest = await loadTenantTableManifest({ schema: 'public' })
  expect(() => assertTenantOrmInventory(manifest, [customerTable, appTable])).toThrow('unclassified')
})

it.each([false, true])('includes SQL-only standalone declarations with ORM app entities present: %s', async (withOrm) => {
  if (withOrm) registerFixture()
  registerDatabaseModuleDeclarations([{ moduleId: 'sql_fixture', declarations: { storageTables: [storageTable] } }])

  const manifest = await loadTenantTableManifest({ schema: 'public' })

  expect(manifest.tables).toContainEqual({ ...storageTable, owner: 'sql_fixture', policyVersion: null })
  expect(manifest.tables.some((table) => table.table === appTable.table)).toBe(withOrm)
})

it('does not use registered built-in storage declarations to mask snapshot drift', async () => {
  registerDatabaseModuleDeclarations([{ moduleId: 'sales', declarations: { storageTables: [storageTable] } }])

  const manifest = await loadTenantTableManifest({ schema: 'public' })

  expect(manifest.tables.some((table) => table.table === storageTable.table)).toBe(false)
})

it('keeps explicit manifest overrides authoritative', async () => {
  registerFixture()
  registerDatabaseModuleDeclarations([{ moduleId: fixtureModule, declarations: {
    tables: [{ table: appTable.table, classification: 'enforced', reason: 'Fixture policy enrollment' }],
  } }])
  await expect(loadTenantTableManifest({ schema: 'public' })).rejects.toThrow('requires an explicit manifest')

  const directory = await mkdtemp(path.join(tmpdir(), 'om-inventory-'))
  try {
    const manifestPath = path.join(directory, 'override.json')
    const override = {
      version: 1,
      tables: [
        { ...customerTable, owner: 'customers', classification: 'enforced', reason: 'Fixture canary', policyVersion: 1 },
        { ...appTable, owner: fixtureModule, classification: 'deferred', reason: 'Application scoped', policyVersion: null },
      ],
    }
    await writeFile(manifestPath, JSON.stringify(override))
    await expect(loadTenantTableManifest({ schema: 'public', manifestPath })).resolves.toEqual(override)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
