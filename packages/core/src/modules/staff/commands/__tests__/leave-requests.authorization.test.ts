import { LockMode } from '@mikro-orm/core'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'

const mockFindOne = jest.fn()
const mockEmit = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
}))
jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  emitCrudSideEffects: (...args: unknown[]) => mockEmit(...args),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const requestId = '33333333-3333-4333-8333-333333333333'
const actorId = '44444444-4444-4444-8444-444444444444'
const mockPermission = jest.fn()
const mockFlush = jest.fn()
const mockResolve = jest.fn()
const em = {
  fork: jest.fn().mockReturnThis(),
  flush: mockFlush,
  persist: jest.fn(),
  create: jest.fn((_entity, data: Record<string, unknown>) => data),
  find: jest.fn().mockResolvedValue([]),
  transactional: jest.fn(async function (this: unknown, callback: (trx: unknown) => Promise<unknown>) {
    return callback(this)
  }),
}

function context(auth: CommandRuntimeContext['auth'] = { sub: actorId, tenantId, orgId: organizationId }): CommandRuntimeContext {
  return {
    auth,
    container: { resolve: mockResolve } as unknown as CommandRuntimeContext['container'],
    organizationScope: null,
    selectedOrganizationId: organizationId,
    organizationIds: [organizationId],
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockPermission.mockResolvedValue(false)
  mockFindOne.mockResolvedValue(null)
  mockResolve.mockImplementation((token: string) => {
    if (token === 'rbacService') return { userHasAllFeatures: mockPermission }
    if (token === 'em') return em
    return null
  })
})

