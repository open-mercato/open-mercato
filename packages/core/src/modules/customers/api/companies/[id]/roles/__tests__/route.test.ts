import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const companyId = '33333333-3333-4333-8333-333333333333'
const userId = '44444444-4444-4444-8444-444444444444'
const roleId = '55555555-5555-4555-8555-555555555555'

const mockCommandBus = {
  execute: jest.fn(),
}

const userHasAllFeaturesMock = jest.fn(async () => true)
const mockRbacService = {
  userHasAllFeatures: (...args: unknown[]) => userHasAllFeaturesMock(...args),
}

const mockContext = {
  container: {
    resolve: jest.fn((token: string) => {
      if (token === 'crudMutationGuardService') return mutationGuard
      if (token === 'commandBus') return mockCommandBus
      if (token === 'rbacService') return mockRbacService
      throw new Error(`Unexpected token: ${token}`)
    }),
  },
  em: {
    fork: jest.fn(),
  },
  auth: {
    sub: '66666666-6666-4666-8666-666666666666',
    tenantId,
    orgId: null,
    isSuperAdmin: true,
  },
  scope: {
    tenantId,
    selectedId: null,
    filterIds: null,
    allowedIds: null,
  },
  selectedOrganizationId: null,
  organizationIds: null,
  commandContext: {
    container: null,
    auth: {
      sub: '66666666-6666-4666-8666-666666666666',
      tenantId,
      orgId: null,
      isSuperAdmin: true,
    },
    organizationScope: {
      tenantId,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    },
    selectedOrganizationId: null,
    organizationIds: null,
    request: null,
  },
}
mockContext.commandContext.container = mockContext.container

const mutationGuard = { validateMutation: jest.fn(), afterMutationSuccess: jest.fn() }
const findOneWithDecryptionMock = jest.fn()
const findWithDecryptionMock = jest.fn()
const isOrganizationReadAccessAllowedMock = jest.fn(() => true)

jest.mock('../../../../../lib/interactionRequestContext', () => ({
  resolveCustomersRequestContext: jest.fn(async () => mockContext),
  resolveAuthActorId: jest.fn(() => mockContext.auth.sub),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScopeGuard', () => ({
  isOrganizationReadAccessAllowed: (...args: unknown[]) => isOrganizationReadAccessAllowedMock(...args),
}))

