import type { AwilixContainer } from 'awilix'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const mockFindOneWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/commands/helpers', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands/helpers')
  return {
    ...actual,
    emitCrudSideEffects: jest.fn().mockResolvedValue(undefined),
    emitCrudUndoSideEffects: jest.fn().mockResolvedValue(undefined),
  }
})

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback: string) => fallback,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn((...args: unknown[]) => mockFindOneWithDecryption(...args)),
}))

type RegisteredCommand = {
  execute: (input: unknown, ctx: unknown) => Promise<unknown>
}

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG_ID = '33333333-3333-4333-8333-333333333333'
const MEMBER_ID = '44444444-4444-4444-8444-444444444444'
const TIME_PROJECT_ID = '55555555-5555-4555-8555-555555555555'
const RULE_SET_ID = '66666666-6666-4666-8666-666666666666'
const OTHER_TENANT_ID = '77777777-7777-4777-8777-777777777777'

async function loadTeamMemberCommand(operation: 'create' | 'update'): Promise<RegisteredCommand> {
  jest.resetModules()
  const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
  commandRegistry.clear()
  await import('../team-members')
  return commandRegistry.get(`staff.team-members.${operation}`) as RegisteredCommand
}

async function loadTagAssignCommand(): Promise<RegisteredCommand> {
  jest.resetModules()
  const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
  commandRegistry.clear()
  await import('../tag-assignments')
  return commandRegistry.get('staff.team-members.tags.assign') as RegisteredCommand
}

async function loadTimeProjectMemberAssignCommand(): Promise<RegisteredCommand> {
  jest.resetModules()
  const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
  commandRegistry.clear()
  await import('../timesheets-projects')
  return commandRegistry.get('staff.timesheets.time_project_members.assign') as RegisteredCommand
}

function buildMember(overrides: Record<string, unknown> = {}) {
  return {
    id: MEMBER_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    teamId: null,
    displayName: 'Before',
    description: null,
    userId: null,
    roleIds: [],
    tags: [],
    availabilityRuleSetId: null,
    isActive: true,
    deletedAt: null,
    updatedAt: new Date('2026-07-01T10:00:00.000Z'),
    ...overrides,
  }
}

function createEm() {
  const em = {
    fork: jest.fn(),
    create: jest.fn((_entity: unknown, values: Record<string, unknown>) => ({ ...values, id: MEMBER_ID })),
    persist: jest.fn(),
    findOne: jest.fn().mockResolvedValue(null),
    flush: jest.fn().mockResolvedValue(undefined),
    begin: jest.fn().mockResolvedValue(undefined),
    commit: jest.fn().mockResolvedValue(undefined),
    rollback: jest.fn().mockResolvedValue(undefined),
  }
  em.fork.mockReturnValue(em)
  return em
}

function createCtx(em: unknown, overrides: Record<string, unknown> = {}) {
  return {
    auth: {
      sub: 'user-1',
      tenantId: TENANT_ID,
      orgId: OTHER_ORG_ID,
      isSuperAdmin: false,
    },
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'dataEngine') return null
        return null
      },
    } as unknown as AwilixContainer,
    selectedOrganizationId: ORG_ID,
    organizationScope: null,
    organizationIds: [ORG_ID],
    ...overrides,
  }
}

function createNullScopeCtx(em: unknown) {
  return createCtx(em, {
    auth: { sub: 'api-key-1', tenantId: null, orgId: null, isSuperAdmin: false },
    selectedOrganizationId: null,
    organizationIds: null,
  })
}