for (const decision of ['accept', 'reject']) {
  describe(`staff.leave-requests.${decision} authorization`, () => {
    async function execute(ctx = context(), extra: Record<string, unknown> = {}) {
      const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
      await import('../leave-requests')
      const command = commandRegistry.get(`staff.leave-requests.${decision}`)
      if (!command) throw new Error('Command not registered')
      return command.execute({ id: requestId, ...extra }, ctx)
    }

    it('denies an ordinary message recipient before reading or mutating business state', async () => {
      await expect(execute(context(), { decidedByUserId: actorId, features: ['*'], tenantId, organizationId }))
        .rejects.toMatchObject({ status: 403 })
      expect(mockPermission).toHaveBeenCalledWith(actorId, ['staff.leave_requests.manage'], { tenantId, organizationId })
      expect(mockFindOne).not.toHaveBeenCalled()
      expect(mockFlush).not.toHaveBeenCalled()
      expect(mockEmit).not.toHaveBeenCalled()
    })

    it('ignores forged role names, feature arrays and super-admin claims', async () => {
      await expect(execute(context({ sub: actorId, tenantId, orgId: organizationId, roles: ['admin'], features: ['*'], isSuperAdmin: true })))
        .rejects.toMatchObject({ status: 403 })
      expect(mockFindOne).not.toHaveBeenCalled()
    })

    it.each([null, { sub: actorId, tenantId: null, orgId: organizationId }])('denies missing principal scope', async (auth) => {
      await expect(execute(context(auth))).rejects.toMatchObject({ status: 403 })
      expect(mockPermission).not.toHaveBeenCalled()
      expect(mockFindOne).not.toHaveBeenCalled()
    })

    it('fails closed when RBAC is unavailable', async () => {
      mockResolve.mockReturnValue(null)
      await expect(execute()).rejects.toMatchObject({ status: 403 })
      expect(mockFindOne).not.toHaveBeenCalled()
    })

    it('fails closed on RBAC errors', async () => {
      mockPermission.mockRejectedValue(new Error('RBAC unavailable'))
      await expect(execute()).rejects.toThrow('RBAC unavailable')
      expect(mockFindOne).not.toHaveBeenCalled()
    })

    it.each(['staff.leave_requests.manage', 'staff.*', '*'])('retains scoped lookup for custom-role grant %s', async (feature) => {
      mockPermission.mockImplementation(async (_principal, required) => authorizeFeatures(required, { grantedFeatures: [feature] }))
      await expect(execute()).rejects.toMatchObject({ status: 404 })
      expect(mockFindOne).toHaveBeenCalledWith(em, expect.anything(), {
        id: requestId, tenantId, organizationId, deletedAt: null,
      }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, { tenantId, organizationId })
      expect(mockFlush).not.toHaveBeenCalled()
    })

    it.each([false, true])('checks the API-key principal rather than its owner (allowed=%s)', async (allowed) => {
      mockPermission.mockResolvedValue(allowed)
      const keyPrincipal = `api_key:${actorId}`
      await expect(execute(context({ sub: keyPrincipal, tenantId, orgId: organizationId, isApiKey: true, userId: actorId })))
        .rejects.toMatchObject({ status: allowed ? 404 : 403 })
      expect(mockPermission).toHaveBeenCalledWith(keyPrincipal, ['staff.leave_requests.manage'], { tenantId, organizationId })
    })

    it.each(['tenantId', 'organizationId'])('retains %s denial after permission succeeds', async (field) => {
      mockPermission.mockResolvedValue(true)
      const live = { id: requestId, tenantId, organizationId, status: 'pending', [field]: requestId }
      mockFindOne.mockResolvedValue(live)
      await expect(execute()).rejects.toMatchObject({ status: field === 'tenantId' ? 404 : 403 })
      expect(live.status).toBe('pending')
      expect(mockFlush).not.toHaveBeenCalled()
      expect(mockEmit).not.toHaveBeenCalled()
    })

    it.each(['staff.leave_requests.manage', 'staff.*', '*'])('preserves successful decisions and planner effects for %s', async (feature) => {
      mockPermission.mockImplementation(async (_principal, required) => authorizeFeatures(required, { grantedFeatures: [feature] }))
      const live = {
        id: requestId, tenantId, organizationId, member: actorId, status: 'pending',
        startDate: new Date('2026-01-10T00:00:00Z'), endDate: new Date('2026-01-10T00:00:00Z'), timezone: 'UTC',
      }
      mockFindOne.mockResolvedValue(live)
      await expect(execute()).resolves.toMatchObject({ requestId })
      expect(live.status).toBe(decision === 'accept' ? 'approved' : 'rejected')
      expect(mockFlush).toHaveBeenCalled()
      expect(mockEmit).toHaveBeenCalled()
      if (decision === 'accept') {
        expect(em.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
          subjectId: actorId, tenantId, organizationId, kind: 'unavailability',
        }))
      } else {
        expect(em.create).not.toHaveBeenCalled()
      }
    })

    it('does not let input scope replace the trusted authorization scope', async () => {
      await expect(execute(context(), { tenantId: requestId, organizationId: requestId })).rejects.toMatchObject({ status: 403 })
      expect(mockPermission).toHaveBeenCalledWith(actorId, ['staff.leave_requests.manage'], { tenantId, organizationId })
    })
  })
}

