import { z } from 'zod'
import {
  QdrantClientError,
  QdrantRestClient,
  type QdrantFilter,
  type QdrantPointRecord,
  type QdrantFilterCondition,
} from './client'
import { computeQdrantPointId } from './uuidv5'

const presenterSchema = z.object({
  title: z.string(),
  subtitle: z.string().optional(),
  icon: z.string().optional(),
  badge: z.string().optional(),
})
const linksSchema = z.array(z.object({
  href: z.string(),
  label: z.string().optional(),
  icon: z.string().optional(),
  kind: z.enum(['primary', 'secondary']).optional(),
}))

export type QdrantDriverSettings = {
  readonly url: string
  readonly apiKey?: string
  readonly collection: string
  readonly dimension: number
  readonly distance: 'Cosine' | 'Euclid' | 'Dot'
  readonly timeoutMs: number
  readonly fetchImpl?: typeof fetch
  readonly healthCacheTtlMs?: number
}

export type QdrantDriverDocument = {
  entityId: string
  recordId: string
  tenantId: string
  organizationId?: string | null
  checksum: string
  embedding: number[]
  url?: string | null
  presenter?: unknown | null
  links?: unknown[] | null
  payload?: Record<string, unknown> | null
  driverId: 'pgvector' | 'qdrant' | 'chromadb'
  resultTitle: string
  resultSubtitle?: string | null
  resultIcon?: string | null
  resultBadge?: string | null
  resultSnapshot?: string | null
  primaryLinkHref?: string | null
  primaryLinkLabel?: string | null
}

export type QdrantDriverQuery = {
  vector: number[]
  limit?: number
  filter?: {
    entityIds?: string[]
    organizationId?: string | null
    organizationIds?: string[] | null
    tenantId: string
    indexDocFilter?: unknown
    accessRestrictions?: unknown
  }
}

export type QdrantDriverQueryResult = {
  entityId: string
  recordId: string
  organizationId?: string | null
  score: number
  checksum: string
  url?: string | null
  presenter?: z.infer<typeof presenterSchema> | null
  links?: z.infer<typeof linksSchema> | null
  payload?: Record<string, unknown> | null
  resultTitle: string
  resultSubtitle?: string | null
  resultIcon?: string | null
  resultBadge?: string | null
  resultSnapshot?: string | null
  primaryLinkHref?: string | null
  primaryLinkLabel?: string | null
}

export type QdrantDriverListParams = {
  tenantId: string
  organizationId?: string | null
  organizationIds?: string[] | null
  entityId?: string
  limit?: number
  offset?: number
  orderBy?: 'created' | 'updated'
  entityAccess?: Array<{ organizationId: string | null; entityIds: string[] | null }>
}

export type QdrantDriverCountParams = {
  tenantId: string
  organizationId?: string | null
  entityId?: string
}

export type QdrantDriverRemoveOrphansParams = {
  entityId: string
  tenantId?: string | null
  organizationId?: string | null
  olderThan: Date
}

export type QdrantIndexEntry = {
  entityId: string
  recordId: string
  driverId: 'qdrant'
  tenantId: string
  organizationId: string | null
  checksum: string
  url: string | null
  presenter: z.infer<typeof presenterSchema> | null
  links: z.infer<typeof linksSchema> | null
  payload: Record<string, unknown> | null
  metadata: Record<string, unknown> | null
  resultTitle: string
  resultSubtitle: string | null
  resultIcon: string | null
  resultBadge: string | null
  resultSnapshot: string | null
  primaryLinkHref: string | null
  primaryLinkLabel: string | null
  createdAt: string
  updatedAt: string
  score: null
}

export type QdrantDriverStatus = {
  available: boolean
  reason?: string
}

