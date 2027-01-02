/** @jest-environment node */

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'

const mockGetAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockLoadAcl = jest.fn()
let activeGeneration: string
const mockAcquireReindexLock = jest.fn()
const mockClearReindexLock = jest.fn()
const mockGetReindexLockStatus = jest.fn()
const mockReindexAll = jest.fn()
const mockCancelReindexProgress = jest.fn()
const mockRemoveQueuedJobsByScope = jest.fn()
const mockVectorCount = jest.fn()
const mockSaveEmbeddingSettings = jest.fn()
const mockResolveFeatureOrganizationAccess = jest.fn()
const mockPurgeEntity = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    locale: 'en',
    t: (_key: string, fallback?: string) => fallback ?? _key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))
jest.mock('../../lib/reindex-lock', () => ({
  ...jest.requireActual('../../lib/reindex-lock'),
  withReindexTransaction: async (em, _tenantId, _type, callback) => callback(em),
  getActiveReindexLock: async () => activeGeneration,
  acquireReindexLock: (...args: unknown[]) => mockAcquireReindexLock(...args),
  clearReindexLock: (...args: unknown[]) => mockClearReindexLock(...args),
  getReindexLockStatus: (...args: unknown[]) => mockGetReindexLockStatus(...args),
}))
jest.mock('../../lib/embedding-config', () => ({
  resolveEmbeddingConfigResult: jest.fn(async () => ({ config: null, source: 'env' })),
  resolveEmbeddingRuntimeConfig: jest.fn(async () => ({ config: null, source: 'env' })),
  resolveEmbeddingConfig: jest.fn(async () => null),
  getConfiguredProviders: jest.fn(() => ['openai']),
  getEffectiveDimension: jest.fn(() => 1536),
}))
jest.mock('../../lib/embedding-settings', () => ({
  saveEmbeddingSettings: (...args: unknown[]) => mockSaveEmbeddingSettings(...args),
}))
jest.mock('../../lib/auto-indexing', () => ({
  envDisablesAutoIndexing: jest.fn(() => false),
  resolveAutoIndexingEnabled: jest.fn(async () => true),
}))
jest.mock('../../lib/reindex-progress', () => ({
  ...jest.requireActual('../../lib/reindex-progress'),
  resolveOptionalProgressService: jest.fn(() => null),
  startReindexProgressJob: jest.fn(async () => null),
  completeReindexProgress: jest.fn(async () => undefined),
  failReindexProgress: jest.fn(async () => undefined),
  cancelReindexProgress: (...args: unknown[]) => mockCancelReindexProgress(...args),
}))
jest.mock('@open-mercato/shared/lib/indexers/status-log', () => ({
  recordIndexerLog: jest.fn(async () => undefined),
}))

import { POST as reindexEmbeddingsPost } from '../embeddings/reindex/route'
import { POST as cancelReindexPost } from '../embeddings/reindex/cancel/route'
import { GET as getEmbeddingsSettings, POST as updateEmbeddingsSettings } from '../embeddings/route'
import { DELETE as purgeSearchIndex } from '../index/route'