describe('/api/customers/companies/[id]/roles', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    isOrganizationReadAccessAllowedMock.mockReturnValue(true)
    mockCommandBus.execute.mockResolvedValue({
      result: { roleId },
      logEntry: null,
    })
    mutationGuard.validateMutation.mockResolvedValue({
      ok: true,
      shouldRunAfterSuccess: true,
      metadata: { token: 'guard' },
    })
    mutationGuard.afterMutationSuccess.mockResolvedValue(undefined)
    findOneWithDecryptionMock.mockResolvedValue({
      id: companyId,
      kind: 'company',
      organizationId,
      tenantId,
    })
    findWithDecryptionMock.mockResolvedValue([])
  })

  it('uses the target company scope when the current org selector is empty', async () => {
    const { POST } = await import('../route')

    const response = await POST(
      new Request(`http://localhost/api/customers/companies/${companyId}/roles`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ roleType: 'test', userId }),
      }),
      { params: { id: companyId } },
    )

    expect(response.status).toBe(201)
    expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
      mockContext.em,
      expect.any(Function),
      expect.objectContaining({
        id: companyId,
        kind: 'company',
        deletedAt: null,
      }),
      undefined,
      {
        tenantId,
        organizationId: null,
      },
    )
    expect(mutationGuard.validateMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        organizationId,
        resourceKind: 'customers.company',
        resourceId: companyId,
      }),
    )
    expect(mockCommandBus.execute).toHaveBeenCalledWith(
      'customers.entityRoles.create',
      expect.objectContaining({
        input: expect.objectContaining({
          entityType: 'company',
          entityId: companyId,
          roleType: 'test',
          userId,
          organizationId,
          tenantId,
        }),
        ctx: expect.objectContaining({
          selectedOrganizationId: organizationId,
          organizationIds: [organizationId],
        }),
      }),
    )
    expect(mutationGuard.afterMutationSuccess).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        organizationId,
        resourceKind: 'customers.company',
        resourceId: companyId,
      }),
    )
  })

  it('denies GET when the actor lacks the customers.roles.view feature', async () => {
    userHasAllFeaturesMock.mockResolvedValue(false)
    const { GET } = await import('../route')

    const response = await GET(
      new Request(`http://localhost/api/customers/companies/${companyId}/roles`, {
        method: 'GET',
      }),
      { params: { id: companyId } },
    )

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'Access denied' })
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('denies a cross-org write as not-found (404), byte-identical to a missing entity (#5504)', async () => {
    // ensureRouteOrganizationAccess is shared by GET/POST/PUT/DELETE. A caller who
    // holds customers.roles.manage but whose scope excludes the company's org must
    // not learn the company exists through the write path: the org denial collapses
    // into the same 404 the caller gets for a company that does not exist. The org
    // guard runs before the request body is read, so pinning POST covers all four
    // methods at once (#5504).
    userHasAllFeaturesMock.mockResolvedValue(true)
    isOrganizationReadAccessAllowedMock.mockReturnValue(false)
    const { POST } = await import('../route')

    findOneWithDecryptionMock.mockResolvedValueOnce({
      id: companyId,
      kind: 'company',
      tenantId,
      organizationId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      deletedAt: null,
    })
    const foreignOrgResponse = await POST(
      new Request(`http://localhost/api/customers/companies/${companyId}/roles`, { method: 'POST', body: '{}' }),
      { params: { id: companyId } },
    )

    findOneWithDecryptionMock.mockResolvedValueOnce(null)
    const missingResponse = await POST(
      new Request(`http://localhost/api/customers/companies/${companyId}/roles`, { method: 'POST', body: '{}' }),
      { params: { id: companyId } },
    )

    const foreignOrgBody = await foreignOrgResponse.json()
    const missingBody = await missingResponse.json()

    expect(foreignOrgResponse.status).toBe(404)
    expect(missingResponse.status).toBe(404)
    // The oracle is closed only if the two rejections are indistinguishable.
    expect(missingBody).toEqual(foreignOrgBody)
    expect(foreignOrgBody).toEqual({ error: 'Customer not found' })
    // The cross-org write never reached the command bus.
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('strips the role optimistic-lock header from parent guards while forwarding it to updateEntityRoleCommand (#8869)', async () => {
    userHasAllFeaturesMock.mockResolvedValue(true)
    const expectedVersion = '2026-12-19T20:37:25.411Z'
    const putRequest = new Request(`http://localhost/api/customers/companies/${companyId}/roles?roleId=${roleId}`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        [OPTIMISTIC_LOCK_HEADER_NAME]: expectedVersion,
      },
      body: JSON.stringify({ userId }),
    })
    const originalRequest = mockContext.commandContext.request
    mockContext.commandContext.request = putRequest as unknown as null
    findOneWithDecryptionMock.mockResolvedValueOnce({
      id: roleId,
      entityType: 'company',
      entityId: companyId,
      organizationId,
      tenantId,
      deletedAt: null,
    })
    try {
      const { PUT } = await import('../route')
      const response = await PUT(putRequest, { params: { id: companyId } })
      expect(response.status).toBe(200)
      expect(mutationGuard.validateMutation).toHaveBeenCalledTimes(1)
      const guardInput = mutationGuard.validateMutation.mock.calls[0][0]
      expect(guardInput.resourceKind).toBe('customers.company')
      expect(guardInput.resourceId).toBe(companyId)
      expect(guardInput.requestHeaders.get(OPTIMISTIC_LOCK_HEADER_NAME)).toBeNull()
      expect(mockCommandBus.execute).toHaveBeenCalledWith(
        'customers.entityRoles.update',
        expect.objectContaining({
          ctx: expect.objectContaining({ request: putRequest }),
        }),
      )
      expect(putRequest.headers.get(OPTIMISTIC_LOCK_HEADER_NAME)).toBe(expectedVersion)
    } finally {
      mockContext.commandContext.request = originalRequest
    }
  })

  it('keeps the parent version on the DELETE guard and passes the separate assignment version to the command', async () => {
    const parentVersion = '2026-12-19T20:37:25.411Z'
    const expectedRoleUpdatedAt = '2026-12-20T08:13:52.937Z'
    const request = new Request(`http://localhost/api/customers/companies/${companyId}/roles?roleId=${roleId}&expectedRoleUpdatedAt=${expectedRoleUpdatedAt}`, {
      method: 'DELETE', headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: parentVersion },
    })
    findOneWithDecryptionMock.mockResolvedValueOnce({
      id: roleId, entityType: 'company', entityId: companyId, organizationId, tenantId, deletedAt: null,
    })
    const { DELETE } = await import('../route')
    const response = await DELETE(request, { params: { id: companyId } })
    expect(response.status).toBe(200)
    const guard = mutationGuard.validateMutation.mock.calls[0][0]
    expect(guard).toMatchObject({ resourceKind: 'customers.company', resourceId: companyId })
    expect(guard.requestHeaders.get(OPTIMISTIC_LOCK_HEADER_NAME)).toBe(parentVersion)
    expect(mockCommandBus.execute).toHaveBeenCalledWith(
      'customers.entityRoles.delete', expect.objectContaining({ input: { id: roleId, organizationId, tenantId, expectedRoleUpdatedAt } }),
    )
    expect(mutationGuard.afterMutationSuccess).toHaveBeenCalledTimes(1)
  })

  it('rejects a malformed role version before running the DELETE command', async () => {
    const { DELETE } = await import('../route')
    const response = await DELETE(new Request(
      `http://localhost/api/customers/companies/${companyId}/roles?roleId=${roleId}&expectedRoleUpdatedAt=unknown`, { method: 'DELETE' },
    ), { params: { id: companyId } })
    expect(response.status).toBe(400)
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('denies non-super-admin principals with null tenantId before querying entity roles (#2825)', async () => {
    const originalAuth = mockContext.auth
    mockContext.auth = {
      sub: '66666666-6666-4666-8666-666666666666',
      tenantId: null as unknown as string,
      orgId: null,
      isSuperAdmin: false,
    }
    findOneWithDecryptionMock.mockReset()
    try {
      const { GET } = await import('../route')
      const response = await GET(
        new Request(`http://localhost/api/customers/companies/${companyId}/roles`),
        { params: { id: companyId } },
      )
      expect(response.status).toBe(404)
      expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
    } finally {
      mockContext.auth = originalAuth
    }
  })
})