export type QdrantVectorDriver = {
  readonly id: 'qdrant'
  readonly supportsIndexDocFilter: false
  readonly supportsAccessTerms: false
  ensureReady(): Promise<void>
  close(): Promise<void>
  isHealthy(): Promise<boolean>
  getStatus(options?: { fresh?: boolean; timeoutMs?: number }): Promise<QdrantDriverStatus>
  upsert(doc: QdrantDriverDocument): Promise<void>
  delete(entityId: string, recordId: string, tenantId: string): Promise<void>
  deleteForPrivacy(entityId: string, recordId: string, tenantId: string): Promise<void>
  getChecksum(entityId: string, recordId: string, tenantId: string): Promise<string | null>
  purge(entityId: string, tenantId: string, organizationId?: string | null): Promise<void>
  query(input: QdrantDriverQuery): Promise<QdrantDriverQueryResult[]>
  list(params: QdrantDriverListParams): Promise<QdrantIndexEntry[]>
  count(params: QdrantDriverCountParams): Promise<number>
  removeOrphans(params: QdrantDriverRemoveOrphansParams): Promise<number>
  getTableDimension(): Promise<number | null>
  recreateWithDimension(newDimension: number): Promise<void>
}

const DRIVER_ID = 'qdrant' as const
const DEFAULT_HEALTH_CACHE_TTL_MS = 15_000
const MAX_LIST_LIMIT = 200
const LIST_TIE_BUFFER = 64
const SCROLL_BATCH_SIZE = 1024

function normalizeOrganizationId(value?: string | null): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function normalizeOrganizationIds(
  single?: string | null,
  list?: string[] | null,
): string[] | null {
  const normalizedSingle = normalizeOrganizationId(single)
  if (normalizedSingle) return [normalizedSingle]
  if (!Array.isArray(list)) return null
  return Array.from(
    new Set(
      list
        .map((value) => (typeof value === 'string' ? value.trim() : ''))
        .filter((value) => value.length > 0),
    ),
  )
}

function sanitizeVector(values: number[]): number[] {
  return values.map((value) => (Number.isFinite(value) ? value : 0))
}

function readStringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function readObjectOrNull(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function readNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function buildEntityAccessCondition(
  entityAccess: Array<{ organizationId: string | null; entityIds: string[] | null }>,
): { kind: 'empty' } | { kind: 'unrestricted' } | { kind: 'condition'; condition: QdrantFilterCondition } {
  if (entityAccess.length === 0) {
    return { kind: 'empty' }
  }
  const branches: QdrantFilterCondition[] = []
  for (const entry of entityAccess) {
    const orgId = normalizeOrganizationId(entry.organizationId)
    const must: QdrantFilterCondition[] = []
    if (orgId !== null) {
      must.push({ key: 'organization_id', match: { value: orgId } })
    }
    if (entry.entityIds !== null) {
      if (entry.entityIds.length === 0) {
        continue
      }
      must.push({ key: 'entity_id', match: { any: entry.entityIds } })
    }
    if (must.length === 0) {
      return { kind: 'unrestricted' }
    }
    branches.push({ must })
  }
  if (branches.length === 0) {
    return { kind: 'empty' }
  }
  return { kind: 'condition', condition: { should: branches } }
}

export function createQdrantVectorDriver(settings: QdrantDriverSettings): QdrantVectorDriver {
  const client = new QdrantRestClient({
    url: settings.url,
    apiKey: settings.apiKey,
    timeoutMs: settings.timeoutMs,
    fetchImpl: settings.fetchImpl,
  })
  const collection = settings.collection
  const healthCacheTtlMs = settings.healthCacheTtlMs ?? DEFAULT_HEALTH_CACHE_TTL_MS

  let closed = false
  let readyPromise: Promise<void> | null = null
  let cachedStatus: { value: QdrantDriverStatus; at: number } | null = null

  const assertOpen = () => {
    if (closed) {
      throw new QdrantClientError('store_unreachable')
    }
  }

  const ensureCollectionAndIndexes = async (): Promise<void> => {
    const existing = await client.getCollection(collection)
    if (!existing) {
      await client.createCollection(collection, settings.dimension, settings.distance)
    }
    await Promise.all([
      client.createPayloadIndex(collection, 'tenant_id', { type: 'keyword', is_tenant: true }),
      client.createPayloadIndex(collection, 'organization_id', 'keyword'),
      client.createPayloadIndex(collection, 'entity_id', 'keyword'),
      client.createPayloadIndex(collection, 'updated_at_ms', 'integer'),
      client.createPayloadIndex(collection, 'created_at_ms', 'integer'),
    ])
  }

  const ensureReady = async (): Promise<void> => {
    assertOpen()
    if (!readyPromise) {
      readyPromise = ensureCollectionAndIndexes()
        .then(() => {
          cachedStatus = { value: { available: true }, at: Date.now() }
        })
        .catch((error) => {
          readyPromise = null
          const reason = error instanceof QdrantClientError ? error.reasonCode : 'store_unreachable'
          cachedStatus = { value: { available: false, reason }, at: Date.now() }
          throw error
        })
    }
    return readyPromise
  }

  const getStatus = async (options?: {
    fresh?: boolean
    timeoutMs?: number
  }): Promise<QdrantDriverStatus> => {
    if (closed) {
      return { available: false, reason: 'store_unreachable' }
    }
    if (
      !options?.fresh
      && cachedStatus
      && Date.now() - cachedStatus.at < healthCacheTtlMs
    ) {
      return cachedStatus.value
    }
    try {
      await client.checkReady(options?.timeoutMs)
      const value: QdrantDriverStatus = { available: true }
      cachedStatus = { value, at: Date.now() }
      return value
    } catch (error) {
      const reason = error instanceof QdrantClientError ? error.reasonCode : 'store_unreachable'
      const value: QdrantDriverStatus = { available: false, reason }
      cachedStatus = { value, at: Date.now() }
      return value
    }
  }

  const isHealthy = async (): Promise<boolean> => (await getStatus()).available

  const pendingWrites = new Map<string, Promise<void>>()

  const writePoint = async (pointId: string, doc: QdrantDriverDocument): Promise<void> => {
    const readExisting = async () => {
      const point = await client.getPoint(collection, pointId)
      if (!point) return null
      const payload = point.payload
      if (!payload || payload.tenant_id !== doc.tenantId || payload.entity_id !== doc.entityId || payload.record_id !== doc.recordId) {
        throw new QdrantClientError('invalid_response')
      }
      return payload
    }

    let previous = await readExisting()
    const nowMs = Date.now()
    const nowIso = new Date(nowMs).toISOString()
    const point = {
      id: pointId,
      vector: sanitizeVector(doc.embedding),
      payload: {
        driver_id: DRIVER_ID,
        entity_id: doc.entityId,
        record_id: doc.recordId,
        tenant_id: doc.tenantId,
        organization_id: normalizeOrganizationId(doc.organizationId),
        checksum: doc.checksum,
        url: doc.url ?? null,
        presenter: doc.presenter ?? null,
        links: doc.links ?? null,
        payload: doc.payload ?? null,
        result_title: doc.resultTitle,
        result_subtitle: doc.resultSubtitle ?? null,
        result_icon: doc.resultIcon ?? null,
        result_badge: doc.resultBadge ?? null,
        result_snapshot: doc.resultSnapshot ?? null,
        primary_link_href: doc.primaryLinkHref ?? null,
        primary_link_label: doc.primaryLinkLabel ?? null,
        created_at: nowIso,
        updated_at: nowIso,
        created_at_ms: nowMs,
        updated_at_ms: nowMs,
      },
    }
    if (!previous) {
      await client.upsertPoint(collection, point, true)
      previous = await readExisting()
      if (!previous || (previous.created_at_ms === nowMs && previous.checksum === doc.checksum)) return
    }

    const createdMs = readNumber(previous.created_at_ms, Date.parse(readStringOrNull(previous.created_at) ?? ''))
    if (!Number.isFinite(new Date(createdMs).getTime())) throw new QdrantClientError('invalid_response')
    const updatedMs = Math.max(Date.now(), readNumber(previous.updated_at_ms, createdMs) + 1)
    point.payload.created_at_ms = createdMs
    point.payload.created_at = new Date(createdMs).toISOString()
    point.payload.updated_at_ms = updatedMs
    point.payload.updated_at = new Date(updatedMs).toISOString()
    await client.upsertPoint(collection, point)
  }

  const upsert = async (doc: QdrantDriverDocument): Promise<void> => {
    await ensureReady()
    const pointId = computeQdrantPointId(doc.tenantId, doc.entityId, doc.recordId)
    const previous = pendingWrites.get(pointId)
    const write = () => writePoint(pointId, doc)
    const pending = previous ? previous.then(write, write) : write()
    pendingWrites.set(pointId, pending)
    try {
      await pending
    } finally {
      if (pendingWrites.get(pointId) === pending) pendingWrites.delete(pointId)
    }
  }

  const remove = async (entityId: string, recordId: string, tenantId: string): Promise<void> => {
    await ensureReady()
    const pointId = computeQdrantPointId(tenantId, entityId, recordId)
    await client.deletePointsByIds(collection, [pointId])
  }

  const deleteForPrivacy = async (
    entityId: string,
    recordId: string,
    tenantId: string,
  ): Promise<void> => {
    assertOpen()
    const pointId = computeQdrantPointId(tenantId, entityId, recordId)
    await client.deletePointsByIds(collection, [pointId], { allowMissingCollection: true })
  }

  const getChecksum = async (
    entityId: string,
    recordId: string,
    tenantId: string,
  ): Promise<string | null> => {
    await ensureReady()
    const pointId = computeQdrantPointId(tenantId, entityId, recordId)
    const point = await client.getPoint(collection, pointId)
    const pointPayload = point?.payload
    if (!pointPayload) return null
    if (pointPayload.tenant_id !== tenantId || pointPayload.entity_id !== entityId || pointPayload.record_id !== recordId) {
      return null
    }
    return typeof pointPayload.checksum === 'string' ? pointPayload.checksum : null
  }

  const purge = async (
    entityId: string,
    tenantId: string,
    organizationId?: string | null,
  ): Promise<void> => {
    await ensureReady()
    const must: QdrantFilterCondition[] = [
      { key: 'tenant_id', match: { value: tenantId } },
      { key: 'entity_id', match: { value: entityId } },
    ]
    const normalizedOrgId = normalizeOrganizationId(organizationId)
    if (normalizedOrgId !== null) {
      must.push({ key: 'organization_id', match: { value: normalizedOrgId } })
    }
    await client.deletePointsByFilter(collection, { must })
  }

  const query = async (input: QdrantDriverQuery): Promise<QdrantDriverQueryResult[]> => {
    await ensureReady()
    const filter = input.filter ?? { tenantId: '' }
    const orgIds = normalizeOrganizationIds(filter.organizationId, filter.organizationIds)
    if (orgIds && orgIds.length === 0) {
      return []
    }

    const must: QdrantFilterCondition[] = [{ key: 'tenant_id', match: { value: filter.tenantId } }]
    if (orgIds) {
      if (orgIds.length === 1) {
        must.push({ key: 'organization_id', match: { value: orgIds[0] } })
      } else {
        must.push({ key: 'organization_id', match: { any: orgIds } })
      }
    }
    if (Array.isArray(filter.entityIds) && filter.entityIds.length > 0) {
      must.push({ key: 'entity_id', match: { any: filter.entityIds } })
    }

    const hits = await client.searchPoints(collection, {
      vector: sanitizeVector(input.vector),
      limit: Math.max(1, input.limit ?? 20),
      filter: { must },
    })

    const results: QdrantDriverQueryResult[] = []
    for (const hit of hits) {
      const pointPayload = hit.payload
      if (!pointPayload) continue
      const entityId = readStringOrNull(pointPayload.entity_id)
      const recordId = readStringOrNull(pointPayload.record_id)
      const hitTenantId = readStringOrNull(pointPayload.tenant_id)
      if (!entityId || !recordId || hitTenantId !== filter.tenantId) continue
      const orgId = readStringOrNull(pointPayload.organization_id)
      if (orgIds && (!orgId || !orgIds.includes(orgId))) continue
      if (Array.isArray(filter.entityIds) && filter.entityIds.length > 0 && !filter.entityIds.includes(entityId)) {
        continue
      }
      results.push({
        entityId,
        recordId,
        organizationId: orgId,
        checksum: readStringOrNull(pointPayload.checksum) ?? '',
        url: readStringOrNull(pointPayload.url),
        presenter: presenterSchema.safeParse(pointPayload.presenter).data ?? null,
        links: linksSchema.safeParse(pointPayload.links).data ?? null,
        payload: readObjectOrNull(pointPayload.payload),
        resultTitle: readStringOrNull(pointPayload.result_title) ?? '',
        resultSubtitle: readStringOrNull(pointPayload.result_subtitle),
        resultIcon: readStringOrNull(pointPayload.result_icon),
        resultBadge: readStringOrNull(pointPayload.result_badge),
        resultSnapshot: readStringOrNull(pointPayload.result_snapshot),
        primaryLinkHref: readStringOrNull(pointPayload.primary_link_href),
        primaryLinkLabel: readStringOrNull(pointPayload.primary_link_label),
        score: typeof hit.score === 'number' && Number.isFinite(hit.score) ? hit.score : 0,
      })
    }
    return results
  }

  const list = async (params: QdrantDriverListParams): Promise<QdrantIndexEntry[]> => {
    await ensureReady()
    const limit = Math.max(1, Math.min(params.limit ?? 50, MAX_LIST_LIMIT))
    const offset = Math.max(0, params.offset ?? 0)
    const orderKey = params.orderBy === 'created' ? 'created_at_ms' : 'updated_at_ms'

    const orgIds = normalizeOrganizationIds(params.organizationId, params.organizationIds)
    if (orgIds && orgIds.length === 0) {
      return []
    }

    const must: QdrantFilterCondition[] = [{ key: 'tenant_id', match: { value: params.tenantId } }]
    if (orgIds) {
      if (orgIds.length === 1) {
        must.push({ key: 'organization_id', match: { value: orgIds[0] } })
      } else {
        must.push({ key: 'organization_id', match: { any: orgIds } })
      }
    }
    if (params.entityId) {
      must.push({ key: 'entity_id', match: { value: params.entityId } })
    }
    if (params.entityAccess !== undefined) {
      const access = buildEntityAccessCondition(params.entityAccess)
      if (access.kind === 'empty') return []
      if (access.kind === 'condition') {
        must.push(access.condition)
      }
    }

    const mapPoints = (points: QdrantPointRecord[]) => points
      .map((point) => {
        const pointPayload = point.payload
        if (!pointPayload) return null
        const entityId = readStringOrNull(pointPayload.entity_id)
        const recordId = readStringOrNull(pointPayload.record_id)
        const tenantId = readStringOrNull(pointPayload.tenant_id)
        if (!entityId || !recordId || tenantId !== params.tenantId) return null
        const createdAtMs = readNumber(pointPayload.created_at_ms, 0)
        const updatedAtMs = readNumber(pointPayload.updated_at_ms, createdAtMs)
        const payload = readObjectOrNull(pointPayload.payload)
        const entry: QdrantIndexEntry = {
          entityId,
          recordId,
          driverId: DRIVER_ID,
          tenantId,
          organizationId: readStringOrNull(pointPayload.organization_id),
          checksum: readStringOrNull(pointPayload.checksum) ?? '',
          url: readStringOrNull(pointPayload.url),
          presenter: presenterSchema.safeParse(pointPayload.presenter).data ?? null,
          links: linksSchema.safeParse(pointPayload.links).data ?? null,
          payload,
          metadata: payload,
          resultTitle: readStringOrNull(pointPayload.result_title) ?? '',
          resultSubtitle: readStringOrNull(pointPayload.result_subtitle),
          resultIcon: readStringOrNull(pointPayload.result_icon),
          resultBadge: readStringOrNull(pointPayload.result_badge),
          resultSnapshot: readStringOrNull(pointPayload.result_snapshot),
          primaryLinkHref: readStringOrNull(pointPayload.primary_link_href),
          primaryLinkLabel: readStringOrNull(pointPayload.primary_link_label),
          createdAt: readStringOrNull(pointPayload.created_at) ?? new Date(createdAtMs).toISOString(),
          updatedAt: readStringOrNull(pointPayload.updated_at) ?? new Date(updatedAtMs).toISOString(),
          score: null,
        }
        return {
          sortMs: params.orderBy === 'created' ? createdAtMs : updatedAtMs,
          entry,
        }
      })
      .filter((item): item is { sortMs: number; entry: QdrantIndexEntry } => item !== null)

    type Row = ReturnType<typeof mapPoints>[number]
    const compare = (left: Row, right: Row) =>
      right.sortMs - left.sortMs ||
      left.entry.entityId.localeCompare(right.entry.entityId) ||
      left.entry.recordId.localeCompare(right.entry.recordId)

    const result: QdrantIndexEntry[] = []
    let skip = offset
    function append(rows: Row[]) {
      const remaining = limit - result.length
      result.push(...rows.sort(compare).slice(skip, skip + remaining).map((row) => row.entry))
      skip = Math.max(0, skip - rows.length)
    }

    let before: number | undefined
    while (result.length < limit) {
      const batchSize = Math.min(skip + limit + LIST_TIE_BUFFER, SCROLL_BATCH_SIZE)
      const points = await client.scrollPoints(collection, {
        filter: { must: before === undefined ? must : [...must, { key: orderKey, range: { lt: before } }] },
        limit: batchSize,
        orderBy: { key: orderKey, direction: 'desc' },
      })
      const rows = mapPoints(points)
      if (points.length < batchSize) {
        append(rows)
        break
      }
      const boundary = points.at(-1)?.payload?.[orderKey]
      if (typeof boundary !== 'number' || !Number.isFinite(boundary) || (before !== undefined && boundary >= before)) {
        throw new QdrantClientError('invalid_response')
      }
      append(rows.filter((row) => row.sortMs > boundary))
      if (result.length === limit) break

      before = boundary
      const tied: Row[] = []
      let cursor: string | undefined
      do {
        const page = await client.scrollPage(collection, {
          filter: { must: [...must, { key: orderKey, range: { gte: boundary, lte: boundary } }] },
          limit: SCROLL_BATCH_SIZE,
          offset: cursor,
        })
        tied.push(...mapPoints(page.points))
        if (tied.length > skip + limit) tied.sort(compare).splice(skip + limit)
        cursor = page.nextOffset
      } while (cursor !== undefined)
      append(tied)
    }
    return result
  }

  const count = async (params: QdrantDriverCountParams): Promise<number> => {
    await ensureReady()
    const must: QdrantFilterCondition[] = [{ key: 'tenant_id', match: { value: params.tenantId } }]
    const orgId = normalizeOrganizationId(params.organizationId)
    if (orgId !== null) {
      must.push({ key: 'organization_id', match: { value: orgId } })
    }
    if (params.entityId) {
      must.push({ key: 'entity_id', match: { value: params.entityId } })
    }
    return client.countPoints(collection, { must })
  }

  const removeOrphans = async (params: QdrantDriverRemoveOrphansParams): Promise<number> => {
    await ensureReady()
    const cutoffMs = (
      params.olderThan instanceof Date ? params.olderThan : new Date(params.olderThan)
    ).getTime()
    const must: QdrantFilterCondition[] = [
      { key: 'entity_id', match: { value: params.entityId } },
      { key: 'updated_at_ms', range: { lt: cutoffMs } },
    ]
    if (params.tenantId !== undefined) {
      if (params.tenantId === null) {
        must.push({ is_null: { key: 'tenant_id' } })
      } else {
        must.push({ key: 'tenant_id', match: { value: params.tenantId } })
      }
    }
    if (params.organizationId !== undefined) {
      if (params.organizationId === null) {
        must.push({ is_null: { key: 'organization_id' } })
      } else {
        must.push({ key: 'organization_id', match: { value: params.organizationId } })
      }
    }
    const filter: QdrantFilter = { must }
    const matching = await client.countPoints(collection, filter)
    if (matching > 0) {
      await client.deletePointsByFilter(collection, filter)
    }
    return matching
  }

  const getTableDimension = async (): Promise<number | null> => {
    assertOpen()
    const info = await client.getCollection(collection)
    return info?.vectorSize ?? null
  }

  const recreateWithDimension = async (newDimension: number): Promise<void> => {
    const currentDimension = await getTableDimension()
    if (currentDimension !== null && currentDimension !== newDimension) {
      throw new Error(
        '[internal] Changing the Qdrant collection dimension requires recreating the collection through operator-managed migration',
      )
    }
    await ensureReady()
  }

  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    readyPromise = null
    cachedStatus = null
    client.close()
  }

  return {
    id: DRIVER_ID,
    supportsIndexDocFilter: false,
    supportsAccessTerms: false,
    ensureReady,
    close,
    isHealthy,
    getStatus,
    upsert,
    delete: remove,
    deleteForPrivacy,
    getChecksum,
    purge,
    query,
    list,
    count,
    removeOrphans,
    getTableDimension,
    recreateWithDimension,
  }
}
