/** @jest-environment node */

import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { StaffLeaveRequest, StaffTeamMember } from '../../data/entities'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222221'
const ORG_B = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const MEMBER_A = '44444444-4444-4444-8444-444444444441'
const MEMBER_B = '44444444-4444-4444-8444-444444444442'
const REQUEST_A = '55555555-5555-4555-8555-555555555551'
const REQUEST_B = '55555555-5555-4555-8555-555555555552'
const NIL_UUID = '00000000-0000-0000-0000-000000000000'

type CapturedCrudConfig = {
  list: {
    cacheScope: (query: Record<string, unknown>, ctx: CrudCtx) => Promise<string | null | undefined>
    buildFilters: (query: Record<string, unknown>, ctx: CrudCtx) => Promise<Record<string, unknown>>
  }
  actions: {
    create: { mapInput: (args: { raw: unknown; ctx: CrudCtx }) => Promise<Record<string, unknown>> }
    update: { mapInput: (args: { raw: unknown; ctx: CrudCtx }) => Promise<Record<string, unknown>> }
    delete: { mapInput: (args: { parsed: unknown; ctx: CrudCtx }) => Promise<Record<string, unknown>> }
  }
}

let capturedConfig: CapturedCrudConfig | null = null

const mockFindWithDecryption = jest.fn()
const mockFindOneWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: (config: CapturedCrudConfig) => {
    capturedConfig = config
    return { GET: jest.fn(), POST: jest.fn(), PUT: jest.fn(), DELETE: jest.fn() }
  },
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

import { buildLeaveRequestFilters } from '../leave-requests'

function makeOrgScopedRbac(grantsByOrg: Record<string, string[]>) {
  return {
    userHasAllFeatures: jest.fn(async (_sub: string, required: string[], scope: { organizationId: string | null }) => {
      if (!scope.organizationId) return false
      const granted = grantsByOrg[scope.organizationId] ?? []
      return required.every((feature) => granted.includes(feature))
    }),
    resolveFeatureOrganizationAccess: jest.fn(async (_sub: string, required: readonly string[]) => ({
      unrestricted: false,
      filterOrganizationIds: (orgs: readonly { id: string }[]) =>
        orgs
          .map((org) => org.id)
          .filter((id) => required.every((feature) => (grantsByOrg[id] ?? []).includes(feature))),
    })),
  }
}

function makeAllOrgsCtx(grantsByOrg: Record<string, string[]>, requestUrl = 'http://localhost/api/staff/leave-requests'): CrudCtx {
  const rbac = makeOrgScopedRbac(grantsByOrg)
  const em = {
    fork: jest.fn().mockReturnThis(),
    find: jest.fn(async () => [
      { id: ORG_A, ancestorIds: [] },
      { id: ORG_B, ancestorIds: [] },
    ]),
  }
  return {
    auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: null },
    organizationScope: { selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT_ID },
    selectedOrganizationId: null,
    organizationIds: null,
    request: new Request(requestUrl),
    container: {
      resolve: (token: string) => {
        if (token === 'rbacService') return rbac
        if (token === 'em') return em
        return null
      },
    },
  } as unknown as CrudCtx
}

