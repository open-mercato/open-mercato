const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

const mockAuth = jest.fn()
const mockContainer = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: () => mockAuth(),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: () => mockContainer(),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    tenantId: 'tenant-1',
    selectedId: 'org-1',
    filterIds: ['org-1'],
  })),
  resolveAuthorizedOrganizationIdForRequest: jest.fn(async () => 'org-1'),
}))
jest.mock('../../lib/reindex-scope', () => ({
  resolveReindexOrganizationScope: jest.fn(async () => ({ ok: true, organizationIds: ['org-1'], organizationId: 'org-1' })),
  canReadReindexProgress: jest.fn(() => true),
}))
jest.mock('../../lib/reindex-lock', () => ({
  getReindexLockStatus: jest.fn(async () => null),
  acquireReindexLock: jest.fn(async () => ({ acquired: true })),
  clearReindexLock: jest.fn(async () => undefined),
}))
jest.mock('../../lib/embedding-config', () => ({
  resolveEmbeddingConfigResult: jest.fn(async () => ({ config: null, source: 'env' })),
  resolveEmbeddingRuntimeConfig: jest.fn(async () => ({ config: null, source: 'env' })),
  resolveEmbeddingConfig: jest.fn(async () => null),
  getConfiguredProviders: jest.fn(() => ['openai']),
  getEffectiveDimension: jest.fn(() => 1536),
}))
jest.mock('../../lib/auto-indexing', () => ({
  envDisablesAutoIndexing: jest.fn(() => false),
  resolveAutoIndexingEnabled: jest.fn(async () => true),
}))

import { GET as vectorStoreGET } from '../settings/vector-store/route'
import { GET as settingsGET } from '../settings/route'
import { GET as embeddingsGET } from '../embeddings/route'
import { GET as indexGET, DELETE as indexDELETE } from '../index/route'
import { POST as reindexPOST } from '../embeddings/reindex/route'
import { acquireReindexLock } from '../../lib/reindex-lock'
import {
  createBindingFromCompatDriver,
  createStaticVectorStoreResolver,
  type VectorStoreResolver,
} from '../../../../vector/provider'
import type { VectorDriver } from '../../../../vector/types'

function createMockQdrantDriver(overrides: Partial<VectorDriver> = {}): VectorDriver {
  return {
    id: 'qdrant',
    supportsIndexDocFilter: false,
    supportsAccessTerms: false,
    ensureReady: jest.fn(async () => undefined),
    upsert: jest.fn(async () => undefined),
    delete: jest.fn(async () => undefined),
    getChecksum: jest.fn(async () => null),
    query: jest.fn(async () => []),
    count: jest.fn(async () => 42),
    getTableDimension: jest.fn(async () => 768),
    list: jest.fn(async () => []),
    purge: jest.fn(async () => undefined),
    getStatus: jest.fn(async () => ({ available: true })),
    isHealthy: jest.fn(async () => true),
    close: jest.fn(async () => undefined),
    ...overrides,
  }
}

function makeResolver(driver: VectorDriver, overrides?: {
  status?: 'ready' | 'unavailable'
  reasonCode?: string | null
  capabilities?: Partial<ReturnType<VectorStoreResolver['getDefaultBinding']>['capabilities']>
}): VectorStoreResolver {
  const baseBinding = createBindingFromCompatDriver({
    driver,
    providerId: 'open-mercato/qdrant',
    label: 'Qdrant',
    packageName: '@open-mercato/vector-store-qdrant',
    qualified: true,
    configFields: [
      { name: 'QDRANT_URL', set: true, hint: 'Qdrant URL', required: true },
      { name: 'QDRANT_API_KEY', set: true, hint: 'Qdrant API key', required: false },
    ],
  })
  const binding = {
    ...baseBinding,
    capabilities: Object.freeze({ ...baseBinding.capabilities, ...(overrides?.capabilities ?? {}) }),
    getHealth: async () => ({
      status: overrides?.status ?? 'ready',
      reasonCode: overrides?.status === 'unavailable' ? (overrides?.reasonCode ?? 'store_unreachable') : null,
    }),
  }
  return createStaticVectorStoreResolver({
    defaultBinding: binding,
    selectionMode: 'explicit',
  })
}

