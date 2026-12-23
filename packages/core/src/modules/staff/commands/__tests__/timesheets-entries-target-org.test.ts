/** @jest-environment node */

import { describe, it, expect, beforeEach, jest } from '@jest/globals'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const mockEmitCrudSideEffects = jest.fn(async () => undefined)
const mockGetOwnStaffMemberIds = jest.fn(async () => [] as string[])
const mockResolveProjectAccess = jest.fn()

jest.mock('@open-mercato/shared/lib/commands/helpers', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands/helpers') as Record<string, unknown>
  return {
    ...actual,
    emitCrudSideEffects: (...args: unknown[]) => mockEmitCrudSideEffects(...args),
    emitCrudUndoSideEffects: jest.fn(async () => undefined),
  }
})

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? 'error',
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async (em: { find: (...args: unknown[]) => Promise<unknown[]> }, cls: unknown, where: unknown) =>
    em.find(cls, where),
  ),
  findOneWithDecryption: jest.fn(async (em: { findOne: (...args: unknown[]) => Promise<unknown> }, cls: unknown, where: unknown) =>
    em.findOne(cls, where),
  ),
}))

jest.mock('../../lib/staffMemberResolver', () => ({
  getOwnStaffMemberIds: (...args: unknown[]) => mockGetOwnStaffMemberIds(...args),
}))

jest.mock('../../lib/time-tracking/access', () => {
  const actual = jest.requireActual('../../lib/time-tracking/access') as Record<string, unknown>
  return {
    ...actual,
    resolveProjectAccess: (...args: unknown[]) => mockResolveProjectAccess(...args),
  }
})

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-22222222222a'
const ORG_B = '22222222-2222-4222-8222-22222222222b'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const COLLEAGUE_A = '44444444-4444-4444-8444-44444444444a'
const SELF_A = '44444444-4444-4444-8444-44444444445a'
const MEMBER_B = '44444444-4444-4444-8444-44444444444b'

type RegisteredCommand = {
  execute: (input: unknown, ctx: unknown) => Promise<unknown>
}

