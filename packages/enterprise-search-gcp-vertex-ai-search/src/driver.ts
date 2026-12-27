import type { protos, v1 } from '@google-cloud/discoveryengine'
import { z } from 'zod'
import {
  encodeRfc1034DocumentId,
  projectSearchDocument,
  resolveOrganizationScope,
  scrubSearchProviderError,
} from '@open-mercato/enterprise-search-kit'
import {
  FulltextProviderError,
  type FullTextSearchDocument,
  type FullTextSearchDriver,
  type FullTextSearchHit,
} from '@open-mercato/shared/lib/search/fulltext-provider'
import { invalidSettings, type VertexSettings } from './settings'

type Document = protos.google.cloud.discoveryengine.v1.IDocument
type Scope = { tenantId: string; entities?: string[]; organizations?: string[] }
type Clients = {
  documents: Pick<v1.DocumentServiceClient, 'listDocuments' | 'updateDocument' | 'deleteDocument' | 'getDocument' | 'importDocuments' | 'purgeDocuments'>
  search: Pick<v1.SearchServiceClient, 'search'>
  stores: Pick<v1.DataStoreServiceClient, 'getDataStore'>
}

export const providerId = 'open-mercato/gcp-vertex-ai-search'
const pageLimit = 100
const parallelism = 10

const presenter = z.object({
  title: z.string(),
  subtitle: z.string().optional(),
  icon: z.string().optional(),
  badge: z.string().optional(),
})
const links = z.array(z.object({
  href: z.string(),
  label: z.string(),
  kind: z.enum(['primary', 'secondary']).optional(),
}))

function parseJson(value: string | null | undefined) {
  if (!value) return undefined
  try {
    return JSON.parse(value) as unknown
  } catch {
    return undefined
  }
}

function toHit(document: Document | null | undefined, scope: Scope, score: number): FullTextSearchHit | undefined {
  const values = document?.structData?.fields
  const tenantId = values?.tenant_id?.stringValue
  const recordId = values?.record_id?.stringValue
  const entityId = values?.entity_id?.stringValue
  const organizationId = values?.organization_id?.stringValue ?? null
  if (tenantId !== scope.tenantId || !recordId || !entityId
    || (scope.entities && !scope.entities.includes(entityId))
    || (scope.organizations && (organizationId === null || !scope.organizations.includes(organizationId)))) return undefined
  return {
    recordId,
    entityId,
    organizationId,
    score,
    presenter: presenter.safeParse(parseJson(values?.presenter_json?.stringValue)).data,
    url: values?.url?.stringValue ?? undefined,
    links: links.safeParse(parseJson(values?.links_json?.stringValue)).data,
  }
}

function filter(field: string, values: readonly string[]) {
  return `${field}: ANY(${values.map((value) => JSON.stringify(value)).join(', ')})`
}

function errorCode(error: unknown) {
  return typeof error === 'object' && error ? Reflect.get(error, 'code') : undefined
}

async function rpc<Result>(action: () => Promise<Result>, ignoreMissing: true): Promise<Result | undefined>
async function rpc<Result>(action: () => Promise<Result>): Promise<Result>
async function rpc<Result>(action: () => Promise<Result>, ignoreMissing?: true) {
  try {
    return await action()
  } catch (error) {
    switch (errorCode(error)) {
      case 5:
        if (ignoreMissing) return undefined
        break
      case 7:
      case 16:
        throw new FulltextProviderError('auth_failed', { retryable: false })
      case 4:
        throw new FulltextProviderError('timeout', { retryable: true })
      case 3:
      case 9:
        throw new FulltextProviderError('invalid_settings', { retryable: false })
    }
    throw scrubSearchProviderError(error)
  }
}

async function withDeadline<Result>(timeoutMs: number, action: Promise<Result>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      action,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new FulltextProviderError('timeout', { retryable: true })), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export function scanEnabled(settings: VertexSettings) {
  return settings.tenancyMode === 'per-tenant-datastore' || settings.allowSharedScanPurge
}

