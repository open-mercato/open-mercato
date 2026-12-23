import { sql, type RawBuilder } from 'kysely'
import type {
  PerfSeedDb,
  ScopeMode,
  SeedScope,
  SqlRow,
  TableSchemaInfo,
} from './types'

export const MAX_PARAMETERS_PER_STATEMENT = 30_000

export type OnConflictOptions =
  | {
      mode?: 'do-nothing'
      columns?: readonly string[]
      constraint?: string
    }
  | {
      mode: 'none'
    }

export type InsertRowsOptions = {
  onConflict?: OnConflictOptions
  maxParameters?: number
}

export type PerfSeedLockInput = {
  moduleName: string
  scope: SeedScope
  outDir: string
  extraKeys?: readonly string[]
}

export type CountScopedRowsOptions = {
  scopeMode?: ScopeMode
  schema?: TableSchemaInfo | null
  hasDeletedAt?: boolean
  includeDeleted?: boolean
  where?: RawBuilder<unknown>
  predicate?: {
    from?: RawBuilder<unknown>
    where: RawBuilder<unknown>
  }
}

export type SelectRowsByIdsOptions = Omit<CountScopedRowsOptions, 'predicate'> & {
  idColumn?: string
}

export function collectColumns(rows: readonly SqlRow[]): string[] {
  const columns = new Set<string>()
  for (const row of rows) {
    for (const key of Object.keys(row)) columns.add(key)
  }
  return Array.from(columns)
}

export function chunkSizeFor(columnCount: number, maxParameters = MAX_PARAMETERS_PER_STATEMENT): number {
  const safeMax = Math.max(1, Math.floor(maxParameters))
  return Math.max(1, Math.floor(safeMax / Math.max(1, columnCount)))
}

function buildOnConflictClause(onConflict?: OnConflictOptions): RawBuilder<unknown> {
  if (!onConflict) {
    return sql` on conflict do nothing`
  }
  if (onConflict.mode === 'none') {
    return sql``
  }
  if (onConflict.columns !== undefined && onConflict.constraint !== undefined) {
    throw new Error('[internal] perfSeed: onConflict cannot specify both columns and constraint')
  }
  if (onConflict.constraint !== undefined) {
    if (!onConflict.constraint.trim()) {
      throw new Error('[internal] perfSeed: onConflict.constraint must be a non-empty string')
    }
    return sql` on conflict on constraint ${sql.id(onConflict.constraint)} do nothing`
  }
  if (onConflict.columns !== undefined) {
    if (onConflict.columns.length === 0) {
      throw new Error('[internal] perfSeed: onConflict.columns must contain at least one column')
    }
    return sql` on conflict (${sql.join(onConflict.columns.map((column) => sql.ref(column)))}) do nothing`
  }
  return sql` on conflict do nothing`
}

export async function insertRows(
  db: PerfSeedDb,
  table: string,
  rows: readonly SqlRow[],
  options: InsertRowsOptions = {},
): Promise<number> {
  if (!rows.length) return 0
  const columns = collectColumns(rows)
  if (!columns.length) return 0
  const conflictClause = buildOnConflictClause(options.onConflict)
  const chunkSize = chunkSizeFor(columns.length, options.maxParameters)
  for (let offset = 0; offset < rows.length; offset += chunkSize) {
    const chunk = rows.slice(offset, offset + chunkSize)
    const values = chunk.map((row) => sql`(${sql.join(columns.map((column) => row[column] ?? null))})`)
    await sql`insert into ${sql.table(table)} (${sql.join(columns.map((column) => sql.ref(column)))}) values ${sql.join(values)}${conflictClause}`.execute(db)
  }
  return rows.length
}

export function buildPerfSeedLockKeys(input: PerfSeedLockInput): string[] {
  const keys = [
    `${input.moduleName}.seed-perf:scope:${input.scope.tenantId}:${input.scope.organizationId}`,
    `${input.moduleName}.seed-perf:output:${input.outDir}`,
  ]
  if (input.extraKeys?.length) {
    for (const extra of input.extraKeys) {
      if (extra) keys.push(extra)
    }
  }
  return Array.from(new Set(keys))
}

export async function withPerfSeedLock<T>(
  db: PerfSeedDb,
  input: PerfSeedLockInput,
  run: () => Promise<T>,
): Promise<T | null> {
  const keys = buildPerfSeedLockKeys(input)
  return db.connection().execute(async (connection) => {
    const held: string[] = []
    const setting = await sql<{ timeout: string }>`select current_setting('idle_session_timeout') as timeout`.execute(connection)
    const timeout = setting.rows[0]?.timeout ?? '0'
    let timeoutChanged = false
    try {
      for (const key of keys) {
        const result = await sql<{ locked: boolean }>`select pg_try_advisory_lock(hashtextextended(${key}, 0)) as locked`.execute(connection)
        if (!result.rows[0]?.locked) return null
        held.push(key)
      }
      await sql`select set_config('idle_session_timeout', '0', false)`.execute(connection)
      timeoutChanged = true
      return await run()
    } finally {
      try {
        if (held.length > 0) {
          await sql`select pg_advisory_unlock(hashtextextended(key, 0)) from unnest(${held}::text[]) as keys(key)`.execute(connection)
        }
      } finally {
        if (timeoutChanged) {
          await sql`select set_config('idle_session_timeout', ${timeout}, false)`.execute(connection)
        }
      }
    }
  })
}

