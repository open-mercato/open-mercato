import type { SearchClient, SearchIndexClient, IndexDocumentsResult } from '@azure/search-documents'
import {
  encodeAzureKey,
  projectSearchDocument,
  requireEnterpriseSearch,
  resolveOrganizationScope,
  sanitizeIndexSegment,
  scrubSearchProviderError,
} from '@open-mercato/enterprise-search-kit'
import {
  FulltextProviderError,
  type FullTextSearchDocument,
  type FullTextSearchDriver,
  type FullTextSearchHit,
  type FullTextSearchQuery,
} from '@open-mercato/shared/lib/search/fulltext-provider'
import { azureSearchIndex } from './schema'
import type { AzureSearchSettings } from './settings'

type AzureDocument = {
  id: string
  tenantId: string
  recordId: string
  entityId: FullTextSearchDocument['entityId']
  organizationId: string | null
  searchText: string
  presenterJson: string | null
  url: string | null
  linksJson: string | null
  indexedAt: string
}

type Scope = Pick<FullTextSearchQuery, 'tenantId' | 'organizationId' | 'organizationIds' | 'entityTypes'>
type KeyRow = Pick<AzureDocument, 'id' | 'recordId'>
const maxBatch = 1000
const maxPayloadBytes = 15 * 1024 * 1024
const idPattern = /^k-[A-Za-z0-9_-]+$/
const hitFields = ['tenantId', 'recordId', 'entityId', 'organizationId', 'presenterJson', 'url', 'linksJson'] as const
type HitRow = Pick<AzureDocument, typeof hitFields[number]>

function invalidSettings() {
  return new FulltextProviderError('invalid_settings', { retryable: false })
}

function partialFailure() {
  return new FulltextProviderError('partial_failure', { retryable: true })
}

function validateTenant(tenantId: string): void {
  if (!tenantId?.trim() || tenantId.includes(':')) throw invalidSettings()
}

function literal(value: string) {
  return `'${value.replace(/'/g, "''")}'`
}

function oneOf(field: string, values: readonly string[]): string {
  const delimiter = [',', '|', '~', '^', ';'].find((candidate) =>
    values.every((value) => !value.includes(candidate)),
  )
  if (!delimiter) return `(${values.map((value) => `${field} eq ${literal(value)}`).join(' or ')})`
  return `search.in(${field}, ${literal(values.join(delimiter))}, ${literal(delimiter)})`
}

function scopeFilter(options: Scope): string {
  validateTenant(options.tenantId)
  const filters = [`tenantId eq ${literal(options.tenantId)}`]
  if (options.entityTypes?.length) filters.push(oneOf('entityId', options.entityTypes))
  const orgScope = resolveOrganizationScope(options.organizationId, options.organizationIds)
  if (orgScope.empty) {
    filters.push('false')
  } else if (orgScope.organizationIds) {
    filters.push(
      orgScope.organizationIds.length === 1 && options.organizationId?.trim()
        ? `organizationId eq ${literal(orgScope.organizationIds[0])}`
        : oneOf('organizationId', orgScope.organizationIds),
    )
  }
  return filters.join(' and ')
}

function readJson<Value>(value: string | null): Value | undefined {
  if (!value) return undefined
  try {
    return JSON.parse(value) as Value
  } catch {
    return undefined
  }
}

function toHit(row: HitRow, score: number): FullTextSearchHit {
  return {
    recordId: row.recordId,
    entityId: row.entityId,
    organizationId: row.organizationId,
    score: score > 0 ? score / (score + 1) : 0,
    presenter: readJson<FullTextSearchHit['presenter']>(row.presenterJson),
    url: row.url ?? undefined,
    links: readJson<FullTextSearchHit['links']>(row.linksJson),
  }
}

function isStatus(error: unknown, status: number): boolean {
  return typeof error === 'object' && error !== null && Reflect.get(error, 'statusCode') === status
}

function assertBatch(result: IndexDocumentsResult, expectedKeys: Iterable<string>): void {
  const pending = new Set(expectedKeys)
  for (const item of result.results) {
    if (!item.succeeded || !pending.delete(item.key)) throw partialFailure()
  }
  if (pending.size) throw partialFailure()
}

