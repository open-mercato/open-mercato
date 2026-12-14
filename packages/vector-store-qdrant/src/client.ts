export type QdrantReasonCode =
  | 'store_unreachable'
  | 'auth_failed'
  | 'timeout'
  | 'collection_unavailable'
  | 'invalid_response'

/**
 * Sanitized Qdrant transport error. Never includes URLs, API keys, or raw vendor body text.
 */
export class QdrantClientError extends Error {
  readonly reasonCode: QdrantReasonCode
  readonly statusCode: number | null

  constructor(reasonCode: QdrantReasonCode, statusCode: number | null = null, cause?: unknown) {
    super(`[vector.qdrant] Qdrant request failed (${reasonCode})`)
    this.name = 'QdrantClientError'
    this.reasonCode = reasonCode
    this.statusCode = statusCode
    if (cause !== undefined) {
      Object.defineProperty(this, 'cause', { value: cause, enumerable: false, configurable: true })
    }
  }
}

export type QdrantClientOptions = {
  readonly url: string
  readonly apiKey?: string
  readonly timeoutMs: number
  readonly fetchImpl?: typeof fetch
}

export type QdrantFilterCondition =
  | { key: string; match: { value: string | number | boolean } }
  | { key: string; match: { any: Array<string | number> } }
  | { key: string; range: { lt?: number; lte?: number; gt?: number; gte?: number } }
  | { is_null: { key: string } }
  | { must?: QdrantFilterCondition[]; should?: QdrantFilterCondition[]; must_not?: QdrantFilterCondition[] }

export type QdrantFilter = {
  must?: QdrantFilterCondition[]
  should?: QdrantFilterCondition[]
  must_not?: QdrantFilterCondition[]
}

export type QdrantPointRecord = {
  id: string
  payload?: Record<string, unknown> | null
  score?: number
}

export type QdrantCollectionInfo = {
  vectorSize: number | null
}

function normalizeBaseUrl(rawUrl: string): string {
  let end = rawUrl.length
  while (end > 0 && rawUrl[end - 1] === '/') end -= 1
  return rawUrl.slice(0, end)
}

function classifyHttpStatus(status: number, path: string): QdrantReasonCode {
  if (status === 401 || status === 403) return 'auth_failed'
  if (status === 408 || status === 504) return 'timeout'
  if (status === 404 && path.includes('/collections/')) return 'collection_unavailable'
  return 'store_unreachable'
}

function extractVectorSize(json: unknown): number | null {
  if (!json || typeof json !== 'object') return null
  const result = (json as { result?: unknown }).result
  if (!result || typeof result !== 'object') return null
  const config = (result as { config?: unknown }).config
  if (!config || typeof config !== 'object') return null
  const params = (config as { params?: unknown }).params
  if (!params || typeof params !== 'object') return null
  const vectors = (params as { vectors?: unknown }).vectors
  if (!vectors || typeof vectors !== 'object') return null
  const directSize = (vectors as { size?: unknown }).size
  if (typeof directSize === 'number' && Number.isInteger(directSize) && directSize > 0) {
    return directSize
  }
  for (const entry of Object.values(vectors as Record<string, unknown>)) {
    if (entry && typeof entry === 'object') {
      const size = (entry as { size?: unknown }).size
      if (typeof size === 'number' && Number.isInteger(size) && size > 0) {
        return size
      }
    }
  }
  return null
}

export class QdrantRestClient {
  private readonly baseUrl: string
  private readonly apiKey?: string
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch
  private readonly closeController = new AbortController()
  private closed = false