describe('staff time-entry commands — target organization permission check (#13928)', () => {
  let createCmd: RegisteredCommand
  let startTimerCmd: RegisteredCommand
  let updateCmd: RegisteredCommand
  let deleteCmd: RegisteredCommand
  let resolveTimeEntryWriteAccess: typeof import('../timesheets-entries').resolveTimeEntryWriteAccess
  let persistedEntries: Array<Record<string, unknown>>
  let userHasAllFeaturesMock: jest.Mock

  beforeEach(async () => {
    jest.resetModules()
    jest.clearAllMocks()
    persistedEntries = []
    mockGetOwnStaffMemberIds.mockResolvedValue([])
    mockResolveProjectAccess.mockResolvedValue({
      canManageAll: false,
      projectIds: [],
      staffMemberId: null,
    })

    const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
    commandRegistry.clear()
    const mod = await import('../timesheets-entries')
    resolveTimeEntryWriteAccess = mod.resolveTimeEntryWriteAccess
    createCmd = commandRegistry.get('staff.timesheets.time_entries.create') as RegisteredCommand
    startTimerCmd = commandRegistry.get('staff.timesheets.time_entries.start_timer') as RegisteredCommand
    updateCmd = commandRegistry.get('staff.timesheets.time_entries.update') as RegisteredCommand
    deleteCmd = commandRegistry.get('staff.timesheets.time_entries.delete') as RegisteredCommand
  })

  function buildCtx(options: {
    selectedOrgId?: string
    manageAllOrgs?: string[]
    manageOwnOrgs?: string[]
  } = {}) {
    const selectedOrg = options.selectedOrgId ?? ORG_B
    const manageAllOrgs = new Set(options.manageAllOrgs ?? [ORG_B])
    const manageOwnOrgs = new Set(options.manageOwnOrgs ?? [ORG_A, ORG_B])

    userHasAllFeaturesMock = jest.fn(async (
      _userId: string,
      required: string[],
      scope: { tenantId: string | null; organizationId: string | null },
    ) => {
      return required.every((feature) => {
        if (feature === 'staff.timesheets.manage_all') {
          return scope.organizationId !== null && manageAllOrgs.has(scope.organizationId)
        }
        if (feature === 'staff.timesheets.manage_own') {
          return scope.organizationId !== null && manageOwnOrgs.has(scope.organizationId)
        }
        return false
      })
    })

    const em = {
      fork: () => em,
      findOne: jest.fn(async () => null),
      find: jest.fn(async () => []),
      create: jest.fn((_cls: unknown, data: Record<string, unknown>) => ({
        id: '99999999-9999-4999-8999-999999999999',
        ...data,
      })),
      persist: jest.fn((row: Record<string, unknown>) => {
        persistedEntries.push(row)
      }),
      flush: jest.fn(async () => undefined),
      transactional: jest.fn(async (fn: (trx: unknown) => Promise<unknown>) => fn(em)),
      getConnection: () => ({ execute: jest.fn(async () => []) }),
    }

    const container = {
      resolve: jest.fn((token: string) => {
        if (token === 'em') return em
        if (token === 'dataEngine') return {}
        if (token === 'moduleConfigService') return { getValue: jest.fn(async () => null) }
        if (token === 'rbacService') {
          return {
            userHasAllFeatures: userHasAllFeaturesMock,
            getGrantedFeatures: jest.fn(async () => []),
          }
        }
        throw new Error(`Unexpected token: ${token}`)
      }),
    }

    return {
      em,
      ctx: {
        container,
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: selectedOrg },
        selectedOrganizationId: selectedOrg,
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: selectedOrg,
          filterIds: [selectedOrg],
          allowedIds: [ORG_A, ORG_B],
        },
        organizationIds: [ORG_A, ORG_B],
      },
    }
  }

  it('denies creating a time entry for a colleague in org A when manage_all is only held in selected org B', async () => {
    const { ctx } = buildCtx({ selectedOrgId: ORG_B, manageAllOrgs: [ORG_B], manageOwnOrgs: [ORG_A, ORG_B] })

    await expect(
      createCmd.execute(
        {
          tenantId: TENANT_ID,
          organizationId: ORG_A,
          staffMemberId: COLLEAGUE_A,
          date: '2026-06-15',
          durationMinutes: 60,
        },
        ctx,
      ),
    ).rejects.toMatchObject({ status: 403 })

    expect(persistedEntries).toHaveLength(0)
    expect(userHasAllFeaturesMock).toHaveBeenCalledWith(
      USER_ID,
      ['staff.timesheets.manage_all'],
      { tenantId: TENANT_ID, organizationId: ORG_A },
    )
  })

  it('denies creating a time entry in org A when manage_own is only held in selected org B even if caller has a staff member in A', async () => {
    mockGetOwnStaffMemberIds.mockResolvedValue([SELF_A])
    const { ctx } = buildCtx({ selectedOrgId: ORG_B, manageAllOrgs: [ORG_B], manageOwnOrgs: [ORG_B] })

    let thrown: unknown
    try {
      await createCmd.execute(
        {
          tenantId: TENANT_ID,
          organizationId: ORG_A,
          staffMemberId: SELF_A,
          date: '2026-06-15',
          durationMinutes: 60,
        },
        ctx,
      )
    } catch (err) {
      thrown = err
    }

    expect(isCrudHttpError(thrown)).toBe(true)
    expect((thrown as { status: number }).status).toBe(403)
    expect(persistedEntries).toHaveLength(0)
    expect(userHasAllFeaturesMock).toHaveBeenCalledWith(
      USER_ID,
      ['staff.timesheets.manage_own'],
      { tenantId: TENANT_ID, organizationId: ORG_A },
    )
  })

  it('allows creating a time entry for a colleague in org B when manage_all is held in org B', async () => {
    const { ctx } = buildCtx({ selectedOrgId: ORG_B, manageAllOrgs: [ORG_B], manageOwnOrgs: [ORG_A, ORG_B] })

    await expect(
      createCmd.execute(
        {
          tenantId: TENANT_ID,
          organizationId: ORG_B,
          staffMemberId: MEMBER_B,
          date: '2026-06-15',
          durationMinutes: 60,
        },
        ctx,
      ),
    ).resolves.toMatchObject({ timeEntryId: expect.any(String) })

    expect(persistedEntries).toHaveLength(1)
    expect(persistedEntries[0]).toMatchObject({
      organizationId: ORG_B,
      staffMemberId: MEMBER_B,
    })
  })

  it('resolveTimeEntryWriteAccess checks staff.timesheets.manage_all in the target organization', async () => {
    const { em, ctx } = buildCtx({ selectedOrgId: ORG_B, manageAllOrgs: [ORG_B] })

    const accessInA = await resolveTimeEntryWriteAccess(
      em as never,
      ctx as never,
      TENANT_ID,
      ORG_A,
      {
        rounding: { unitMinutes: 0, direction: 'nearest' },
        access: { assignmentGraceDays: 0 },
        billability: { defaultBillable: true },
        workweek: { hoursPerDay: 8, workingDays: [1, 2, 3, 4, 5] },
      } as never,
    )
    expect(accessInA.hasManageAll).toBe(false)

    const accessInB = await resolveTimeEntryWriteAccess(
      em as never,
      ctx as never,
      TENANT_ID,
      ORG_B,
      {
        rounding: { unitMinutes: 0, direction: 'nearest' },
        access: { assignmentGraceDays: 0 },
        billability: { defaultBillable: true },
        workweek: { hoursPerDay: 8, workingDays: [1, 2, 3, 4, 5] },
      } as never,
    )
    expect(accessInB.hasManageAll).toBe(true)
  })

  it('denies startTimerCommand targeting org A when manage_own is only held in selected org B', async () => {
    mockResolveProjectAccess.mockResolvedValue({
      canManageAll: false,
      projectIds: [],
      staffMemberId: SELF_A,
    })
    const { ctx } = buildCtx({ selectedOrgId: ORG_B, manageAllOrgs: [ORG_B], manageOwnOrgs: [ORG_B] })

    await expect(
      startTimerCmd.execute(
        {
          tenantId: TENANT_ID,
          organizationId: ORG_A,
          staffMemberId: SELF_A,
          date: '2026-06-15',
        },
        ctx,
      ),
    ).rejects.toMatchObject({ status: 403 })
    expect(persistedEntries).toHaveLength(0)
  })

  it('denies updateTimeEntryCommand and deleteTimeEntryCommand for org A entries when manage_all/manage_own are only held in org B', async () => {
    const entryId = '88888888-8888-4888-8888-888888888888'
    const storedEntry = {
      id: entryId,
      tenantId: TENANT_ID,
      organizationId: ORG_A,
      staffMemberId: SELF_A,
      date: new Date('2026-06-15T00:00:00.000Z'),
      durationMinutes: 60,
      roundedMinutes: 60,
      startedAt: null,
      endedAt: null,
      notes: 'Note',
      timeProjectId: null,
      taskId: null,
      lockedReportId: null,
      lockedAt: null,
      deletedAt: null,
    }
    mockGetOwnStaffMemberIds.mockResolvedValue([SELF_A])
    const { em, ctx } = buildCtx({ selectedOrgId: ORG_B, manageAllOrgs: [ORG_B], manageOwnOrgs: [ORG_B] })
    // Simulate all-orgs/direct command invocation that resolves an org A entry
    ctx.selectedOrganizationId = null as unknown as string
    ctx.auth.orgId = ORG_B
    ctx.organizationScope.selectedId = null as unknown as string
    em.findOne.mockResolvedValue(storedEntry as never)

    await expect(
      updateCmd.execute({ id: entryId, notes: 'Tampered' }, ctx),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      deleteCmd.execute({ id: entryId }, ctx),
    ).rejects.toMatchObject({ status: 403 })

    expect(userHasAllFeaturesMock).toHaveBeenCalledWith(
      USER_ID,
      ['staff.timesheets.manage_all'],
      { tenantId: TENANT_ID, organizationId: ORG_A },
    )
    expect(userHasAllFeaturesMock).toHaveBeenCalledWith(
      USER_ID,
      ['staff.timesheets.manage_own'],
      { tenantId: TENANT_ID, organizationId: ORG_A },
    )
  })
})