function* uploadBatches(documents: Iterable<AzureDocument>) {
  let batch: AzureDocument[] = []
  let bytes = 16
  for (const doc of documents) {
    const size = Buffer.byteLength(JSON.stringify(doc)) + 40
    if (size + 16 > maxPayloadBytes) throw invalidSettings()
    if (batch.length === maxBatch || bytes + size > maxPayloadBytes) {
      yield batch
      batch = []
      bytes = 16
    }
    batch.push(doc)
    bytes += size
  }
  if (batch.length) yield batch
}

export async function createAzureAiSearchDriver(settings: AzureSearchSettings): Promise<FullTextSearchDriver> {
  requireEnterpriseSearch()
  const { SearchClient, SearchIndexClient, AzureKeyCredential } = await import('@azure/search-documents')
  const credential = settings.auth === 'api-key'
    ? new AzureKeyCredential(settings.apiKey)
    : new (await import('@azure/identity')).DefaultAzureCredential({
      managedIdentityClientId: settings.managedIdentityClientId,
    })
  const queryCredential = settings.auth === 'api-key' && settings.queryApiKey
    ? new AzureKeyCredential(settings.queryApiKey)
    : credential
  const sdkOptions = { retryOptions: { maxRetries: 2 } }
  const admin = new SearchIndexClient(settings.endpoint, credential, sdkOptions)
  const shared = settings.tenancyMode === 'shared-index'
  const sharedIndex = `${settings.indexPrefix}-documents`
  const probeIndex = shared ? sharedIndex : `${settings.indexPrefix}-health`
  const initializing = new Map<string, Promise<void>>()
  const initialized = new Set<string>()

  async function request<Result>(
    operation: (abortSignal: AbortSignal) => Promise<Result>,
    options: { missing: Result },
  ): Promise<Result>
  async function request<Result>(operation: (abortSignal: AbortSignal) => Promise<Result>): Promise<Result>
  async function request<Result>(
    operation: (abortSignal: AbortSignal) => Promise<Result>,
    options?: { missing: Result },
  ): Promise<Result> {
    const signal = AbortSignal.timeout(settings.timeoutMs)
    try {
      return await operation(signal)
    } catch (error) {
      if (signal.aborted) throw new FulltextProviderError('timeout', { retryable: true })
      if (options && isStatus(error, 404)) return options.missing
      throw scrubSearchProviderError(error)
    }
  }

  function indexName(tenantId: string): string {
    validateTenant(tenantId)
    if (shared) return sharedIndex
    const tenant = sanitizeIndexSegment(tenantId).replace(/-+/g, '-')
    return `${settings.indexPrefix}-${tenant}`
  }

  function key(recordId: string, tenantId: string): string {
    validateTenant(tenantId)
    const result = encodeAzureKey(recordId, shared ? tenantId : undefined)
    if (!recordId || result.length > 1024) throw invalidSettings()
    return result
  }

  async function ensureIndex(name: string, recreate = false): Promise<void> {
    if (!settings.autoCreateIndex) return
    const current = initializing.get(name)
    if (!recreate && (current || initialized.has(name))) return current

    const creation = request(async (abortSignal) => {
      if (recreate) {
        await current
        initialized.delete(name)
        try {
          await admin.deleteIndex(name, { abortSignal })
        } catch (error) {
          if (!isStatus(error, 404)) throw error
        }
      } else {
        try {
          await admin.getIndex(name, { abortSignal })
          initialized.add(name)
          return
        } catch (error) {
          if (!isStatus(error, 404)) throw error
        }
      }

      try {
        await admin.createIndex(azureSearchIndex(name), { abortSignal })
      } catch (error) {
        if (!isStatus(error, 409)) throw error
        await admin.getIndex(name, { abortSignal })
      }
      initialized.add(name)
    })
    initializing.set(name, creation)
    try {
      await creation
    } finally {
      if (initializing.get(name) === creation) initializing.delete(name)
    }
  }

  function searchClient(name: string, queryOnly = false): SearchClient<AzureDocument> {
    return new SearchClient<AzureDocument>(settings.endpoint, name, queryOnly ? queryCredential : credential, sdkOptions)
  }

  function tenantClient(tenantId: string, queryOnly = false) {
    return searchClient(indexName(tenantId), queryOnly)
  }

  async function probe(): Promise<void> {
    await request(async (abortSignal) => {
      if (!shared && settings.autoCreateIndex) {
        await admin.listIndexesNames({ abortSignal }).next()
      } else {
        await searchClient(probeIndex, true).getDocumentsCount({ abortSignal })
      }
    })
  }

  function prepareDocument(doc: FullTextSearchDocument): AzureDocument {
    const projected = projectSearchDocument(doc)
    return {
      id: key(doc.recordId, doc.tenantId),
      tenantId: projected.tenantId,
      recordId: projected.recordId,
      entityId: projected.entityId,
      organizationId: projected.organizationId,
      searchText: projected.searchText,
      presenterJson: projected.presenter ? JSON.stringify(projected.presenter) : null,
      url: projected.url ?? null,
      linksJson: projected.links ? JSON.stringify(projected.links) : null,
      indexedAt: projected.indexedAt,
    }
  }

  async function bulkIndex(documents: FullTextSearchDocument[]): Promise<void> {
    const indexes = new Map<string, Map<string, AzureDocument>>()
    for (const doc of documents) {
      const name = indexName(doc.tenantId)
      const projected = prepareDocument(doc)
      let pending = indexes.get(name)
      if (!pending) {
        pending = new Map()
        indexes.set(name, pending)
      }
      pending.set(projected.id, projected)
    }
    for (const [name, pending] of indexes) {
      await ensureIndex(name)
      const client = searchClient(name)
      for (const batch of uploadBatches(pending.values())) {
        await request(async (abortSignal) => {
          assertBatch(await client.mergeOrUploadDocuments(batch, { abortSignal, throwOnAnyFailure: false }),
            batch.map((doc) => doc.id))
        })
      }
    }
  }

  async function deleteKeys(client: SearchClient<AzureDocument>, keys: string[]) {
    await request(async (abortSignal) => {
      assertBatch(await client.deleteDocuments('id', keys, { abortSignal, throwOnAnyFailure: false }), keys)
    }, { missing: undefined })
  }

  async function deleteRecord(recordId: string, tenantId: string) {
    const id = key(recordId, tenantId)
    await deleteKeys(tenantClient(tenantId), [id])
  }

  async function scanPage(
    client: SearchClient<AzureDocument>, scope: Scope, cursor: string | null, limit: number,
  ): Promise<{ rows: KeyRow[]; nextCursor: string | null }> {
    if (cursor !== null && (!idPattern.test(cursor) || cursor.length > 1024)) throw invalidSettings()
    const filter = scopeFilter(scope) + (cursor ? ` and id gt ${literal(cursor)}` : '')
    return request(async (abortSignal) => {
      const result = await client.search('*', {
        filter, orderBy: ['id asc'], select: ['id', 'recordId'], top: limit, abortSignal,
      })
      const rows: KeyRow[] = []
      for await (const { document } of result.results) {
        if (document.id !== key(document.recordId, scope.tenantId) || document.id <= (rows.at(-1)?.id ?? cursor ?? '')) {
          throw partialFailure()
        }
        rows.push(document)
        if (rows.length === limit) break
      }
      return { rows, nextCursor: rows.length === limit ? rows[rows.length - 1].id : null }
    }, { missing: { rows: [], nextCursor: null } })
  }

  async function* scan(client: SearchClient<AzureDocument>, scope: Scope) {
    let cursor: string | null = null
    do {
      const page: Awaited<ReturnType<typeof scanPage>> = await scanPage(client, scope, cursor, maxBatch)
      yield page.rows
      cursor = page.nextCursor
    } while (cursor !== null)
  }

  async function removeScope(scope: Scope) {
    const client = tenantClient(scope.tenantId)
    for await (const rows of scan(client, scope)) {
      if (rows.length) await deleteKeys(client, rows.map(({ id }) => id))
    }
  }

  if (shared && settings.autoCreateIndex) await ensureIndex(sharedIndex)

  return {
    id: 'open-mercato/azure-ai-search',
    async ensureReady() {
      if (shared && settings.autoCreateIndex) await ensureIndex(sharedIndex)
      else await probe()
    },
    async isHealthy() {
      try {
        await probe()
        return true
      } catch (error) {
        if (error instanceof FulltextProviderError && (error.code === 'auth_failed' || error.code === 'timeout')) {
          throw error
        }
        return false
      }
    },
    async search(query, options) {
      validateTenant(options.tenantId)
      const offset = options.offset ?? 0
      const limit = Math.min(maxBatch, options.limit ?? 20)
      if (!Number.isInteger(offset) || offset < 0 || offset > 100_000 || !Number.isInteger(limit)) {
        throw invalidSettings()
      }
      if (limit <= 0 || resolveOrganizationScope(options.organizationId, options.organizationIds).empty) return []
      const filter = scopeFilter(options)
      const client = tenantClient(options.tenantId, true)
      return request(async (abortSignal) => {
        const response = await client.search(query, {
          filter, skip: offset, top: limit, select: [...hitFields], searchFields: ['searchText'], abortSignal,
        })
        const hits: FullTextSearchHit[] = []
        for await (const { document, score } of response.results) {
          if (document.tenantId === options.tenantId) hits.push(toHit(document, score))
          if (hits.length === limit) break
        }
        return hits
      }, { missing: [] })
    },
    index: (doc) => bulkIndex([doc]),
    bulkIndex,
    delete: deleteRecord,
    deleteAndWait: deleteRecord,
    purge: (entityId, tenantId, organizationId) => removeScope({ entityTypes: [entityId], tenantId, organizationId }),
    clearIndex: (tenantId) => removeScope({ tenantId }),
    clearOrganization: (tenantId, organizationId, entityId) =>
      removeScope({ tenantId, organizationId, entityTypes: entityId ? [entityId] : undefined }),
    async recreateIndex(tenantId) {
      if (shared || !settings.autoCreateIndex) throw new FulltextProviderError('unsupported_operation', { retryable: false })
      await ensureIndex(indexName(tenantId), true)
    },
    async listDocumentIdsPage(entityId, tenantId, options) {
      const limit = Math.min(maxBatch, options?.limit ?? maxBatch)
      if (!Number.isInteger(limit) || limit < 1) throw invalidSettings()
      const scope = { tenantId, entityTypes: [entityId], organizationId: options?.organizationId }
      const page = await scanPage(tenantClient(tenantId, true), scope, options?.cursor ?? null, limit)
      return { ids: page.rows.map(({ recordId }) => recordId), nextCursor: page.nextCursor }
    },
    async listDocumentIds(entityId, tenantId, options) {
      const scope = { tenantId, entityTypes: [entityId], organizationId: options?.organizationId }
      const offset = options?.offset ?? 0
      const limit = options?.limit ?? maxBatch
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 0) throw invalidSettings()
      if (limit === 0) return []
      const ids: string[] = []
      let seen = 0
      for await (const rows of scan(tenantClient(tenantId, true), scope)) {
        for (const { recordId } of rows) {
          if (seen++ < offset) continue
          ids.push(recordId)
          if (ids.length === limit) return ids
        }
      }
      return ids
    },
    async getDocuments(ids, tenantId) {
      const hits = new Map<string, FullTextSearchHit>()
      if (!ids.length) return hits
      const client = tenantClient(tenantId, true)
      const lookups = new Map<string, Set<string>>()
      for (const { recordId, entityId } of ids) {
        const id = key(recordId, tenantId)
        const entities = lookups.get(id) ?? new Set<string>()
        entities.add(entityId)
        lookups.set(id, entities)
      }
      const keys = [...lookups.keys()]
      for (let offset = 0; offset < keys.length; offset += maxBatch) {
        const batch = keys.slice(offset, offset + maxBatch)
        await request(async (abortSignal) => {
          const result = await client.search('*', {
            filter: `${scopeFilter({ tenantId })} and ${oneOf('id', batch)}`,
            top: batch.length, select: ['id', ...hitFields], abortSignal,
          })
          for await (const { document } of result.results) {
            if (document.tenantId === tenantId && lookups.get(document.id)?.has(document.entityId)) {
              hits.set(`${document.entityId}:${document.recordId}`, toHit(document, 0))
            }
          }
        }, { missing: undefined })
      }
      return hits
    },
    async getIndexStats(tenantId) {
      const client = tenantClient(tenantId, true)
      return request(async (abortSignal) => {
        const numberOfDocuments = shared
          ? (await client.search('*', {
            filter: scopeFilter({ tenantId }), includeTotalCount: true, top: 0, abortSignal,
          })).count ?? 0
          : await client.getDocumentsCount({ abortSignal })
        return { numberOfDocuments, isIndexing: false, fieldDistribution: {} }
      }, { missing: null })
    },
    async getEntityCounts(tenantId) {
      const client = tenantClient(tenantId, true)
      return request(async (abortSignal) => {
        const response = await client.search('*', {
          filter: scopeFilter({ tenantId }), facets: ['entityId,count:1000'], top: 0, abortSignal,
        })
        return Object.fromEntries((response.facets?.entityId ?? [])
          .filter(({ value }) => typeof value === 'string').map(({ value, count }) => [value, count ?? 0]))
      }, { missing: null })
    },
  }
}
