/** @jest-environment node */

const mockGetAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()

const mockSyncRunService = {
  getRun: jest.fn(),
  markStatus: jest.fn(),
}

const mockProgressService = {
  markCancelled: jest.fn(),
  getJob: jest.fn(),
  isCancellationRequested: jest.fn(),
}

const mockIntegrationStateService = {
  upsert: jest.fn(),
}

const mockIntegrationLogService = {
  write: jest.fn(),
}

const mockCrudMutationGuardService = {
  validateMutation: jest.fn(),
  afterMutationSuccess: jest.fn(),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((request: Request) => mockGetAuthFromRequest(request)),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(() => mockCreateRequestContainer()),
}))

type RouteModule = typeof import('../cancel')
let postHandler: RouteModule['POST']

beforeAll(async () => {
  const routeModule = await import('../cancel')
  postHandler = routeModule.POST
})

describe('data_sync cancel run route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (token: string) => {
        if (token === 'dataSyncRunService') return mockSyncRunService
        if (token === 'progressService') return mockProgressService
        if (token === 'integrationStateService') return mockIntegrationStateService
        if (token === 'integrationLogService') return mockIntegrationLogService
        if (token === 'crudMutationGuardService') return mockCrudMutationGuardService
        throw new Error(`Unexpected token: ${token}`)
      },
    })
    mockCrudMutationGuardService.validateMutation.mockResolvedValue({ ok: true, shouldRunAfterSuccess: true, metadata: null })
    mockCrudMutationGuardService.afterMutationSuccess.mockResolvedValue(undefined)
    mockSyncRunService.getRun.mockResolvedValue({
      id: '11111111-1111-4111-8111-111111111111',
      integrationId: 'sync_excel',
      status: 'running',
      progressJobId: '22222222-2222-4222-8222-222222222222',
    })
    mockSyncRunService.markStatus.mockResolvedValue({ id: '11111111-1111-4111-8111-111111111111', status: 'cancelled' })
    mockProgressService.markCancelled.mockResolvedValue(undefined)
    mockIntegrationStateService.upsert.mockResolvedValue(undefined)
    mockIntegrationLogService.write.mockResolvedValue(undefined)
  })

  it('returns 401 when auth is missing', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce(null)

    const response = await postHandler(new Request('http://localhost/api/data_sync/runs/1/cancel', { method: 'POST' }), {
      params: { id: '11111111-1111-4111-8111-111111111111' },
    })

    expect(response.status).toBe(401)
  })

  // `orgId: null` + `actorOrgId` is the shape `applySuperAdminScope` produces for an
  // all-organizations selection. Answering 401 for it sent `apiFetch` into a refresh loop.
  it('falls back to the actor organization instead of answering 401 in the all-organizations scope', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: null,
      actorOrgId: 'org-1',
      isSuperAdmin: true,
    })

    const response = await postHandler(
      new Request('http://localhost/api/data_sync/runs/11111111-1111-4111-8111-111111111111/cancel', { method: 'POST' }),
      { params: { id: '11111111-1111-4111-8111-111111111111' } },
    )

    expect(response.status).toBe(200)
    expect(mockSyncRunService.getRun).toHaveBeenCalledWith(
      '11111111-1111-4111-8111-111111111111',
      { organizationId: 'org-1', tenantId: 'tenant-1' },
    )
    expect(mockProgressService.markCancelled).toHaveBeenCalledWith('22222222-2222-4222-8222-222222222222', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      userId: 'user-1',
    })
  })

  // When the super-admin override also switched tenants, the actor organization belongs to
  // another tenant — the fallback must not fabricate a cross-tenant scope, and the answer
  // must not be a 401 (which would re-enter the session-refresh loop).
  it('answers 400 and cancels nothing when the actor organization belongs to another tenant', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-2',
      orgId: null,
      actorOrgId: 'org-1',
      actorTenantId: 'tenant-1',
      isSuperAdmin: true,
    })

    const response = await postHandler(
      new Request('http://localhost/api/data_sync/runs/11111111-1111-4111-8111-111111111111/cancel', { method: 'POST' }),
      { params: { id: '11111111-1111-4111-8111-111111111111' } },
    )

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(mockSyncRunService.getRun).not.toHaveBeenCalled()
    expect(mockSyncRunService.markStatus).not.toHaveBeenCalled()
    expect(mockProgressService.markCancelled).not.toHaveBeenCalled()
    expect(mockCrudMutationGuardService.validateMutation).not.toHaveBeenCalled()
  })

  describe('organization the route acts in (#12014)', () => {
    const HOME_ORG_ID = '33333333-3333-4333-8333-333333333333'
    const ORG_B_ID = '44444444-4444-4444-8444-444444444444'
    const RUN_ID = '11111111-1111-4111-8111-111111111111'

    function useScopedContainer(accessibleOrganizationIds: string[]) {
      const em = {
        find: jest.fn(async (_entity: unknown, where: { id?: { $in?: string[] } }) =>
          (where.id?.$in ?? []).map((id) => ({ id, descendantIds: [] }))),
      }
      const rbacService = {
        loadAcl: jest.fn(async () => ({
          isSuperAdmin: false,
          features: ['data_sync.run'],
          organizations: accessibleOrganizationIds,
        })),
      }
      mockCreateRequestContainer.mockResolvedValue({
        resolve: (token: string) => {
          if (token === 'em') return em
          if (token === 'rbacService') return rbacService
          if (token === 'dataSyncRunService') return mockSyncRunService
          if (token === 'progressService') return mockProgressService
          if (token === 'integrationStateService') return mockIntegrationStateService
          if (token === 'integrationLogService') return mockIntegrationLogService
          if (token === 'crudMutationGuardService') return mockCrudMutationGuardService
          throw new Error(`Unexpected token: ${token}`)
        },
      })
    }

    function cancelRequest(selectedOrganizationId?: string) {
      return new Request(`http://localhost/api/data_sync/runs/${RUN_ID}/cancel`, {
        method: 'POST',
        headers: selectedOrganizationId ? { cookie: `om_selected_org=${selectedOrganizationId}` } : {},
      })
    }

    beforeEach(() => {
      mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: HOME_ORG_ID })
    })

    it('cancels in the selected organization instead of the home organization', async () => {
      useScopedContainer([HOME_ORG_ID, ORG_B_ID])

      const response = await postHandler(cancelRequest(ORG_B_ID), { params: { id: RUN_ID } })

      expect(response.status).toBe(200)
      expect(mockSyncRunService.getRun).toHaveBeenCalledWith(RUN_ID, { organizationId: ORG_B_ID, tenantId: 'tenant-1' })
      expect(mockSyncRunService.getRun).not.toHaveBeenCalledWith(RUN_ID, expect.objectContaining({ organizationId: HOME_ORG_ID }))
      expect(mockProgressService.markCancelled).toHaveBeenCalledWith(
        '22222222-2222-4222-8222-222222222222',
        expect.objectContaining({ organizationId: ORG_B_ID }),
      )
    })

    it('cancels in the only allowed organization when the home organization is not accessible', async () => {
      useScopedContainer([ORG_B_ID])

      const response = await postHandler(cancelRequest(), { params: { id: RUN_ID } })

      expect(response.status).toBe(200)
      expect(mockSyncRunService.getRun).toHaveBeenCalledWith(RUN_ID, { organizationId: ORG_B_ID, tenantId: 'tenant-1' })
    })

    it('refuses with 422 and touches no run when the selected organization is not accessible', async () => {
      useScopedContainer([ORG_B_ID])

      await expect(postHandler(cancelRequest(HOME_ORG_ID), { params: { id: RUN_ID } }))
        .rejects.toMatchObject({ status: 422, body: { code: 'organization_selection_invalid' } })
      expect(mockSyncRunService.getRun).not.toHaveBeenCalled()
      expect(mockSyncRunService.markStatus).not.toHaveBeenCalled()
      expect(mockProgressService.markCancelled).not.toHaveBeenCalled()
    })
  })

  it('marks the run as cancelled and records operational state and logs', async () => {
    const response = await postHandler(
      new Request('http://localhost/api/data_sync/runs/11111111-1111-4111-8111-111111111111/cancel', { method: 'POST' }),
      { params: { id: '11111111-1111-4111-8111-111111111111' } },
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ ok: true })
    expect(mockProgressService.markCancelled).toHaveBeenCalledWith('22222222-2222-4222-8222-222222222222', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      userId: 'user-1',
    })
    expect(mockSyncRunService.markStatus).toHaveBeenCalledWith(
      '11111111-1111-4111-8111-111111111111',
      'cancelled',
      { organizationId: 'org-1', tenantId: 'tenant-1' },
    )
    expect(mockSyncRunService.markStatus.mock.invocationCallOrder[0]).toBeLessThan(
      mockProgressService.markCancelled.mock.invocationCallOrder[0],
    )
    expect(mockIntegrationStateService.upsert).toHaveBeenCalledWith('sync_excel', expect.objectContaining({
      lastHealthStatus: 'degraded',
      lastHealthCheckedAt: expect.any(Date),
    }), {
      organizationId: 'org-1',
      tenantId: 'tenant-1',
    })
    expect(mockIntegrationLogService.write).toHaveBeenCalledWith(expect.objectContaining({
      integrationId: 'sync_excel',
      runId: '11111111-1111-4111-8111-111111111111',
      level: 'warn',
      message: 'Sync run cancelled',
      payload: expect.objectContaining({
        operationalStatus: 'cancelled',
      }),
    }), {
      organizationId: 'org-1',
      tenantId: 'tenant-1',
    })
    expect(mockCrudMutationGuardService.validateMutation).toHaveBeenCalledWith(expect.objectContaining({
      resourceKind: 'data_sync.run',
      resourceId: '11111111-1111-4111-8111-111111111111',
      operation: 'custom',
    }))
    expect(mockCrudMutationGuardService.afterMutationSuccess).toHaveBeenCalledWith(expect.objectContaining({
      resourceKind: 'data_sync.run',
      resourceId: '11111111-1111-4111-8111-111111111111',
    }))
  })

  it('returns 409 without cancelling progress when a worker wins the terminal transition', async () => {
    mockSyncRunService.markStatus.mockResolvedValueOnce({
      id: '11111111-1111-4111-8111-111111111111',
      status: 'failed',
      lastError: 'Akeneo credentials are incomplete',
    })

    const response = await postHandler(
      new Request('http://localhost/api/data_sync/runs/11111111-1111-4111-8111-111111111111/cancel', { method: 'POST' }),
      { params: { id: '11111111-1111-4111-8111-111111111111' } },
    )

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({ error: 'Only pending or running runs can be cancelled' })
    expect(mockProgressService.markCancelled).not.toHaveBeenCalled()
    expect(mockIntegrationStateService.upsert).not.toHaveBeenCalled()
    expect(mockIntegrationLogService.write).not.toHaveBeenCalled()
    expect(mockCrudMutationGuardService.afterMutationSuccess).not.toHaveBeenCalled()
  })

  it('short-circuits the cancellation when the mutation guard blocks it', async () => {
    mockCrudMutationGuardService.validateMutation.mockResolvedValueOnce({
      ok: false,
      status: 403,
      body: { error: 'Blocked by guard' },
    })

    const response = await postHandler(
      new Request('http://localhost/api/data_sync/runs/11111111-1111-4111-8111-111111111111/cancel', { method: 'POST' }),
      { params: { id: '11111111-1111-4111-8111-111111111111' } },
    )

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({ error: 'Blocked by guard' })
    expect(mockSyncRunService.markStatus).not.toHaveBeenCalled()
    expect(mockProgressService.markCancelled).not.toHaveBeenCalled()
    expect(mockCrudMutationGuardService.afterMutationSuccess).not.toHaveBeenCalled()
  })
})
