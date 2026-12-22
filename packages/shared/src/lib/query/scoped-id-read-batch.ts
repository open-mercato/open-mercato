import { AsyncResource } from 'node:async_hooks'
import { sql, type OperationNodeSource, type QueryExecutorProvider } from 'kysely'
import { currentDatabaseReadVisibilityKey, isDatabaseRuntimeEnabled } from '../db/runtime'
import { reportTelemetryError } from '../telemetry/runtime'

export type ScopedIdRead = (
  executor: QueryExecutorProvider,
  statement: OperationNodeSource,
  column: string,
  readDirectly: () => Promise<string[]>,
) => Promise<string[]>

type PendingIdRead = {
  projection: ReturnType<typeof sql>
  readDirectly: () => Promise<string[]>
  resolve: (ids: string[]) => void
  reject: (error: unknown) => void
}

type IdReadGroup = {
  reads: PendingIdRead[]
  execute: () => Promise<void>
}

const MAX_PROJECTIONS = 16
const MAX_PARAMETERS = 60_000

function settleDirectRead(read: PendingIdRead): Promise<void> {
  return Promise.resolve().then(read.readDirectly).then(read.resolve, read.reject)
}

async function executeIdReadGroup(executor: QueryExecutorProvider, reads: PendingIdRead[]): Promise<void> {
  let chunk: PendingIdRead[] = []
  let parameterCount = 0
  const flush = async (group: PendingIdRead[]) => {
    if (group.length === 1) {
      await settleDirectRead(group[0])
      return
    }
    try {
      const columns = group.map((read, index) => sql`${read.projection} as ${sql.ref(`ids_${index}`)}`)
      const { rows } = await sql<Record<string, string[]>>`select ${sql.join(columns)}`.execute(executor)
      group.forEach((read, index) => read.resolve(rows[0][`ids_${index}`]))
    } catch (error) {
      reportTelemetryError(error, { module: 'query_engine', code: 'query_engine.scoped_id_batch_failed' })
      await Promise.all(group.map(settleDirectRead))
    }
  }
  for (const read of reads) {
    let count: number
    try {
      count = read.projection.compile(executor).parameters.length
    } catch (error) {
      reportTelemetryError(error, { module: 'query_engine', code: 'query_engine.scoped_id_batch_prepare_failed' })
      await settleDirectRead(read)
      continue
    }
    if (chunk.length >= MAX_PROJECTIONS || (chunk.length > 0 && parameterCount + count > MAX_PARAMETERS)) {
      await flush(chunk)
      chunk = []
      parameterCount = 0
    }
    chunk.push(read)
    parameterCount += count
  }
  if (chunk.length > 0) await flush(chunk)
}

type IdReadTask<T> = (readIds: ScopedIdRead) => Promise<T>

/** @internal Run bounded groups of independent readers of one request on their scoped executors. */
export async function runScopedIdReadBatch<T>(tasks: readonly IdReadTask<T>[]): Promise<T[]> {
  const results: T[] = []
  for (let first = 0; first < tasks.length; first += MAX_PROJECTIONS) {
    results.push(...await runReadGroup(tasks.slice(first, first + MAX_PROJECTIONS)))
  }
  return results
}

async function runReadGroup<T>(tasks: readonly IdReadTask<T>[]): Promise<T[]> {
  const active = new Set(tasks.keys())
  const waiting = new Set<number>()
  let groups = new Map<QueryExecutorProvider, Map<string, IdReadGroup>>()

  const flushWhenReady = () => {
    if (waiting.size === 0 || waiting.size !== active.size) return
    const ready = groups
    groups = new Map()
    waiting.clear()
    for (const byVisibility of ready.values()) {
      for (const group of byVisibility.values()) {
        void group.execute().catch((error: unknown) => group.reads.forEach((read) => read.reject(error)))
      }
    }
  }

  const results = await Promise.allSettled(tasks.map(async (task, index) => {
    try {
      return await task((executor, statement, column, readDirectly) => {
        const visibility = isDatabaseRuntimeEnabled() ? currentDatabaseReadVisibilityKey(executor) : ''
        if (visibility === undefined || tasks.length < 2 || ('isTransaction' in executor && executor.isTransaction === true)) {
          return readDirectly()
        }
        return new Promise((resolve, reject) => {
          const byVisibility = groups.get(executor) ?? new Map<string, IdReadGroup>()
          groups.set(executor, byVisibility)
          let group = byVisibility.get(visibility)
          if (!group) {
            const reads: PendingIdRead[] = []
            group = { reads, execute: AsyncResource.bind(() => executeIdReadGroup(executor, reads)) }
            byVisibility.set(visibility, group)
          }
          const order = column === 'id' ? sql` order by scoped_ids.id` : sql``
          const projection = sql`array(select ${sql.ref(column)}::text from (${statement}) as scoped_ids${order})`
          group.reads.push({ projection, readDirectly: AsyncResource.bind(readDirectly), resolve, reject })
          waiting.add(index)
          flushWhenReady()
        })
      })
    } finally {
      active.delete(index)
      flushWhenReady()
    }
  }))
  return results.map((result) => {
    if (result.status === 'rejected') throw result.reason
    return result.value
  })
}
