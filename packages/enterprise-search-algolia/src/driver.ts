import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import type { algoliasearch } from 'algoliasearch'
import {
  requireEnterpriseSearch,
  sanitizeIndexSegment,
  scrubSearchProviderError,
} from '@open-mercato/enterprise-search-kit'
import {
  FulltextProviderError,
  type FullTextSearchDriver,
  type FullTextSearchDocument,
  type FullTextSearchHit,
} from '@open-mercato/shared/lib/search/fulltext-provider'
import type { AlgoliaSettings } from './index'
import { assertScopeId, objectId, searchScope, toAlgoliaRecord, toHit, type AlgoliaRecord } from './record'

type Client = Pick<ReturnType<typeof algoliasearch>,
  'browse' | 'clearObjects' | 'deleteBy' | 'deleteIndex' | 'deleteObject' | 'getObjects' | 'getTask'
  | 'listIndices' | 'saveObjects' | 'searchSingleIndex' | 'setSettings'>
type ClientFactory = (appId: string, key: string, options: { timeouts: {
  connect: number
  read: number
  write: number
} }) => Client

const batchSize = 100
const browseLimit = 1000

export function buildAlgoliaDriver(settings: AlgoliaSettings, createClient: ClientFactory): FullTextSearchDriver {
  requireEnterpriseSearch()
  const { appId, apiKey, searchApiKey, indexPrefix, maxRecordBytes, timeoutMs, waitForTasks } = settings
  const transport = { timeouts: { connect: Math.min(timeoutMs, 2000), read: timeoutMs, write: timeoutMs } }
  const admin = createClient(appId, apiKey, transport)
  const reader = searchApiKey ? createClient(appId, searchApiKey, transport) : admin
  const initialization = new Map<string, Promise<void>>()

  function tenantIndex(tenantId: string) {
    assertScopeId(tenantId)
    return `${indexPrefix}_${sanitizeIndexSegment(tenantId)}`
  }

  function timeoutError() {
    return new FulltextProviderError('timeout', { retryable: true })
  }

  async function request<Result>(operation: () => Promise<Result>, missing: Result, budget?: number): Promise<Result>
  async function request<Result>(operation: () => Promise<Result>): Promise<Result>
  async function request<Result>(operation: () => Promise<Result>, ...options: [Result, number?] | []): Promise<Result> {
    const budget = options[1] ?? timeoutMs
    if (budget <= 0) throw timeoutError()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        operation(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(timeoutError()), Math.ceil(budget))
        }),
      ])
    } catch (error) {
      const status = error && typeof error === 'object'
        ? Reflect.get(error, 'status') ?? Reflect.get(error, 'statusCode')
        : undefined
      if (options.length && status === 404) return options[0]
      throw scrubSearchProviderError(typeof status === 'number' ? { statusCode: status } : error)
    } finally {
      clearTimeout(timer)
    }
  }

  async function waitForTask(indexName: string, taskID: number) {
    const deadline = performance.now() + timeoutMs
    while (true) {
      const remaining = deadline - performance.now()
      const task = await request(() => admin.getTask({ indexName, taskID }), null, remaining)
      if (task?.status === 'published') return
      const pause = Math.min(250, deadline - performance.now())
      if (pause <= 0) throw timeoutError()
      await delay(pause)
    }
  }

  async function configureIndex(indexName: string) {
    const task = await request(() => admin.setSettings({
      indexName,
      indexSettings: {
        searchableAttributes: ['search_text'],
        attributesForFaceting: ['_entityId', 'filterOnly(_organizationId)'],
        unretrievableAttributes: [],
        attributesToHighlight: [],
        attributesToSnippet: [],
      },
    }))
    await waitForTask(indexName, task.taskID)
  }

  function initialize(indexName: string, configure: () => Promise<void>) {
    const pending = configure().catch((error: unknown) => {
      if (initialization.get(indexName) === pending) initialization.delete(indexName)
      throw error
    })
    initialization.set(indexName, pending)
    return pending
  }

  function ensureIndex(indexName: string) {
    return initialization.get(indexName) ?? initialize(indexName, () => configureIndex(indexName))
  }

  async function bulkIndex(docs: FullTextSearchDocument[]) {
    const groups = new Map<string, AlgoliaRecord[]>()
    for (const doc of docs) {
      const indexName = tenantIndex(doc.tenantId)
      const record = toAlgoliaRecord(doc, maxRecordBytes)
      const records = groups.get(indexName)
      if (records) records.push(record)
      else groups.set(indexName, [record])
    }

    for (const [indexName, records] of groups) {
      await ensureIndex(indexName)
      for (let offset = 0; offset < records.length; offset += batchSize) {
        const batch = records.slice(offset, offset + batchSize)
        const tasks = await request(() => admin.saveObjects({ indexName, objects: batch, batchSize }))
        const objectIDs = new Set(tasks.flatMap((task) => task.objectIDs))
        if (batch.some((record) => !objectIDs.has(record.objectID))) {
          throw new FulltextProviderError('partial_failure', { retryable: true })
        }
        if (waitForTasks) {
          for (const task of tasks) await waitForTask(indexName, task.taskID)
        }
      }
    }
  }

  async function deleteRecord(recordId: string, tenantId: string, wait: boolean) {
    const indexName = tenantIndex(tenantId)
    const objectID = objectId(recordId)
    const task = await request(() => admin.deleteObject({ indexName, objectID }), null)
    if (task && wait) await waitForTask(indexName, task.taskID)
  }

  async function deleteByScope(tenantId: string, organizationId?: string | null, entityId?: FullTextSearchDocument['entityId']) {
    const indexName = tenantIndex(tenantId)
    const { filters } = searchScope({ tenantId, organizationId, entityTypes: entityId == null ? [] : [entityId] })
    if (!filters) throw new FulltextProviderError('unsupported_operation', { retryable: false })
    const task = await request(() => admin.deleteBy({ indexName, deleteByParams: { filters } }), null)
    if (task) await waitForTask(indexName, task.taskID)
  }

  const listPage: NonNullable<FullTextSearchDriver['listDocumentIdsPage']> = async (entityId, tenantId, options) => {
    const indexName = tenantIndex(tenantId)
    assertScopeId(entityId)
    const scope = searchScope({ tenantId, organizationId: options?.organizationId, entityTypes: [entityId] })
    const limit = Math.min(browseLimit, Math.max(0, options?.limit ?? 20))
    if (limit === 0) return { ids: [], nextCursor: null }
    const cursor = options?.cursor
    const response = await request(() => admin.browse<AlgoliaRecord>({
      indexName,
      browseParams: cursor ? { cursor } : {
        filters: scope.filters,
        hitsPerPage: limit,
        attributesToRetrieve: ['objectID', '_tenantId', '_entityId', '_organizationId'],
      },
    }), null)
    if (response?.cursor && response.cursor === cursor) {
      throw new FulltextProviderError('unavailable', { retryable: true })
    }
    return {
      ids: response?.hits.filter(scope.matches).map(({ objectID }) => objectID) ?? [],
      nextCursor: response?.cursor || null,
    }
  }

  async function ensureReady() {
    await request(() => admin.listIndices({ page: 0, hitsPerPage: 1 }))
  }

  return {
    id: 'open-mercato/algolia',
    ensureReady,
    async isHealthy() {
      try {
        await ensureReady()
        return true
      } catch (error) {
        if (error instanceof FulltextProviderError && (error.code === 'auth_failed' || error.code === 'timeout')) {
          throw error
        }
        return false
      }
    },
    async search(query, options) {
      const indexName = tenantIndex(options.tenantId)
      const scope = searchScope(options)
      const length = Math.min(browseLimit, Math.max(0, options.limit ?? 20))
      const offset = Math.max(0, options.offset ?? 0)
      if (scope.empty || length === 0) return []
      const response = await request(() => reader.searchSingleIndex<AlgoliaRecord>({
        indexName,
        searchParams: { query, filters: scope.filters, offset, length, enableRules: false },
      }), null)
      return response?.hits.flatMap((record, position) => scope.matches(record)
        ? [toHit(record, 1 / (1 + offset + position))]
        : []) ?? []
    },
    index: (doc) => bulkIndex([doc]),
    bulkIndex,
    delete: (recordId, tenantId) => deleteRecord(recordId, tenantId, false),
    deleteAndWait: (recordId, tenantId) => deleteRecord(recordId, tenantId, true),
    async purge(entityId, tenantId, organizationId) {
      assertScopeId(entityId)
      return deleteByScope(tenantId, organizationId, entityId)
    },
    async clearOrganization(tenantId, organizationId, entityId) {
      assertScopeId(organizationId)
      return deleteByScope(tenantId, organizationId, entityId)
    },
    async clearIndex(tenantId) {
      const indexName = tenantIndex(tenantId)
      await initialization.get(indexName)
      const task = await request(() => admin.clearObjects({ indexName }), null)
      if (task) await waitForTask(indexName, task.taskID)
    },
    async recreateIndex(tenantId) {
      const indexName = tenantIndex(tenantId)
      const prior = initialization.get(indexName)
      await initialize(indexName, async () => {
        await prior
        const task = await request(() => admin.deleteIndex({ indexName }), null)
        if (task) await waitForTask(indexName, task.taskID)
        await configureIndex(indexName)
      })
    },
    async getDocuments(ids, tenantId) {
      const indexName = tenantIndex(tenantId)
      const hits = new Map<string, FullTextSearchHit>()
      const wanted = new Set(ids.map(({ recordId, entityId }) => JSON.stringify([entityId, recordId])))
      const keys = [...new Set(ids.map(({ recordId }) => objectId(recordId)))]
      for (let offset = 0; offset < keys.length; offset += batchSize) {
        const requests = keys.slice(offset, offset + batchSize).map((objectID) => ({ indexName, objectID }))
        const response = await request(() => reader.getObjects<AlgoliaRecord | null>({ requests }), { results: [] })
        for (const record of response.results) {
          if (record?._tenantId === tenantId && wanted.has(JSON.stringify([record._entityId, record.objectID]))) {
            hits.set(`${record._entityId}:${record.objectID}`, toHit(record, 0))
          }
        }
      }
      return hits
    },
    listDocumentIdsPage: listPage,
    async listDocumentIds(entityId, tenantId, options) {
      const limit = Math.max(0, options?.limit ?? 20)
      let skip = Math.max(0, options?.offset ?? 0)
      const ids: string[] = []
      const cursors = new Set<string>()
      let cursor: string | null = null
      while (ids.length < limit) {
        const page = await listPage(entityId, tenantId, {
          cursor,
          limit: Math.min(browseLimit, skip + limit - ids.length),
          organizationId: options?.organizationId,
        })
        ids.push(...page.ids.slice(skip, skip + limit - ids.length))
        skip = Math.max(0, skip - page.ids.length)
        cursor = page.nextCursor
        if (!cursor) break
        if (cursors.has(cursor)) throw new FulltextProviderError('unavailable', { retryable: true })
        cursors.add(cursor)
      }
      return ids
    },
    async getIndexStats(tenantId) {
      const indexName = tenantIndex(tenantId)
      for (let page = 0; ; page++) {
        const response = await request(() => admin.listIndices({ page, hitsPerPage: 100 }))
        const index = response.items.find(({ name }) => name === indexName)
        if (index) {
          return { numberOfDocuments: index.entries, isIndexing: index.pendingTask, fieldDistribution: {} }
        }
        if (page + 1 >= (response.nbPages ?? 1)) return null
      }
    },
    async getEntityCounts(tenantId) {
      const indexName = tenantIndex(tenantId)
      const response = await request(() => reader.searchSingleIndex({
        indexName,
        searchParams: { query: '', hitsPerPage: 0, facets: ['_entityId'], maxValuesPerFacet: 1000, enableRules: false },
      }), null)
      return response ? response.facets?._entityId ?? {} : null
    },
  }
}
