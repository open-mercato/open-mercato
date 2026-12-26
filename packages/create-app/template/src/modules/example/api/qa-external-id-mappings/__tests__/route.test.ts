/** @jest-environment node */

const mockCreateRequestContainer = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockRunRouteMutationGuards = jest.fn()
const mockFindOneWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScopeForRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => mockRunRouteMutationGuards(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

import { beforeAuth, DELETE, metadata, PATCH, POST } from '../route'

class FakeSyncExternalIdMapping {}

const VALID_ENTITY_ID = '11111111-1111-4111-8111-111111111111'
const VALID_MAPPING_ID = '22222222-2222-4222-8222-222222222222'
const VALID_AUTH = {
  sub: 'user-1',
  tenantId: 'tenant-1',
  orgId: 'org-1',
}

function makeRequest(method: string, body: unknown): Request {
  return new Request('http://localhost/api/example/qa-external-id-mappings', {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function makeContainer(options?: { hasEntity?: boolean }) {
  const flush = jest.fn().mockResolvedValue(undefined)
  const em = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({
      id: VALID_MAPPING_ID,
      ...data,
    })),
    persist: jest.fn(() => ({ flush })),
    remove: jest.fn(() => ({ flush })),
    flush,
  }
  const dispose = jest.fn().mockResolvedValue(undefined)
  const container = {
    resolve: jest.fn((token: string, opts?: { allowUnregistered?: boolean }) => {
      if (token === 'em') return em
      if (token === 'SyncExternalIdMapping') {
        if (options?.hasEntity === false) {
          if (opts?.allowUnregistered) return undefined
          const err = new Error(`Could not resolve '${token}'.`)
          err.name = 'AwilixResolutionError'
          throw err
        }
        return FakeSyncExternalIdMapping
      }
      throw new Error(`Unexpected token: ${token}`)
    }),
    dispose,
  }
  return { container, em, flush, dispose }
}

describe('/api/example/qa-external-id-mappings', () => {
  const originalFlag = process.env.OM_INTEGRATION_TEST

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.OM_INTEGRATION_TEST = 'true'
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: 'org-1',
      filterIds: ['org-1'],
      allowedIds: ['org-1'],
      tenantId: 'tenant-1',
      selectionRejected: false,
    })
    mockRunRouteMutationGuards.mockResolvedValue({
      ok: true,
      runAfterSuccess: jest.fn().mockResolvedValue(undefined),
    })
  })

  afterAll(() => {
    if (originalFlag === undefined) delete process.env.OM_INTEGRATION_TEST
    else process.env.OM_INTEGRATION_TEST = originalFlag
  })

  it('declares requireAuth and integrations.manage feature metadata on all methods', () => {
    expect(metadata).toEqual({
      POST: { requireAuth: true, requireFeatures: ['integrations.manage'] },
      PATCH: { requireAuth: true, requireFeatures: ['integrations.manage'] },
      DELETE: { requireAuth: true, requireFeatures: ['integrations.manage'] },
    })
  })

  it('returns 404 from beforeAuth and handlers whenever OM_INTEGRATION_TEST is off', async () => {
    delete process.env.OM_INTEGRATION_TEST
    const unauthReq = makeRequest('POST', {})
    const beforeRes = await beforeAuth(unauthReq, { method: 'POST', params: {} })
    expect(beforeRes?.status).toBe(404)

    process.env.OM_INTEGRATION_TEST = 'false'
    const authPostRes = await POST(
      makeRequest('POST', {
        integrationId: 'int-1',
        entityType: 'customers.person',
        entityId: VALID_ENTITY_ID,
        externalId: 'EXT-1',
      }),
      { auth: VALID_AUTH as any },
    )
    expect(authPostRes.status).toBe(404)
    expect(mockCreateRequestContainer).not.toHaveBeenCalled()
  })

  it('returns null from beforeAuth when OM_INTEGRATION_TEST=true', async () => {
    const res = await beforeAuth(makeRequest('POST', {}), { method: 'POST', params: {} })
    expect(res).toBeNull()
  })

  it('returns 401 when dispatcher ctx.auth is absent', async () => {
    const res = await POST(
      makeRequest('POST', {
        integrationId: 'int-1',
        entityType: 'customers.person',
        entityId: VALID_ENTITY_ID,
        externalId: 'EXT-1',
      }),
    )
    expect(res.status).toBe(401)
    expect(mockCreateRequestContainer).not.toHaveBeenCalled()
  })

  it('validates payloads with Zod and returns 400 on invalid body', async () => {
    const res = await POST(makeRequest('POST', { integrationId: '' }), { auth: VALID_AUTH as any })
    expect(res.status).toBe(400)
    expect(mockCreateRequestContainer).not.toHaveBeenCalled()
  })

  it('creates a scoped SyncExternalIdMapping via 1 request container, runs mutation guards, and disposes container', async () => {
    const { container, em, flush, dispose } = makeContainer()
    mockCreateRequestContainer.mockResolvedValue(container)
    const runAfterSuccess = jest.fn().mockResolvedValue(undefined)
    mockRunRouteMutationGuards.mockResolvedValue({ ok: true, runAfterSuccess })

    const res = await POST(
      makeRequest('POST', {
        integrationId: 'erp-1',
        entityType: 'customers.person',
        entityId: VALID_ENTITY_ID,
        externalId: 'EXT-42',
      }),
      { auth: VALID_AUTH as any },
    )

    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({ id: VALID_MAPPING_ID })
    expect(mockCreateRequestContainer).toHaveBeenCalledTimes(1)
    expect(mockResolveOrganizationScopeForRequest).toHaveBeenCalledWith({
      container,
      auth: VALID_AUTH,
      request: expect.any(Request),
    })
    expect(em.create).toHaveBeenCalledWith(
      FakeSyncExternalIdMapping,
      expect.objectContaining({
        integrationId: 'erp-1',
        internalEntityType: 'customers.person',
        internalEntityId: VALID_ENTITY_ID,
        externalId: 'EXT-42',
        syncStatus: 'synced',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      }),
    )
    expect(flush).toHaveBeenCalledTimes(1)
    expect(runAfterSuccess).toHaveBeenCalledWith(VALID_MAPPING_ID)
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('updates and deletes records strictly inside tenant + organization scope via findOneWithDecryption', async () => {
    const { container, em, flush, dispose } = makeContainer()
    mockCreateRequestContainer.mockResolvedValue(container)
    const record = { id: VALID_MAPPING_ID, externalId: 'OLD', syncStatus: 'synced' as const }
    mockFindOneWithDecryption.mockResolvedValueOnce(record).mockResolvedValueOnce(record)

    const patchRes = await PATCH(
      makeRequest('PATCH', { id: VALID_MAPPING_ID, externalId: 'NEW', syncStatus: 'pending' }),
      { auth: VALID_AUTH as any },
    )
    expect(patchRes.status).toBe(200)
    expect(mockFindOneWithDecryption).toHaveBeenNthCalledWith(
      1,
      em,
      FakeSyncExternalIdMapping,
      { id: VALID_MAPPING_ID, tenantId: 'tenant-1', organizationId: 'org-1', deletedAt: null },
      undefined,
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    expect(record.externalId).toBe('NEW')
    expect(record.syncStatus).toBe('pending')

    const deleteRes = await DELETE(
      makeRequest('DELETE', { id: VALID_MAPPING_ID }),
      { auth: VALID_AUTH as any },
    )
    expect(deleteRes.status).toBe(200)
    expect(mockFindOneWithDecryption).toHaveBeenNthCalledWith(
      2,
      em,
      FakeSyncExternalIdMapping,
      { id: VALID_MAPPING_ID, tenantId: 'tenant-1', organizationId: 'org-1' },
      undefined,
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    expect(em.remove).toHaveBeenCalledWith(record)
    expect(flush).toHaveBeenCalledTimes(2)
    expect(dispose).toHaveBeenCalledTimes(2)
  })

  it('returns 503 when integrations entity is not registered and 400 when organization scope is missing', async () => {
    const { container: noEntityContainer } = makeContainer({ hasEntity: false })
    mockCreateRequestContainer.mockResolvedValueOnce(noEntityContainer)
    const missingModuleRes = await DELETE(
      makeRequest('DELETE', { id: VALID_MAPPING_ID }),
      { auth: VALID_AUTH as any },
    )
    expect(missingModuleRes.status).toBe(503)

    const { container } = makeContainer()
    mockCreateRequestContainer.mockResolvedValueOnce(container)
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: 'tenant-1',
      selectionRejected: false,
    })
    const missingOrgRes = await DELETE(
      makeRequest('DELETE', { id: VALID_MAPPING_ID }),
      { auth: VALID_AUTH as any },
    )
    expect(missingOrgRes.status).toBe(400)
  })
})
