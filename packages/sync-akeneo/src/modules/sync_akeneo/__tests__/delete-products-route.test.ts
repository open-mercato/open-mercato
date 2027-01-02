/** @jest-environment node */

import { metadata, POST } from '../api/delete-products/route'
import { AKENEO_DELETE_IMPORTED_PRODUCTS_QUEUE } from '../lib/delete-imported-products'
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'

const tenantId = '11111111-1111-4111-8111-111111111111'
const homeOrgId = '22222222-2222-4222-8222-222222222222'
const authorizedOrgId = '33333333-3333-4333-8333-333333333333'
const userId = '44444444-4444-4444-8444-444444444444'
const jobId = '55555555-5555-4555-8555-555555555555'

let mockAuth: { tenantId?: string | null; orgId?: string | null; sub?: string | null } | null = {
  tenantId,
  orgId: homeOrgId,
  sub: userId,
}

const resolveAuthorizedOrganizationIdMock = jest.fn<Promise<string | null>, [unknown]>(async () => authorizedOrgId)
const findAkeneoImportedProductIdsMock = jest.fn<Promise<string[]>, [unknown, unknown]>(async () => ['prod-1'])
const hasPendingCleanupMock = jest.fn(async (_em: unknown, _scope: unknown) => false)
const createJobMock = jest.fn(async () => ({ id: jobId }))
const enqueueMock = jest.fn(async () => undefined)
const getSyncQueueMock = jest.fn(() => ({ enqueue: enqueueMock }))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => mockAuth,
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: (input: unknown) => resolveAuthorizedOrganizationIdMock(input),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => {
      if (name === 'em') return { kind: 'mock-em' }
      if (name === 'progressService') return { createJob: createJobMock }
      return undefined
    },
  }),
}))

jest.mock('@open-mercato/core/modules/data_sync/lib/queue', () => ({
  getSyncQueue: (name: string) => getSyncQueueMock(name),
}))

jest.mock('../lib/delete-imported-products', () => ({
  ...jest.requireActual('../lib/delete-imported-products'),
  findAkeneoImportedProductIds: (em: unknown, scope: unknown) => findAkeneoImportedProductIdsMock(em, scope),
  hasPendingAkeneoProductCleanup: (em: unknown, scope: unknown) => hasPendingCleanupMock(em, scope),
}))

function createDeleteRequest(body: unknown = { confirm: true }): Request {
  return new Request('http://localhost/api/sync_akeneo/delete-products', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('POST /api/sync_akeneo/delete-products (#13900)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockAuth = { tenantId, orgId: homeOrgId, sub: userId }
    resolveAuthorizedOrganizationIdMock.mockResolvedValue(authorizedOrgId)
    findAkeneoImportedProductIdsMock.mockResolvedValue(['prod-1'])
  })

  it('requires both data_sync.configure and catalog.products.manage in route metadata', () => {
    expect(metadata.POST.requireAuth).toBe(true)
    expect(metadata.POST.requireFeatures).toEqual(['data_sync.configure', 'catalog.products.manage'])
  })

  it('scopes product lookup, progress job creation, and queue payload to the authorized organization, never auth.orgId', async () => {
    const request = createDeleteRequest()

    const response = await POST(request)

    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({
      ok: true,
      progressJobId: jobId,
      message: 'Started deleting Akeneo-imported products.',
    })
    expect(resolveAuthorizedOrganizationIdMock).toHaveBeenCalledWith(expect.objectContaining({ request }))
    const expectedScope = {
      organizationId: authorizedOrgId,
      tenantId,
      userId,
    }
    expect(findAkeneoImportedProductIdsMock).toHaveBeenCalledWith({ kind: 'mock-em' }, expectedScope)
    expect(createJobMock).toHaveBeenCalledWith(
      expect.objectContaining({
        jobType: 'sync_akeneo.delete_imported_products',
        totalCount: 1,
      }),
      expectedScope,
    )
    expect(getSyncQueueMock).toHaveBeenCalledWith(AKENEO_DELETE_IMPORTED_PRODUCTS_QUEUE)
    expect(enqueueMock).toHaveBeenCalledWith({
      progressJobId: jobId,
      scope: expectedScope,
    })
  })

  it('succeeds when auth.orgId is null (e.g. superadmin in All organizations) as long as an authorized org resolves', async () => {
    mockAuth = { tenantId, orgId: null, sub: userId }
    findAkeneoImportedProductIdsMock.mockResolvedValueOnce([])

    const response = await POST(createDeleteRequest())

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      ok: true,
      progressJobId: null,
      message: 'No Akeneo-imported products were found.',
    })
    expect(findAkeneoImportedProductIdsMock).toHaveBeenCalledWith(
      { kind: 'mock-em' },
      { organizationId: authorizedOrgId, tenantId, userId },
    )
    expect(createJobMock).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('enqueues a cleanup retry after the final product disappeared but mappings remain', async () => {
    findAkeneoImportedProductIdsMock.mockResolvedValueOnce([])
    hasPendingCleanupMock.mockResolvedValueOnce(true)
    const response = await POST(createDeleteRequest())
    expect(response.status).toBe(202)
    const scope = { organizationId: authorizedOrgId, tenantId, userId }
    expect(hasPendingCleanupMock).toHaveBeenCalledWith({ kind: 'mock-em' }, scope)
    expect(createJobMock).toHaveBeenCalledWith(expect.objectContaining({ totalCount: undefined }), scope)
    expect(enqueueMock).toHaveBeenCalledWith({ progressJobId: jobId, scope })
  })

  it('returns 401 when auth or tenantId is missing', async () => {
    mockAuth = null

    const response = await POST(createDeleteRequest())

    expect(response.status).toBe(401)
    expect(resolveAuthorizedOrganizationIdMock).not.toHaveBeenCalled()
    expect(findAkeneoImportedProductIdsMock).not.toHaveBeenCalled()
  })

  it('returns 400 organization_scope_required when no authorized organization resolves', async () => {
    resolveAuthorizedOrganizationIdMock.mockResolvedValueOnce(null)

    const response = await POST(createDeleteRequest())

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'organization_scope_required' })
    expect(findAkeneoImportedProductIdsMock).not.toHaveBeenCalled()
    expect(createJobMock).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('returns 403 when organization scope resolution denies access', async () => {
    resolveAuthorizedOrganizationIdMock.mockRejectedValueOnce(forbidden())

    const response = await POST(createDeleteRequest())

    expect(response.status).toBe(403)
    expect(findAkeneoImportedProductIdsMock).not.toHaveBeenCalled()
    expect(createJobMock).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('returns 422 when selected organization is invalid or unavailable', async () => {
    resolveAuthorizedOrganizationIdMock.mockRejectedValueOnce(
      new CrudHttpError(422, { error: 'Invalid selection', code: 'organization_selection_invalid' }),
    )

    const response = await POST(createDeleteRequest())

    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(findAkeneoImportedProductIdsMock).not.toHaveBeenCalled()
    expect(createJobMock).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })
})
