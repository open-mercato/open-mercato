import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult as KyselyQueryResult,
} from 'kysely'

export type CapturedQuery = { sql: string; parameters: readonly unknown[] }

export type CaptureDbOptions = {
  columns: Record<string, string[]>
  rows?: (query: CapturedQuery) => Record<string, unknown>[] | undefined
}

export type CaptureDb = {
  db: Kysely<Record<string, Record<string, unknown>>>
  queries: CapturedQuery[]
  statements(): string[]
  reset(): void
}

function isColumnProbe(query: CapturedQuery): boolean {
  return query.sql.includes('"information_schema"."columns"')
}

function columnDataType(column: string): string {
  return column === 'id' ? 'uuid' : 'text'
}

function respondToColumnProbe(query: CapturedQuery, columns: Record<string, string[]>): Record<string, unknown>[] {
  const [table, column] = query.parameters as [string, string]
  const known = columns[table] ?? []
  if (query.sql.startsWith('select "column_name", "data_type"')) {
    return known.map((name) => ({ column_name: name, data_type: columnDataType(name) }))
  }
  if (!known.includes(column)) return []
  return [{ one: 1, data_type: columnDataType(column) }]
}

export function createCaptureDb(options: CaptureDbOptions): CaptureDb {
  const queries: CapturedQuery[] = []
  const connection: DatabaseConnection = {
    async executeQuery<R>(compiled: CompiledQuery): Promise<KyselyQueryResult<R>> {
      const query: CapturedQuery = { sql: compiled.sql, parameters: compiled.parameters }
      queries.push(query)
      if (isColumnProbe(query)) {
        return { rows: respondToColumnProbe(query, options.columns) as R[] }
      }
      if (query.sql.includes('"information_schema"."tables"')) {
        const table = query.parameters[query.parameters.length - 1]
        return { rows: (typeof table === 'string' && table in options.columns ? [{ one: 1 }] : []) as R[] }
      }
      const custom = options.rows?.(query)
      if (custom) return { rows: custom as R[] }
      if (/count\(\*\)/i.test(query.sql)) return { rows: [{ count: '0' }] as R[] }
      return { rows: [] }
    },
    async *streamQuery() {
      throw new Error('[internal] streaming is not supported by the capture driver')
    },
  }
  const driver: Driver = {
    async init() {},
    async acquireConnection() { return connection },
    async beginTransaction() {},
    async commitTransaction() {},
    async rollbackTransaction() {},
    async releaseConnection() {},
    async destroy() {},
  }
  const db = new Kysely<Record<string, Record<string, unknown>>>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return {
    db,
    queries,
    statements: () => queries.filter((query) => !isColumnProbe(query) && !query.sql.includes('"information_schema"')).map((query) => query.sql),
    reset: () => { queries.length = 0 },
  }
}
