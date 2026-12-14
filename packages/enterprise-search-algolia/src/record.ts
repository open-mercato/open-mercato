import { createHash } from 'node:crypto'
import { projectSearchDocument } from '@open-mercato/enterprise-search-kit'
import {
  FulltextProviderError,
  type FullTextSearchDocument,
  type FullTextSearchHit,
  type FullTextSearchQuery,
} from '@open-mercato/shared/lib/search/fulltext-provider'

export type AlgoliaRecord = {
  objectID: string
  _id: string
  _tenantId: string
  _entityId: FullTextSearchDocument['entityId']
  _organizationId: string | null
  _presenter?: FullTextSearchHit['presenter']
  _url?: string
  _links?: FullTextSearchHit['links']
  _tags: string[]
  search_text: string
}

export function assertScopeId(value: string) {
  if (!value.trim()) throw new FulltextProviderError('invalid_settings', { retryable: false })
}

export function objectId(recordId: string) {
  assertScopeId(recordId)
  if (Buffer.byteLength(recordId) > 512) {
    throw new FulltextProviderError('invalid_settings', { retryable: false })
  }
  return recordId
}

function scopeTag(kind: 'entity' | 'org', value: string) {
  return `${kind}-${createHash('sha256').update(value).digest('hex')}`
}

export function toAlgoliaRecord(doc: FullTextSearchDocument, maxBytes: number): AlgoliaRecord {
  assertScopeId(doc.entityId)
  if (doc.organizationId != null) assertScopeId(doc.organizationId)
  const projected = projectSearchDocument(doc, { maxTextBytes: maxBytes })
  const record: AlgoliaRecord = {
    objectID: objectId(doc.recordId),
    _id: projected.recordId,
    _tenantId: projected.tenantId,
    _entityId: projected.entityId,
    _organizationId: projected.organizationId,
    _presenter: projected.presenter,
    _url: projected.url,
    _links: projected.links,
    _tags: [
      scopeTag('entity', doc.entityId),
      ...(doc.organizationId == null ? [] : [scopeTag('org', doc.organizationId)]),
    ],
    search_text: '',
  }

  const size = () => Buffer.byteLength(JSON.stringify(record))
  if (size() > maxBytes) throw new FulltextProviderError('invalid_settings', { retryable: false })

  const text = Array.from(projected.searchText)
  let start = 0
  let end = text.length
  while (start < end) {
    const middle = Math.ceil((start + end) / 2)
    record.search_text = text.slice(0, middle).join('')
    if (size() <= maxBytes) start = middle
    else end = middle - 1
  }
  record.search_text = text.slice(0, start).join('')
  return record
}

export function toHit(record: AlgoliaRecord, score: number): FullTextSearchHit {
  return {
    recordId: record.objectID,
    entityId: record._entityId,
    organizationId: record._organizationId,
    presenter: record._presenter,
    url: record._url,
    links: record._links,
    score,
  }
}

export function searchScope(options: FullTextSearchQuery) {
  const entities = [...new Set(options.entityTypes ?? [])]
  const requestedOrgs = options.organizationIds == null ? null : [...new Set(options.organizationIds)]
  const selectedOrg = options.organizationId
  const orgs = selectedOrg == null
    ? requestedOrgs
    : requestedOrgs === null || requestedOrgs.includes(selectedOrg) ? [selectedOrg] : []
  entities.forEach(assertScopeId)
  orgs?.forEach(assertScopeId)
  const filterGroup = (kind: 'entity' | 'org', ids: string[]) =>
    `(${ids.map((id) => `_tags:${scopeTag(kind, id)}`).join(' OR ')})`
  const filters = [
    ...(entities.length ? [filterGroup('entity', entities)] : []),
    ...(orgs?.length ? [filterGroup('org', orgs)] : []),
  ].join(' AND ')
  return {
    empty: orgs?.length === 0,
    filters,
    matches: (record: AlgoliaRecord) => record._tenantId === options.tenantId
      && (entities.length === 0 || entities.includes(record._entityId))
      && (orgs === null || (record._organizationId !== null && orgs.includes(record._organizationId))),
  }
}