  constructor(options: QdrantClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.url)
    this.apiKey = options.apiKey
    this.timeoutMs = options.timeoutMs
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.closeController.abort()
  }

  private async request<T>(
    method: 'GET' | 'PUT' | 'POST' | 'DELETE',
    path: string,
    body?: unknown,
    options?: { timeoutMs?: number; allowStatus?: number[] },
  ): Promise<{ status: number; data: T | null }> {
    if (this.closed) {
      throw new QdrantClientError('store_unreachable')
    }
    const timeoutMs = options?.timeoutMs ?? this.timeoutMs
    const controller = new AbortController()
    const onCloseAbort = () => controller.abort()
    this.closeController.signal.addEventListener('abort', onCloseAbort, { once: true })
    const timer = setTimeout(() => controller.abort(), timeoutMs)

    try {
      const headers: Record<string, string> = {}
      if (this.apiKey) {
        headers['api-key'] = this.apiKey
      }
      if (body !== undefined) {
        headers['content-type'] = 'application/json'
      }

      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      })

      if (!response.ok) {
        if (options?.allowStatus?.includes(response.status)) {
          return { status: response.status, data: null }
        }
        throw new QdrantClientError(classifyHttpStatus(response.status, path), response.status)
      }

      const contentType = response.headers.get('content-type') ?? ''
      if (contentType.includes('application/json')) {
        const data = (await response.json()) as T
        return { status: response.status, data }
      }
      await response.text().catch(() => '')
      return { status: response.status, data: null }
    } catch (error) {
      if (error instanceof QdrantClientError) throw error
      if (controller.signal.aborted && !this.closed) {
        throw new QdrantClientError('timeout', null, error)
      }
      throw new QdrantClientError('store_unreachable', null, error)
    } finally {
      clearTimeout(timer)
      this.closeController.signal.removeEventListener('abort', onCloseAbort)
    }
  }

  async checkReady(timeoutMs?: number): Promise<void> {
    await this.request('GET', '/readyz', undefined, { timeoutMs })
  }

  async getCollection(collection: string, timeoutMs?: number): Promise<QdrantCollectionInfo | null> {
    const encoded = encodeURIComponent(collection)
    const res = await this.request<unknown>('GET', `/collections/${encoded}`, undefined, {
      timeoutMs,
      allowStatus: [404],
    })
    if (res.status === 404) return null
    return { vectorSize: extractVectorSize(res.data) }
  }

  async createCollection(
    collection: string,
    dimension: number,
    distance: 'Cosine' | 'Euclid' | 'Dot',
  ): Promise<void> {
    const encoded = encodeURIComponent(collection)
    const res = await this.request(
      'PUT',
      `/collections/${encoded}`,
      {
        vectors: {
          size: dimension,
          distance,
        },
      },
      { allowStatus: [409] },
    )
    if (res.status === 409) {
      // Another worker created the collection concurrently.
      return
    }
  }

  async createPayloadIndex(
    collection: string,
    fieldName: string,
    fieldSchema: string | Record<string, unknown>,
  ): Promise<void> {
    const encoded = encodeURIComponent(collection)
    await this.request('PUT', `/collections/${encoded}/index?wait=true`, {
      field_name: fieldName,
      field_schema: fieldSchema,
    })
  }

  async upsertPoint(
    collection: string,
    point: { id: string; vector: number[]; payload: Record<string, unknown> },
    insertIfAbsent = false,
  ): Promise<void> {
    const encoded = encodeURIComponent(collection)
    await this.request('PUT', `/collections/${encoded}/points?wait=true&ordering=strong`, {
      points: [point],
      ...(insertIfAbsent ? { update_filter: { must_not: [{ has_id: [point.id] }] } } : {}),
    })
  }

  async getPoint(collection: string, pointId: string): Promise<QdrantPointRecord | null> {
    const encoded = encodeURIComponent(collection)
    const res = await this.request<{ result?: QdrantPointRecord[] }>(
      'POST',
      `/collections/${encoded}/points`,
      {
        ids: [pointId],
        with_payload: true,
        with_vector: false,
      },
      { allowStatus: [404] },
    )
    if (res.status === 404) return null
    const points = res.data?.result
    if (!Array.isArray(points)) throw new QdrantClientError('invalid_response')
    if (points.length === 0) return null
    if (points.length !== 1 || points[0]?.id !== pointId) throw new QdrantClientError('invalid_response')
    return points[0]
  }

  async searchPoints(
    collection: string,
    params: { vector: number[]; limit: number; filter: QdrantFilter },
  ): Promise<QdrantPointRecord[]> {
    const encoded = encodeURIComponent(collection)
    const res = await this.request<{ result?: QdrantPointRecord[] }>(
      'POST',
      `/collections/${encoded}/points/search`,
      {
        vector: params.vector,
        limit: params.limit,
        filter: params.filter,
        with_payload: true,
        with_vector: false,
      },
    )
    return Array.isArray(res.data?.result) ? res.data.result : []
  }

  async scrollPoints(
    collection: string,
    params: {
      filter: QdrantFilter
      limit: number
      orderBy?: { key: string; direction: 'asc' | 'desc' }
    },
  ): Promise<QdrantPointRecord[]> {
    return (await this.scrollPage(collection, params)).points
  }

  async scrollPage(
    collection: string,
    params: {
      filter: QdrantFilter
      limit: number
      orderBy?: { key: string; direction: 'asc' | 'desc' }
      offset?: string
    },
  ): Promise<{ points: QdrantPointRecord[]; nextOffset?: string }> {
    const encoded = encodeURIComponent(collection)
    const res = await this.request<{ result?: { points?: QdrantPointRecord[]; next_page_offset?: unknown } }>(
      'POST',
      `/collections/${encoded}/points/scroll`,
      {
        filter: params.filter,
        limit: params.limit,
        ...(params.orderBy ? { order_by: params.orderBy } : {}),
        ...(params.offset !== undefined ? { offset: params.offset } : {}),
        with_payload: true,
        with_vector: false,
      },
    )
    const points = res.data?.result?.points
    const cursor = res.data?.result?.next_page_offset
    if (cursor != null && (typeof cursor !== 'string' || !cursor || cursor === params.offset)) {
      throw new QdrantClientError('invalid_response')
    }
    return { points: Array.isArray(points) ? points : [], nextOffset: cursor ?? undefined }
  }

  async countPoints(collection: string, filter: QdrantFilter): Promise<number> {
    const encoded = encodeURIComponent(collection)
    const res = await this.request<{ result?: { count?: number } }>(
      'POST',
      `/collections/${encoded}/points/count`,
      {
        filter,
        exact: true,
      },
    )
    const count = res.data?.result?.count
    return typeof count === 'number' && Number.isFinite(count) ? count : 0
  }

  async deletePointsByIds(
    collection: string,
    pointIds: string[],
    options?: { allowMissingCollection?: boolean },
  ): Promise<void> {
    const encoded = encodeURIComponent(collection)
    await this.request(
      'POST',
      `/collections/${encoded}/points/delete?wait=true`,
      { points: pointIds },
      options?.allowMissingCollection ? { allowStatus: [404] } : undefined,
    )
  }

  async deletePointsByFilter(collection: string, filter: QdrantFilter): Promise<void> {
    const encoded = encodeURIComponent(collection)
    await this.request('POST', `/collections/${encoded}/points/delete?wait=true`, { filter })
  }
}