describe('staff.leave-requests.update cross-organization member scoping (#13913)', () => {
  it('scopes member lookup to the leave request organization under All organizations', async () => {
    const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
    await import('../leave-requests')
    const updateCommand = commandRegistry.get('staff.leave-requests.update')
    if (!updateCommand) throw new Error('Command not registered')

    const orgB = '22222222-2222-4222-8222-222222222222'
    const foreignMemberId = '55555555-5555-4555-8555-555555555555'
    mockFindOne.mockResolvedValueOnce({
      id: requestId,
      tenantId,
      organizationId: orgB,
      member: '66666666-6666-4666-8666-666666666666',
      status: 'pending',
      startDate: new Date('2026-01-10T00:00:00Z'),
      endDate: new Date('2026-01-12T00:00:00Z'),
      timezone: 'UTC',
    })
    const emFindOne = jest.fn().mockResolvedValueOnce(null)
    const allOrgsEm = { ...em, findOne: emFindOne, fork: jest.fn().mockReturnThis() }
    mockResolve.mockImplementation((token: string) => {
      if (token === 'em') return allOrgsEm
      return null
    })

    const allOrgsCtx: CommandRuntimeContext = {
      auth: { sub: actorId, tenantId, orgId: null },
      container: { resolve: mockResolve } as unknown as CommandRuntimeContext['container'],
      organizationScope: { selectedId: null, filterIds: null, allowedIds: null, tenantId },
      selectedOrganizationId: null,
      organizationIds: null,
    }

    await expect(
      updateCommand.execute({ id: requestId, memberId: foreignMemberId }, allOrgsCtx),
    ).rejects.toMatchObject({ status: 404 })
    expect(emFindOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: foreignMemberId, tenantId, organizationId: orgB, deletedAt: null }),
    )
  })

  it('scopes commandActorScope to the single allowed organization when a single-org user updates under All organizations', async () => {
    const { commandActorScope, applyScopeToWhere } = await import('../shared')
    const orgB = '22222222-2222-4222-8222-222222222222'
    const limitedCtx: CommandRuntimeContext = {
      auth: { sub: actorId, tenantId, orgId: null },
      container: { resolve: mockResolve } as unknown as CommandRuntimeContext['container'],
      organizationScope: { selectedId: null, filterIds: [orgB], allowedIds: [orgB], tenantId },
      selectedOrganizationId: null,
      organizationIds: [orgB],
    }

    const scope = commandActorScope(limitedCtx)
    expect(scope).toMatchObject({
      tenantId,
      organizationId: orgB,
      requireTenant: true,
      requireOrganization: true,
    })
    expect(applyScopeToWhere({ id: requestId }, scope)).toEqual({
      id: requestId,
      tenantId,
      organizationId: orgB,
    })
  })

  it('keeps commandActorScope fail-closed for multi-org restricted actors while allowing updateLeaveRequestCommand to pin secondary lookups to the loaded row org', async () => {
    const { commandActorScope, applyScopeToWhere } = await import('../shared')
    const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
    await import('../leave-requests')
    const updateCommand = commandRegistry.get('staff.leave-requests.update')
    if (!updateCommand) throw new Error('Command not registered')

    const orgA = organizationId
    const orgB = '22222222-2222-4222-8222-222222222222'
    const foreignMemberId = '55555555-5555-4555-8555-555555555555'
    const multiOrgCtx: CommandRuntimeContext = {
      auth: { sub: actorId, tenantId, orgId: null },
      container: { resolve: mockResolve } as unknown as CommandRuntimeContext['container'],
      organizationScope: { selectedId: null, filterIds: [orgA, orgB], allowedIds: [orgA, orgB], tenantId },
      selectedOrganizationId: null,
      organizationIds: [orgA, orgB],
    }

    // Sibling staff commands using commandActorScope remain fail-closed (no $in widening)
    const sharedScope = commandActorScope(multiOrgCtx)
    expect(sharedScope).toEqual({
      tenantId,
      organizationId: null,
      requireTenant: true,
      requireOrganization: true,
    })
    expect(applyScopeToWhere({ id: requestId }, sharedScope)).toEqual({
      id: requestId,
      tenantId,
      organizationId: null,
    })

    // updateLeaveRequestCommand loads the org-B row via multi-org filterIds and pins member lookup strictly to orgB
    mockFindOne.mockResolvedValueOnce({
      id: requestId,
      tenantId,
      organizationId: orgB,
      member: '66666666-6666-4666-8666-666666666666',
      status: 'pending',
      startDate: new Date('2026-01-10T00:00:00Z'),
      endDate: new Date('2026-01-12T00:00:00Z'),
      timezone: 'UTC',
    })
    const emFindOne = jest.fn().mockResolvedValueOnce(null)
    const multiEm = { ...em, findOne: emFindOne, fork: jest.fn().mockReturnThis() }
    mockResolve.mockImplementation((token: string) => (token === 'em' ? multiEm : null))

    await expect(
      updateCommand.execute({ id: requestId, memberId: foreignMemberId }, multiOrgCtx),
    ).rejects.toMatchObject({ status: 404 })
    expect(emFindOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: foreignMemberId, tenantId, organizationId: orgB, deletedAt: null }),
    )
  })

  it('allows update and delete on a child-org leave request under parent+descendant selection', async () => {
    const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
    await import('../leave-requests')
    const updateCommand = commandRegistry.get('staff.leave-requests.update')
    const deleteCommand = commandRegistry.get('staff.leave-requests.delete')
    if (!updateCommand || !deleteCommand) throw new Error('Commands not registered')

    const orgParent = '22222222-2222-4222-8222-222222222221'
    const orgChild = '22222222-2222-4222-8222-222222222222'
    const childMemberId = '55555555-5555-4555-8555-555555555555'
    const parentDescendantCtx: CommandRuntimeContext = {
      auth: { sub: actorId, tenantId, orgId: orgParent },
      container: { resolve: mockResolve } as unknown as CommandRuntimeContext['container'],
      organizationScope: {
        selectedId: orgParent,
        filterIds: [orgParent, orgChild],
        allowedIds: [orgParent, orgChild],
        tenantId,
      },
      selectedOrganizationId: orgParent,
      organizationIds: [orgParent, orgChild],
    }

    const childMember = { id: childMemberId, tenantId, organizationId: orgChild, deletedAt: null }
    const emFindOne = jest.fn().mockResolvedValueOnce(childMember)
    const multiEm = { ...em, findOne: emFindOne, fork: jest.fn().mockReturnThis() }
    mockResolve.mockImplementation((token: string) => (token === 'em' ? multiEm : null))

    const childRequestForUpdate = {
      id: requestId,
      tenantId,
      organizationId: orgChild,
      member: '66666666-6666-4666-8666-666666666666',
      status: 'pending',
      startDate: new Date('2026-01-10T00:00:00Z'),
      endDate: new Date('2026-01-12T00:00:00Z'),
      timezone: 'UTC',
      note: null,
    }
    mockFindOne.mockResolvedValueOnce(childRequestForUpdate)

    await expect(
      updateCommand.execute({ id: requestId, memberId: childMemberId, note: 'Updated in child org' }, parentDescendantCtx),
    ).resolves.toEqual({ requestId })
    expect(mockFindOne).toHaveBeenLastCalledWith(
      multiEm,
      expect.anything(),
      { id: requestId, tenantId, organizationId: { $in: [orgParent, orgChild] }, deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      { tenantId, organizationId: null },
    )
    expect(emFindOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: childMemberId, tenantId, organizationId: orgChild, deletedAt: null }),
    )

    const childRequestForDelete = {
      id: requestId,
      tenantId,
      organizationId: orgChild,
      member: childMemberId,
      status: 'pending',
      startDate: new Date('2026-01-10T00:00:00Z'),
      endDate: new Date('2026-01-12T00:00:00Z'),
      timezone: 'UTC',
      deletedAt: null as Date | null,
    }
    mockFindOne.mockResolvedValueOnce(childRequestForDelete)

    await expect(deleteCommand.execute({ id: requestId }, parentDescendantCtx)).resolves.toEqual({ requestId })
    expect(mockFindOne).toHaveBeenLastCalledWith(
      multiEm,
      expect.anything(),
      { id: requestId, tenantId, organizationId: { $in: [orgParent, orgChild] }, deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      { tenantId, organizationId: null },
    )
    expect(childRequestForDelete.deletedAt).toBeInstanceOf(Date)
  })

  it('allows direct All-organizations update and delete on org B when auth.orgId is org A', async () => {
    const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
    await import('../leave-requests')
    const updateCommand = commandRegistry.get('staff.leave-requests.update')
    const deleteCommand = commandRegistry.get('staff.leave-requests.delete')
    if (!updateCommand || !deleteCommand) throw new Error('Commands not registered')

    const orgA = '22222222-2222-4222-8222-222222222221'
    const orgB = '22222222-2222-4222-8222-222222222222'
    const allOrgsWithHomeOrgCtx: CommandRuntimeContext = {
      auth: { sub: actorId, tenantId, orgId: orgA },
      container: { resolve: mockResolve } as unknown as CommandRuntimeContext['container'],
      organizationScope: { selectedId: null, filterIds: null, allowedIds: null, tenantId },
      selectedOrganizationId: null,
      organizationIds: null,
    }

    const orgBRequestForUpdate = {
      id: requestId,
      tenantId,
      organizationId: orgB,
      member: '66666666-6666-4666-8666-666666666666',
      status: 'pending',
      startDate: new Date('2026-01-10T00:00:00Z'),
      endDate: new Date('2026-01-12T00:00:00Z'),
      timezone: 'UTC',
      note: null,
    }
    mockFindOne.mockResolvedValueOnce(orgBRequestForUpdate)

    await expect(updateCommand.execute({ id: requestId, note: 'Cross-org update' }, allOrgsWithHomeOrgCtx)).resolves.toEqual({ requestId })
    expect(mockFindOne).toHaveBeenLastCalledWith(
      em,
      expect.anything(),
      { id: requestId, tenantId, deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      { tenantId, organizationId: null },
    )

    const orgBRequestForDelete = {
      id: requestId,
      tenantId,
      organizationId: orgB,
      member: '66666666-6666-4666-8666-666666666666',
      status: 'pending',
      startDate: new Date('2026-01-10T00:00:00Z'),
      endDate: new Date('2026-01-12T00:00:00Z'),
      timezone: 'UTC',
      deletedAt: null as Date | null,
    }
    mockFindOne.mockResolvedValueOnce(orgBRequestForDelete)

    await expect(deleteCommand.execute({ id: requestId }, allOrgsWithHomeOrgCtx)).resolves.toEqual({ requestId })
    expect(mockFindOne).toHaveBeenLastCalledWith(
      em,
      expect.anything(),
      { id: requestId, tenantId, deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      { tenantId, organizationId: null },
    )
    expect(orgBRequestForDelete.deletedAt).toBeInstanceOf(Date)
  })

  it('fails closed before DB lookup on update and delete when organizationIds is explicitly empty even with stale selectedOrganizationId', async () => {
    const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
    await import('../leave-requests')
    const updateCommand = commandRegistry.get('staff.leave-requests.update')
    const deleteCommand = commandRegistry.get('staff.leave-requests.delete')
    if (!updateCommand || !deleteCommand) throw new Error('Commands not registered')

    const emptyCtx: CommandRuntimeContext = {
      auth: { sub: actorId, tenantId, orgId: organizationId },
      container: { resolve: mockResolve } as unknown as CommandRuntimeContext['container'],
      organizationScope: null,
      selectedOrganizationId: organizationId,
      organizationIds: [],
    }

    await expect(updateCommand.execute({ id: requestId, note: 'Should fail' }, emptyCtx)).rejects.toMatchObject({ status: 404 })
    await expect(deleteCommand.execute({ id: requestId }, emptyCtx)).rejects.toMatchObject({ status: 404 })
    expect(mockFindOne).not.toHaveBeenCalled()
    expect(mockFlush).not.toHaveBeenCalled()
  })
})

