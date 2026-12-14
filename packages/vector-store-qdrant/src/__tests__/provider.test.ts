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
