import type { EntityManager } from '@mikro-orm/postgresql'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { HybridQueryEngine } from '../lib/engine'

const entity = 'customers:customer_entity'

const coverageQuery = {
  sql: 'select 1 as "one" from "entity_index_coverage" where "entity_type" = $1 and "indexed_count" > $2 limit $3',
  parameters: [entity, 0, 1],
}
const projectionQuery = {
  sql: 'select "entity_id" from "entity_indexes" where "entity_type" = $1 limit $2',
  parameters: [entity, 1],
}

describe('HybridQueryEngine.indexAnyRows', () => {
  it.each([
    {
      scenario: 'short-circuits when coverage is positive',
      coverageRows: [{ one: 1 }],
      projectionRows: [],
      expected: true,
      queries: [coverageQuery],
    },
    {
      scenario: 'finds a projection when there is no positive coverage',
      coverageRows: [],
      projectionRows: [{ entity_id: 'customer-1' }],
      expected: true,
      queries: [coverageQuery, projectionQuery],
    },
    {
      scenario: 'returns false when neither probe returns a row',
      coverageRows: [],
      projectionRows: [],
      expected: false,
      queries: [coverageQuery, projectionQuery],
    },
  ])('$scenario', async ({ coverageRows, projectionRows, expected, queries }) => {
    const driver = new DummyDriver()
    const connection = await driver.acquireConnection()
    connection.executeQuery = jest.fn()
      .mockResolvedValueOnce({ rows: coverageRows })
      .mockResolvedValueOnce({ rows: projectionRows })
    jest.spyOn(driver, 'acquireConnection').mockResolvedValue(connection)
    const executed: Array<{ sql: string; parameters: readonly unknown[] }> = []
    const db = new Kysely({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (database) => new PostgresIntrospector(database),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
      log(event) {
        if (event.level === 'query') {
          const { sql, parameters } = event.query
          executed.push({ sql, parameters })
        }
      },
    })
    const getKysely = jest.fn(() => db)
    const engine = new HybridQueryEngine({ getKysely } as unknown as EntityManager, {} as never)

    try {
      await expect(engine['indexAnyRows'](entity)).resolves.toBe(expected)
      expect(getKysely).toHaveBeenCalledTimes(1)
      expect(executed).toEqual(queries)
    } finally {
      await db.destroy()
    }
  })

  it('treats a configured entity exclusion as having no index rows without querying', async () => {
    const environment = jest.replaceProperty(process, 'env', {
      ...process.env,
      OM_QUERY_INDEX_ENTITY_BLOCKLIST: entity,
    })
    try {
      const getKysely = jest.fn()
      const engine = new HybridQueryEngine({ getKysely } as unknown as EntityManager, {} as never)

      await expect(engine['indexAnyRows'](entity)).resolves.toBe(false)
      expect(getKysely).not.toHaveBeenCalled()
    } finally {
      environment.restore()
    }
  })

  it('treats a default-excluded entity as having no index rows without querying when env is unset', async () => {
    const environment = jest.replaceProperty(process, 'env', {
      ...process.env,
      OM_QUERY_INDEX_ENTITY_BLOCKLIST: '',
    })
    try {
      const getKysely = jest.fn()
      const engine = new HybridQueryEngine({ getKysely } as unknown as EntityManager, {} as never)

      await expect(engine['indexAnyRows']('customers:customer_interaction')).resolves.toBe(false)
      expect(getKysely).not.toHaveBeenCalled()
    } finally {
      environment.restore()
    }
  })
})
