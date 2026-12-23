import type { EntityMetadata } from '@mikro-orm/core'
import { listEntityMetadata } from '@open-mercato/shared/lib/db/entityMetadata'
import { resolveEntityIdFromMetadata } from '@open-mercato/shared/lib/encryption/entityIds'
import type { TableDescriptor, TableRelation } from './scope'

type PropertyLike = {
  name?: string
  kind?: string
  reference?: string
  fieldNames?: string[]
  persist?: boolean
  type?: string
  targetMeta?: { tableName?: string; primaryKeys?: string[]; properties?: Record<string, PropertyLike> }
  referencedColumnNames?: string[]
}

const SCALAR_KINDS = new Set(['scalar', 'embedded'])
const OWNING_RELATION_KINDS = new Set(['m:1', '1:1'])

function relationKind(prop: PropertyLike): string | undefined {
  return prop.kind ?? prop.reference
}

function columnsOf(meta: EntityMetadata): string[] {
  const columns = new Set<string>()
  const props = Object.values((meta as unknown as { properties?: Record<string, PropertyLike> }).properties ?? {})
  for (const prop of props) {
    if (prop.persist === false) continue
    const kind = relationKind(prop)
    if (kind && !SCALAR_KINDS.has(kind) && !OWNING_RELATION_KINDS.has(kind)) continue
    for (const fieldName of prop.fieldNames ?? []) columns.add(fieldName)
  }
  return Array.from(columns)
}

function primaryKeyColumns(meta: EntityMetadata): string[] {
  const properties = (meta as unknown as { properties?: Record<string, PropertyLike> }).properties ?? {}
  const result: string[] = []
  for (const key of (meta as unknown as { primaryKeys?: string[] }).primaryKeys ?? []) {
    result.push(...(properties[key]?.fieldNames ?? [key]))
  }
  return result
}

function relationsOf(meta: EntityMetadata): TableRelation[] {
  const props = Object.values((meta as unknown as { properties?: Record<string, PropertyLike> }).properties ?? {})
  const relations: TableRelation[] = []
  for (const prop of props) {
    const kind = relationKind(prop)
    if (!kind || !OWNING_RELATION_KINDS.has(kind)) continue
    const targetTable = prop.targetMeta?.tableName
    const fkColumns = prop.fieldNames ?? []
    if (!targetTable || fkColumns.length === 0) continue
    const targetColumns = prop.referencedColumnNames?.length
      ? prop.referencedColumnNames
      : (prop.targetMeta?.primaryKeys ?? []).map((key) => prop.targetMeta?.properties?.[key]?.fieldNames?.[0] ?? key)
    if (targetColumns.length !== fkColumns.length) continue
    relations.push({ fkColumns, targetTable, targetColumns })
  }
  return relations
}

export function describeEntityMetadata(meta: EntityMetadata): TableDescriptor | null {
  const tableName = (meta as unknown as { tableName?: string }).tableName
  if (!tableName) return null
  if ((meta as unknown as { abstract?: boolean }).abstract) return null
  if ((meta as unknown as { embeddable?: boolean }).embeddable) return null
  if ((meta as unknown as { virtual?: boolean }).virtual) return null
  const entityId = resolveEntityIdFromMetadata(meta)
  if (!entityId) return null
  const moduleId = entityId.slice(0, entityId.indexOf(':'))
  return {
    entityId,
    moduleId,
    tableName,
    columns: columnsOf(meta),
    primaryKey: primaryKeyColumns(meta),
    relations: relationsOf(meta),
  }
}

export function buildTableInventory(source: unknown): TableDescriptor[] {
  const seen = new Set<string>()
  const result: TableDescriptor[] = []
  for (const meta of listEntityMetadata(source)) {
    const descriptor = describeEntityMetadata(meta)
    if (!descriptor || seen.has(descriptor.tableName)) continue
    seen.add(descriptor.tableName)
    result.push(descriptor)
  }
  return result.sort((left, right) => left.tableName.localeCompare(right.tableName))
}

