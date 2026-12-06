import type { EntityManager } from '@mikro-orm/postgresql'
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

export type QueryResponder = (query: CompiledQuery, index: number) => Array<Record<string, unknown>>

export type FakeEm = {
  em: EntityManager
  queries: CompiledQuery[]
  transactions: number[]
  events: string[]
}

export function normalizeSql(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

export function createFakeEm(responder: QueryResponder = () => []): FakeEm {
  const queries: CompiledQuery[] = []
  const transactions: number[] = []
  const events: string[] = []
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      const index = queries.length
      queries.push(query)
      events.push(`query:${index}`)
      return { rows: responder(query, index) as R[] }
    },
    async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
      throw new Error('[internal] streaming is not supported by the fake driver')
    },
  }
  const driver: Driver = {
    init: async () => undefined,
    acquireConnection: async () => connection,
    beginTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
  }
  const kysely = new Kysely<Record<string, never>>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  const em: Record<string, unknown> = {}
  em.fork = jest.fn(() => em)
  em.getKysely = jest.fn(() => kysely)
  em.transactional = jest.fn(async (work: (tx: unknown) => Promise<unknown>) => {
    transactions.push(queries.length)
    events.push('begin')
    const value = await work(em)
    events.push('commit')
    return value
  })
  return { em: em as unknown as EntityManager, queries, transactions, events }
}
