import { buildLeaveRequestFilters } from '../leave-requests'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

const { findWithDecryption, findOneWithDecryption } = jest.requireMock('@open-mercato/shared/lib/encryption/find')

describe('buildLeaveRequestFilters (#4739)', () => {
  const NIL_UUID = '00000000-0000-0000-0000-000000000000'

  function createMockCtx(opts?: {
    userId?: string
    canManage?: boolean
    canSend?: boolean
    canViewSelf?: boolean
    memberRecord?: { id: string } | null
    foundMembers?: Array<{ id: string }>
  }): CrudCtx {
    const userId = opts?.userId ?? '11111111-1111-1111-1111-111111111111'
    const canManage = opts?.canManage ?? false
    const canSend = opts?.canSend ?? false
    const canViewSelf = opts?.canViewSelf ?? false
    const memberRecord = opts?.memberRecord ?? null
    const foundMembers = opts?.foundMembers ?? []

    const mockRbac = {
      userHasAllFeatures: jest.fn().mockImplementation((sub: string, features: string[]) => {
        if (features.includes('staff.leave_requests.manage')) return Promise.resolve(canManage)
        if (features.includes('staff.leave_requests.send')) return Promise.resolve(canSend)
        if (features.includes('staff.my_leave_requests.send')) return Promise.resolve(canSend)
        if (features.includes('staff.my_leave_requests.view')) return Promise.resolve(canViewSelf)
        return Promise.resolve(false)
      }),
    }

    const mockEm = {
      fork: jest.fn().mockReturnThis(),
    }

    findOneWithDecryption.mockResolvedValue(memberRecord)
    findWithDecryption.mockResolvedValue(foundMembers)

    return {
      auth: {
        sub: userId,
        tenantId: 'tenant-1',
        orgId: 'org-1',
      },
      organizationScope: { tenantId: 'tenant-1', selectedId: 'org-1' },
      selectedOrganizationId: 'org-1',
      container: {
        resolve: jest.fn((name: string) => {
          if (name === 'rbacService') return mockRbac
          if (name === 'em') return mockEm
          return null
        }),
      },
    } as unknown as CrudCtx
  }

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('rejects unauthorized searches before reading any member data', async () => {
    await expect(buildLeaveRequestFilters({ page: 1, pageSize: 50, search: 'Ada' }, createMockCtx()))
      .rejects.toMatchObject({ status: 403 })
    expect(findOneWithDecryption).not.toHaveBeenCalled()
    expect(findWithDecryption).not.toHaveBeenCalled()
  })

  it('intersects an explicit manager member filter with a scoped name search', async () => {
    const memberId = '22222222-2222-4222-8222-222222222222'
    const ctx = createMockCtx({ canManage: true, foundMembers: [{ id: 'another-member' }] })
    await expect(buildLeaveRequestFilters({ page: 1, pageSize: 50, memberId, search: 'Ada' }, ctx))
      .resolves.toEqual({ id: NIL_UUID, member_id: memberId })
    expect(findWithDecryption).toHaveBeenCalledWith(
      expect.anything(), expect.anything(),
      expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-1', deletedAt: null }),
      { fields: ['id'] }, { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
  })

  it('does not return personal requests when the search matches only a colleague', async () => {
    const ctx = createMockCtx({ canViewSelf: true, memberRecord: { id: 'me' }, foundMembers: [{ id: 'colleague' }] })
    await expect(buildLeaveRequestFilters({ page: 1, pageSize: 50, search: 'Ada' }, ctx))
      .resolves.toEqual({ id: NIL_UUID, member_id: 'me' })
  })

  it('permits a manager API key without treating the key as a member user id', async () => {
    const ctx = createMockCtx({ canManage: true })
    ctx.auth = { ...ctx.auth!, sub: 'api_key:key', isApiKey: true }
    await expect(buildLeaveRequestFilters({ page: 1, pageSize: 50 }, ctx)).resolves.toEqual({})
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('assigns NIL_UUID (not string sentinel __no_access__) when viewer has no manage access and no team-member record', async () => {
    const ctx = createMockCtx({
      canManage: false,
      canViewSelf: true,
      memberRecord: null,
    })

    const filters = await buildLeaveRequestFilters({ page: 1, pageSize: 50 }, ctx)

    expect(filters.id).toBe(NIL_UUID)
    expect(filters.id).not.toBe('__no_access__')
    expect(filters.id).not.toBe('__no_match__')
  })

  it('assigns NIL_UUID (not string sentinel __no_match__) when search query finds no team members', async () => {
    const ctx = createMockCtx({
      canManage: true,
      foundMembers: [],
    })

    const filters = await buildLeaveRequestFilters({ page: 1, pageSize: 50, search: 'NonExistent' }, ctx)

    expect(filters.id).toBe(NIL_UUID)
    expect(filters.id).not.toBe('__no_match__')
    expect(filters.id).not.toBe('__no_access__')
  })

  it('filters by member_id when viewer is not manager but has a valid team member record', async () => {
    const memberId = '22222222-2222-2222-2222-222222222222'
    const ctx = createMockCtx({
      canManage: false,
      canViewSelf: true,
      memberRecord: { id: memberId },
    })

    const filters = await buildLeaveRequestFilters({ page: 1, pageSize: 50 }, ctx)

    expect(filters.member_id).toBe(memberId)
    expect(filters.id).toBeUndefined()
  })

  it('combines search NIL_UUID filter and member_id scope for non-manager searching with no matches', async () => {
    const memberId = '22222222-2222-2222-2222-222222222222'
    const ctx = createMockCtx({
      canManage: false,
      canViewSelf: true,
      memberRecord: { id: memberId },
      foundMembers: [],
    })

    const filters = await buildLeaveRequestFilters({ page: 1, pageSize: 50, search: 'NonExistent' }, ctx)

    expect(filters.id).toBe(NIL_UUID)
    expect(filters.member_id).toBe(memberId)
  })

  it('limits a manager’s personal list and detail lookup to the manager’s scoped member record', async () => {
    const memberId = '22222222-2222-2222-2222-222222222222'
    const ctx = createMockCtx({ canManage: true, memberRecord: { id: memberId } })
    const rowId = '33333333-3333-3333-3333-333333333333'
    const query = { page: 1, pageSize: 50, ids: rowId }

    await expect(buildLeaveRequestFilters({ ...query, mine: 'true' }, ctx)).resolves.toEqual({
      id: { $in: [rowId] },
      member_id: memberId,
    })
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { userId: ctx.auth?.sub, organizationId: 'org-1', tenantId: 'tenant-1', deletedAt: null },
      undefined,
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    await expect(buildLeaveRequestFilters(query, ctx)).resolves.toEqual({ id: { $in: [rowId] } })
  })

  it('returns no personal rows when a manager has no staff membership', async () => {
    const ctx = createMockCtx({ canManage: true })
    await expect(buildLeaveRequestFilters({ page: 1, pageSize: 50, mine: 'true' }, ctx)).resolves.toEqual({ id: NIL_UUID })
  })

  it('intersects personal scope with the search and member filters', async () => {
    const memberId = '22222222-2222-2222-2222-222222222222'
    const otherMemberId = '33333333-3333-3333-3333-333333333333'
    const ctx = createMockCtx({
      canManage: true,
      memberRecord: { id: memberId },
      foundMembers: [{ id: otherMemberId }],
    })
    const query = { page: 1, pageSize: 50, mine: 'true' }

    await expect(buildLeaveRequestFilters({ ...query, search: 'Colleague' }, ctx)).resolves.toMatchObject({ id: NIL_UUID })
    await expect(buildLeaveRequestFilters({ ...query, memberId: otherMemberId }, ctx)).resolves.toMatchObject({ id: NIL_UUID })
    findWithDecryption.mockResolvedValue([{ id: memberId }, { id: otherMemberId }])
    await expect(buildLeaveRequestFilters({ ...query, search: 'Shared name' }, ctx)).resolves.toEqual({ member_id: memberId })
  })
})
