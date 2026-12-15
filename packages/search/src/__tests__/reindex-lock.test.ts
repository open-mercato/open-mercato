import {
  type CompiledQuery,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'
import { setReindexLockTotal } from '../modules/search/lib/reindex-lock'

jest.mock('@open-mercato/core/modules/query_index/lib/jobs', () => ({}))

describe('setReindexLockTotal', () => {
  it('updates the active tenant or organization lock with the original call signatures', async () => {
    const queries: CompiledQuery[] = []
    const db = new Kysely<Record<string, never>>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (instance) => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
      log: (event) => { queries.push(event.query) },
    })

    await setReindexLockTotal(db, 'tenant', 'fulltext', 12)
    await setReindexLockTotal(db, 'tenant', 'vector', 15, 'org')
    await setReindexLockTotal(db, 'tenant', 'fulltext', 17, 'org', 'reindexing:current')

    expect(queries).toHaveLength(3)
    expect(queries[0].parameters).toEqual([12, 'search:reindex:fulltext', 'tenant', null])
    expect(queries[1].parameters).toEqual([15, 'search:reindex:vector', 'tenant', 'org'])
    for (const query of queries.slice(0, 2)) {
      expect(query.sql).toContain('"finished_at" is null')
      expect(query.sql).not.toContain('partition_index')
    }
    expect(queries[2].sql).toContain('partition_index is null and partition_count is null')
    expect(queries[2].sql).toContain('status =')
    expect(queries[2].parameters).toEqual([17, 'search:reindex:fulltext', 'tenant', 'org', 'reindexing:current'])
  })
})