describe('staff.leave-requests decision commands under All organizations (#13913)', () => {
  const orgA = '22222222-2222-4222-8222-222222222221'
  const orgB = '22222222-2222-4222-8222-222222222222'

  for (const decision of ['accept', 'reject'] as const) {
    it(`${decision} allows org B and denies org A when manage is granted only in org B under All organizations`, async () => {
      const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
      await import('../leave-requests')
      const command = commandRegistry.get(`staff.leave-requests.${decision}`)
      if (!command) throw new Error('Command not registered')

      const rbac = {
        userHasAllFeatures: jest.fn(async (_sub: string, _required: string[], scope: { organizationId: string | null }) =>
          scope.organizationId === orgB,
        ),
        resolveFeatureOrganizationAccess: jest.fn(async () => ({
          unrestricted: false,
          filterOrganizationIds: (orgs: readonly { id: string }[]) => orgs.map((org) => org.id).filter((id) => id === orgB),
        })),
      }
      const multiEm = {
        ...em,
        fork: jest.fn().mockReturnThis(),
        find: jest.fn(async () => [
          { id: orgA, ancestorIds: [] },
          { id: orgB, ancestorIds: [] },
        ]),
      }
      mockResolve.mockImplementation((token: string) => {
        if (token === 'rbacService') return rbac
        if (token === 'em') return multiEm
        return null
      })

      const allOrgsCtx: CommandRuntimeContext = {
        auth: { sub: actorId, tenantId, orgId: null },
        container: { resolve: mockResolve } as unknown as CommandRuntimeContext['container'],
        organizationScope: { selectedId: null, filterIds: null, allowedIds: null, tenantId },
        selectedOrganizationId: null,
        organizationIds: null,
      }

      // Org A lookup is scoped to orgB and fails with 404 (not mutated)
      mockFindOne.mockResolvedValueOnce(null)
      await expect(command.execute({ id: requestId }, allOrgsCtx)).rejects.toMatchObject({ status: 404 })
      expect(mockFindOne).toHaveBeenLastCalledWith(
        multiEm,
        expect.anything(),
        { id: requestId, tenantId, organizationId: orgB, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        { tenantId, organizationId: orgB },
      )

      // Org B row succeeds
      const orgBRequest = {
        id: requestId,
        tenantId,
        organizationId: orgB,
        member: actorId,
        status: 'pending',
        startDate: new Date('2026-01-10T00:00:00Z'),
        endDate: new Date('2026-01-10T00:00:00Z'),
        timezone: 'UTC',
      }
      mockFindOne.mockResolvedValueOnce(orgBRequest)
      await expect(command.execute({ id: requestId }, allOrgsCtx)).resolves.toMatchObject({ requestId })
      expect(orgBRequest.status).toBe(decision === 'accept' ? 'approved' : 'rejected')
    })

    it(`${decision} denies before DB lookup under All organizations when no organization grants manage`, async () => {
      const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
      await import('../leave-requests')
      const command = commandRegistry.get(`staff.leave-requests.${decision}`)
      if (!command) throw new Error('Command not registered')

      const rbac = {
        userHasAllFeatures: jest.fn(async () => false),
        resolveFeatureOrganizationAccess: jest.fn(async () => ({
          unrestricted: false,
          filterOrganizationIds: () => [],
        })),
      }
      const multiEm = {
        ...em,
        fork: jest.fn().mockReturnThis(),
        find: jest.fn(async () => [
          { id: orgA, ancestorIds: [] },
          { id: orgB, ancestorIds: [] },
        ]),
      }
      mockResolve.mockImplementation((token: string) => {
        if (token === 'rbacService') return rbac
        if (token === 'em') return multiEm
        return null
      })

      const allOrgsCtx: CommandRuntimeContext = {
        auth: { sub: actorId, tenantId, orgId: null },
        container: { resolve: mockResolve } as unknown as CommandRuntimeContext['container'],
        organizationScope: { selectedId: null, filterIds: null, allowedIds: null, tenantId },
        selectedOrganizationId: null,
        organizationIds: null,
      }

      await expect(command.execute({ id: requestId }, allOrgsCtx)).rejects.toMatchObject({ status: 403 })
      expect(mockFindOne).not.toHaveBeenCalled()
    })

    it(`${decision} scopes lookup to org B (not home auth.orgId org A) for non-superadmin under All organizations`, async () => {
      const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
      await import('../leave-requests')
      const command = commandRegistry.get(`staff.leave-requests.${decision}`)
      if (!command) throw new Error('Command not registered')

      const rbac = {
        userHasAllFeatures: jest.fn(async (_sub: string, _required: string[], scope: { organizationId: string | null }) =>
          scope.organizationId === orgB,
        ),
        resolveFeatureOrganizationAccess: jest.fn(async () => ({
          unrestricted: false,
          filterOrganizationIds: (orgs: readonly { id: string }[]) => orgs.map((org) => org.id).filter((id) => id === orgB),
        })),
      }
      const multiEm = {
        ...em,
        fork: jest.fn().mockReturnThis(),
        find: jest.fn(async () => [
          { id: orgA, ancestorIds: [] },
          { id: orgB, ancestorIds: [] },
        ]),
      }
      mockResolve.mockImplementation((token: string) => {
        if (token === 'rbacService') return rbac
        if (token === 'em') return multiEm
        return null
      })

      const homeOrgAAllOrgsCtx: CommandRuntimeContext = {
        auth: { sub: actorId, tenantId, orgId: orgA },
        container: { resolve: mockResolve } as unknown as CommandRuntimeContext['container'],
        organizationScope: { selectedId: null, filterIds: null, allowedIds: null, tenantId },
        selectedOrganizationId: null,
        organizationIds: null,
      }

      const orgBRequest = {
        id: requestId,
        tenantId,
        organizationId: orgB,
        member: actorId,
        status: 'pending',
        startDate: new Date('2026-01-10T00:00:00Z'),
        endDate: new Date('2026-01-10T00:00:00Z'),
        timezone: 'UTC',
      }
      mockFindOne.mockResolvedValueOnce(orgBRequest)
      await expect(command.execute({ id: requestId }, homeOrgAAllOrgsCtx)).resolves.toMatchObject({ requestId })
      expect(mockFindOne).toHaveBeenLastCalledWith(
        multiEm,
        expect.anything(),
        { id: requestId, tenantId, organizationId: orgB, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        { tenantId, organizationId: orgB },
      )
    })

    it(`${decision} resolves parent+descendant selection per organization and allows deciding a child-org request`, async () => {
      const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
      await import('../leave-requests')
      const command = commandRegistry.get(`staff.leave-requests.${decision}`)
      if (!command) throw new Error('Command not registered')

      const rbac = {
        userHasAllFeatures: jest.fn(async (_sub: string, _required: string[], scope: { organizationId: string | null }) =>
          scope.organizationId === orgB,
        ),
        resolveFeatureOrganizationAccess: jest.fn(async () => ({
          unrestricted: false,
          filterOrganizationIds: (orgs: readonly { id: string }[]) => orgs.map((org) => org.id).filter((id) => id === orgB),
        })),
      }
      const multiEm = {
        ...em,
        fork: jest.fn().mockReturnThis(),
        find: jest.fn(async () => [
          { id: orgA, ancestorIds: [] },
          { id: orgB, ancestorIds: [orgA] },
        ]),
      }
      mockResolve.mockImplementation((token: string) => {
        if (token === 'rbacService') return rbac
        if (token === 'em') return multiEm
        return null
      })

      const parentDescendantCtx: CommandRuntimeContext = {
        auth: { sub: actorId, tenantId, orgId: orgA },
        container: { resolve: mockResolve } as unknown as CommandRuntimeContext['container'],
        organizationScope: { selectedId: orgA, filterIds: [orgA, orgB], allowedIds: [orgA, orgB], tenantId },
        selectedOrganizationId: orgA,
        organizationIds: [orgA, orgB],
      }

      const childRequest = {
        id: requestId,
        tenantId,
        organizationId: orgB,
        member: actorId,
        status: 'pending',
        startDate: new Date('2026-01-10T00:00:00Z'),
        endDate: new Date('2026-01-10T00:00:00Z'),
        timezone: 'UTC',
      }
      mockFindOne.mockResolvedValueOnce(childRequest)
      await expect(command.execute({ id: requestId }, parentDescendantCtx)).resolves.toMatchObject({ requestId })
      expect(mockFindOne).toHaveBeenLastCalledWith(
        multiEm,
        expect.anything(),
        { id: requestId, tenantId, organizationId: orgB, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        { tenantId, organizationId: orgB },
      )
    })

    it(`${decision} denies before DB lookup when organizationIds is explicitly empty even with stale selectedOrganizationId`, async () => {
      const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
      await import('../leave-requests')
      const command = commandRegistry.get(`staff.leave-requests.${decision}`)
      if (!command) throw new Error('Command not registered')

      mockPermission.mockResolvedValue(true)
      const emptyCtx: CommandRuntimeContext = {
        auth: { sub: actorId, tenantId, orgId: orgA },
        container: { resolve: mockResolve } as unknown as CommandRuntimeContext['container'],
        organizationScope: null,
        selectedOrganizationId: orgA,
        organizationIds: [],
      }

      await expect(command.execute({ id: requestId }, emptyCtx)).rejects.toMatchObject({ status: 403 })
      expect(mockFindOne).not.toHaveBeenCalled()
    })
  }
})