export async function inspectTableSchemas(
  db: PerfSeedDb,
  tables: readonly string[],
): Promise<TableSchemaInfo> {
  const columns = new Map<string, Set<string>>()
  const jsonbColumns = new Map<string, Set<string>>()
  const softDeleteTables = new Set<string>()
  const uniqueTables = Array.from(new Set(tables))
  if (!uniqueTables.length) {
    return { columns, jsonbColumns, softDeleteTables }
  }
  const result = await sql<{ table_name: string; column_name: string; data_type: string }>`
    select table_name, column_name, data_type
    from information_schema.columns
    where table_schema = current_schema()
      and table_name in (${sql.join(uniqueTables)})
  `.execute(db)

  for (const row of result.rows) {
    const columnSet = columns.get(row.table_name) ?? new Set<string>()
    columnSet.add(row.column_name)
    columns.set(row.table_name, columnSet)

    if (row.data_type === 'jsonb' || row.data_type === 'json') {
      const jsonSet = jsonbColumns.get(row.table_name) ?? new Set<string>()
      jsonSet.add(row.column_name)
      jsonbColumns.set(row.table_name, jsonSet)
    }

    if (row.column_name === 'deleted_at') {
      softDeleteTables.add(row.table_name)
    }
  }

  return { columns, jsonbColumns, softDeleteTables }
}

export function shouldFilterSoftDelete(
  table: string,
  options: { schema?: TableSchemaInfo | null; hasDeletedAt?: boolean; includeDeleted?: boolean } = {},
): boolean {
  if (options.includeDeleted) return false
  if (options.hasDeletedAt !== undefined) return options.hasDeletedAt
  return Boolean(options.schema?.softDeleteTables.has(table))
}

export function buildScopeConditions(
  table: string,
  scope: SeedScope,
  options: {
    scopeMode?: ScopeMode
    schema?: TableSchemaInfo | null
    hasDeletedAt?: boolean
    includeDeleted?: boolean
    where?: RawBuilder<unknown>
  } = {},
): RawBuilder<unknown>[] {
  const scopeMode = options.scopeMode ?? 'org'
  const conditions: RawBuilder<unknown>[] = [sql`tenant_id = ${scope.tenantId}`]
  if (scopeMode === 'org') {
    conditions.push(sql`organization_id = ${scope.organizationId}`)
  }
  if (shouldFilterSoftDelete(table, options)) {
    conditions.push(sql`deleted_at is null`)
  }
  if (options.where) {
    conditions.push(sql`(${options.where})`)
  }
  return conditions
}

export async function countScopedRows(
  db: PerfSeedDb,
  table: string,
  scope: SeedScope,
  options: CountScopedRowsOptions = {},
): Promise<number> {
  if (options.predicate) {
    const fromClause = options.predicate.from ?? sql.table(table)
    const result = await sql<{ total: string | number }>`select count(*) as total from ${fromClause} where ${options.predicate.where}`.execute(db)
    return Number(result.rows[0]?.total ?? 0)
  }
  const conditions = buildScopeConditions(table, scope, options)
  const whereClause = sql.join(conditions, sql` and `)
  const result = await sql<{ total: string | number }>`select count(*) as total from ${sql.table(table)} where ${whereClause}`.execute(db)
  return Number(result.rows[0]?.total ?? 0)
}

export async function countByColumnValues(
  db: PerfSeedDb,
  table: string,
  column: string,
  scope: SeedScope,
  values: readonly string[],
  options: Omit<CountScopedRowsOptions, 'predicate'> = {},
): Promise<number> {
  if (!values.length) return 0
  const conditions = buildScopeConditions(table, scope, options)
  conditions.push(sql`${sql.ref(column)} in (${sql.join([...values])})`)
  const whereClause = sql.join(conditions, sql` and `)
  const result = await sql<{ total: string | number }>`select count(*) as total from ${sql.table(table)} where ${whereClause}`.execute(db)
  return Number(result.rows[0]?.total ?? 0)
}

export async function selectRowsByIds(
  db: PerfSeedDb,
  table: string,
  scope: SeedScope,
  ids: readonly string[],
  options: SelectRowsByIdsOptions = {},
): Promise<Array<Record<string, unknown>>> {
  if (!ids.length) return []
  const idColumn = options.idColumn ?? 'id'
  const conditions = buildScopeConditions(table, scope, options)
  conditions.push(sql`${sql.ref(idColumn)} in (${sql.join([...ids])})`)
  const whereClause = sql.join(conditions, sql` and `)
  const result = await sql<Record<string, unknown>>`select * from ${sql.table(table)} where ${whereClause}`.execute(db)
  return result.rows
}