export function createDriver(settings: VertexSettings, clients: Clients): FullTextSearchDriver {
  const shared = settings.tenancyMode === 'shared-datastore'
  const collection = `projects/${settings.projectId}/locations/${settings.location}/collections/${settings.collection}`
  const stores = new Map(Object.entries(settings.tenantDataStores ?? {}))
  const options = { timeout: settings.timeoutMs }
  const operationOptions = {
    ...options,
    longrunning: {
      initialRetryDelayMillis: 250,
      retryDelayMultiplier: 1.5,
      maxRetryDelayMillis: 2_000,
      initialRpcTimeoutMillis: settings.timeoutMs,
      rpcTimeoutMultiplier: 1,
      maxRpcTimeoutMillis: settings.timeoutMs,
      totalTimeoutMillis: settings.timeoutMs,
    },
  }

  function storeFor(tenantId: string) {
    const storeId = shared ? settings.dataStoreId : stores.get(tenantId)
    if (!tenantId?.trim() || !storeId) throw invalidSettings()
    return `${collection}/dataStores/${storeId}`
  }

  const branchFor = (tenantId: string) => `${storeFor(tenantId)}/branches/${settings.branchId}`
  const documentId = (recordId: string, tenantId: string) => encodeRfc1034DocumentId(recordId, shared ? tenantId : undefined)
  const documentName = (recordId: string, tenantId: string) => `${branchFor(tenantId)}/documents/${documentId(recordId, tenantId)}`

  function toDocument(source: FullTextSearchDocument): Document {
    const doc = projectSearchDocument(source)
    const fields = {
      record_id: doc.recordId,
      tenant_id: doc.tenantId,
      entity_id: doc.entityId,
      organization_id: doc.organizationId,
      search_text: doc.searchText,
      presenter_json: doc.presenter === undefined ? undefined : JSON.stringify(doc.presenter),
      url: doc.url,
      links_json: doc.links === undefined ? undefined : JSON.stringify(doc.links),
      indexed_at: doc.indexedAt,
    }
    return {
      id: documentId(doc.recordId, doc.tenantId),
      name: documentName(doc.recordId, doc.tenantId),
      structData: {
        fields: Object.fromEntries(Object.entries(fields)
          .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
          .map(([key, stringValue]) => [key, { stringValue }])),
      },
    }
  }

  async function health() {
    const storeIds = shared ? [settings.dataStoreId] : [...stores.values()]
    for (const id of storeIds) {
      await rpc(() => withDeadline(settings.timeoutMs, clients.stores.getDataStore(
        { name: `${collection}/dataStores/${id}` }, options,
      )))
    }
  }

  async function listPage(tenantId: string, pageSize: number, pageToken?: string) {
    const parent = branchFor(tenantId)
    const [documents, next, response] = await rpc(() => clients.documents.listDocuments(
      { parent, pageSize, pageToken },
      { ...options, autoPaginate: false },
    ))
    return { documents, cursor: next?.pageToken || response?.nextPageToken || null }
  }

  async function remove(name: string) {
    await rpc(() => clients.documents.deleteDocument({ name }, options), true)
  }

  async function scanAndDelete(scope: Scope) {
    if (!scanEnabled(settings)) throw new FulltextProviderError('unsupported_operation', { retryable: false })
    const names = new Set<string>()
    const seen = new Set<string>()
    let cursor: string | null = null
    do {
      const page = await listPage(scope.tenantId, pageLimit, cursor ?? undefined)
      for (const document of page.documents) {
        const hit = toHit(document, scope, 0)
        if (!hit) continue
        const expected = documentName(hit.recordId, scope.tenantId)
        if (document.name === expected) names.add(expected)
      }
      cursor = page.cursor
      if (cursor && seen.has(cursor)) throw new FulltextProviderError('partial_failure', { retryable: true })
      if (cursor) seen.add(cursor)
    } while (cursor)
    const ordered = [...names]
    for (let offset = 0; offset < ordered.length; offset += parallelism) {
      await Promise.all(ordered.slice(offset, offset + parallelism).map(remove))
    }
  }

  return {
    id: providerId,
    ensureReady: health,
    async isHealthy() {
      try {
        await health()
        return true
      } catch (error) {
        if (error instanceof FulltextProviderError && (error.code === 'auth_failed' || error.code === 'timeout')) {
          throw error
        }
        return false
      }
    },
    async search(query, request) {
      const orgScope = resolveOrganizationScope(request.organizationId, request.organizationIds)
      if (orgScope.empty) return []
      const organizations = orgScope.organizationIds
      const entities = request.entityTypes?.length ? request.entityTypes : undefined
      const scope = { tenantId: request.tenantId, entities, organizations }
      const filters = [filter('tenant_id', [scope.tenantId])]
      if (entities) filters.push(filter('entity_id', entities))
      if (organizations) filters.push(filter('organization_id', organizations))
      const limit = request.limit ?? 20
      if (limit <= 0) return []
      const servingConfig = `${storeFor(scope.tenantId)}/servingConfigs/${settings.servingConfig}`
      const branch = branchFor(scope.tenantId)
      const hits: FullTextSearchHit[] = []
      const seen = new Set<string>()
      let pageToken: string | undefined
      let rank = 0
      do {
        const remaining = limit - hits.length
        const [results, next, response] = await rpc(() => clients.search.search({
          query,
          servingConfig,
          branch,
          filter: filters.join(' AND '),
          pageSize: Math.min(pageLimit, remaining),
          offset: pageToken ? undefined : request.offset,
          pageToken,
        }, { ...options, autoPaginate: false }))
        for (const result of results) {
          if (hits.length >= limit) break
          const hit = toHit(result.document, scope, (limit - rank) / limit)
          if (hit) {
            hits.push(hit)
            rank++
          }
        }
        pageToken = next?.pageToken || response?.nextPageToken || undefined
        if (pageToken && seen.has(pageToken)) throw new FulltextProviderError('partial_failure', { retryable: true })
        if (pageToken) seen.add(pageToken)
      } while (pageToken && hits.length < limit)
      return hits
    },
    async index(source) {
      const document = toDocument(source)
      await rpc(() => clients.documents.updateDocument({ document, allowMissing: true }, options))
    },
    async bulkIndex(sources) {
      const groups = new Map<string, Document[]>()
      for (const source of sources) {
        const parent = branchFor(source.tenantId)
        const documents = groups.get(parent) ?? []
        documents.push(toDocument(source))
        groups.set(parent, documents)
      }
      for (const [parent, documents] of groups) {
        for (let offset = 0; offset < documents.length; offset += pageLimit) {
          const batch = documents.slice(offset, offset + pageLimit)
          const [response, metadata] = await rpc(() => withDeadline(settings.timeoutMs, (async () => {
            const [operation] = await clients.documents.importDocuments({
              parent,
              inlineSource: { documents: batch },
              reconciliationMode: 'INCREMENTAL',
            }, operationOptions)
            return operation.promise()
          })()))
          if (response?.errorSamples?.length || Number(metadata?.failureCount ?? 0) > 0) {
            throw new FulltextProviderError('partial_failure', { retryable: true })
          }
        }
      }
    },
    delete: (recordId, tenantId) => remove(documentName(recordId, tenantId)),
    deleteAndWait: (recordId, tenantId) => remove(documentName(recordId, tenantId)),
    async getDocuments(ids, tenantId) {
      const hits = new Map<string, FullTextSearchHit>()
      for (let offset = 0; offset < ids.length; offset += parallelism) {
        await Promise.all(ids.slice(offset, offset + parallelism).map(async ({ entityId, recordId }) => {
          const name = documentName(recordId, tenantId)
          const result = await rpc(() => clients.documents.getDocument({ name }, options), true)
          const hit = toHit(result?.[0], { tenantId, entities: [entityId] }, 0)
          if (hit?.recordId === recordId) hits.set(`${entityId}:${recordId}`, hit)
        }))
      }
      return hits
    },
    async listDocumentIdsPage(entityId, tenantId, request) {
      const page = await listPage(tenantId, Math.max(1, Math.min(pageLimit, request?.limit ?? pageLimit)), request?.cursor ?? undefined)
      const organizations = request?.organizationId ? [request.organizationId] : undefined
      const scope = { tenantId, entities: [entityId], organizations }
      return {
        ids: page.documents.flatMap((document) => {
          const hit = toHit(document, scope, 0)
          return hit ? [hit.recordId] : []
        }),
        nextCursor: page.cursor,
      }
    },
    purge: (entityId, tenantId, organizationId) => scanAndDelete({
      tenantId,
      entities: [entityId],
      organizations: organizationId ? [organizationId] : undefined,
    }),
    clearOrganization: (tenantId, organizationId, entityId) => scanAndDelete({
      tenantId,
      entities: entityId ? [entityId] : undefined,
      organizations: [organizationId],
    }),
    async clearIndex(tenantId) {
      if (shared) return scanAndDelete({ tenantId })
      const parent = branchFor(tenantId)
      await rpc(() => withDeadline(settings.timeoutMs, (async () => {
        const [operation] = await clients.documents.purgeDocuments({ parent, filter: '*', force: true }, operationOptions)
        await operation.promise()
      })()))
    },
  }
}
