import {
  type CompiledQuery,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'
import {
  acquireReindexLock,
  claimReindexBatch,
  clearReindexLock,
  getActiveReindexLock,
  getReindexLockStatus,
  setReindexLockTotal,
} from '../modules/search/lib/reindex-lock'

jest.mock('@open-mercato/core/modules/query_index/lib/jobs', () => ({}))

function recordingDatabase() {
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
  return { queries, db }
}

describe('delayed reindex batches', () => {
  const generation = 'reindexing:waiting'
  function delayedRun(retired: boolean) {
    const { queries, db } = recordingDatabase()
    const heartbeat = new Date(Date.now() - 60_000)
    const lock = {
      id: 'lock', status: generation, organization_id: 'org', heartbeat_at: heartbeat, started_at: heartbeat,
      processed_count: 0, total_count: 2,
    }
    let active = true
    const connection = db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async () => {
        const query = queries.at(-1)?.sql ?? ''
        if (query.startsWith('update') && query.includes('heartbeat_at <')) {
          active = !retired
          return { rows: [], numAffectedRows: retired ? 1n : 0n }
        }
        return { rows: [{ ...lock, generation, active }] }
      },
    })
    return { queries, connection }
  }

  it.each(['vector', 'fulltext'] as const)('leaves a delayed %s worker its generation after a settings read', async (type) => {
    const { connection, queries } = delayedRun(true)
    expect(await getReindexLockStatus(connection, 'tenant', { type })).toBeNull()
    expect(await getActiveReindexLock(connection, 'tenant', type, 'org')).toBe(generation)
    expect(queries).toHaveLength(2)
  })

  it.each([true, false])('only replaces a stale run if its heartbeat has not advanced (retired=%s)', async (retired) => {
    const { connection, queries } = delayedRun(retired)
    const result = await acquireReindexLock(connection, {
      type: 'vector', action: 'reindex:all', tenantId: 'tenant', organizationId: 'org', generation: 'reindexing:new',
    })
    expect(result.acquired).toBe(retired)
    expect(queries.some((query) => query.sql.startsWith('delete'))).toBe(retired)
  })
})

describe('claimReindexBatch', () => {
  it.each(['vector', 'fulltext'] as const)('scopes %s batch deduplication and cleanup to the same run', async (type) => {
    const { queries, db } = recordingDatabase()
    await claimReindexBatch(db, 'tenant', type, 'org', 'reindexing:current', 7, 42)
    await clearReindexLock(db, 'tenant', type, 'org', 'reindexing:current')

    const scope = [`search:reindex:${type}`, 'tenant', 'org', 'reindexing:current']
    expect(queries[0].parameters).toEqual([7, 42, 42, ...scope, 7])
    expect(queries[0].sql).toContain('and finished_at is null')
    expect(queries[0].sql).toContain('and not exists')
    expect(queries[0].sql).toContain('on conflict do nothing returning id')
    expect(queries[2].parameters).toEqual(scope)
    expect(queries[2].sql).toContain('partition_index is not null and partition_count is null')
  })
})

describe('setReindexLockTotal', () => {
  it('updates the active tenant or organization lock with the original call signatures', async () => {
    const { queries, db } = recordingDatabase()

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


describe('sibling organization reindex locks', () => {
  it.each([false, true])('retains the live lock when the stale sibling comes first=%s', async (staleFirst) => {
    const { queries, db } = recordingDatabase()
    const stale = { id: 'stale', status: 'reindexing:old', organization_id: 'old-org', heartbeat_at: new Date(0) }
    const live = { id: 'live', status: 'reindexing:new', organization_id: 'live-org', heartbeat_at: new Date() }
    const connection = db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async () => ({ rows: staleFirst ? [stale, live] : [live, stale] }),
    })
    expect(await getReindexLockStatus(connection, 'tenant', { type: 'vector' })).toMatchObject({ organizationId: 'live-org' })
    expect(queries[0].sql).toContain('partition_index is null and partition_count is null')
  })
})
