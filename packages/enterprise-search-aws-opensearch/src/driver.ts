import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import {
  projectSearchDocument,
  requireEnterpriseSearch,
  resolveOrganizationScope,
  sanitizeIndexSegment,
  scrubSearchProviderError,
} from '@open-mercato/enterprise-search-kit'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  FulltextProviderError,
  type FullTextSearchDocument,
  type FullTextSearchDriver,
  type FullTextSearchHit,
  type FullTextSearchQuery,
} from '@open-mercato/shared/lib/search/fulltext-provider'
import type { Settings } from './settings'

type Request = {
  method: 'GET' | 'HEAD' | 'PUT' | 'POST' | 'DELETE'
  path: string
  body?: object | string
  querystring?: Record<string, string>
  headers?: Record<string, string>
}
type Transport = (request: Request, timeout: number) => Promise<unknown>
type Source = {
  record_id: string
  _entityId: FullTextSearchHit['entityId']
  _organizationId: string | null
  _presenter?: FullTextSearchHit['presenter']
  _url?: string
  _links?: FullTextSearchHit['links']
}
type Hit = {
  _id: string
  _index: string
  _source?: Source
  _score?: number
  _seq_no?: number
  _primary_term?: number
  sort?: [string]
}
type SearchResponse = {
  hits: { hits: Hit[] }
  timed_out?: boolean
  _shards?: { failed: number }
}
const batchSize = 250
const cursorSchema = z.strictObject({
  scope: z.string(),
  pit: z.string().min(1),
  after: z.tuple([z.string()]),
})
type Cursor = z.infer<typeof cursorSchema>

function failure(code: FulltextProviderError['code'], retryable = false) {
  return new FulltextProviderError(code, { retryable })
}

function scopedQuery(entityTypes: string[] | undefined, organizationId?: string | null, organizationIds?: string[] | null) {
  const orgScope = resolveOrganizationScope(organizationId, organizationIds)
  const orgFilter = orgScope.empty
    ? [{ match_none: {} }]
    : orgScope.organizationIds
      ? [organizationId?.trim()
        ? { term: { _organizationId: orgScope.organizationIds[0] } }
        : { terms: { _organizationId: orgScope.organizationIds } }]
      : []
  const filter = [
    ...(entityTypes?.length ? [{ terms: { _entityId: entityTypes } }] : []),
    ...orgFilter,
  ]
  return { bool: { filter } }
}

function toHit(source: Source, score = 0): FullTextSearchHit {
  return {
    recordId: source.record_id,
    entityId: source._entityId,
    organizationId: source._organizationId,
    score: score > 0 ? score / (score + 1) : 0,
    presenter: source._presenter,
    url: source._url,
    links: source._links,
  }
}

function validateRecordId(recordId: string) {
  if (!recordId || Buffer.byteLength(recordId) > 512) throw failure('invalid_settings')
}