describe('leave-requests all-organizations permission scoping (#13913)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockFindWithDecryption.mockResolvedValue([])
    mockFindOneWithDecryption.mockResolvedValue(null)
  })

  it('narrows GET list to org B only when staff.leave_requests.manage is limited to org B', async () => {
    const ctx = makeAllOrgsCtx({
      [ORG_A]: [],
      [ORG_B]: ['staff.leave_requests.manage'],
    })

    const filters = await buildLeaveRequestFilters({ page: 1, pageSize: 50 }, ctx)

    expect(filters).toEqual({ organization_id: { $in: [ORG_B] } })
  })

  it('returns NIL_UUID on GET when user only holds an unrestricted role without staff features', async () => {
    const ctx = makeAllOrgsCtx({
      [ORG_A]: [],
      [ORG_B]: [],
    })

    const filters = await buildLeaveRequestFilters({ page: 1, pageSize: 50 }, ctx)

    expect(filters).toEqual({ id: NIL_UUID })
  })

  it('combines org-B manage access with own-member org-A self-view without exposing colleagues in org A', async () => {
    const ctx = makeAllOrgsCtx({
      [ORG_A]: ['staff.my_leave_requests.view'],
      [ORG_B]: ['staff.leave_requests.manage'],
    })
    mockFindWithDecryption.mockResolvedValueOnce([{ id: MEMBER_A, organizationId: ORG_A }])

    const filters = await buildLeaveRequestFilters({ page: 1, pageSize: 50 }, ctx)

    expect(filters).toEqual({
      $and: [
        {
          $or: [
            { organization_id: { $in: [ORG_B] } },
            { organization_id: ORG_A, member_id: MEMBER_A },
          ],
        },
      ],
    })
  })

  it('forbids PUT on an org-A leave request when manage is limited to org B under All organizations', async () => {
    const ctx = makeAllOrgsCtx({
      [ORG_A]: [],
      [ORG_B]: ['staff.leave_requests.manage'],
    })
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === StaffLeaveRequest) {
        return { id: REQUEST_A, organizationId: ORG_A, member: MEMBER_A }
      }
      return null
    })

    await expect(
      capturedConfig!.actions.update.mapInput({
        raw: { id: REQUEST_A, startDate: '2028-04-01', endDate: '2028-04-02' },
        ctx,
      }),
    ).rejects.toMatchObject({ status: 403 })
  })

  it('allows PUT on an org-B leave request when manage is limited to org B under All organizations', async () => {
    const ctx = makeAllOrgsCtx({
      [ORG_A]: [],
      [ORG_B]: ['staff.leave_requests.manage'],
    })
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === StaffLeaveRequest) {
        return { id: REQUEST_B, organizationId: ORG_B, member: MEMBER_B }
      }
      if (entity === StaffTeamMember) return null
      return null
    })

    const result = await capturedConfig!.actions.update.mapInput({
      raw: { id: REQUEST_B, note: 'Updated in org B' },
      ctx,
    })

    expect(result).toMatchObject({ id: REQUEST_B, note: 'Updated in org B' })
  })

  it('forbids DELETE on an org-A leave request and allows DELETE on org B under All organizations', async () => {
    const ctx = makeAllOrgsCtx(
      {
        [ORG_A]: [],
        [ORG_B]: ['staff.leave_requests.manage'],
      },
      `http://localhost/api/staff/leave-requests?id=${REQUEST_A}`,
    )
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: { id?: string }) => {
      if (entity === StaffLeaveRequest && where.id === REQUEST_A) {
        return { id: REQUEST_A, organizationId: ORG_A, member: MEMBER_A }
      }
      if (entity === StaffLeaveRequest && where.id === REQUEST_B) {
        return { id: REQUEST_B, organizationId: ORG_B, member: MEMBER_B }
      }
      return null
    })

    await expect(
      capturedConfig!.actions.delete.mapInput({ parsed: { id: REQUEST_A }, ctx }),
    ).rejects.toMatchObject({ status: 403 })

    const ctxB = makeAllOrgsCtx(
      {
        [ORG_A]: [],
        [ORG_B]: ['staff.leave_requests.manage'],
      },
      `http://localhost/api/staff/leave-requests?id=${REQUEST_B}`,
    )
    await expect(
      capturedConfig!.actions.delete.mapInput({ parsed: { id: REQUEST_B }, ctx: ctxB }),
    ).resolves.toEqual({ id: REQUEST_B })
  })

  it('forbids POST targeting org A and allows POST targeting org B under All organizations', async () => {
    const ctx = makeAllOrgsCtx({
      [ORG_A]: [],
      [ORG_B]: ['staff.leave_requests.manage'],
    })

    await expect(
      capturedConfig!.actions.create.mapInput({
        raw: {
          organizationId: ORG_A,
          memberId: MEMBER_A,
          startDate: '2028-05-01',
          endDate: '2028-05-02',
          timezone: 'UTC',
        },
        ctx,
      }),
    ).rejects.toMatchObject({ status: 403 })

    const created = await capturedConfig!.actions.create.mapInput({
      raw: {
        organizationId: ORG_B,
        memberId: MEMBER_B,
        startDate: '2028-05-01',
        endDate: '2028-05-02',
        timezone: 'UTC',
      },
      ctx,
    })
    expect(created).toMatchObject({ organizationId: ORG_B, memberId: MEMBER_B })
  })

  it('forbids POST when om_selected_org=orgB (or home org B) but payload.organizationId targets org A', async () => {
    const ctx = makeAllOrgsCtx({
      [ORG_A]: [],
      [ORG_B]: ['staff.leave_requests.manage'],
    })
    // Simulate caller selecting orgB while holding an unrestricted base role (allowedIds: null)
    const selectedOrgBCtx = {
      ...ctx,
      selectedOrganizationId: ORG_B,
      organizationIds: [ORG_B],
      organizationScope: {
        selectedId: ORG_B,
        filterIds: [ORG_B],
        allowedIds: null,
        tenantId: TENANT_ID,
      },
      auth: { ...ctx.auth, orgId: ORG_B },
    }

    await expect(
      capturedConfig!.actions.create.mapInput({
        raw: {
          organizationId: ORG_A,
          memberId: MEMBER_A,
          startDate: '2028-05-01',
          endDate: '2028-05-02',
          timezone: 'UTC',
        },
        ctx: selectedOrgBCtx,
      }),
    ).rejects.toMatchObject({ status: 403 })

    // Home org B with no selectedId and unrestricted allowedIds, payload explicitly targets orgA
    const homeOrgBCtx = {
      ...ctx,
      selectedOrganizationId: null,
      organizationIds: null,
      organizationScope: {
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId: TENANT_ID,
      },
      auth: { ...ctx.auth, orgId: ORG_B },
    }

    await expect(
      capturedConfig!.actions.create.mapInput({
        raw: {
          organizationId: ORG_A,
          memberId: MEMBER_A,
          startDate: '2028-05-01',
          endDate: '2028-05-02',
          timezone: 'UTC',
        },
        ctx: homeOrgBCtx,
      }),
    ).rejects.toMatchObject({ status: 403 })

    // Malformed organizationId must be rejected with 400 rather than falling back to singleOrgId
    await expect(
      capturedConfig!.actions.create.mapInput({
        raw: {
          organizationId: 'not-a-uuid',
          memberId: MEMBER_B,
          startDate: '2028-05-01',
          endDate: '2028-05-02',
          timezone: 'UTC',
        },
        ctx: selectedOrgBCtx,
      }),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('allows PUT for a single-org-limited user under All organizations without failing requireOrganization', async () => {
    const ctx = makeAllOrgsCtx({
      [ORG_A]: [],
      [ORG_B]: ['staff.leave_requests.manage'],
    })
    const limitedOrgBCtx = {
      ...ctx,
      selectedOrganizationId: null,
      organizationIds: [ORG_B],
      organizationScope: {
        selectedId: null,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        tenantId: TENANT_ID,
      },
      auth: { ...ctx.auth, orgId: null },
    }
    mockFindOneWithDecryption.mockResolvedValue(null)

    const result = await capturedConfig!.actions.update.mapInput({
      raw: { id: REQUEST_B, note: 'Updated by single-org user under __all__' },
      ctx: limitedOrgBCtx,
    })
    expect(result).toMatchObject({ id: REQUEST_B, note: 'Updated by single-org user under __all__' })
  })

  it('does not fall back to auth.orgId under All organizations for GET, PUT, or DELETE when auth.orgId is home org B', async () => {
    const ctx = makeAllOrgsCtx({
      [ORG_A]: [],
      [ORG_B]: ['staff.leave_requests.manage'],
    })
    const homeOrgBCtx = {
      ...ctx,
      selectedOrganizationId: null,
      organizationIds: null,
      organizationScope: {
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId: TENANT_ID,
      },
      auth: { ...ctx.auth, orgId: ORG_B },
    }
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === StaffLeaveRequest) {
        return { id: REQUEST_A, organizationId: ORG_A, member: MEMBER_A }
      }
      return null
    })

    const filters = await buildLeaveRequestFilters({ page: 1, pageSize: 50 }, homeOrgBCtx)
    expect(filters).toEqual({ organization_id: { $in: [ORG_B] } })

    await expect(
      capturedConfig!.actions.update.mapInput({
        raw: { id: REQUEST_A, note: 'Cross-org edit attempt' },
        ctx: homeOrgBCtx,
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      capturedConfig!.actions.delete.mapInput({
        parsed: { id: REQUEST_A },
        ctx: homeOrgBCtx,
      }),
    ).rejects.toMatchObject({ status: 403 })
  })

  it('partitions list cacheScope by resolved per-organization feature access under All organizations', async () => {
    const ctxWithManage = makeAllOrgsCtx({
      [ORG_A]: [],
      [ORG_B]: ['staff.leave_requests.manage'],
    })
    const ctxAfterRevoke = makeAllOrgsCtx({
      [ORG_A]: [],
      [ORG_B]: [],
    })

    const keyWithManage = await capturedConfig!.list.cacheScope({ page: 1, pageSize: 50 }, ctxWithManage)
    const keyAfterRevoke = await capturedConfig!.list.cacheScope({ page: 1, pageSize: 50 }, ctxAfterRevoke)

    expect(keyWithManage).toBeTruthy()
    expect(keyAfterRevoke).toBeTruthy()
    expect(keyWithManage).not.toEqual(keyAfterRevoke)
  })
})