describe('staff command target scoping', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('allows the manager to link another member to their own account', async () => {
    const create = await loadTeamMemberCommand('create')
    const em = createEm()
    const userId = '88888888-8888-4888-8888-888888888888'
    const ctx = createCtx(em, { auth: { sub: userId, tenantId: TENANT_ID, orgId: ORG_ID } })
    mockFindOneWithDecryption.mockResolvedValue({ id: userId })
    await expect(create.execute({
      tenantId: TENANT_ID, organizationId: ORG_ID, userId, displayName: 'Linked member',
    }, ctx)).resolves.toMatchObject({ memberId: MEMBER_ID })
    expect(em.persist).toHaveBeenCalledWith(expect.objectContaining({ userId }))
    expect(mockFindOneWithDecryption).toHaveBeenCalledTimes(1)
  })

  it('rechecks the selected organization under a user lock during self-service creation', async () => {
    const create = await loadTeamMemberCommand('create')
    const em = createEm()
    const userId = '88888888-8888-4888-8888-888888888888'
    const ctx = createCtx(em, { auth: { sub: userId, tenantId: TENANT_ID, orgId: OTHER_ORG_ID } })
    mockFindOneWithDecryption.mockResolvedValueOnce({ id: userId }).mockResolvedValueOnce(buildMember({ userId }))
    await expect(create.execute({
      tenantId: TENANT_ID, organizationId: ORG_ID, userId, displayName: 'My profile', selfServiceProfile: true,
    }, ctx)).rejects.toMatchObject({ status: 409 })
    expect(mockFindOneWithDecryption.mock.calls[0][3]).toMatchObject({ lockMode: expect.anything() })
    expect(mockFindOneWithDecryption.mock.calls[1][2]).toEqual({
      tenantId: TENANT_ID, organizationId: ORG_ID, userId, deletedAt: null,
    })
    expect(em.persist).not.toHaveBeenCalled()
  })

  it('loads team member update targets with the command tenant and selected organization scope', async () => {
    const update = await loadTeamMemberCommand('update')
    const em = createEm()
    const member = buildMember()
    mockFindOneWithDecryption.mockImplementation(async (_em, _entity, where: Record<string, unknown>) => {
      if (where.id === MEMBER_ID && where.tenantId === TENANT_ID && where.organizationId === ORG_ID) {
        return member
      }
      return null
    })

    await expect(
      update.execute({ id: MEMBER_ID, displayName: 'After' }, createCtx(em)),
    ).resolves.toEqual({ memberId: MEMBER_ID, updatedAt: expect.any(String) })

    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        id: MEMBER_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        deletedAt: null,
      }),
      undefined,
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(member.displayName).toBe('After')
  })

  it('does not mutate an unscoped team member target for a null-scope non-superadmin principal', async () => {
    const update = await loadTeamMemberCommand('update')
    const em = createEm()
    const foreignMember = buildMember({ organizationId: OTHER_ORG_ID })
    mockFindOneWithDecryption.mockImplementation(async (_em, _entity, where: Record<string, unknown>) => {
      if (where.id === MEMBER_ID && !('tenantId' in where) && !('organizationId' in where)) {
        return foreignMember
      }
      return null
    })

    await expect(
      update.execute(
        { id: MEMBER_ID, displayName: 'After' },
        createNullScopeCtx(em),
      ),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({ status: 404 })

    expect(foreignMember.displayName).toBe('Before')
    expect(em.flush).not.toHaveBeenCalled()
  })

  describe.each([
    { operation: 'create', input: { tenantId: TENANT_ID, organizationId: ORG_ID, displayName: 'After' } },
    { operation: 'update', input: { id: MEMBER_ID, displayName: 'After' } },
  ] as const)('team member $operation availability rule sets', ({ operation, input }) => {
    const ownRuleSet = { id: RULE_SET_ID, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null }

    it.each([
      { scenario: 'inside the member scope', ruleSet: ownRuleSet, accepted: true },
      { scenario: 'in another organization', ruleSet: { ...ownRuleSet, organizationId: OTHER_ORG_ID }, accepted: false },
      { scenario: 'in another tenant', ruleSet: { ...ownRuleSet, tenantId: OTHER_TENANT_ID }, accepted: false },
      { scenario: 'deleted', ruleSet: { ...ownRuleSet, deletedAt: new Date() }, accepted: false },
      { scenario: 'missing', ruleSet: null, accepted: false },
    ])('validates a rule set that is $scenario', async ({ ruleSet, accepted }) => {
      const command = await loadTeamMemberCommand(operation)
      const { PlannerAvailabilityRuleSet } = await import('@open-mercato/core/modules/planner/data/entities')
      const em = createEm()
      const member = buildMember()
      mockFindOneWithDecryption.mockImplementation(async (_em, entity, where: Record<string, unknown>) => {
        const record = entity === PlannerAvailabilityRuleSet ? ruleSet : member
        if (!record) return null
        return Object.entries(where).every(([key, value]) => Object.entries(record).some(
          ([field, fieldValue]) => field === key && fieldValue === value,
        )) ? record : null
      })

      const result = command.execute({ ...input, availabilityRuleSetId: RULE_SET_ID }, createCtx(em))
      if (accepted) {
        await expect(result).resolves.toMatchObject({ memberId: MEMBER_ID })
        const saved = operation === 'create' ? em.persist.mock.calls[0]?.[0] : member
        expect(saved).toMatchObject({ availabilityRuleSetId: RULE_SET_ID })
        expect(em.flush).toHaveBeenCalled()
      } else {
        await expect(result).rejects.toMatchObject({ status: 400, message: 'Schedule not found.' })
        expect(em.create).not.toHaveBeenCalled()
        expect(em.flush).not.toHaveBeenCalled()
        expect(member).toMatchObject({ availabilityRuleSetId: null, displayName: 'Before' })
      }

      expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
        em, PlannerAvailabilityRuleSet, ownRuleSet, { fields: ['id'] },
        { tenantId: TENANT_ID, organizationId: ORG_ID },
      )
    })

    it.each([undefined, null])('skips the lookup for an omitted or cleared reference (%s)', async (reference) => {
      const command = await loadTeamMemberCommand(operation)
      const em = createEm()
      const member = buildMember({ availabilityRuleSetId: RULE_SET_ID })
      mockFindOneWithDecryption.mockResolvedValue(member)

      const memberInput = reference === undefined ? input : { ...input, availabilityRuleSetId: reference }
      await expect(command.execute(memberInput, createCtx(em))).resolves.toMatchObject({ memberId: MEMBER_ID })

      const saved = operation === 'create' ? em.persist.mock.calls[0]?.[0] : member
      const expected = operation === 'update' && reference === undefined ? RULE_SET_ID : null
      expect(saved).toMatchObject({ availabilityRuleSetId: expected })
      expect(mockFindOneWithDecryption).toHaveBeenCalledTimes(operation === 'update' ? 1 : 0)
    })
  })

  it('does not let tag assignment choose a target scope from input under a null-scope principal', async () => {
    const assign = await loadTagAssignCommand()
    const em = createEm()

    await expect(
      assign.execute(
        { tenantId: TENANT_ID, organizationId: ORG_ID, memberId: MEMBER_ID, tag: 'vip' },
        createNullScopeCtx(em),
      ),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({ status: 403 })

    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('does not let project member assignment choose a target scope from input under a null-scope principal', async () => {
    const assign = await loadTimeProjectMemberAssignCommand()
    const em = createEm()

    await expect(
      assign.execute(
        {
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          timeProjectId: TIME_PROJECT_ID,
          staffMemberId: MEMBER_ID,
          assignedStartDate: '2026-07-01',
        },
        createNullScopeCtx(em),
      ),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({ status: 403 })

    expect(em.findOne).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })
})