describe('Search embeddings org isolation (#13899: home org A, limited role on org B)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    activeGeneration = 'reindexing:active'
    mockAcquireReindexLock.mockImplementation(async (_db, { generation }) => {
      activeGeneration = generation
      return { acquired: true }
    })
    mockClearReindexLock.mockResolvedValue(undefined)
    mockGetReindexLockStatus.mockResolvedValue(null)
    mockReindexAll.mockResolvedValue({ success: true, entitiesProcessed: 1, recordsIndexed: 0, jobsEnqueued: 0, errors: [] })
    mockCancelReindexProgress.mockResolvedValue(undefined)
    mockRemoveQueuedJobsByScope.mockResolvedValue({ removed: 0 })
    mockVectorCount.mockResolvedValue(7)
    mockSaveEmbeddingSettings.mockResolvedValue(null)
    mockResolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: false, filterOrganizationIds: () => [ORG_B] })
    mockPurgeEntity.mockResolvedValue(undefined)
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-a-limited-to-b',
      tenantId: TENANT_ID,
      orgId: ORG_A,
      roles: ['org-b-search-admin'],
      isSuperAdmin: false,
    })
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['search.reindex', 'search.settings.view'],
      organizations: [ORG_B],
    })
    const em = {
      getKysely: jest.fn(() => ({})),
      find: jest.fn(async (Entity: { name?: string }) => {
        if (Entity?.name === 'Organization') {
          return [
            { id: ORG_A, isActive: true, descendantIds: [] },
            { id: ORG_B, isActive: true, descendantIds: [] },
          ]
        }
        return []
      }),
    }
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'vectorIndexQueue') return { removeQueuedJobsByScope: mockRemoveQueuedJobsByScope }
        if (name === 'rbacService') {
          return {
            loadAcl: mockLoadAcl,
            resolveFeatureOrganizationAccess: mockResolveFeatureOrganizationAccess,
          }
        }
        if (name === 'moduleConfigService') return { invalidate: jest.fn(async () => undefined) }
        if (name === 'searchIndexer') {
          return {
            reindexAllToVector: mockReindexAll,
            reindexEntityToVector: mockReindexAll,
            listEnabledEntities: () => ['customers:customer_entity'],
            purgeEntity: mockPurgeEntity,
          }
        }
        if (name === 'vectorDrivers') {
          return [{ id: 'pgvector', isHealthy: async () => true, count: mockVectorCount, getTableDimension: async () => 1536 }]
        }
        if (name === 'vectorIndexService') return { isAvailable: () => true }
        throw new Error(`Unexpected dependency: ${name}`)
      },
    })
  })

  it('POST /api/search/embeddings/reindex scopes lock and event to org B, never home org A', async () => {
    const res = await reindexEmbeddingsPost(
      new Request('http://localhost/api/search/embeddings/reindex', {
        method: 'POST',
        headers: { 'content-type': 'application/json', Cookie: `om_selected_org=${ORG_B}` },
        body: JSON.stringify({}),
      }),
    )

    expect(res.status).toBe(200)
    expect(mockAcquireReindexLock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: TENANT_ID, organizationId: ORG_B }),
    )
    expect(mockReindexAll).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT_ID, organizationId: ORG_B }),
    )
  })

  it('GET /api/search/embeddings counts documents in org B, never home org A', async () => {
    const res = await getEmbeddingsSettings(new Request('http://localhost/api/search/embeddings'))
    expect(res.status).toBe(200)
    expect(mockVectorCount).toHaveBeenCalledWith({ tenantId: TENANT_ID, organizationId: ORG_B })
  })

  it('POST /api/search/embeddings/reindex/cancel uses resolved org B and rejects unauthorized home org A with 422', async () => {
    const okRes = await cancelReindexPost(
      new Request('http://localhost/api/search/embeddings/reindex/cancel', {
        method: 'POST',
        headers: { Cookie: `om_selected_org=${ORG_B}` },
      }),
    )
    expect(okRes.status).toBe(200)
    expect(mockClearReindexLock).toHaveBeenCalledWith(expect.anything(), TENANT_ID, 'vector', ORG_B, activeGeneration)
    expect(mockCancelReindexProgress).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT_ID, organizationId: ORG_B }),
    )

    const rejectedRes = await cancelReindexPost(
      new Request('http://localhost/api/search/embeddings/reindex/cancel', {
        method: 'POST',
        headers: { Cookie: `om_selected_org=${ORG_A}` },
      }),
    )
    expect(rejectedRes.status).toBe(422)
    expect(mockClearReindexLock).toHaveBeenCalledTimes(1)
  })

  it('rejects an inaccessible selection without cancelling work in an authorized home organization', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-b', tenantId: TENANT_ID, orgId: ORG_B })
    const response = await cancelReindexPost(
      new Request('http://localhost/api/search/embeddings/reindex/cancel', {
        method: 'POST',
        headers: { Cookie: `om_selected_org=${ORG_A}` },
      }),
    )
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(mockRemoveQueuedJobsByScope).not.toHaveBeenCalled()
    expect(mockCancelReindexProgress).not.toHaveBeenCalled()
    expect(mockClearReindexLock).not.toHaveBeenCalled()
  })

  it('rejects selecting unauthorized home org A with 422 on reindex', async () => {
    const reindexRes = await reindexEmbeddingsPost(
      new Request('http://localhost/api/search/embeddings/reindex', {
        method: 'POST',
        headers: { 'content-type': 'application/json', Cookie: `om_selected_org=${ORG_A}` },
        body: JSON.stringify({}),
      }),
    )
    expect(reindexRes.status).toBe(422)
    expect(mockAcquireReindexLock).not.toHaveBeenCalled()
  })

  it('POST /api/search/embeddings rejects an invalid selected org cookie with 422 before persisting settings', async () => {
    mockResolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: true })
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['search.embeddings.manage'],
      organizations: null,
    })

    const res = await updateEmbeddingsSettings(
      new Request('http://localhost/api/search/embeddings', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Cookie: 'om_selected_org=99999999-9999-4999-8999-999999999999',
        },
        body: JSON.stringify({ autoIndexingEnabled: false }),
      }),
    )

    expect(res.status).toBe(422)
    expect(mockSaveEmbeddingSettings).not.toHaveBeenCalled()
  })

  it('GET /api/search/embeddings rejects unauthorized home org A with 422 + Set-Cookie clear and empty scope with 403', async () => {
    const rejectedRes = await getEmbeddingsSettings(
      new Request('http://localhost/api/search/embeddings', {
        headers: { Cookie: `om_selected_org=${ORG_A}` },
      }),
    )
    expect(rejectedRes.status).toBe(422)
    expect(rejectedRes.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(mockVectorCount).not.toHaveBeenCalled()

    mockLoadAcl.mockResolvedValueOnce({
      isSuperAdmin: false,
      features: ['search.embeddings.view'],
      organizations: [],
    })
    const emptyRes = await getEmbeddingsSettings(new Request('http://localhost/api/search/embeddings'))
    expect(emptyRes.status).toBe(403)
    expect(mockVectorCount).not.toHaveBeenCalled()
  })

  it('allows superadmin all-organizations mode (organizationId: null) on embeddings GET, reindex, and cancel', async () => {
    const superadminAuth = {
      sub: 'superadmin-1',
      tenantId: TENANT_ID,
      orgId: null,
      roles: ['superadmin'],
      isSuperAdmin: true,
    }
    mockGetAuthFromRequest.mockResolvedValue(superadminAuth)
    mockLoadAcl.mockResolvedValue({ isSuperAdmin: true, features: ['*'], organizations: null })
    mockResolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: true })

    const getRes = await getEmbeddingsSettings(new Request('http://localhost/api/search/embeddings'))
    expect(getRes.status).toBe(200)
    expect(mockVectorCount).toHaveBeenCalledWith({ tenantId: TENANT_ID, organizationId: undefined })

    const reindexRes = await reindexEmbeddingsPost(
      new Request('http://localhost/api/search/embeddings/reindex', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
    )
    expect(reindexRes.status).toBe(200)
    expect(mockAcquireReindexLock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: TENANT_ID, organizationId: null }),
    )

    const cancelRes = await cancelReindexPost(
      new Request('http://localhost/api/search/embeddings/reindex/cancel', { method: 'POST' }),
    )
    expect(cancelRes.status).toBe(200)
    expect(mockClearReindexLock).toHaveBeenCalledWith(expect.anything(), TENANT_ID, 'vector', null, activeGeneration)
  })

  it('DELETE /api/search/index rejects unauthorized home org A with 422 without purging fallback org B', async () => {
    const rejectedRes = await purgeSearchIndex(
      new Request('http://localhost/api/search/index?entityId=customers:customer_entity', {
        method: 'DELETE',
        headers: { Cookie: `om_selected_org=${ORG_A}` },
      }),
    )
    expect(rejectedRes.status).toBe(422)
    expect(await rejectedRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(mockPurgeEntity).not.toHaveBeenCalled()

    const okRes = await purgeSearchIndex(
      new Request('http://localhost/api/search/index?entityId=customers:customer_entity', {
        method: 'DELETE',
        headers: { Cookie: `om_selected_org=${ORG_B}` },
      }),
    )
    expect(okRes.status).toBe(200)
    expect(mockPurgeEntity).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT_ID, organizationId: ORG_B }),
    )
  })
})