export function createDriver(settings: Settings, transport: Transport): FullTextSearchDriver {
  requireEnterpriseSearch()
  const managed = settings.mode === 'managed'
  const cursorKey = randomBytes(32)

  function indexName(tenantId: string) {
    if (!tenantId?.trim()) throw failure('invalid_settings')
    return `${settings.indexPrefix}_${sanitizeIndexSegment(tenantId)}`
  }

  async function request<Result>(
    params: Request,
    options?: { missing?: boolean; deadline?: number; indexCreation?: boolean },
  ): Promise<Result | null> {
    const timeout = options?.deadline === undefined ? settings.timeoutMs : options.deadline - Date.now()
    if (timeout <= 0) throw failure('timeout', true)
    try {
      return await transport(params, timeout) as Result
    } catch (error) {
      const status = (error as { statusCode?: number } | null)?.statusCode
      if (options?.missing && status === 404) return null
      const response = error as { body?: { error?: { type?: string } } } | null
      if (options?.indexCreation && response?.body?.error?.type === 'resource_already_exists_exception') return null
      if ((error as { name?: string } | null)?.name === 'TimeoutError') throw failure('timeout', true)
      if ((error as { name?: string } | null)?.name === 'CredentialsProviderError') throw failure('auth_failed')
      throw scrubSearchProviderError(error)
    }
  }

  async function ensureIndex(index: string) {
    const exists = await request<boolean>({ method: 'HEAD', path: `/${index}` }, { missing: true })
    if (exists === true) return
    const indexSettings = {
      ...(settings.shards !== undefined && { number_of_shards: settings.shards }),
      ...(settings.replicas !== undefined && { number_of_replicas: settings.replicas }),
    }
    const body = {
      ...(managed && Object.keys(indexSettings).length > 0 ? { settings: indexSettings } : {}),
      mappings: {
        dynamic: 'strict',
        properties: {
          record_id: { type: 'keyword' },
          _entityId: { type: 'keyword' },
          _organizationId: { type: 'keyword' },
          _indexedAt: { type: 'date' },
          search_text: { type: 'text', analyzer: 'standard' },
          ...(managed ? { fields: { type: 'flat_object' } } : {}),
          _presenter: { type: 'object', enabled: false },
          _url: { type: 'keyword', index: false, doc_values: false },
          _links: { type: 'object', enabled: false },
        },
      },
    }
    await request({ method: 'PUT', path: `/${index}`, body }, { indexCreation: true })
  }

  async function bulk(index: string, operation: 'index' | 'delete', actions: object[], count: number, wait = false, deadline?: number) {
    const response = await request<{ items: Record<string, { status: number }>[] }>({
      method: managed ? 'PUT' : 'POST',
      path: `/${index}/_bulk`,
      body: actions.map((action) => JSON.stringify(action)).join('\n') + '\n',
      headers: { 'content-type': 'application/x-ndjson' },
      querystring: managed ? { refresh: wait ? 'wait_for' : settings.refresh ?? 'false' } : undefined,
    }, { missing: operation === 'delete', deadline })
    if (!response) {
      if (operation === 'delete') return
      throw failure('partial_failure', true)
    }
    if (!Array.isArray(response.items) || response.items.length !== count) throw failure('partial_failure', true)
    const failed = response.items.map((item) => item[operation]?.status ?? 0)
      .filter((status) => !(status >= 200 && status < 300) && !(operation === 'delete' && status === 404))
    if (failed.length) throw failure('partial_failure', failed.every((status) => status === 409 || status === 429 || status >= 500))
  }

  async function bulkIndex(documents: FullTextSearchDocument[]) {
    const groups = new Map<string, FullTextSearchDocument[]>()
    for (const doc of documents) {
      validateRecordId(doc.recordId)
      const index = indexName(doc.tenantId)
      const group = groups.get(index) ?? []
      group.push(doc)
      groups.set(index, group)
    }
    for (const [index, group] of groups) {
      await ensureIndex(index)
      for (let start = 0; start < group.length; start += batchSize) {
        const batch = group.slice(start, start + batchSize)
        const actions = batch.flatMap((document) => {
          const doc = projectSearchDocument(document)
          return [{ index: { _id: doc.recordId } }, {
            record_id: doc.recordId,
            _entityId: doc.entityId,
            _organizationId: doc.organizationId,
            _indexedAt: doc.indexedAt,
            search_text: doc.searchText,
            ...(managed ? { fields: doc.fields } : {}),
            _presenter: doc.presenter,
            _url: doc.url,
            _links: doc.links,
          }]
        })
        await bulk(index, 'index', actions, batch.length)
      }
    }
  }

  async function deleteDocument(recordId: string, tenantId: string, wait = false) {
    validateRecordId(recordId)
    await bulk(indexName(tenantId), 'delete', [{ delete: { _id: recordId } }], 1, wait)
  }

  async function searchPage<Result extends SearchResponse = SearchResponse>(path: string, body: object, options?: { missing?: boolean; deadline?: number }) {
    const result = await request<Result>({ method: 'POST', path, body }, options)
    if (result?.timed_out) throw failure('timeout', true)
    if (result?._shards?.failed) throw failure('partial_failure', true)
    return result
  }

  function sign(payload: string) {
    return createHmac('sha256', cursorKey).update(payload).digest()
  }

  function encodeCursor(cursor: Cursor) {
    const payload = Buffer.from(JSON.stringify(cursor)).toString('base64url')
    return `${payload}.${sign(payload).toString('base64url')}`
  }

  function decodeCursor(token: string, scope: string): Cursor {
    try {
      const [payload, signature, extra] = token.split('.')
      if (!payload || !signature || extra !== undefined) throw failure('invalid_settings')
      const actual = Buffer.from(signature, 'base64url')
      const expected = sign(payload)
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw failure('invalid_settings')
      const cursor = cursorSchema.parse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')))
      if (cursor.scope !== scope) throw failure('invalid_settings')
      return cursor
    } catch {
      throw failure('invalid_settings')
    }
  }

  async function closePit(pit: string) {
    try {
      await request({ method: 'DELETE', path: '/_search/point_in_time', body: { pit_id: [pit] } }, { missing: true })
    } catch (error) {
      // The short keep-alive bounds resource retention when the close request fails.
      getTelemetryRuntime()?.reportError(scrubSearchProviderError(error), {
        module: 'search',
        code: 'search.opensearch_close_pit_failed',
      })
    }
  }

  async function openPit(index: string, deadline?: number) {
    const opened = await request<{ pit_id: string; _shards?: { failed: number } }>({
      method: 'POST', path: `/${index}/_search/point_in_time`, querystring: { keep_alive: '1m' },
    }, { missing: true, deadline })
    if (opened === null) {
      const exists = await request<boolean>({ method: 'HEAD', path: `/${index}` }, { missing: true, deadline })
      if (exists === true) throw failure('unavailable', true)
      return undefined
    }
    if (opened._shards?.failed) {
      if (opened.pit_id) await closePit(opened.pit_id)
      throw failure('partial_failure', true)
    }
    if (!opened.pit_id) throw failure('partial_failure', true)
    return opened.pit_id
  }

  async function scan(index: string, query: object, size: number, cursor?: Cursor, deadline?: number, sequenceNumbers = false) {
    const pit = cursor?.pit ?? await openPit(index, deadline)
    if (!pit) return { hits: [], next: null }
    try {
      const result = await searchPage('/_search', {
        query, size, pit: { id: pit, keep_alive: '1m' }, sort: [{ record_id: 'asc' }],
        search_after: cursor?.after, _source: false, track_total_hits: false,
        ...(sequenceNumbers ? { seq_no_primary_term: true } : {}),
      }, { deadline })
      const hits = result?.hits.hits ?? []
      if (hits.some((hit) => hit._index !== index || !hit._id)) throw failure('partial_failure')
      if (hits.length === size) {
        const after = hits.at(-1)?.sort
        if (!after || after.length !== 1 || typeof after[0] !== 'string' || after[0] === cursor?.after[0]) {
          throw failure('partial_failure', true)
        }
        return { hits, next: { pit, after } }
      }
      await closePit(pit)
      return { hits, next: null }
    } catch (error) {
      await closePit(pit)
      throw error
    }
  }

  async function purgeByScope(tenantId: string, entityId?: string, organizationId?: string | null) {
    if ((entityId !== undefined && !entityId.trim()) || (organizationId != null && !organizationId.trim())
      || (!entityId && !organizationId)) throw failure('invalid_settings')
    const query = scopedQuery(entityId ? [entityId] : undefined, organizationId)
    await deleteMatching(indexName(tenantId), query)
  }

  async function deleteMatching(index: string, query: object) {
    if (managed) {
      const result = await request<{ timed_out: boolean; failures: unknown[]; version_conflicts: number }>({
        method: 'POST', path: `/${index}/_delete_by_query`, body: { query },
      }, { missing: true })
      if (result?.timed_out) throw failure('timeout', true)
      if (result && (result.failures?.length || result.version_conflicts)) throw failure('partial_failure', true)
      if (result) await request({ method: 'GET', path: `/${index}/_refresh` }, { missing: true })
      return
    }
    if (!settings.allowServerlessScanPurge) throw failure('unsupported_operation')
    const deadline = Date.now() + settings.timeoutMs
    let cursor: Cursor | undefined
    try {
      do {
        const page = await scan(index, query, batchSize, cursor, deadline, true)
        cursor = page.next ? { ...page.next, scope: index } : undefined
        if (!page.hits.length) break
        const actions = page.hits.map((hit) => {
          if (!Number.isInteger(hit._seq_no) || !Number.isInteger(hit._primary_term)) throw failure('partial_failure')
          return { delete: { _id: hit._id, if_seq_no: hit._seq_no, if_primary_term: hit._primary_term } }
        })
        await bulk(index, 'delete', actions, page.hits.length, false, deadline)
      } while (cursor)
    } finally {
      if (cursor) await closePit(cursor.pit)
    }
  }

  const driver: FullTextSearchDriver = {
    id: 'open-mercato/aws-opensearch',
    async ensureReady() {
      // Tenant indexes are created lazily on the first write.
    },
    async isHealthy() {
      try {
        if (managed) {
          const exists = await request<boolean>({ method: 'HEAD', path: '/' })
          return exists !== false && exists !== null
        }
        await request({ method: 'GET', path: `/_cat/indices/${settings.indexPrefix}_*` })
        return true
      } catch (error) {
        if (error instanceof FulltextProviderError && (error.code === 'auth_failed' || error.code === 'timeout')) {
          throw error
        }
        return false
      }
    },
    async search(query: string, options: FullTextSearchQuery) {
      if (resolveOrganizationScope(options.organizationId, options.organizationIds).empty) return []
      const filter = scopedQuery(options.entityTypes, options.organizationId, options.organizationIds)
      const result = await searchPage(`/${indexName(options.tenantId)}/_search`, {
        query: { bool: { ...filter.bool, must: [{ multi_match: {
          query, fields: ['search_text'], fuzziness: 'AUTO', prefix_length: 1,
        } }] } },
        size: options.limit ?? 20,
        from: options.offset ?? 0,
      }, { missing: true })
      return (result?.hits.hits ?? []).flatMap((hit) => hit._source ? [toHit(hit._source, hit._score)] : [])
    },
    index: (document) => bulkIndex([document]),
    bulkIndex,
    delete: deleteDocument,
    ...(managed ? { deleteAndWait: (recordId: string, tenantId: string) => deleteDocument(recordId, tenantId, true) } : {}),
    purge: (entityId, tenantId, organizationId) => purgeByScope(tenantId, entityId, organizationId),
    clearOrganization: (tenantId, organizationId, entityId) => purgeByScope(tenantId, entityId, organizationId),
    clearIndex: (tenantId) => deleteMatching(indexName(tenantId), { match_all: {} }),
    recreateIndex: recreate,
    async getDocuments(ids, tenantId) {
      const index = indexName(tenantId)
      const requested = new Set(ids.map(({ entityId, recordId }) => `${entityId}:${recordId}`))
      const recordIds = [...new Set(ids.map(({ recordId }) => recordId))]
      const documents = new Map<string, FullTextSearchHit>()
      for (let start = 0; start < recordIds.length; start += batchSize) {
        const batch = recordIds.slice(start, start + batchSize)
        const hits = managed
          ? (await request<{ docs: (Hit & { error?: unknown })[] }>({
            method: 'POST', path: `/${index}/_mget`, body: { ids: batch },
          }, { missing: true }))?.docs
          : (await searchPage(`/${index}/_search`, {
            size: batch.length, query: { ids: { values: batch } },
          }, { missing: true }))?.hits.hits
        for (const hit of hits ?? []) {
          if ('error' in hit && hit.error) throw failure('partial_failure', true)
          if (!hit._source) continue
          const key = `${hit._source._entityId}:${hit._source.record_id}`
          if (requested.has(key)) documents.set(key, toHit(hit._source))
        }
      }
      return documents
    },
    async listDocumentIdsPage(entityId, tenantId, options) {
      if (!entityId?.trim()) throw failure('invalid_settings')
      const index = indexName(tenantId)
      const organizationId = options?.organizationId?.trim() || null
      const scope = JSON.stringify([index, entityId, organizationId])
      const cursor = options?.cursor ? decodeCursor(options.cursor, scope) : undefined
      const size = Math.max(1, Math.min(batchSize, options?.limit ?? batchSize))
      const page = await scan(index, scopedQuery([entityId], organizationId), size, cursor)
      return { ids: page.hits.map((hit) => hit._id), nextCursor: page.next ? encodeCursor({ ...page.next, scope }) : null }
    },
    async listDocumentIds(entityId, tenantId, options) {
      if (!entityId?.trim()) throw failure('invalid_settings')
      const index = indexName(tenantId)
      const ids: string[] = []
      const offset = Math.max(0, options?.offset ?? 0)
      const limit = options?.limit ?? Infinity
      const query = scopedQuery([entityId], options?.organizationId)
      let cursor: Cursor | undefined
      let seen = 0
      try {
        while (ids.length < limit) {
          const page = await scan(index, query, batchSize, cursor)
          cursor = page.next ? { ...page.next, scope: index } : undefined
          ids.push(...page.hits.slice(Math.max(0, offset - seen)).map((hit) => hit._id))
          seen += page.hits.length
          if (!cursor) break
        }
        return ids.slice(0, limit)
      } finally {
        if (cursor) await closePit(cursor.pit)
      }
    },
    async getIndexStats(tenantId) {
      const result = await request<{ count: number; _shards?: { failed: number } }>({
        method: 'GET', path: `/${indexName(tenantId)}/_count`,
      }, { missing: true })
      if (result?._shards?.failed) throw failure('partial_failure', true)
      return result ? { numberOfDocuments: result.count, isIndexing: false, fieldDistribution: {} } : null
    },
    async getEntityCounts(tenantId) {
      const result = await searchPage<SearchResponse & { aggregations: {
        entities: { buckets: { key: string; doc_count: number }[]; sum_other_doc_count: number }
      } }>(`/${indexName(tenantId)}/_search`, {
        size: 0, aggs: { entities: { terms: { field: '_entityId', size: 10_000 } } },
      }, { missing: true })
      if (!result) return null
      const entities = result.aggregations.entities
      if (entities.sum_other_doc_count > 0) throw failure('partial_failure')
      return Object.fromEntries(entities.buckets.map(({ key, doc_count }) => [key, doc_count]))
    },
  }

  async function recreate(tenantId: string) {
    const index = indexName(tenantId)
    await request({ method: 'DELETE', path: `/${index}` }, { missing: true })
    await ensureIndex(index)
  }

  return driver
}
