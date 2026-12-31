import { GET, POST } from '../api/first-import/route'
import { AKENEO_FIRST_IMPORT_QUEUE, getAkeneoFirstImportStatus } from '../lib/first-import'
import { getSyncQueue } from '@open-mercato/core/modules/data_sync/lib/queue'
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'

const homeScope = { organizationId: 'org-1', tenantId: 'tenant-1', userId: 'user-1' }
const authorizedOrgId = 'org-authorized'
const mockIsEnabled = jest.fn(async () => true)
const mockFindWithDecryption = jest.fn<Promise<Array<{ id: string }>>, unknown[]>(async () => [])
const mockCreateJob = jest.fn(async () => ({ id: 'sequence-job-1' }))
const mockListRuns = jest.fn(async () => ({ items: [], total: 0 }))
const mockEnqueue = jest.fn()
const mockResolveAuthorizedOrgId = jest.fn<Promise<string | null>, [unknown]>(async () => homeScope.organizationId)

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ orgId: homeScope.organizationId, tenantId: homeScope.tenantId, sub: homeScope.userId }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: (input: unknown) => mockResolveAuthorizedOrgId(input),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => {
    const services: Record<string, unknown> = {
      em: {},
      dataSyncRunService: { listRuns: mockListRuns },
      integrationStateService: { isEnabled: mockIsEnabled },
      progressService: { createJob: mockCreateJob },
    }
    return { resolve: (name: string) => services[name] }
  },
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: (key: string) => key }),
}))

jest.mock('@open-mercato/core/modules/data_sync/lib/queue', () => ({
  getSyncQueue: jest.fn(() => ({ enqueue: mockEnqueue })),
}))

jest.mock('../lib/first-import', () => ({
  ...jest.requireActual('../lib/first-import'),
  getAkeneoFirstImportStatus: jest.fn(async () => null),
}))

describe('Akeneo first import admission', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockResolveAuthorizedOrgId.mockResolvedValue(homeScope.organizationId)
  })

  it('returns a conflict for a disabled integration before creating a job', async () => {
    mockIsEnabled.mockResolvedValueOnce(false)

    const response = await POST(new Request('http://localhost/api/sync_akeneo/first-import', { method: 'POST' }))

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      ok: false,
      error: 'sync_akeneo.firstImport.integrationDisabled',
      code: 'integrationDisabled',
    })
    expect(mockIsEnabled).toHaveBeenCalledWith('sync_akeneo', homeScope)
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
    expect(mockCreateJob).not.toHaveBeenCalled()
    expect(getSyncQueue).not.toHaveBeenCalled()
  })

  it('keeps the existing conflict response when an enabled import is already running', async () => {
    mockFindWithDecryption.mockResolvedValueOnce([{ id: 'active-job-1' }])

    const response = await POST(new Request('http://localhost/api/sync_akeneo/first-import', { method: 'POST' }))

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ ok: false, error: 'The first full Akeneo import is already running.' })
    expect(mockCreateJob).not.toHaveBeenCalled()
    expect(getSyncQueue).not.toHaveBeenCalled()
  })

  it('queues the sequence in the authorized organization scope rather than auth.orgId', async () => {
    mockResolveAuthorizedOrgId.mockResolvedValueOnce(authorizedOrgId)
    const authorizedScope = { organizationId: authorizedOrgId, tenantId: homeScope.tenantId, userId: homeScope.userId }
    const request = new Request('http://localhost/api/sync_akeneo/first-import', { method: 'POST' })

    const response = await POST(request)

    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ ok: true, progressJobId: 'sequence-job-1' })
    expect(mockResolveAuthorizedOrgId).toHaveBeenCalledWith(expect.objectContaining({ request }))
    expect(mockIsEnabled).toHaveBeenCalledWith('sync_akeneo', authorizedScope)
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ organizationId: authorizedOrgId, tenantId: homeScope.tenantId }),
      expect.anything(),
      authorizedScope,
    )
    expect(mockCreateJob).toHaveBeenCalledWith(expect.objectContaining({ jobType: 'sync_akeneo.first_import' }), authorizedScope)
    expect(getSyncQueue).toHaveBeenCalledWith(AKENEO_FIRST_IMPORT_QUEUE)
    expect(mockEnqueue).toHaveBeenCalledWith({ progressJobId: 'sequence-job-1', scope: authorizedScope })
  })

  it('scopes GET status and completed product runs to the authorized organization', async () => {
    mockResolveAuthorizedOrgId.mockResolvedValueOnce(authorizedOrgId)
    mockListRuns.mockResolvedValueOnce({ items: [], total: 2 })
    const request = new Request('http://localhost/api/sync_akeneo/first-import')

    const response = await GET(request)

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      ok: true,
      sequence: null,
      hasCompletedProductImport: true,
    })
    expect(mockResolveAuthorizedOrgId).toHaveBeenCalledWith(expect.objectContaining({ request }))
    expect(getAkeneoFirstImportStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: { organizationId: authorizedOrgId, tenantId: homeScope.tenantId },
      }),
    )
    expect(mockListRuns).toHaveBeenCalledWith(
      expect.objectContaining({ integrationId: 'sync_akeneo', entityType: 'products' }),
      { organizationId: authorizedOrgId, tenantId: homeScope.tenantId },
    )
  })

  it('denies GET and POST when organization scope is missing, forbidden, or invalid', async () => {
    mockResolveAuthorizedOrgId.mockResolvedValueOnce(null)
    const missingGet = await GET(new Request('http://localhost/api/sync_akeneo/first-import'))
    expect(missingGet.status).toBe(400)

    mockResolveAuthorizedOrgId.mockRejectedValueOnce(forbidden())
    const deniedPost = await POST(new Request('http://localhost/api/sync_akeneo/first-import', { method: 'POST' }))
    expect(deniedPost.status).toBe(403)
    expect(mockCreateJob).not.toHaveBeenCalled()

    mockResolveAuthorizedOrgId.mockRejectedValueOnce(new CrudHttpError(422, { error: 'Invalid selection' }))
    const invalidPost = await POST(new Request('http://localhost/api/sync_akeneo/first-import', { method: 'POST' }))
    expect(invalidPost.status).toBe(422)
    expect(mockCreateJob).not.toHaveBeenCalled()
  })
})
