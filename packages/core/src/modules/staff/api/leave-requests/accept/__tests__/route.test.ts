/** @jest-environment node */
import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScope = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn()
const mockParseScopedCommandInput = jest.fn()
const mockExecute = jest.fn()
const mockRunStaffMutationGuards = jest.fn()
const mockRunStaffMutationGuardAfterSuccess = jest.fn()

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'commandBus') return { execute: mockExecute }
    return undefined
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((req: Request) => mockGetAuthFromRequest(req)),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn((args: unknown) => mockResolveOrganizationScope(args)),
  isSelectionRejectedByFeatureScope: jest.fn((scope: unknown) => mockIsSelectionRejectedByFeatureScope(scope)),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key })),
}))

jest.mock('@open-mercato/shared/lib/api/scoped', () => ({
  parseScopedCommandInput: jest.fn((...args: unknown[]) => mockParseScopedCommandInput(...args)),
}))

jest.mock('../../../guards', () => ({
  runStaffMutationGuards: jest.fn((...args: unknown[]) => mockRunStaffMutationGuards(...args)),
  runStaffMutationGuardAfterSuccess: jest.fn((...args: unknown[]) => mockRunStaffMutationGuardAfterSuccess(...args)),
}))

type RouteModule = typeof import('../route')
let postHandler: RouteModule['POST']

beforeAll(async () => {
  postHandler = (await import('../route')).POST
})

const buildRequest = () =>
  new Request('http://localhost/api/staff/leave-requests/accept', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'leave-1' }),
  })