const IGNORED_UNMAPPED_TABLES = new Set(['mikro_orm_migrations'])

export type PhysicalSchema = {
  columns: Map<string, string[]>
  primaryKeys: Map<string, string[]>
}

function groupByTable(rows: Record<string, unknown>[]): Map<string, string[]> {
  const grouped = new Map<string, string[]>()
  for (const row of rows) {
    const table = String(row.table)
    const list = grouped.get(table) ?? []
    list.push(String(row.column))
    grouped.set(table, list)
  }
  return grouped
}

export async function readPhysicalSchema(
  exec: (sql: string, params: unknown[]) => Promise<Record<string, unknown>[]>,
): Promise<PhysicalSchema> {
  const columnRows = await exec(
    `select c.table_name as "table", c.column_name as "column" from information_schema.columns c join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name where c.table_schema = current_schema() and t.table_type = 'BASE TABLE' order by c.table_name, c.ordinal_position`,
    [],
  )
  const keyRows = await exec(
    `select k.table_name as "table", k.column_name as "column" from information_schema.table_constraints tc join information_schema.key_column_usage k on k.constraint_name = tc.constraint_name and k.table_schema = tc.table_schema where tc.table_schema = current_schema() and tc.constraint_type = 'PRIMARY KEY' order by k.table_name, k.ordinal_position`,
    [],
  )
  return { columns: groupByTable(columnRows), primaryKeys: groupByTable(keyRows) }
}

const SCHEMA_CACHE_TTL_MS = 60_000
const physicalSchemas = new WeakMap<object, Map<string, { expiresAt: number; schema: Promise<PhysicalSchema> }>>()

export function getCachedPhysicalSchema(
  connection: object,
  schemaVersion: string,
  exec: Parameters<typeof readPhysicalSchema>[0],
): Promise<PhysicalSchema> {
  const versions = physicalSchemas.get(connection) ?? new Map<string, { expiresAt: number; schema: Promise<PhysicalSchema> }>()
  physicalSchemas.set(connection, versions)
  const cached = versions.get(schemaVersion)
  const now = Date.now()
  if (cached && cached.expiresAt > now) return cached.schema

  const schema = readPhysicalSchema(exec).catch((error: unknown) => {
    if (versions.get(schemaVersion)?.schema === schema) versions.delete(schemaVersion)
    throw error
  })
  versions.set(schemaVersion, { expiresAt: now + SCHEMA_CACHE_TTL_MS, schema })
  return schema
}

export function reconcileWithPhysicalSchema(tables: TableDescriptor[], schema: PhysicalSchema): TableDescriptor[] {
  const result: TableDescriptor[] = []
  for (const table of tables) {
    const physical = schema.columns.get(table.tableName)
    if (!physical) continue
    const present = new Set(physical)
    if (!table.primaryKey.every((column) => present.has(column))) continue
    result.push({
      ...table,
      columns: table.columns.filter((column) => present.has(column)),
      relations: table.relations.filter((relation) => relation.fkColumns.every((column) => present.has(column))),
    })
  }
  return result
}

export function listUnmappedTenantTables(schema: PhysicalSchema, knownTables: ReadonlySet<string>): TableDescriptor[] {
  const result: TableDescriptor[] = []
  for (const [tableName, tableColumns] of schema.columns) {
    if (knownTables.has(tableName) || IGNORED_UNMAPPED_TABLES.has(tableName)) continue
    if (!tableColumns.includes('tenant_id')) continue
    const primaryKey = schema.primaryKeys.get(tableName) ?? []
    if (primaryKey.length === 0) continue
    result.push({ entityId: null, moduleId: '_unmapped', tableName, columns: tableColumns, primaryKey, relations: [] })
  }
  return result.sort((left, right) => left.tableName.localeCompare(right.tableName))
}
