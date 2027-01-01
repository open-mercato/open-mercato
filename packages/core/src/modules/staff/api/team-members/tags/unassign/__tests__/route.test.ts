/** @jest-environment node */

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

jest.mock('../../../../guards', () => ({
  runStaffMutationGuards: jest.fn((...args: unknown[]) => mockRunStaffMutationGuards(...args)),
  runStaffMutationGuardAfterSuccess: jest.fn((...args: unknown[]) => mockRunStaffMutationGuardAfterSuccess(...args)),
}))

type RouteModule = typeof import('../route')
let postHandler: RouteModule['POST']

beforeAll(async () => {
  postHandler = (await import('../route')).POST
})

const buildRequest = () =>
  new Request('http://localhost/api/staff/team-members/tags/unassign', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ memberId: 'member-1', tag: 'vip' }),
  })

describe('staff team-members tags unassign route mutation guard', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
      features: ['staff.manage_team'],
    })
    mockResolveOrganizationScope.mockResolvedValue({ tenantId: 'tenant-1', selectedId: 'org-1', filterIds: ['org-1'] })
    mockParseScopedCommandInput.mockReturnValue({ memberId: 'member-1', tag: 'vip' })
    mockExecute.mockResolvedValue({ result: { memberId: 'member-1' }, logEntry: null })
    mockRunStaffMutationGuards.mockResolvedValue({ ok: true, afterSuccessCallbacks: [] })
  })

  it('blocks the tag removal when the mutation guard denies the request', async () => {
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
        resourceKind: 'staff.team_member',
        resourceId: 'member-1',
        operation: 'delete',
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
    expect(mockExecute).toHaveBeenCalledWith('staff.team-members.tags.unassign', expect.anything())
    expect(mockRunStaffMutationGuardAfterSuccess).toHaveBeenCalledWith(
      [{ guard: {}, metadata: { lock: 'token' } }],
      expect.objectContaining({
        resourceKind: 'staff.team_member',
        resourceId: 'member-1',
        operation: 'delete',
      }),
    )
  })

  it('does not run the after-success hook when the guard does not request it', async () => {
    const response = await postHandler(buildRequest())

    expect(response.status).toBe(200)
    expect(mockExecute).toHaveBeenCalled()
    expect(mockRunStaffMutationGuardAfterSuccess).not.toHaveBeenCalled()
  })

  it('enforces fail-closed authorized org scope (401/400/403/422/body mismatch) and never falls back to raw auth.orgId', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce(null)
    expect((await postHandler(buildRequest())).status).toBe(401)

    mockResolveOrganizationScope.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      selectedId: null,
      filterIds: ['org-2'],
      allowedIds: ['org-2'],
    })
    const missingSingle = await postHandler(buildRequest())
    expect(missingSingle.status).toBe(400)
    await expect(missingSingle.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

    mockResolveOrganizationScope.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })
    const allOrgs = await postHandler(
      new Request('http://localhost/api/staff/team-members/tags/unassign', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: 'om_selected_org=__all__' },
        body: JSON.stringify({ memberId: 'member-1', tag: 'vip' }),
      }),
    )
    expect(allOrgs.status).toBe(400)
    await expect(allOrgs.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

    for (const scope of [
      { tenantId: 'tenant-1', selectedId: null, filterIds: [], allowedIds: [] },
      { tenantId: 'tenant-1', selectedId: 'org-1', filterIds: ['org-1'], allowedIds: ['org-2'] },
      { tenantId: 'tenant-2', selectedId: 'org-2', filterIds: ['org-2'], allowedIds: ['org-2'] },
    ]) {
      mockResolveOrganizationScope.mockResolvedValueOnce(scope)
      expect((await postHandler(buildRequest())).status).toBe(403)
    }

    mockIsSelectionRejectedByFeatureScope.mockReturnValueOnce(true)
    mockResolveOrganizationScope.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      selectedId: null,
      filterIds: [],
      allowedIds: ['org-2'],
      selectionRejected: true,
    })
    expect((await postHandler(buildRequest())).status).toBe(403)

    mockResolveOrganizationScope.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      selectedId: null,
      filterIds: ['org-2'],
      allowedIds: ['org-2'],
      selectionRejected: true,
    })
    const stale = await postHandler(buildRequest())
    expect(stale.status).toBe(422)
    await expect(stale.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(stale.headers.get('set-cookie')).toBeNull()

    const mismatch = await postHandler(
      new Request('http://localhost/api/staff/team-members/tags/unassign', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ memberId: 'member-1', tag: 'vip', organizationId: 'org-2' }),
      }),
    )
    expect(mismatch.status).toBe(403)
    expect(mockExecute).not.toHaveBeenCalled()

    mockResolveOrganizationScope.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      selectedId: 'org-2',
      filterIds: ['org-2'],
      allowedIds: ['org-2'],
    })
    const okRes = await postHandler(buildRequest())
    expect(okRes.status).toBe(200)
    expect(mockExecute).toHaveBeenCalledWith(
      'staff.team-members.tags.unassign',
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
