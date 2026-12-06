/** @jest-environment node */
const mockRbac: { userHasAllFeatures: jest.Mock; getGrantedFeatures: jest.Mock } = {
  userHasAllFeatures: jest.fn(),
  getGrantedFeatures: jest.fn(async () => []),
}
const mockStaffMember: { value: { id: string } | null } = { value: { id: 'member-1' } }
const mockFindStaffMember = jest.fn(async () => mockStaffMember.value)
const mockAuth = jest.fn(() => ({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' }))
const mockComputePm = jest.fn(async () => ({ role: 'pm' }))
const mockComputeCollab = jest.fn(async () => ({ role: 'collab' }))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => {
      if (name === 'em') return { fork: () => ({}) }
      if (name === 'rbacService') return mockRbac
      throw new Error(`[internal] ${name} is not registered`)
    },
  }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => mockAuth(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({ tenantId: 'tenant-1' }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScopeFilter', () => ({
  resolveSingleOrganizationIdOrDeny: () => 'org-1',
}))

jest.mock('../../../_shared/withTimesheetInterceptors', () => {
  const { NextResponse } = jest.requireActual('next/server')
  return {
    readSearchParamsRecord: () => ({}),
    runTimesheetInterceptors: async () => ({
      ok: true,
      session: { respond: (status: number, body: unknown) => NextResponse.json(body, { status }) },
    }),
  }
})

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: async () => mockFindStaffMember(),
}))

jest.mock('../../../../../lib/timesheets-projects/computeProjectsKpis', () => ({
  computePmProjectsKpis: (...args: unknown[]) => mockComputePm(...(args as [])),
  computeCollabProjectsKpis: (...args: unknown[]) => mockComputeCollab(...(args as [])),
}))

import { GET } from '../route'

const MANAGE_FEATURE = 'staff.timesheets.projects.manage'

function request() {
  return new Request('http://localhost/api/staff/timesheets/projects/kpis')
}

describe('GET /api/staff/timesheets/projects/kpis — PM vs own KPIs', () => {
  beforeEach(() => {
    mockRbac.userHasAllFeatures.mockReset()
    mockComputePm.mockClear()
    mockComputeCollab.mockClear()
    mockFindStaffMember.mockClear()
    mockStaffMember.value = { id: 'member-1' }
  })

  it('returns the PM shape when the caller holds projects.manage in the selected scope', async () => {
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    const res = await GET(request())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ role: 'pm' })
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith('user-1', [MANAGE_FEATURE], {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    expect(mockComputeCollab).not.toHaveBeenCalled()
  })

  it('returns the caller’s own KPIs without projects.manage', async () => {
    mockRbac.userHasAllFeatures.mockResolvedValue(false)
    const res = await GET(request())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ role: 'collab' })
    expect(mockComputePm).not.toHaveBeenCalled()
    expect(mockComputeCollab).toHaveBeenCalledWith(expect.objectContaining({ staffMemberId: 'member-1' }))
  })

  it.each([true, false])('uses an API key’s scoped grants without treating its creator as staff (%s)', async (allowed) => {
    const keyAuth = {
      sub: 'api_key:organization-key', tenantId: 'tenant-1', orgId: 'org-1', isApiKey: true, userId: 'user-1',
    }
    mockAuth.mockReturnValueOnce(keyAuth)
    mockRbac.userHasAllFeatures.mockResolvedValue(allowed)

    const response = await GET(request())

    expect(response.status).toBe(allowed ? 200 : 403)
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith(keyAuth.sub, [MANAGE_FEATURE], {
      tenantId: 'tenant-1', organizationId: 'org-1',
    })
    expect(mockFindStaffMember).not.toHaveBeenCalled()
    expect(mockComputeCollab).not.toHaveBeenCalled()
    if (allowed) expect(mockComputePm).toHaveBeenCalledWith(expect.objectContaining({ callerStaffMemberId: null }))
  })

  it('falls back to own KPIs instead of failing when the RBAC check throws', async () => {
    mockRbac.userHasAllFeatures.mockRejectedValue(new Error('[internal] rbac down'))
    const res = await GET(request())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ role: 'collab' })
    expect(mockComputePm).not.toHaveBeenCalled()
  })

  it('keeps the 403 for a non-PM caller with no linked staff member', async () => {
    mockRbac.userHasAllFeatures.mockResolvedValue(false)
    mockStaffMember.value = null
    const res = await GET(request())
    expect(res.status).toBe(403)
    expect(mockComputeCollab).not.toHaveBeenCalled()
  })
})