describe('staff leave-requests accept route mutation guard', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
      features: ['staff.leave_requests.manage'],
    })
    mockResolveOrganizationScope.mockResolvedValue({ tenantId: 'tenant-1', selectedId: 'org-1', filterIds: ['org-1'] })
    mockParseScopedCommandInput.mockReturnValue({ id: 'leave-1', decisionComment: null })
    mockExecute.mockResolvedValue({ result: { requestId: 'leave-1' }, logEntry: null })
    mockRunStaffMutationGuards.mockResolvedValue({ ok: true, afterSuccessCallbacks: [] })
  })

  it('blocks the decision when the mutation guard denies the request', async () => {
    mockRunStaffMutationGuards.mockResolvedValueOnce({
      ok: false,
      errorStatus: 423,
      errorBody: { error: 'Locked' },
      afterSuccessCallbacks: [],
    })

    const response = await postHandler(buildRequest())

    expect(response.status).toBe(423)
    await expect(response.json()).resolves.toEqual({ error: 'Locked' })
    expect(mockRunStaffMutationGuards).toHaveBeenCalledWith(
      mockContainer,
      expect.objectContaining({
        resourceKind: 'staff.leave_request',
        resourceId: 'leave-1',
        operation: 'update',
        requestMethod: 'POST',
      }),
    )
    expect(mockExecute).not.toHaveBeenCalled()
    expect(mockRunStaffMutationGuardAfterSuccess).not.toHaveBeenCalled()
  })

  it('runs the after-success hook when the guard requests it', async () => {
    mockRunStaffMutationGuards.mockResolvedValueOnce({
      ok: true,
      afterSuccessCallbacks: [{ guard: {}, metadata: { lock: 'token' } }],
    })

    const response = await postHandler(buildRequest())

    expect(response.status).toBe(200)
    expect(mockExecute).toHaveBeenCalledWith('staff.leave-requests.accept', expect.anything())
    expect(mockRunStaffMutationGuardAfterSuccess).toHaveBeenCalledWith(
      [{ guard: {}, metadata: { lock: 'token' } }],
      expect.objectContaining({
        resourceKind: 'staff.leave_request',
        resourceId: 'leave-1',
        operation: 'update',
      }),
    )
  })

  it('does not run the after-success hook when the guard does not request it', async () => {
    const response = await postHandler(buildRequest())

    expect(response.status).toBe(200)
    expect(mockExecute).toHaveBeenCalled()
    expect(mockRunStaffMutationGuardAfterSuccess).not.toHaveBeenCalled()
  })

  it('surfaces the status and body of an interceptor rejection that carries one', async () => {
    mockExecute.mockRejectedValueOnce(
      new CommandInterceptorError('Missing required fields', {
        status: 422,
        body: { error: 'Missing required fields', missingFields: ['decisionComment'] },
      }),
    )

    const response = await postHandler(buildRequest())

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toEqual({
      error: 'Missing required fields',
      missingFields: ['decisionComment'],
    })
  })

  it('keeps the generic response when an interceptor rejection carries no status', async () => {
    mockExecute.mockRejectedValueOnce(new CommandInterceptorError('Blocked without a status'))

    const response = await postHandler(buildRequest())

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: 'Failed to approve leave request.' })
  })

  it('strips caller-supplied decidedByUserId before invoking guards and commandBus', async () => {
    mockParseScopedCommandInput.mockReturnValueOnce({
      id: 'leave-1',
      decisionComment: 'ok',
      decidedByUserId: '99999999-9999-4999-8999-999999999999',
    })

    const response = await postHandler(buildRequest())

    expect(response.status).toBe(200)
    expect(mockRunStaffMutationGuards).toHaveBeenCalledWith(
      mockContainer,
      expect.objectContaining({
        mutationPayload: { id: 'leave-1', decisionComment: 'ok' },
      }),
    )
    expect(mockExecute).toHaveBeenCalledWith(
      'staff.leave-requests.accept',
      expect.objectContaining({
        input: { id: 'leave-1', decisionComment: 'ok' },
      }),
    )
  })

  it('rejects unauthenticated requests with 401', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce(null)
    const response = await postHandler(buildRequest())
    expect(response.status).toBe(401)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('returns 400 organization_scope_required when single-org selection is missing or __all__ is sent, without falling back to auth.orgId', async () => {
    mockResolveOrganizationScope.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      selectedId: null,
      filterIds: ['org-2'],
      allowedIds: ['org-2'],
    })
    const missingRes = await postHandler(buildRequest())
    expect(missingRes.status).toBe(400)
    await expect(missingRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

    mockResolveOrganizationScope.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })
    const allRes = await postHandler(
      new Request('http://localhost/api/staff/leave-requests/accept', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: 'om_selected_org=__all__' },
        body: JSON.stringify({ id: 'leave-1' }),
      }),
    )
    expect(allRes.status).toBe(400)
    await expect(allRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('returns 403 on empty, unauthorized, feature-rejected, or cross-tenant scope', async () => {
    for (const scope of [
      { tenantId: 'tenant-1', selectedId: null, filterIds: [], allowedIds: [] },
      { tenantId: 'tenant-1', selectedId: 'org-1', filterIds: ['org-1'], allowedIds: ['org-2'] },
      { tenantId: 'tenant-2', selectedId: 'org-2', filterIds: ['org-2'], allowedIds: ['org-2'] },
    ]) {
      mockResolveOrganizationScope.mockResolvedValueOnce(scope)
      const res = await postHandler(buildRequest())
      expect(res.status).toBe(403)
    }

    mockIsSelectionRejectedByFeatureScope.mockReturnValueOnce(true)
    mockResolveOrganizationScope.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      selectedId: null,
      filterIds: [],
      allowedIds: ['org-2'],
      selectionRejected: true,
    })
    const featureRes = await postHandler(buildRequest())
    expect(featureRes.status).toBe(403)
    expect(featureRes.headers.get('set-cookie')).toBeNull()
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('returns 422 organization_selection_invalid on stale selection without clearing cookie on POST', async () => {
    mockResolveOrganizationScope.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      selectedId: null,
      filterIds: ['org-2'],
      allowedIds: ['org-2'],
      selectionRejected: true,
    })
    const res = await postHandler(buildRequest())
    expect(res.status).toBe(422)
    await expect(res.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('rejects body organizationId/tenantId mismatch with 403 and invalid values with 400', async () => {
    const mismatchOrg = await postHandler(
      new Request('http://localhost/api/staff/leave-requests/accept', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'leave-1', organizationId: 'org-2' }),
      }),
    )
    expect(mismatchOrg.status).toBe(403)

    const mismatchTenant = await postHandler(
      new Request('http://localhost/api/staff/leave-requests/accept', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'leave-1', tenantId: 'tenant-2' }),
      }),
    )
    expect(mismatchTenant.status).toBe(403)

    const invalidOrg = await postHandler(
      new Request('http://localhost/api/staff/leave-requests/accept', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'leave-1', organizationId: '   ' }),
      }),
    )
    expect(invalidOrg.status).toBe(400)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('passes authorized selected org in ctx.auth.orgId and ctx.organizationIds rather than raw auth.orgId', async () => {
    mockResolveOrganizationScope.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      selectedId: 'org-2',
      filterIds: ['org-2'],
      allowedIds: ['org-2'],
    })
    const res = await postHandler(buildRequest())
    expect(res.status).toBe(200)
    expect(mockRunStaffMutationGuards).toHaveBeenCalledWith(
      mockContainer,
      expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-2' }),
    )
    expect(mockExecute).toHaveBeenCalledWith(
      'staff.leave-requests.accept',
      expect.objectContaining({
        ctx: expect.objectContaining({
          selectedOrganizationId: 'org-2',
          organizationIds: ['org-2'],
          auth: expect.objectContaining({ orgId: 'org-2', tenantId: 'tenant-1' }),
        }),
      }),
    )
  })
})
