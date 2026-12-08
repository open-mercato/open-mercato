import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely'

export type CapturedQuery = { sql: string; parameters: readonly unknown[] }

export type QueryResponder = (query: CapturedQuery) => Array<Record<string, unknown>>

export function normalizeSql(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

export function createCapturingKysely(responder: QueryResponder = () => []) {
  const queries: CapturedQuery[] = []
  const connection: DatabaseConnection = {
    async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
      const captured = { sql: normalizeSql(compiled.sql), parameters: compiled.parameters }
      queries.push(captured)
      return { rows: responder(captured) as R[] }
    },
    async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
      yield { rows: [] }
    },
  }
  const driver: Driver = {
    async init() {},
    async acquireConnection() {
      return connection
    },
    async beginTransaction() {},
    async commitTransaction() {},
    async rollbackTransaction() {},
    async releaseConnection() {},
    async destroy() {},
  }
  const db = new Kysely<Record<string, never>>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  const em = { getKysely: () => db }
  return { db, em, queries }
}