describe('vector-store-aware search API routes', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    process.env = {
      ...originalEnv,
      OPENAI_API_KEY: 'sk-test-never-leak',
      QDRANT_URL: 'https://qdrant.internal:6333',
      QDRANT_API_KEY: 'qdrant-secret-token-never-leak',
    }
    mockAuth.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('GET /api/search/settings/vector-store returns activeStore, registeredStores, and legacy fields without leaking secrets', async () => {
    const resolver = makeResolver(createMockQdrantDriver())
    mockContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'vectorStoreResolver') return resolver
        throw new Error(`Unexpected ${name}`)
      },
      dispose: jest.fn(),
    })

    const res = await vectorStoreGET(new Request('http://localhost/api/search/settings/vector-store'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.currentDriver).toBe('qdrant')
    expect(body.configured).toBe(true)
    expect(body.activeStore).toMatchObject({
      id: 'open-mercato/qdrant',
      label: 'Qdrant',
      status: 'ready',
      reasonCode: null,
      capabilities: expect.objectContaining({
        indexDocFilter: false,
        accessTerms: false,
        list: true,
        purge: true,
      }),
    })
    expect(body.registeredStores).toHaveLength(1)
    expect(body.drivers.find((driver: { id: string }) => driver.id === 'qdrant')?.implemented).toBe(true)
    const serialized = JSON.stringify(body)
    expect(serialized).not.toContain('qdrant-secret-token-never-leak')
    expect(serialized).not.toContain('qdrant.internal')
  })

  it('reports resolver failures safely and preserves the aggregate settings fallback', async () => {
    mockContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'vectorStoreResolver') throw new Error('https://vendor.test/private')
        if (name === 'em') return { getKysely: () => ({}) }
        if (name === 'searchService') return { getDefaultStrategies: () => ['tokens'] }
        if (name === 'searchStrategies') return []
        throw new Error(`Unexpected ${name}`)
      },
      dispose: jest.fn(),
    })
    const response = await settingsGET(new Request('http://localhost/api/search/settings'))
    expect(response.status).toBe(200)
    expect((await response.json()).settings.vectorStoreStatus).toBeNull()
    expect(mockReportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: '[internal] Vector store status unavailable' }),
      expect.objectContaining({ code: 'search.vector_store_status_failed' }),
    )
  })

  it('GET /api/search/settings composes vectorAvailable with vectorStoreStatus while preserving vectorConfigured', async () => {
    const resolver = makeResolver(createMockQdrantDriver(), {
      status: 'unavailable',
      reasonCode: 'auth_failed',
    })
    mockContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'vectorStoreResolver') return resolver
        if (name === 'em') return { getKysely: () => ({}) }
        if (name === 'searchService') return { getDefaultStrategies: () => ['tokens'] }
        if (name === 'searchStrategies') return [{ id: 'vector', name: 'Vector Search', priority: 20, isAvailable: async () => false }]
        throw new Error(`Unexpected ${name}`)
      },
      dispose: jest.fn(),
    })

    const res = await settingsGET(new Request('http://localhost/api/search/settings'))
    expect(res.status).toBe(200)
    const { settings } = await res.json()
    expect(settings.vectorConfigured).toBe(true)
    expect(settings.vectorAvailable).toBe(false)
    expect(settings.vectorStoreStatus).toMatchObject({
      id: 'open-mercato/qdrant',
      status: 'unavailable',
      reasonCode: 'auth_failed',
    })
  })

  it('GET /api/search/embeddings reads dimension and document count from active non-pgvector store without altering response keys', async () => {
    const qdrantDriver = createMockQdrantDriver()
    const resolver = makeResolver(qdrantDriver)
    mockContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'vectorStoreResolver') return resolver
        if (name === 'vectorDrivers') return resolver.getCompatDrivers()
        throw new Error(`Unexpected ${name}`)
      },
      dispose: jest.fn(),
    })

    const res = await embeddingsGET(new Request('http://localhost/api/search/embeddings'))
    expect(res.status).toBe(200)
    const { settings } = await res.json()
    expect(settings.indexedDimension).toBe(768)
    expect(settings.documentCount).toBe(42)
    expect(Object.keys(settings).sort()).toEqual([
      'autoIndexingEnabled',
      'autoIndexingLocked',
      'configuredProviders',
      'documentCount',
      'embeddingConfig',
      'embeddingConfigSource',
      'indexedDimension',
      'lockReason',
      'openaiConfigured',
      'providerAvailability',
      'reindexRequired',
    ])
  })

  it('GET/DELETE /api/search/index return 409 for unsupported capabilities and 503 when store is unavailable', async () => {
    const noListNoPurge = makeResolver(createMockQdrantDriver(), {
      capabilities: { list: false, purge: false },
    })
    const mockPurgeEntity = jest.fn()
    mockContainer.mockResolvedValue({
      hasRegistration: (name: string) => ['vectorStoreResolver', 'rbacService', 'searchIndexer'].includes(name),
      resolve: (name: string) => {
        if (name === 'vectorStoreResolver') return noListNoPurge
        if (name === 'rbacService') return { loadAcl: async () => ({ features: ['*'], isSuperAdmin: true }) }
        if (name === 'searchIndexer') return {
          listEnabledEntities: () => ['customers:person'],
          getEntityConfig: () => undefined,
          purgeEntity: mockPurgeEntity,
        }
        throw new Error(`Unexpected ${name}`)
      },
      dispose: jest.fn(),
    })

    const getRes = await indexGET(new Request('http://localhost/api/search/index'))
    expect(getRes.status).toBe(409)

    const deleteRes = await indexDELETE(new Request('http://localhost/api/search/index?confirmAll=true', { method: 'DELETE' }))
    expect(deleteRes.status).toBe(409)
    expect(mockPurgeEntity).not.toHaveBeenCalled()

    const unavailable = makeResolver(createMockQdrantDriver(), { status: 'unavailable', reasonCode: 'timeout' })
    mockContainer.mockResolvedValue({
      hasRegistration: (name: string) => ['vectorStoreResolver', 'rbacService', 'searchIndexer'].includes(name),
      resolve: (name: string) => {
        if (name === 'vectorStoreResolver') return unavailable
        if (name === 'rbacService') return { loadAcl: async () => ({ features: ['*'], isSuperAdmin: true }) }
        if (name === 'searchIndexer') return {
          listEnabledEntities: () => ['customers:person'],
          getEntityConfig: () => undefined,
          purgeEntity: mockPurgeEntity,
        }
        throw new Error(`Unexpected ${name}`)
      },
      dispose: jest.fn(),
    })

    expect((await indexGET(new Request('http://localhost/api/search/index'))).status).toBe(503)
    expect((await indexDELETE(new Request('http://localhost/api/search/index?confirmAll=true', { method: 'DELETE' }))).status).toBe(503)
  })

  it('POST /api/search/embeddings/reindex returns 503 when unavailable and 409 when purgeFirst lacks purge capability before locking', async () => {
    const noPurge = makeResolver(createMockQdrantDriver(), { capabilities: { purge: false } })
    mockContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'vectorStoreResolver') return noPurge
        if (name === 'em') return { getKysely: () => ({}) }
        throw new Error(`Unexpected ${name}`)
      },
      dispose: jest.fn(),
    })

    const res409 = await reindexPOST(new Request('http://localhost/api/search/embeddings/reindex', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ purgeFirst: true }),
    }))
    expect(res409.status).toBe(409)
    expect(acquireReindexLock).not.toHaveBeenCalled()

    const unavailable = makeResolver(createMockQdrantDriver(), { status: 'unavailable' })
    mockContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'vectorStoreResolver') return unavailable
        if (name === 'em') return { getKysely: () => ({}) }
        throw new Error(`Unexpected ${name}`)
      },
      dispose: jest.fn(),
    })

    const res503 = await reindexPOST(new Request('http://localhost/api/search/embeddings/reindex', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }))
    expect(res503.status).toBe(503)
    expect(acquireReindexLock).not.toHaveBeenCalled()
  })
})
