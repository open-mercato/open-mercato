import 'reflect-metadata'
import { Configuration, MetadataDiscovery, MetadataStorage, type EntityName } from '@mikro-orm/core'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { DatabaseModuleDeclarations } from './declarations'
import type { DatabaseTableMetadata } from './runtime'

type TableDeclaration = NonNullable<DatabaseModuleDeclarations['tables']>[number]

export type DatabaseInventoryTable = Readonly<DatabaseTableMetadata & {
  owner: string
  classification: TableDeclaration['classification']
  reason: string
}>

function discoverOrmMetadata(entities: EntityName[]) {
  const config = new Configuration({
    driver: PostgreSqlDriver,
    dbName: 'inventory',
    entities,
    metadataProvider: ReflectMetadataProvider,
    metadataCache: { enabled: false },
  })
  return new MetadataDiscovery(new MetadataStorage(), config.getPlatform(), config).discoverSync().getAll().values()
}

export function discoverDatabaseTableInventory(options: {
  entities: EntityName[]
  ownerOf(entity: unknown): string | undefined
  declarations: ReadonlyMap<string, DatabaseModuleDeclarations>
  schema?: string
}): DatabaseInventoryTable[] {
  const discovered = options.entities.length > 0 ? discoverOrmMetadata(options.entities) : []
  const tables: DatabaseInventoryTable[] = []
  for (const metadata of discovered) {
    if (!metadata.tableName || metadata.abstract || metadata.embeddable) continue
    const owner = options.ownerOf(metadata.class)
    if (owner === undefined) continue
    const tenant = Object.values(metadata.properties).find((property) => property.fieldNames?.includes('tenant_id'))
    const declaration = options.declarations.get(owner)
    const override = declaration?.tables?.find((table) => table.table === metadata.tableName)
    const classification = override?.classification ?? declaration?.tableClassification
      ?? (!tenant ? 'global' : tenant.nullable ? 'mixed' : 'deferred')
    const applicationScoped = `${owner} remains application-scoped until its queries and maintenance paths are reviewed for enrollment.`
    const reasons = {
      enforced: 'Explicit module-owned enrollment.',
      identity: `${owner} identity/bootstrap storage is required before authoritative tenant resolution.`,
      global: `${owner} storage has no direct tenant column and needs a separate authorization model.`,
      mixed: `${owner} permits null-tenant rows; global-row semantics require separate policy review.`,
      deferred: applicationScoped,
      transport: applicationScoped,
    }
    tables.push({
      schema: metadata.schema ?? options.schema ?? 'public',
      table: metadata.tableName,
      owner,
      classification,
      reason: override?.reason ?? reasons[classification],
      tenantColumn: tenant ? 'tenant_id' : null,
      tenantType: tenant?.columnTypes?.[0] ?? null,
      tenantNullable: tenant ? Boolean(tenant.nullable) : null,
    })
  }

  for (const [owner, declaration] of options.declarations) {
    for (const table of declaration.storageTables ?? []) {
      tables.push({ ...table, owner })
    }
  }
  const identities = new Set(tables.map((table) => `${table.schema}.${table.table}`))
  if (identities.size !== tables.length) throw new Error('[internal] Database inventory has conflicting table identities')
  return tables.sort((left, right) => `${left.schema}.${left.table}`.localeCompare(`${right.schema}.${right.table}`, 'en'))
}
