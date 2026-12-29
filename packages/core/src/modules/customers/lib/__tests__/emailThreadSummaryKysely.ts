import type { EntityManager } from '@mikro-orm/postgresql'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'

export type FakeQueryResult = { rows?: Record<string, unknown>[]; numAffectedRows?: bigint }

/**
 * An entity manager whose `getKysely()` compiles real Postgres SQL and records
 * it instead of running it. `resultFor` supplies the rows and the affected-row
 * count each statement should report.
 */
export function createFakeDatabase(resultFor: (query: CompiledQuery) => FakeQueryResult = () => ({})) {
  const queries: CompiledQuery[] = []
  const db = new Kysely<unknown>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createIntrospector: (instance: Kysely<unknown>) => new PostgresIntrospector(instance),
    },
  })
  const executor = db.getExecutor() as unknown as { executeQuery: (query: CompiledQuery) => Promise<unknown> }
  executor.executeQuery = async (query: CompiledQuery) => {
    queries.push(query)
    const result = resultFor(query)
    return { rows: result.rows ?? [], numAffectedRows: result.numAffectedRows }
  }
  const em = { getKysely: jest.fn(() => db) } as unknown as EntityManager
  return { em, queries }
}
