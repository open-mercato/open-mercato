import { QdrantRestClient } from '../client'
import {
  QDRANT_CAPABILITIES,
  QDRANT_PROVIDER_ID,
  QdrantClientError,
  computeQdrantPointId,
  createQdrantVectorDriver,
  describeQdrantConfigFields,
  qdrantProviderSettingsSchema,
  resolveQdrantSettingsFromEnv,
  vectorStoreProvider,
} from '../index'

describe('@open-mercato/vector-store-qdrant', () => {
  it('serializes concurrent first writes and retains the winning creation timestamp', async () => {
    const createdAt = '2025-01-01T00:00:00.000Z'
    const writes: Record<string, unknown>[] = []
    let stored: Record<string, unknown> | null = null
    const fetchImpl: typeof fetch = async (url, init) => {
      if (String(url).endsWith('/points')) {
        await Promise.resolve()
        return Response.json({ result: stored ? [stored] : [] })
      }
      if (String(url).includes('/points?')) {
        const { points, update_filter: filter } = JSON.parse(String(init?.body))
        const [point] = points
        writes.push(point.payload)
        if (writes.length === 1) {
          expect(filter).toEqual({ must_not: [{ has_id: [point.id] }] })
          stored = {
            ...point,
            payload: { ...point.payload, created_at: createdAt, created_at_ms: Date.parse(createdAt), checksum: 'winner' },
          }
        } else {
          expect(filter).toBeUndefined()
          stored = point
        }
      }
      return Response.json({})
    }
    const driver = createQdrantVectorDriver({
      url: 'https://example.test', collection: 'vectors', dimension: 2,
      distance: 'Cosine', timeoutMs: 2000, fetchImpl,
    })
    const document = {
      tenantId: 'tenant-a', entityId: 'customers:person', recordId: 'rec-1',
      driverId: driver.id, resultTitle: 'Person', embedding: [1, 0],
    }
    try {
      await Promise.all([
        driver.upsert({ ...document, checksum: 'first' }),
        driver.upsert({ ...document, checksum: 'second' }),
      ])
      expect(writes.map((payload) => payload.checksum)).toEqual(['first', 'first', 'second'])
      for (const payload of writes.slice(1)) {
        expect(payload.created_at).toBe(createdAt)
        expect(payload.created_at_ms).toBe(Date.parse(createdAt))
      }
      expect(writes[2].updated_at_ms).toBeGreaterThan(writes[1].updated_at_ms)
    } finally {
      await driver.close()
    }
  })

  it('keeps scoped, ordered pages across the 10,000 row boundary and timestamp ties', async () => {
    const points = Array.from({ length: 10_002 }, (_, index) => ({
      id: String(index),
      payload: {
        tenant_id: 'tenant-a',
        organization_id: 'org-a',
        entity_id: 'customers:person',
        record_id: String(index < 8000 ? index : 18001 - index).padStart(5, '0'),
        updated_at_ms: Math.max(8000 - index, 0),
        presenter: null,
        links: null,
      },
    }))
    let continued = false
    const fetchImpl: typeof fetch = async (url, init) => {
      if (!String(url).endsWith('/points/scroll')) return Response.json({})
      const request = JSON.parse(String(init?.body))
      expect(request.limit).toBeLessThanOrEqual(1024)
      expect(request.filter.must.slice(0, 3)).toEqual([
        { key: 'tenant_id', match: { value: 'tenant-a' } },
        { key: 'organization_id', match: { value: 'org-a' } },
        { should: [{ must: [
          { key: 'organization_id', match: { value: 'org-a' } },
          { key: 'entity_id', match: { any: ['customers:person'] } },
        ] }] },
      ])
      const range = request.filter.must[3]?.range
      const eligible = points.filter(({ payload }) =>
        payload.updated_at_ms < (range?.lt ?? Infinity) &&
        payload.updated_at_ms >= (range?.gte ?? 0) &&
        payload.updated_at_ms <= (range?.lte ?? Infinity),
      )
      const start = Number(request.offset ?? 0)
      if (start > 0) continued = true
      const end = start + request.limit
      return Response.json({ result: {
        points: eligible.slice(start, end),
        next_page_offset: !request.order_by && end < eligible.length ? String(end) : null,
      } })
    }
    const driver = createQdrantVectorDriver({
      url: 'https://example.test', collection: 'vectors', dimension: 8,
      distance: 'Cosine', timeoutMs: 2000, fetchImpl,
    })
    try {
      const scope = {
        tenantId: 'tenant-a', organizationId: 'org-a',
        entityAccess: [{ organizationId: 'org-a', entityIds: ['customers:person'] }],
      }
      const crossing = await driver.list({ ...scope, offset: 9999, limit: 3 })
      expect(crossing.map((entry) => entry.recordId)).toEqual(['09999', '10000', '10001'])
      const next = await driver.list({ ...scope, offset: 10000, limit: 1 })
      expect(next.map((entry) => entry.recordId)).toEqual(['10000'])
      expect(continued).toBe(true)
    } finally {
      await driver.close()
    }
  })

  it('removes only trailing slashes from long base paths', async () => {
    const base = 'https://example.test/' + '/'.repeat(50000) + 'prefix'
    const fetchImpl = jest.fn(async () => new Response('{}'))
    const client = new QdrantRestClient({ url: base + '///', timeoutMs: 1000, fetchImpl })
    await client.checkReady()
    expect(fetchImpl).toHaveBeenCalledWith(base + '/readyz', expect.anything())
  })

  it('exports a qualified contract v1 provider definition with accurate capability flags', () => {
    expect(vectorStoreProvider.contractVersion).toBe(1)
    expect(vectorStoreProvider.id).toBe(QDRANT_PROVIDER_ID)
    expect(vectorStoreProvider.driverId).toBe('qdrant')
    expect(vectorStoreProvider.edition).toBe('oss')
    expect(vectorStoreProvider.qualified).toBe(true)
    expect(vectorStoreProvider.capabilities).toEqual(QDRANT_CAPABILITIES)
    expect(vectorStoreProvider.capabilities.indexDocFilter).toBe(false)
    expect(vectorStoreProvider.capabilities.accessTerms).toBe(false)
    expect(vectorStoreProvider.capabilities.list).toBe(true)
    expect(vectorStoreProvider.capabilities.purge).toBe(true)
    expect(vectorStoreProvider.capabilities.tableDimension).toBe(true)
    expect(vectorStoreProvider.capabilities.deleteForPrivacy).toBe(true)
  })

  it('derives deterministic RFC 4122 UUIDv5 point ids isolated by tenant, entity, and record', () => {
    const id1 = computeQdrantPointId('tenant-a', 'customers:person', 'rec-1')
    const id2 = computeQdrantPointId('tenant-a', 'customers:person', 'rec-1')
    const idOtherTenant = computeQdrantPointId('tenant-b', 'customers:person', 'rec-1')
    const idDelimiterCollision = computeQdrantPointId('tenant-a:customers', 'person', 'rec-1')

    expect(id1).toBe(id2)
    expect(id1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(id1).not.toBe(idOtherTenant)
    expect(id1).not.toBe(idDelimiterCollision)
  })

  it('validates settings strictly and rejects non-http protocols or unknown keys', () => {
    expect(
      qdrantProviderSettingsSchema.safeParse({ url: 'http://localhost:6333' }).success,
    ).toBe(true)
    expect(
      qdrantProviderSettingsSchema.safeParse({ url: 'ftp://localhost:6333' }).success,
    ).toBe(false)
    expect(
      qdrantProviderSettingsSchema.safeParse({
        url: 'http://localhost:6333',
        unexpectedKey: 'secret-value',
      }).success,
    ).toBe(false)
  })

  it('describes config fields with presence booleans only (never secret values)', () => {
    const fields = describeQdrantConfigFields({
      QDRANT_URL: 'https://qdrant.internal:6333',
      QDRANT_API_KEY: 'super-secret-qdrant-token',
    })
    expect(fields.find((field) => field.name === 'QDRANT_URL')?.set).toBe(true)
    expect(fields.find((field) => field.name === 'QDRANT_API_KEY')?.set).toBe(true)
    expect(JSON.stringify(fields)).not.toContain('super-secret-qdrant-token')
    expect(JSON.stringify(fields)).not.toContain('qdrant.internal')
  })

  it('extracts typed settings from env vars', () => {
    const settings = resolveQdrantSettingsFromEnv({
      QDRANT_URL: 'http://127.0.0.1:6333',
      QDRANT_API_KEY: 'key-123',
      QDRANT_COLLECTION: 'custom_vectors',
      QDRANT_DIMENSION: '768',
      QDRANT_DISTANCE: 'Dot',
    })
    const parsed = qdrantProviderSettingsSchema.parse(settings)
    expect(parsed.collection).toBe('custom_vectors')
    expect(parsed.dimension).toBe(768)
    expect(parsed.distance).toBe('Dot')
  })

  it('sanitizes HTTP 401/403 and network errors without leaking URLs or API keys', async () => {
    const mockFetch = jest.fn(async () =>
      new Response('unauthorized: token super-secret-key invalid on https://internal.qdrant', {
        status: 401,
        headers: { 'content-type': 'text/plain' },
      }),
    ) as unknown as typeof fetch

    const driver = createQdrantVectorDriver({
      url: 'https://internal.qdrant:6333',
      apiKey: 'super-secret-key',
      collection: 'test_vectors',
      dimension: 8,
      distance: 'Cosine',
      timeoutMs: 2_000,
      fetchImpl: mockFetch,
    })

    const status = await driver.getStatus({ fresh: true })
    expect(status).toEqual({ available: false, reason: 'auth_failed' })

    await expect(driver.ensureReady()).rejects.toBeInstanceOf(QdrantClientError)
    try {
      await driver.ensureReady()
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      expect(msg).not.toContain('super-secret-key')
      expect(msg).not.toContain('internal.qdrant')
      expect((error as QdrantClientError).reasonCode).toBe('auth_failed')
    }
    await driver.close()
  })

  it('treats deleteForPrivacy on a missing collection (404) as a clean no-op', async () => {
    const mockFetch = jest.fn(async () =>
      new Response(JSON.stringify({ status: { error: 'Not found' } }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      }),
    ) as unknown as typeof fetch

    const driver = createQdrantVectorDriver({
      url: 'http://localhost:6333',
      collection: 'missing_collection',
      dimension: 8,
      distance: 'Cosine',
      timeoutMs: 2_000,
      fetchImpl: mockFetch,
    })

    await expect(
      driver.deleteForPrivacy('customers:person', 'rec-1', 'tenant-a'),
    ).resolves.toBeUndefined()
    await driver.close()
  })
})
