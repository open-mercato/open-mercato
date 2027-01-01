import type { CommandHandler, CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands'
import { evaluateCommandReplayAuthorization, type ReplayRbacService } from '@open-mercato/shared/lib/commands/replay-authorization'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import {
  StaffLeaveRequest,
  StaffTeamMember,
  StaffTimeEntry,
  StaffTimeProject,
  StaffTimeProjectMember,
  StaffTimeTask,
  StaffTimeTaskComment,
} from '../../data/entities'
import { resolveStaffReplayInputRecord } from '../shared'

import '../index'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG_ID = '22222222-2222-4222-8222-222222222299'
const USER_OWNER = '33333333-3333-4333-8333-333333333331'
const USER_OTHER = '33333333-3333-4333-8333-333333333332'
const USER_MANAGER = '33333333-3333-4333-8333-333333333333'
const MEMBER_OWNER = '44444444-4444-4444-8444-444444444441'
const MEMBER_OTHER = '44444444-4444-4444-8444-444444444442'
const PROJECT_A = '55555555-5555-4555-8555-555555555551'
const PROJECT_B = '55555555-5555-4555-8555-555555555552'
const TEAM_ID = '66666666-6666-4666-8666-666666666661'
const ROLE_ID = '66666666-6666-4666-8666-666666666662'
const RECORD_ID = '77777777-7777-4777-8777-777777777771'
const TASK_ID = '88888888-8888-4888-8888-888888888881'
const ENTRY_ID = '99999999-9999-4999-8999-999999999991'
const COMMENT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const TAG_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'

type EntityRecord = Record<string, unknown>

interface StoreFixture {
  teamMembers?: EntityRecord[]
  leaveRequests?: EntityRecord[]
  timeEntries?: EntityRecord[]
  timeProjects?: EntityRecord[]
  timeTasks?: EntityRecord[]
  taskComments?: EntityRecord[]
  projectMembers?: EntityRecord[]
}

function matchesWhere(row: EntityRecord, where: EntityRecord): boolean {
  for (const [key, expected] of Object.entries(where)) {
    const rawActual = row[key]
    const actual = key === 'member' && rawActual && typeof rawActual === 'object'
      ? (rawActual as { id?: unknown }).id
      : rawActual
    if (expected && typeof expected === 'object' && !Array.isArray(expected) && !(expected instanceof Date)) {
      const ops = expected as Record<string, unknown>
      if ('$in' in ops && Array.isArray(ops.$in)) {
        if (!ops.$in.includes(actual)) return false
        continue
      }
      if ('$ne' in ops) {
        if (actual === ops.$ne) return false
        continue
      }
    }
    if (expected === null) {
      if (actual !== null && actual !== undefined) return false
      continue
    }
    if (actual !== expected) return false
  }
  return true
}

function createFakeEm(fixture: StoreFixture) {
  const getTable = (entity: unknown): EntityRecord[] => {
    if (entity === StaffTeamMember) return fixture.teamMembers ?? []
    if (entity === StaffLeaveRequest) return fixture.leaveRequests ?? []
    if (entity === StaffTimeEntry) return fixture.timeEntries ?? []
    if (entity === StaffTimeProject) return fixture.timeProjects ?? []
    if (entity === StaffTimeTask) return fixture.timeTasks ?? []
    if (entity === StaffTimeTaskComment) return fixture.taskComments ?? []
    if (entity === StaffTimeProjectMember) return fixture.projectMembers ?? []
    return []
  }

  const flush = jest.fn()
  const persist = jest.fn()
  const transactional = jest.fn()
  const em = {
    fork: jest.fn(),
    findOne: jest.fn(async (entity: unknown, where: EntityRecord) => {
      const rows = getTable(entity)
      return rows.find((row) => matchesWhere(row, where)) ?? null
    }),
    find: jest.fn(async (entity: unknown, where: EntityRecord) => {
      const rows = getTable(entity)
      return rows.filter((row) => matchesWhere(row, where))
    }),
    flush,
    persist,
    transactional,
  }
  em.fork.mockReturnValue(em)
  return { em, flush, persist, transactional }
}

function createRbacService(featuresByUser: Record<string, readonly string[]>, superAdmins: readonly string[] = []): ReplayRbacService {
  const check = async (userId: string, required: string[]) => {
    const isSuperAdmin = superAdmins.includes(userId)
    const granted = isSuperAdmin ? ['*'] : (featuresByUser[userId] ?? [])
    return authorizeFeatures(required, { grantedFeatures: granted, unrestricted: isSuperAdmin })
  }
  return {
    userHasAllFeatures: async (userId, required) => check(userId, required),
    userHasAllFeaturesWithEntityManager: async (_em, userId, required) => check(userId, required),
    loadAcl: async (userId) => ({
      isSuperAdmin: superAdmins.includes(userId),
      features: featuresByUser[userId] ?? [],
      organizations: [ORG_ID],
    }),
    loadAclWithEntityManager: async (_em, userId) => ({
      isSuperAdmin: superAdmins.includes(userId),
      features: featuresByUser[userId] ?? [],
      organizations: [ORG_ID],
    }),
  }
}

function buildCtx(params: {
  userId: string | null
  fixture?: StoreFixture
  featuresByUser?: Record<string, readonly string[]>
  superAdmins?: readonly string[]
  isApiKey?: boolean
  systemActor?: boolean
  organizationId?: string
}): { ctx: CommandRuntimeContext; rbac: ReplayRbacService; em: ReturnType<typeof createFakeEm> } {
  const orgId = params.organizationId ?? ORG_ID
  const em = createFakeEm(params.fixture ?? {})
  const rbac = createRbacService(params.featuresByUser ?? {}, params.superAdmins ?? [])
  const container = {
    resolve: (token: string) => {
      if (token === 'em') return em.em
      if (token === 'rbacService') return rbac
      if (token === 'moduleConfigService') return null
      return null
    },
  } as unknown as CommandRuntimeContext['container']

  const ctx: CommandRuntimeContext = {
    container,
    auth: params.userId
      ? {
          sub: params.userId,
          tenantId: TENANT_ID,
          orgId,
          isSuperAdmin: (params.superAdmins ?? []).includes(params.userId),
          ...(params.isApiKey ? { isApiKey: true } : {}),
        }
      : null,
    organizationScope: params.userId
      ? {
          tenantId: TENANT_ID,
          selectedId: orgId,
          allowedIds: [orgId],
          filterIds: [orgId],
        }
      : null,
    selectedOrganizationId: orgId,
    organizationIds: [orgId],
    ...(params.systemActor ? { systemActor: true } : {}),
  }

  return { ctx, rbac, em }
}

function getHandler(id: string): CommandHandler<unknown, unknown> {
  const handler = commandRegistry.get(id)
  if (!handler) throw new Error(`Expected staff command to be registered: ${id}`)
  return handler
}

async function expectAuthorized(params: {
  commandId: string
  operation: 'undo' | 'redo'
  logEntry: CommandUndoLogEntry
  input?: unknown
  ctx: CommandRuntimeContext
  rbac: ReplayRbacService
  em: ReturnType<typeof createFakeEm>
}) {
  const handler = getHandler(params.commandId)
  const enforce = await evaluateCommandReplayAuthorization({
    handler,
    operation: params.operation,
    logEntry: params.logEntry,
    ctx: params.ctx,
    em: params.em.em,
    rbacService: params.rbac,
  })
  expect(enforce.allowed).toBe(true)
  expect(params.em.flush).not.toHaveBeenCalled()
  expect(params.em.persist).not.toHaveBeenCalled()
  expect(params.em.transactional).not.toHaveBeenCalled()
  if (handler.authorizeReplay) {
    await expect(
      handler.authorizeReplay({
        operation: params.operation,
        input: params.input ?? {},
        ctx: params.ctx,
        logEntry: params.logEntry,
      }),
    ).resolves.toBeUndefined()
  }
}

async function expectDenied(params: {
  commandId: string
  operation: 'undo' | 'redo'
  logEntry: CommandUndoLogEntry
  input?: unknown
  ctx: CommandRuntimeContext
  rbac: ReplayRbacService
  em: ReturnType<typeof createFakeEm>
}) {
  const handler = getHandler(params.commandId)
  const enforce = await evaluateCommandReplayAuthorization({
    handler,
    operation: params.operation,
    logEntry: params.logEntry,
    ctx: params.ctx,
    em: params.em.em,
    rbacService: params.rbac,
  })
  expect(params.em.flush).not.toHaveBeenCalled()
  expect(params.em.persist).not.toHaveBeenCalled()
  expect(params.em.transactional).not.toHaveBeenCalled()
  if (enforce.allowed) {
    expect(handler.authorizeReplay).toBeDefined()
    await expect(
      handler.authorizeReplay!({
        operation: params.operation,
        input: params.input ?? {},
        ctx: params.ctx,
        logEntry: params.logEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })
  }
}

describe('staff commands replay authorization', () => {
  describe('policy coverage and portal deny', () => {
    it('annotates every undoable staff command with replayAuthorization', () => {
      const staffIds = commandRegistry.list().filter((id) => id.startsWith('staff.'))
      const undoable = staffIds.filter((id) => {
        const handler = commandRegistry.get(id)
        return Boolean(handler && handler.isUndoable !== false && (typeof handler.undo === 'function' || typeof handler.redo === 'function'))
      })
      expect(undoable.length).toBe(72)
      for (const id of undoable) {
        const handler = commandRegistry.get(id)
        expect(handler?.replayAuthorization).toBeDefined()
      }
    })

    it.each([
      'staff.timesheets.time_entry_segments.save',
      'staff.timesheets.time_project_members.update_visibility',
    ])('requires the current manage_own grant for %s', async (commandId) => {
      const logEntry: CommandUndoLogEntry = { commandId, tenantId: TENANT_ID, organizationId: ORG_ID }
      const owner = buildCtx({ userId: USER_OWNER, featuresByUser: { [USER_OWNER]: ['staff.timesheets.manage_own'] } })
      const revoked = buildCtx({ userId: USER_OWNER })
      for (const operation of ['undo', 'redo'] as const) {
        await expectAuthorized({ ...owner, commandId, operation, logEntry })
        await expectDenied({ ...revoked, commandId, operation, logEntry })
      }
    })

    it.each([
      'staff.support_tickets.create_from_portal',
      'staff.support_tickets.portal_message',
    ])('denies authenticated actors including superadmins on %s while allowing systemActor', async (commandId) => {
      const handler = getHandler(commandId)
      const logEntry: CommandUndoLogEntry = {
        commandId,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      }
      for (const operation of ['undo', 'redo'] as const) {
        const superCtx = buildCtx({ userId: USER_MANAGER, superAdmins: [USER_MANAGER] })
        const superResult = await evaluateCommandReplayAuthorization({
          handler,
          operation,
          logEntry,
          ctx: superCtx.ctx,
          em: superCtx.em.em,
          rbacService: superCtx.rbac,
        })
        expect(superResult).toEqual({ allowed: false, reason: 'denied_policy' })

        const sysCtx = buildCtx({ userId: null, systemActor: true })
        const sysResult = await evaluateCommandReplayAuthorization({
          handler,
          operation,
          logEntry,
          ctx: sysCtx.ctx,
          em: sysCtx.em.em,
          rbacService: sysCtx.rbac,
        })
        expect(sysResult).toEqual({ allowed: true, reason: 'system_actor' })
      }
    })
  })

  describe('staff.team-members.create', () => {
    const selfSnapshot = {
      id: MEMBER_OWNER,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      teamId: null,
      displayName: 'Alice',
      description: null,
      userId: USER_OWNER,
      roleIds: [],
      tags: [],
      isActive: true,
      deletedAt: null,
    }
    const managedSnapshot = {
      ...selfSnapshot,
      teamId: TEAM_ID,
      roleIds: [ROLE_ID],
    }

    it.each(['undo', 'redo'] as const)('allows self-profile replay for owner with staff.leave_requests.send (%s)', async (operation) => {
      const env = buildCtx({
        userId: USER_OWNER,
        featuresByUser: { [USER_OWNER]: ['staff.leave_requests.send'] },
        fixture: { teamMembers: [{ ...selfSnapshot, availabilityRuleSetId: null }] },
      })
      const logEntry: CommandUndoLogEntry = {
        commandId: 'staff.team-members.create',
        actorUserId: USER_OWNER,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceId: MEMBER_OWNER,
        commandPayload: { undo: { after: selfSnapshot } },
      }
      await expectAuthorized({ commandId: 'staff.team-members.create', operation, logEntry, ...env })
    })

    it.each(['undo', 'redo'] as const)('denies self-only user from replaying a manager-authored minimal profile (%s)', async (operation) => {
      const env = buildCtx({
        userId: USER_OWNER,
        featuresByUser: { [USER_OWNER]: ['staff.leave_requests.send'] },
        fixture: { teamMembers: [{ ...selfSnapshot, availabilityRuleSetId: null }] },
      })
      const logEntry: CommandUndoLogEntry = {
        commandId: 'staff.team-members.create',
        actorUserId: USER_MANAGER,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceId: MEMBER_OWNER,
        commandPayload: { undo: { after: selfSnapshot } },
      }
      await expectDenied({ commandId: 'staff.team-members.create', operation, logEntry, ...env })
    })

    it.each(['undo', 'redo'] as const)('requires management permission for historical self-profile custom fields (%s)', async (operation) => {
      const logEntry: CommandUndoLogEntry = {
        commandId: 'staff.team-members.create',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceId: MEMBER_OWNER,
        commandPayload: {
          undo: {
            after: selfSnapshot,
            customAfter: { approval_status: 'manager-assigned' },
          },
        },
      }
      const fixture = { teamMembers: [{ ...selfSnapshot, availabilityRuleSetId: null }] }
      const selfOnly = buildCtx({
        userId: USER_OWNER,
        featuresByUser: { [USER_OWNER]: ['staff.leave_requests.send'] },
        fixture,
      })
      await expectDenied({ commandId: 'staff.team-members.create', operation, logEntry, ...selfOnly })

      const manager = buildCtx({
        userId: USER_OWNER,
        featuresByUser: { [USER_OWNER]: ['staff.manage_team'] },
        fixture,
      })
      await expectAuthorized({ commandId: 'staff.team-members.create', operation, logEntry, ...manager })

      const systemActor = buildCtx({ userId: null, systemActor: true, fixture })
      await expectAuthorized({ commandId: 'staff.team-members.create', operation, logEntry, ...systemActor })
    })

    it.each([
      ['empty', {}],
      ['null', null],
    ] as const)('preserves self-profile replay with %s custom-field snapshots', async (_customState, customAfter) => {
      const env = buildCtx({
        userId: USER_OWNER,
        featuresByUser: { [USER_OWNER]: ['staff.leave_requests.send'] },
        fixture: { teamMembers: [{ ...selfSnapshot, availabilityRuleSetId: null }] },
      })
      const logEntry: CommandUndoLogEntry = {
        commandId: 'staff.team-members.create',
        actorUserId: USER_OWNER,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceId: MEMBER_OWNER,
        commandPayload: { undo: { after: selfSnapshot, customAfter } },
      }
      for (const operation of ['undo', 'redo'] as const) {
        await expectAuthorized({ commandId: 'staff.team-members.create', operation, logEntry, ...env })
      }
    })

    it.each(['undo', 'redo'] as const)('denies other user with staff.leave_requests.send (%s)', async (operation) => {
      const env = buildCtx({
        userId: USER_OTHER,
        featuresByUser: { [USER_OTHER]: ['staff.leave_requests.send'] },
        fixture: { teamMembers: [{ ...selfSnapshot, availabilityRuleSetId: null }] },
      })
      const logEntry: CommandUndoLogEntry = {
        commandId: 'staff.team-members.create',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceId: MEMBER_OWNER,
        commandPayload: { undo: { after: selfSnapshot } },
      }
      await expectDenied({ commandId: 'staff.team-members.create', operation, logEntry, ...env })
    })

    it.each(['undo', 'redo'] as const)('denies self-user when team member carries non-default team/roles without staff.manage_team (%s)', async (operation) => {
      const env = buildCtx({
        userId: USER_OWNER,
        featuresByUser: { [USER_OWNER]: ['staff.leave_requests.send'] },
        fixture: { teamMembers: [{ ...managedSnapshot, availabilityRuleSetId: null }] },
      })
      const logEntry: CommandUndoLogEntry = {
        commandId: 'staff.team-members.create',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceId: MEMBER_OWNER,
        commandPayload: { undo: { after: managedSnapshot } },
      }
      await expectDenied({ commandId: 'staff.team-members.create', operation, logEntry, ...env })
    })

    it.each(['undo', 'redo'] as const)('allows manager with staff.manage_team for any member (%s)', async (operation) => {
      const env = buildCtx({
        userId: USER_MANAGER,
        featuresByUser: { [USER_MANAGER]: ['staff.manage_team'] },
        fixture: { teamMembers: [{ ...managedSnapshot, availabilityRuleSetId: null }] },
      })
      const logEntry: CommandUndoLogEntry = {
        commandId: 'staff.team-members.create',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceId: MEMBER_OWNER,
        commandPayload: { undo: { after: managedSnapshot } },
      }
      await expectAuthorized({ commandId: 'staff.team-members.create', operation, logEntry, ...env })
    })
  })

  describe('staff.leave-requests.{create,update,delete}', () => {
    const leaveSnapshot = {
      id: RECORD_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      memberId: MEMBER_OWNER,
      startDate: '2026-06-01T00:00:00.000Z',
      endDate: '2026-06-02T00:00:00.000Z',
      timezone: 'UTC',
      status: 'pending',
    }
    const baseFixture: StoreFixture = {
      teamMembers: [
        { id: MEMBER_OWNER, userId: USER_OWNER, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
        { id: MEMBER_OTHER, userId: USER_OTHER, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
      ],
      leaveRequests: [
        { id: RECORD_ID, member: { id: MEMBER_OWNER }, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
      ],
    }

    it.each([
      'staff.leave-requests.create',
      'staff.leave-requests.update',
      'staff.leave-requests.delete',
    ])('enforces own-member vs manage access on %s for undo and redo', async (commandId) => {
      const logEntry: CommandUndoLogEntry = {
        commandId,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceId: RECORD_ID,
        commandPayload: { undo: { before: leaveSnapshot, after: leaveSnapshot } },
      }

      for (const operation of ['undo', 'redo'] as const) {
        const ownerEnv = buildCtx({
          userId: USER_OWNER,
          featuresByUser: { [USER_OWNER]: ['staff.my_leave_requests.send'] },
          fixture: baseFixture,
        })
        await expectAuthorized({ commandId, operation, logEntry, ...ownerEnv })

        const otherEnv = buildCtx({
          userId: USER_OTHER,
          featuresByUser: { [USER_OTHER]: ['staff.leave_requests.send'] },
          fixture: baseFixture,
        })
        await expectDenied({ commandId, operation, logEntry, ...otherEnv })

        const managerEnv = buildCtx({
          userId: USER_MANAGER,
          featuresByUser: { [USER_MANAGER]: ['staff.leave_requests.manage'] },
          fixture: baseFixture,
        })
        await expectAuthorized({ commandId, operation, logEntry, ...managerEnv })
      }
    })
  })

  describe('staff.timesheets.time_entries.*', () => {
    const entrySnapshot = {
      id: ENTRY_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      staffMemberId: MEMBER_OWNER,
      date: '2026-06-10',
      durationMinutes: 60,
      timeProjectId: PROJECT_A,
      source: 'manual',
    }
    const fixtureWithMembership: StoreFixture = {
      teamMembers: [
        { id: MEMBER_OWNER, userId: USER_OWNER, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
        { id: MEMBER_OTHER, userId: USER_OTHER, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
        { id: '44444444-4444-4444-8444-444444444443', userId: USER_MANAGER, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
      ],
      projectMembers: [
        {
          id: 'pm-1',
          staffMemberId: MEMBER_OWNER,
          timeProjectId: PROJECT_A,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          status: 'active',
          assignedStartDate: null,
          assignedEndDate: null,
          deletedAt: null,
        },
      ],
      timeEntries: [
        {
          id: ENTRY_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          staffMemberId: MEMBER_OWNER,
          date: '2026-06-10',
          timeProjectId: PROJECT_A,
          deletedAt: null,
        },
      ],
    }

    it.each([
      'staff.timesheets.time_entries.create',
      'staff.timesheets.time_entries.update',
      'staff.timesheets.time_entries.delete',
      'staff.timesheets.time_entries.start_timer',
    ])('enforces own+project vs manage_all on %s for undo and redo', async (commandId) => {
      const logEntry: CommandUndoLogEntry = {
        commandId,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceId: ENTRY_ID,
        commandPayload: { undo: { before: entrySnapshot, after: entrySnapshot } },
      }

      for (const operation of ['undo', 'redo'] as const) {
        const ownerAllowed = buildCtx({
          userId: USER_OWNER,
          featuresByUser: { [USER_OWNER]: ['staff.timesheets.manage_own'] },
          fixture: fixtureWithMembership,
        })
        await expectAuthorized({ commandId, operation, logEntry, ...ownerAllowed })

        const ownerRemovedFromProject = buildCtx({
          userId: USER_OWNER,
          featuresByUser: { [USER_OWNER]: ['staff.timesheets.manage_own'] },
          fixture: { ...fixtureWithMembership, projectMembers: [] },
        })
        await expectDenied({ commandId, operation, logEntry, ...ownerRemovedFromProject })

        const otherUser = buildCtx({
          userId: USER_OTHER,
          featuresByUser: { [USER_OTHER]: ['staff.timesheets.manage_own'] },
          fixture: fixtureWithMembership,
        })
        await expectDenied({ commandId, operation, logEntry, ...otherUser })

        const managerAll = buildCtx({
          userId: USER_MANAGER,
          featuresByUser: { [USER_MANAGER]: ['staff.timesheets.manage_all'] },
          fixture: { ...fixtureWithMembership, projectMembers: [] },
        })
        await expectAuthorized({ commandId, operation, logEntry, ...managerAll })
      }
    })

    describe('hourly-rate override', () => {
      const withRate = { ...entrySnapshot, rateOverrideAmount: '120.0000' }
      const withoutRate = { ...entrySnapshot, rateOverrideAmount: null }
      const liveEntry = (fixtureWithMembership.timeEntries ?? [])[0]
      type RateCase = {
        label: string
        action: 'create' | 'update' | 'delete'
        operation: 'undo' | 'redo'
        undo: Record<string, unknown>
        redoInput?: Record<string, unknown>
        live: EntityRecord | null
        writesRate: boolean
      }
      const cases: RateCase[] = [
        { label: 'undo of an update that changed the rate', action: 'update', operation: 'undo', undo: { before: withRate, after: withoutRate }, live: { ...liveEntry, rateOverrideAmount: null }, writesRate: true },
        { label: 'undo of an update when the rate was changed afterwards', action: 'update', operation: 'undo', undo: { before: withoutRate, after: withoutRate }, live: { ...liveEntry, rateOverrideAmount: '120.0000' }, writesRate: true },
        { label: 'undo of an update that kept the rate', action: 'update', operation: 'undo', undo: { before: withRate, after: withRate }, live: { ...liveEntry, rateOverrideAmount: '120.0000' }, writesRate: false },
        { label: 'redo of an update that sets the rate', action: 'update', operation: 'redo', undo: { before: withoutRate, after: withRate }, redoInput: { id: ENTRY_ID, rateOverrideAmount: 120 }, live: { ...liveEntry, rateOverrideAmount: null }, writesRate: true },
        { label: 'redo of an update that does not mention the rate', action: 'update', operation: 'redo', undo: { before: withRate, after: withRate }, redoInput: { id: ENTRY_ID, notes: 'x' }, live: { ...liveEntry, rateOverrideAmount: '120.0000' }, writesRate: false },
        { label: 'redo of a create that set the rate', action: 'create', operation: 'redo', undo: { after: withRate }, live: { ...liveEntry, rateOverrideAmount: '120.0000' }, writesRate: true },
        { label: 'undo of a create that set the rate', action: 'create', operation: 'undo', undo: { after: withRate }, live: { ...liveEntry, rateOverrideAmount: '120.0000' }, writesRate: false },
        { label: 'undo of a delete that keeps the stored rate', action: 'delete', operation: 'undo', undo: { before: withRate }, live: { ...liveEntry, rateOverrideAmount: '120.0000' }, writesRate: false },
        { label: 'undo of a delete that recreates a missing row with a rate', action: 'delete', operation: 'undo', undo: { before: withRate }, live: null, writesRate: true },
      ]

      it.each(cases)('$label: rates.view required = $writesRate', async ({ action, operation, undo, redoInput, live, writesRate }) => {
        const commandId = `staff.timesheets.time_entries.${action}`
        const logEntry: CommandUndoLogEntry = {
          commandId,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          resourceId: ENTRY_ID,
          commandPayload: { undo, ...(redoInput ? { __redoInput: redoInput } : {}) },
        }
        const fixture = { ...fixtureWithMembership, timeEntries: live ? [live] : [] }
        for (const [userId, feature] of [
          [USER_OWNER, 'staff.timesheets.manage_own'],
          [USER_MANAGER, 'staff.timesheets.manage_all'],
        ] as const) {
          const withoutRates = buildCtx({ userId, featuresByUser: { [userId]: [feature] }, fixture })
          const expectation = writesRate ? expectDenied : expectAuthorized
          await expectation({ commandId, operation, logEntry, input: redoInput, ...withoutRates })

          const withRates = buildCtx({
            userId,
            featuresByUser: { [userId]: [feature, 'staff.timesheets.rates.view'] },
            fixture,
          })
          await expectAuthorized({ commandId, operation, logEntry, input: redoInput, ...withRates })
        }
      })
    })

    it.each([
      'staff.timesheets.time_entries.stop_timer',
      'staff.timesheets.time_entries.start_timer_existing',
    ])('enforces strict owner-only (no manage_all bypass) on %s for undo and redo', async (commandId) => {
      const logEntry: CommandUndoLogEntry = {
        commandId,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceId: ENTRY_ID,
        snapshotBefore: entrySnapshot,
        commandPayload: {
          undo: {
            before: {
              entryId: ENTRY_ID,
              tenantId: TENANT_ID,
              organizationId: ORG_ID,
              staffMemberId: MEMBER_OWNER,
            },
          },
        },
      }

      for (const operation of ['undo', 'redo'] as const) {
        const ownerEnv = buildCtx({
          userId: USER_OWNER,
          featuresByUser: { [USER_OWNER]: ['staff.timesheets.manage_own'] },
          fixture: fixtureWithMembership,
        })
        await expectAuthorized({ commandId, operation, logEntry, ...ownerEnv })

        // Even a manager with both manage_own and manage_all cannot replay another user's timer.
        const managerEnv = buildCtx({
          userId: USER_MANAGER,
          featuresByUser: { [USER_MANAGER]: ['staff.timesheets.manage_own', 'staff.timesheets.manage_all'] },
          fixture: fixtureWithMembership,
        })
        await expectDenied({ commandId, operation, logEntry, ...managerEnv })
      }
    })
  })

  describe('staff.timesheets.tasks.{create,update,delete,status_change}', () => {
    const taskSnapshot = {
      id: TASK_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      timeProjectId: PROJECT_A,
    }
    const baseFixture: StoreFixture = {
      teamMembers: [
        { id: MEMBER_OWNER, userId: USER_OWNER, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
      ],
      projectMembers: [
        {
          id: 'pm-a',
          staffMemberId: MEMBER_OWNER,
          timeProjectId: PROJECT_A,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          status: 'active',
          assignedStartDate: null,
          assignedEndDate: null,
          deletedAt: null,
        },
      ],
      timeTasks: [
        { id: TASK_ID, tenantId: TENANT_ID, organizationId: ORG_ID, timeProjectId: PROJECT_A, deletedAt: null },
      ],
    }

    it.each([
      'staff.timesheets.tasks.create',
      'staff.timesheets.tasks.update',
      'staff.timesheets.tasks.delete',
      'staff.timesheets.tasks.status_change',
    ])('denies project-removed employee and allows project member or project manager on %s', async (commandId) => {
      const logEntry: CommandUndoLogEntry = {
        commandId,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceId: TASK_ID,
        commandPayload: { undo: { before: taskSnapshot, after: taskSnapshot } },
      }

      for (const operation of ['undo', 'redo'] as const) {
        const assignedEmployee = buildCtx({
          userId: USER_OWNER,
          featuresByUser: { [USER_OWNER]: ['staff.timesheets.tasks.manage'] },
          fixture: baseFixture,
        })
        await expectAuthorized({ commandId, operation, logEntry, ...assignedEmployee })

        const removedEmployee = buildCtx({
          userId: USER_OWNER,
          featuresByUser: { [USER_OWNER]: ['staff.timesheets.tasks.manage'] },
          fixture: { ...baseFixture, projectMembers: [] },
        })
        await expectDenied({ commandId, operation, logEntry, ...removedEmployee })

        const projectManager = buildCtx({
          userId: USER_MANAGER,
          featuresByUser: { [USER_MANAGER]: ['staff.timesheets.tasks.manage', 'staff.timesheets.projects.manage'] },
          fixture: { ...baseFixture, projectMembers: [] },
        })
        await expectAuthorized({ commandId, operation, logEntry, ...projectManager })

        const unresolvedLog: CommandUndoLogEntry = {
          commandId,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          resourceId: '88888888-8888-4888-8888-888888888899',
          commandPayload: { undo: {} },
        }
      const unresolvedEnv = buildCtx({
          userId: USER_MANAGER,
          featuresByUser: { [USER_MANAGER]: ['staff.timesheets.tasks.manage', 'staff.timesheets.projects.manage'] },
          fixture: { ...baseFixture, timeTasks: [] },
        })
        await expectDenied({ commandId, operation, logEntry: unresolvedLog, ...unresolvedEnv })
      }
    })

    it('checks both old and new timeProjectId on staff.timesheets.tasks.update (undo and redo)', async () => {
      const movedTaskLog: CommandUndoLogEntry = {
        commandId: 'staff.timesheets.tasks.update',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceId: TASK_ID,
        commandPayload: {
          undo: {
            before: { ...taskSnapshot, timeProjectId: PROJECT_A },
            after: { ...taskSnapshot, timeProjectId: PROJECT_B },
          },
        },
      }
      for (const operation of ['undo', 'redo'] as const) {
        // Member only of PROJECT_A, not PROJECT_B -> denied on both undo and redo.
        const partialMember = buildCtx({
          userId: USER_OWNER,
          featuresByUser: { [USER_OWNER]: ['staff.timesheets.tasks.manage'] },
          fixture: baseFixture,
        })
        await expectDenied({ commandId: 'staff.timesheets.tasks.update', operation, logEntry: movedTaskLog, ...partialMember })
      }
    })
  })

  describe('staff.timesheets.tags.{assign_task,unassign_task,assign_entry,unassign_entry}', () => {
    const baseFixture: StoreFixture = {
      teamMembers: [
        { id: MEMBER_OWNER, userId: USER_OWNER, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
        { id: MEMBER_OTHER, userId: USER_OTHER, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
      ],
      projectMembers: [
        {
          id: 'pm-a',
          staffMemberId: MEMBER_OWNER,
          timeProjectId: PROJECT_A,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          status: 'active',
          assignedStartDate: null,
          assignedEndDate: null,
          deletedAt: null,
        },
      ],
      timeTasks: [
        { id: TASK_ID, tenantId: TENANT_ID, organizationId: ORG_ID, timeProjectId: PROJECT_A, deletedAt: null },
      ],
      timeEntries: [
        {
          id: ENTRY_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          staffMemberId: MEMBER_OWNER,
          timeProjectId: null,
          deletedAt: null,
        },
      ],
    }

    it.each([
      'staff.timesheets.tags.assign_task',
      'staff.timesheets.tags.unassign_task',
    ])('denies project-removed employee on %s for undo and redo', async (commandId) => {
      const logEntry: CommandUndoLogEntry = {
        commandId,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceId: TASK_ID,
        commandPayload: {
          undo: {
            target: 'task',
            targetId: TASK_ID,
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            tagIdsBefore: [],
            tagIdsAfter: [TAG_ID],
            added: [TAG_ID],
            removed: [],
          },
        },
      }
      for (const operation of ['undo', 'redo'] as const) {
        const memberEnv = buildCtx({
          userId: USER_OWNER,
          featuresByUser: { [USER_OWNER]: ['staff.timesheets.tasks.manage'] },
          fixture: baseFixture,
        })
        await expectAuthorized({ commandId, operation, logEntry, ...memberEnv })

        const removedEnv = buildCtx({
          userId: USER_OWNER,
          featuresByUser: { [USER_OWNER]: ['staff.timesheets.tasks.manage'] },
          fixture: { ...baseFixture, projectMembers: [] },
        })
        await expectDenied({ commandId, operation, logEntry, ...removedEnv })

        const wrongOrgEnv = buildCtx({
          userId: USER_OWNER,
          organizationId: OTHER_ORG_ID,
          featuresByUser: { [USER_OWNER]: ['staff.timesheets.tasks.manage', 'staff.timesheets.projects.manage'] },
          fixture: baseFixture,
        })
        await expectDenied({ commandId, operation, logEntry, ...wrongOrgEnv })
      }
    })

    it.each([
      'staff.timesheets.tags.assign_entry',
      'staff.timesheets.tags.unassign_entry',
    ])('denies non-owner on personal time entry tags for %s (undo and redo)', async (commandId) => {
      const logEntry: CommandUndoLogEntry = {
        commandId,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceId: ENTRY_ID,
        commandPayload: {
          undo: {
            target: 'time_entry',
            targetId: ENTRY_ID,
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            tagIdsBefore: [],
            tagIdsAfter: [TAG_ID],
            added: [TAG_ID],
            removed: [],
          },
        },
      }
      for (const operation of ['undo', 'redo'] as const) {
        const ownerEnv = buildCtx({
          userId: USER_OWNER,
          featuresByUser: { [USER_OWNER]: ['staff.timesheets.tasks.manage'] },
          fixture: baseFixture,
        })
        await expectAuthorized({ commandId, operation, logEntry, ...ownerEnv })

        const nonOwnerEnv = buildCtx({
          userId: USER_OTHER,
          featuresByUser: { [USER_OTHER]: ['staff.timesheets.tasks.manage'] },
          fixture: baseFixture,
        })
        await expectDenied({ commandId, operation, logEntry, ...nonOwnerEnv })

        const projectManagerEnv = buildCtx({
          userId: USER_MANAGER,
          featuresByUser: { [USER_MANAGER]: ['staff.timesheets.tasks.manage', 'staff.timesheets.projects.manage'] },
          fixture: baseFixture,
        })
        await expectAuthorized({ commandId, operation, logEntry, ...projectManagerEnv })

        // Project-scoped time entry: employee removed from project is denied.
        const projectEntryFixture: StoreFixture = {
          ...baseFixture,
          projectMembers: [],
          timeEntries: [
            {
              id: ENTRY_ID,
              tenantId: TENANT_ID,
              organizationId: ORG_ID,
              staffMemberId: MEMBER_OWNER,
              timeProjectId: PROJECT_A,
              deletedAt: null,
            },
          ],
        }
        const removedProjectEntryEnv = buildCtx({
          userId: USER_OWNER,
          featuresByUser: { [USER_OWNER]: ['staff.timesheets.tasks.manage'] },
          fixture: projectEntryFixture,
        })
        await expectDenied({ commandId, operation, logEntry, ...removedProjectEntryEnv })

        // Unresolved time entry fails closed.
        const missingEntryEnv = buildCtx({
          userId: USER_MANAGER,
          featuresByUser: { [USER_MANAGER]: ['staff.timesheets.tasks.manage', 'staff.timesheets.projects.manage'] },
          fixture: { ...baseFixture, timeEntries: [] },
        })
        await expectDenied({ commandId, operation, logEntry, ...missingEntryEnv })
      }
    })
  })

  describe('staff.timesheets.tasks.{claim,release}', () => {
    const baseFixture: StoreFixture = {
      teamMembers: [
        { id: MEMBER_OWNER, userId: USER_OWNER, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
        { id: MEMBER_OTHER, userId: USER_OTHER, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
      ],
      projectMembers: [
        {
          id: 'pm-owner',
          staffMemberId: MEMBER_OWNER,
          timeProjectId: PROJECT_A,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          status: 'active',
          isAssigner: true,
          assignedStartDate: null,
          assignedEndDate: null,
          deletedAt: null,
        },
        {
          id: 'pm-other',
          staffMemberId: MEMBER_OTHER,
          timeProjectId: PROJECT_A,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          status: 'active',
          isAssigner: false,
          assignedStartDate: null,
          assignedEndDate: null,
          deletedAt: null,
        },
      ],
      timeTasks: [
        {
          id: TASK_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          timeProjectId: PROJECT_A,
          assigneeStaffMemberId: MEMBER_OWNER,
          deletedAt: null,
        },
      ],
    }

    it('enforces project access, claimed assignee on undo, active assigner on redo, and tasks.manage override for claim', async () => {
      const claimLog: CommandUndoLogEntry = {
        commandId: 'staff.timesheets.tasks.claim',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceId: TASK_ID,
        commandPayload: {
          undo: {
            taskId: TASK_ID,
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            previousAssigneeStaffMemberId: null,
            nextAssigneeStaffMemberId: MEMBER_OWNER,
          },
        },
      }

      const ownerUndo = buildCtx({
        userId: USER_OWNER,
        featuresByUser: { [USER_OWNER]: ['staff.timesheets.tasks.view'] },
        fixture: baseFixture,
      })
      await expectAuthorized({ commandId: 'staff.timesheets.tasks.claim', operation: 'undo', logEntry: claimLog, ...ownerUndo })

      const otherUndo = buildCtx({
        userId: USER_OTHER,
        featuresByUser: { [USER_OTHER]: ['staff.timesheets.tasks.view'] },
        fixture: baseFixture,
      })
      await expectDenied({ commandId: 'staff.timesheets.tasks.claim', operation: 'undo', logEntry: claimLog, ...otherUndo })

      const assignerRedo = buildCtx({
        userId: USER_OWNER,
        featuresByUser: { [USER_OWNER]: ['staff.timesheets.tasks.view'] },
        fixture: baseFixture,
      })
      await expectAuthorized({ commandId: 'staff.timesheets.tasks.claim', operation: 'redo', logEntry: claimLog, ...assignerRedo })

      const nonAssignerRedo = buildCtx({
        userId: USER_OTHER,
        featuresByUser: { [USER_OTHER]: ['staff.timesheets.tasks.view'] },
        fixture: baseFixture,
      })
      await expectDenied({ commandId: 'staff.timesheets.tasks.claim', operation: 'redo', logEntry: claimLog, ...nonAssignerRedo })

      // tasks.manage overrides assignee/assigner when caller has project access, but still requires project visibility.
      const taskManagerWithProject = buildCtx({
        userId: USER_OTHER,
        featuresByUser: { [USER_OTHER]: ['staff.timesheets.tasks.view', 'staff.timesheets.tasks.manage'] },
        fixture: baseFixture,
      })
      await expectAuthorized({ commandId: 'staff.timesheets.tasks.claim', operation: 'undo', logEntry: claimLog, ...taskManagerWithProject })

      const taskManagerWithoutProject = buildCtx({
        userId: USER_OTHER,
        featuresByUser: { [USER_OTHER]: ['staff.timesheets.tasks.view', 'staff.timesheets.tasks.manage'] },
        fixture: { ...baseFixture, projectMembers: [] },
      })
      await expectDenied({ commandId: 'staff.timesheets.tasks.claim', operation: 'undo', logEntry: claimLog, ...taskManagerWithoutProject })
    })

    it('enforces released/current assignee on release undo and redo', async () => {
      const releaseLog: CommandUndoLogEntry = {
        commandId: 'staff.timesheets.tasks.release',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceId: TASK_ID,
        commandPayload: {
          undo: {
            taskId: TASK_ID,
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            previousAssigneeStaffMemberId: MEMBER_OWNER,
            nextAssigneeStaffMemberId: null,
          },
        },
      }

      for (const operation of ['undo', 'redo'] as const) {
        const ownerEnv = buildCtx({
          userId: USER_OWNER,
          featuresByUser: { [USER_OWNER]: ['staff.timesheets.tasks.view'] },
          fixture: baseFixture,
        })
        await expectAuthorized({ commandId: 'staff.timesheets.tasks.release', operation, logEntry: releaseLog, ...ownerEnv })

        const otherEnv = buildCtx({
          userId: USER_OTHER,
          featuresByUser: { [USER_OTHER]: ['staff.timesheets.tasks.view'] },
          fixture: baseFixture,
        })
        await expectDenied({ commandId: 'staff.timesheets.tasks.release', operation, logEntry: releaseLog, ...otherEnv })
      }
    })
  })

  describe('staff.timesheets.task_comments.{create,update,delete}', () => {
    const staffCommentSnapshot = {
      id: COMMENT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      taskId: TASK_ID,
      body: 'Internal note',
      authorUserId: USER_OWNER,
      visibility: 'internal',
      authorKind: 'staff',
      createdAt: '2026-06-10T10:00:00.000Z',
      deletedAt: null,
    }
    const customerCommentSnapshot = {
      ...staffCommentSnapshot,
      authorUserId: null,
      authorKind: 'customer',
      visibility: 'customer',
    }
    const baseFixture: StoreFixture = {
      teamMembers: [
        { id: MEMBER_OWNER, userId: USER_OWNER, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
        { id: MEMBER_OTHER, userId: USER_OTHER, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
      ],
      projectMembers: [
        {
          id: 'pm-owner',
          staffMemberId: MEMBER_OWNER,
          timeProjectId: PROJECT_A,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          status: 'active',
          assignedStartDate: null,
          assignedEndDate: null,
          deletedAt: null,
        },
        {
          id: 'pm-other',
          staffMemberId: MEMBER_OTHER,
          timeProjectId: PROJECT_A,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          status: 'active',
          assignedStartDate: null,
          assignedEndDate: null,
          deletedAt: null,
        },
      ],
      timeTasks: [
        { id: TASK_ID, tenantId: TENANT_ID, organizationId: ORG_ID, timeProjectId: PROJECT_A, deletedAt: null },
      ],
      taskComments: [staffCommentSnapshot],
    }

    it.each([
      'staff.timesheets.task_comments.create',
      'staff.timesheets.task_comments.update',
      'staff.timesheets.task_comments.delete',
    ])('enforces project access, authorship vs manage_all, and customer immutability on %s', async (commandId) => {
      const staffLog: CommandUndoLogEntry = {
        commandId,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceId: COMMENT_ID,
        commandPayload: { undo: { before: staffCommentSnapshot, after: staffCommentSnapshot } },
      }
      const customerLog: CommandUndoLogEntry = {
        commandId,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceId: COMMENT_ID,
        commandPayload: { undo: { before: customerCommentSnapshot, after: customerCommentSnapshot } },
      }

      for (const operation of ['undo', 'redo'] as const) {
        const authorEnv = buildCtx({
          userId: USER_OWNER,
          featuresByUser: { [USER_OWNER]: ['staff.timesheets.tasks.manage'] },
          fixture: baseFixture,
        })
        await expectAuthorized({ commandId, operation, logEntry: staffLog, ...authorEnv })

        const authorRemovedFromProject = buildCtx({
          userId: USER_OWNER,
          featuresByUser: { [USER_OWNER]: ['staff.timesheets.tasks.manage'] },
          fixture: { ...baseFixture, projectMembers: [] },
        })
        await expectDenied({ commandId, operation, logEntry: staffLog, ...authorRemovedFromProject })

        const otherAuthorDenied = buildCtx({
          userId: USER_OTHER,
          featuresByUser: { [USER_OTHER]: ['staff.timesheets.tasks.manage'] },
          fixture: baseFixture,
        })
        await expectDenied({ commandId, operation, logEntry: staffLog, ...otherAuthorDenied })

        const managerAllAllowed = buildCtx({
          userId: USER_OTHER,
          featuresByUser: { [USER_OTHER]: ['staff.timesheets.tasks.manage', 'staff.timesheets.manage_all'] },
          fixture: baseFixture,
        })
        await expectAuthorized({ commandId, operation, logEntry: staffLog, ...managerAllAllowed })

        // Customer comments remain immutable even with manage_all + projects.manage.
        const customerBlocked = buildCtx({
          userId: USER_MANAGER,
          featuresByUser: {
            [USER_MANAGER]: [
              'staff.timesheets.tasks.manage',
              'staff.timesheets.manage_all',
              'staff.timesheets.projects.manage',
            ],
          },
          fixture: { ...baseFixture, taskComments: [customerCommentSnapshot] },
        })
        await expectDenied({ commandId, operation, logEntry: customerLog, ...customerBlocked })
      }
    })
  })

  describe('staff.leave-requests API key denial, report per-project access, and claim/release redo', () => {
    it('denies API key callers with staff.leave_requests.manage on leave request replay', async () => {
      const apiKeyEnv = buildCtx({
        userId: USER_MANAGER,
        featuresByUser: { [USER_MANAGER]: ['staff.leave_requests.manage'] },
        fixture: {},
      })
      apiKeyEnv.ctx.auth = { ...apiKeyEnv.ctx.auth!, isApiKey: true }
      const leaveLog: CommandUndoLogEntry = {
        commandId: 'staff.leave-requests.update',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceId: RECORD_ID,
        commandPayload: {
          undo: {
            before: { id: RECORD_ID, tenantId: TENANT_ID, organizationId: ORG_ID, memberId: MEMBER_OWNER },
            after: { id: RECORD_ID, tenantId: TENANT_ID, organizationId: ORG_ID, memberId: MEMBER_OWNER },
          },
        },
      }
      await expectDenied({
        commandId: 'staff.leave-requests.update',
        operation: 'undo',
        logEntry: leaveLog,
        ...apiKeyEnv,
      })
    })

    it('enforces per-project access on staff.timesheets.reports.{create,update,delete}', async () => {
      const reportLog: CommandUndoLogEntry = {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceId: RECORD_ID,
        commandPayload: {
          undo: {
            before: { id: RECORD_ID, tenantId: TENANT_ID, organizationId: ORG_ID, timeProjectIds: [PROJECT_A] },
            after: { id: RECORD_ID, tenantId: TENANT_ID, organizationId: ORG_ID, timeProjectIds: [PROJECT_A] },
          },
        },
      }
      const unassigned = buildCtx({
        userId: USER_OWNER,
        featuresByUser: { [USER_OWNER]: ['staff.timesheets.reports.manage'] },
        fixture: { projectMembers: [] },
      })
      const manager = buildCtx({
        userId: USER_MANAGER,
        featuresByUser: { [USER_MANAGER]: ['staff.timesheets.reports.manage', 'staff.timesheets.projects.manage'] },
        fixture: { projectMembers: [] },
      })

      for (const commandId of [
        'staff.timesheets.reports.create',
        'staff.timesheets.reports.update',
        'staff.timesheets.reports.delete',
      ]) {
        await expectDenied({ commandId, operation: 'undo', logEntry: { ...reportLog, commandId }, ...unassigned })
        await expectAuthorized({ commandId, operation: 'undo', logEntry: { ...reportLog, commandId }, ...manager })
      }
    })

    it('does not let staff.timesheets.tasks.manage bypass assigner/assignee checks on claim/release redo', async () => {
      const fixture: StoreFixture = {
        teamMembers: [
          { id: MEMBER_OWNER, userId: USER_OWNER, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
          { id: MEMBER_OTHER, userId: USER_OTHER, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
        ],
        projectMembers: [
          {
            id: 'pm-a',
            staffMemberId: MEMBER_OTHER,
            timeProjectId: PROJECT_A,
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            status: 'active',
            assignedStartDate: null,
            assignedEndDate: null,
            deletedAt: null,
          },
        ],
        timeTasks: [
          {
            id: TASK_ID,
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            timeProjectId: PROJECT_A,
            assigneeStaffMemberId: MEMBER_OWNER,
            deletedAt: null,
          },
        ],
      }
      const releaseLog: CommandUndoLogEntry = {
        commandId: 'staff.timesheets.tasks.release',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceId: TASK_ID,
        commandPayload: {
          undo: {
            taskId: TASK_ID,
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            previousAssigneeStaffMemberId: MEMBER_OWNER,
            nextAssigneeStaffMemberId: null,
          },
          __redoInput: { taskId: TASK_ID },
        },
      }
      const nonAssigneeManager = buildCtx({
        userId: USER_OTHER,
        featuresByUser: {
          [USER_OTHER]: ['staff.timesheets.tasks.view', 'staff.timesheets.tasks.manage'],
        },
        fixture,
      })
      await expectAuthorized({ commandId: 'staff.timesheets.tasks.release', operation: 'undo', logEntry: releaseLog, ...nonAssigneeManager })
      await expectDenied({ commandId: 'staff.timesheets.tasks.release', operation: 'redo', logEntry: releaseLog, ...nonAssigneeManager })
    })

    it('enforces API key rules on staff.team-members.create and staff.leave-requests.{create,update,delete} and checks project access on stop_timer undo vs redo', async () => {
      const leaveId = '99999999-9999-4999-8999-999999999998'
      const apiKeyFixture: StoreFixture = {
        teamMembers: [
          { id: MEMBER_OWNER, userId: USER_OWNER, tenantId: TENANT_ID, organizationId: ORG_ID, isActive: true, deletedAt: null },
        ],
        leaveRequests: [
          { id: leaveId, member: { id: MEMBER_OWNER }, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
        ],
        timeEntries: [
          {
            id: ENTRY_ID,
            staffMemberId: MEMBER_OWNER,
            timeProjectId: PROJECT_A,
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            deletedAt: null,
          },
        ],
      }
      const apiKeyLeaveEnv = buildCtx({
        userId: `api_key:${USER_OWNER}`,
        isApiKey: true,
        featuresByUser: {
          [`api_key:${USER_OWNER}`]: ['staff.leave_requests.manage', 'staff.leave_requests.send'],
        },
        fixture: apiKeyFixture,
      })

      const teamMemberLog: CommandUndoLogEntry = {
        commandId: 'staff.team-members.create',
        actorUserId: USER_OWNER,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceId: MEMBER_OWNER,
        commandPayload: {
          undo: { after: { id: MEMBER_OWNER, userId: USER_OWNER, tenantId: TENANT_ID, organizationId: ORG_ID, isActive: true } },
          __redoInput: { displayName: 'Owner', userId: USER_OWNER },
        },
      }
      // API key with staff.leave_requests.send (no staff.manage_team) is denied on staff.team-members.create
      await expectDenied({ commandId: 'staff.team-members.create', operation: 'undo', logEntry: teamMemberLog, ...apiKeyLeaveEnv })
      await expectDenied({ commandId: 'staff.team-members.create', operation: 'redo', logEntry: teamMemberLog, ...apiKeyLeaveEnv })

      // Non-API-key positive control on the exact same teamMemberLog with staff.leave_requests.send succeeds
      const nonApiKeySelfEnv = buildCtx({
        userId: USER_OWNER,
        featuresByUser: { [USER_OWNER]: ['staff.leave_requests.send'] },
        fixture: apiKeyFixture,
      })
      await expectAuthorized({ commandId: 'staff.team-members.create', operation: 'undo', logEntry: teamMemberLog, ...nonApiKeySelfEnv })
      await expectAuthorized({ commandId: 'staff.team-members.create', operation: 'redo', logEntry: teamMemberLog, ...nonApiKeySelfEnv })

      // API key with real staff.manage_team feature is allowed on staff.team-members.create
      const apiKeyManageTeamEnv = buildCtx({
        userId: `api_key:${USER_OWNER}`,
        isApiKey: true,
        featuresByUser: { [`api_key:${USER_OWNER}`]: ['staff.manage_team'] },
        fixture: apiKeyFixture,
      })
      await expectAuthorized({ commandId: 'staff.team-members.create', operation: 'undo', logEntry: teamMemberLog, ...apiKeyManageTeamEnv })
      await expectAuthorized({ commandId: 'staff.team-members.create', operation: 'redo', logEntry: teamMemberLog, ...apiKeyManageTeamEnv })

      const leaveLogBase = {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceId: leaveId,
        commandPayload: {
          undo: {
            before: { id: leaveId, memberId: MEMBER_OWNER, tenantId: TENANT_ID, organizationId: ORG_ID },
            after: { id: leaveId, memberId: MEMBER_OWNER, tenantId: TENANT_ID, organizationId: ORG_ID },
          },
          __redoInput: { id: leaveId, memberId: MEMBER_OWNER },
        },
      }
      for (const commandId of [
        'staff.leave-requests.create',
        'staff.leave-requests.update',
        'staff.leave-requests.delete',
      ] as const) {
        await expectDenied({ commandId, operation: 'undo', logEntry: { ...leaveLogBase, commandId }, ...apiKeyLeaveEnv })
        await expectDenied({ commandId, operation: 'redo', logEntry: { ...leaveLogBase, commandId }, ...apiKeyLeaveEnv })
      }

      // Project removal denies start_timer_existing undo and stop_timer undo (reopening timer),
      // while still allowing stop_timer redo (stopping already-running timer).
      const removedFromProjectEnv = buildCtx({
        userId: USER_OWNER,
        featuresByUser: { [USER_OWNER]: ['staff.timesheets.manage_own'] },
        fixture: { ...apiKeyFixture, projectMembers: [] },
      })
      const timerEntrySnapshot = {
        entryId: ENTRY_ID,
        staffMemberId: MEMBER_OWNER,
        timeProjectId: PROJECT_A,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      }
      const startTimerLog: CommandUndoLogEntry = {
        commandId: 'staff.timesheets.time_entries.start_timer_existing',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceId: ENTRY_ID,
        commandPayload: {
          undo: { before: timerEntrySnapshot, after: timerEntrySnapshot },
          __redoInput: { id: ENTRY_ID },
        },
      }
      const stopTimerLog: CommandUndoLogEntry = {
        ...startTimerLog,
        commandId: 'staff.timesheets.time_entries.stop_timer',
      }
      await expectDenied({ commandId: 'staff.timesheets.time_entries.start_timer_existing', operation: 'undo', logEntry: startTimerLog, ...removedFromProjectEnv })
      await expectDenied({ commandId: 'staff.timesheets.time_entries.stop_timer', operation: 'undo', logEntry: stopTimerLog, ...removedFromProjectEnv })
      await expectAuthorized({ commandId: 'staff.timesheets.time_entries.stop_timer', operation: 'redo', logEntry: stopTimerLog, ...removedFromProjectEnv })
    })

    describe('staff.timesheets.time_projects.update money/budget replay gate', () => {
      const baseProject = {
        id: PROJECT_A,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        name: 'Apollo',
        customerId: null,
        customerSnapshot: null,
        code: 'APL',
        description: null,
        projectType: null,
        color: null,
        status: 'active',
        ownerUserId: null,
        costCenter: null,
        startDate: null,
        hourlyRate: '100.00',
        currencyCode: 'USD',
        billableByDefault: true,
        budgetKind: 'hours',
        budgetValue: '50.00',
        budgetWarnAtPercent: 80,
        defaultAssigneeStaffMemberId: null,
        deletedAt: null,
      }

      it.each([
        { label: 'hourlyRate', patch: { hourlyRate: '150.00' } },
        { label: 'budgetKind', patch: { budgetKind: 'amount' } },
        { label: 'budgetValue', patch: { budgetValue: '100.00' } },
        { label: 'budgetWarnAtPercent', patch: { budgetWarnAtPercent: 90 } },
      ])('denies projects.manage-only caller when undo/redo touches $label and allows with staff.timesheets.rates.view', async ({ patch }) => {
        const afterProject = { ...baseProject, ...patch }
        const fixture: StoreFixture = { timeProjects: [afterProject] }
        const logEntry: CommandUndoLogEntry = {
          commandId: 'staff.timesheets.time_projects.update',
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          resourceId: PROJECT_A,
          commandPayload: {
            undo: { before: baseProject, after: afterProject },
            __redoInput: { id: PROJECT_A, ...patch },
          },
        }

        const manageOnly = buildCtx({
          userId: USER_MANAGER,
          featuresByUser: { [USER_MANAGER]: ['staff.timesheets.projects.manage'] },
          fixture,
        })
        await expectDenied({ commandId: 'staff.timesheets.time_projects.update', operation: 'undo', logEntry, ...manageOnly })
        await expectDenied({
          commandId: 'staff.timesheets.time_projects.update',
          operation: 'redo',
          logEntry,
          input: { id: PROJECT_A, ...patch },
          ...manageOnly,
        })

        const withRates = buildCtx({
          userId: USER_MANAGER,
          featuresByUser: { [USER_MANAGER]: ['staff.timesheets.projects.manage', 'staff.timesheets.rates.view'] },
          fixture,
        })
        await expectAuthorized({ commandId: 'staff.timesheets.time_projects.update', operation: 'undo', logEntry, ...withRates })
        await expectAuthorized({
          commandId: 'staff.timesheets.time_projects.update',
          operation: 'redo',
          logEntry,
          input: { id: PROJECT_A, ...patch },
          ...withRates,
        })
      })

      it('allows projects.manage-only caller on non-money edits (including equivalent decimals) and denies undo if live money drifted', async () => {
        const renamedProject = { ...baseProject, name: 'Apollo Renamed', hourlyRate: '100', budgetValue: '50' }
        const logEntry: CommandUndoLogEntry = {
          commandId: 'staff.timesheets.time_projects.update',
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          resourceId: PROJECT_A,
          commandPayload: {
            undo: { before: baseProject, after: { ...baseProject, name: 'Apollo Renamed' } },
            __redoInput: { id: PROJECT_A, name: 'Apollo Renamed' },
          },
        }

        const manageOnly = buildCtx({
          userId: USER_MANAGER,
          featuresByUser: { [USER_MANAGER]: ['staff.timesheets.projects.manage'] },
          fixture: { timeProjects: [renamedProject] },
        })
        await expectAuthorized({ commandId: 'staff.timesheets.time_projects.update', operation: 'undo', logEntry, ...manageOnly })
        await expectAuthorized({
          commandId: 'staff.timesheets.time_projects.update',
          operation: 'redo',
          logEntry,
          input: { id: PROJECT_A, name: 'Apollo Renamed' },
          ...manageOnly,
        })

        // If a manager with rates.view later changed live hourlyRate, undoing the old rename would overwrite it -> 403,
        // while redoing the non-money rename patch leaves live hourlyRate intact -> allowed
        const driftedEnv = buildCtx({
          userId: USER_MANAGER,
          featuresByUser: { [USER_MANAGER]: ['staff.timesheets.projects.manage'] },
          fixture: { timeProjects: [{ ...renamedProject, hourlyRate: '225.00' }] },
        })
        await expectDenied({ commandId: 'staff.timesheets.time_projects.update', operation: 'undo', logEntry, ...driftedEnv })
        await expectAuthorized({
          commandId: 'staff.timesheets.time_projects.update',
          operation: 'redo',
          logEntry,
          input: { id: PROJECT_A, name: 'Apollo Renamed' },
          ...driftedEnv,
        })
      })
    })

    describe('resolveStaffReplayInputRecord', () => {
      it('unwraps { __redoInput, undo } envelopes and falls back past empty {} / pure { undo } objects', () => {
        expect(
          resolveStaffReplayInputRecord(
            { commandPayload: {} },
            { __redoInput: { id: 'x' }, undo: { before: {} } },
          ),
        ).toEqual({ id: 'x' })

        expect(
          resolveStaffReplayInputRecord(
            { commandPayload: { __redoInput: { id: 'from-log' }, undo: { before: {} } } },
            {},
          ),
        ).toEqual({ id: 'from-log' })

        expect(
          resolveStaffReplayInputRecord(
            { commandPayload: { __redoInput: { id: 'from-log' }, undo: { before: {} } } },
            { undo: { before: {} } },
          ),
        ).toEqual({ id: 'from-log' })

        expect(
          resolveStaffReplayInputRecord(
            { commandPayload: { undo: { before: {} } } },
            { undo: { before: {} } },
          ),
        ).toBeNull()

        expect(
          resolveStaffReplayInputRecord(
            { commandPayload: { __redoInput: { id: 'from-log' } } },
            { id: 'direct-input' },
          ),
        ).toEqual({ id: 'direct-input' })
      })
    })

    describe('redo target-ID mismatch fail-closed guards (M3)', () => {
      const OTHER_RECORD_ID = '77777777-7777-4777-8777-777777777799'
      const OTHER_TASK_ID = '88888888-8888-4888-8888-888888888899'
      const OTHER_ENTRY_ID = '99999999-9999-4999-8999-999999999999'
      const OTHER_COMMENT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9'

      it('denies staff.leave-requests.update redo when input.id disagrees with snapshot/log ID', async () => {
        const leaveSnapshot = {
          id: RECORD_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          memberId: MEMBER_OWNER,
          startDate: '2026-06-01T00:00:00.000Z',
          endDate: '2026-06-02T00:00:00.000Z',
          timezone: 'UTC',
          status: 'pending',
        }
        const env = buildCtx({
          userId: USER_OWNER,
          featuresByUser: { [USER_OWNER]: ['staff.leave_requests.send'] },
          fixture: {
            teamMembers: [{ id: MEMBER_OWNER, userId: USER_OWNER, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null }],
            leaveRequests: [
              { id: RECORD_ID, member: MEMBER_OWNER, tenantId: TENANT_ID, organizationId: ORG_ID },
              { id: OTHER_RECORD_ID, member: MEMBER_OTHER, tenantId: TENANT_ID, organizationId: ORG_ID },
            ],
          },
        })
        const logEntry: CommandUndoLogEntry = {
          commandId: 'staff.leave-requests.update',
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          resourceId: RECORD_ID,
          commandPayload: { undo: { before: leaveSnapshot, after: leaveSnapshot } },
        }
        await expectDenied({
          commandId: 'staff.leave-requests.update',
          operation: 'redo',
          logEntry,
          input: { id: OTHER_RECORD_ID, tenantId: TENANT_ID, organizationId: ORG_ID },
          ...env,
        })
      })

      it('denies staff.timesheets.tags.{assign_task,assign_entry} redo when input target ID disagrees with payload/log ID', async () => {
        const fixture: StoreFixture = {
          teamMembers: [{ id: MEMBER_OWNER, userId: USER_OWNER, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null }],
          projectMembers: [{ timeProjectId: PROJECT_A, staffMemberId: MEMBER_OWNER, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null }],
          timeTasks: [
            { id: TASK_ID, timeProjectId: PROJECT_A, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
            { id: OTHER_TASK_ID, timeProjectId: PROJECT_B, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
          ],
          timeEntries: [
            { id: ENTRY_ID, staffMemberId: MEMBER_OWNER, timeProjectId: PROJECT_A, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
            { id: OTHER_ENTRY_ID, staffMemberId: MEMBER_OTHER, timeProjectId: PROJECT_B, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
          ],
        }
        const env = buildCtx({
          userId: USER_OWNER,
          featuresByUser: { [USER_OWNER]: ['staff.timesheets.tasks.manage'] },
          fixture,
        })

        await expectDenied({
          commandId: 'staff.timesheets.tags.assign_task',
          operation: 'redo',
          logEntry: {
            commandId: 'staff.timesheets.tags.assign_task',
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            resourceId: TASK_ID,
            commandPayload: { undo: { tenantId: TENANT_ID, organizationId: ORG_ID, targetId: TASK_ID, tagIds: [TAG_ID] } },
          },
          input: { tenantId: TENANT_ID, organizationId: ORG_ID, taskId: OTHER_TASK_ID, tagIds: [TAG_ID] },
          ...env,
        })

        await expectDenied({
          commandId: 'staff.timesheets.tags.assign_entry',
          operation: 'redo',
          logEntry: {
            commandId: 'staff.timesheets.tags.assign_entry',
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            resourceId: ENTRY_ID,
            commandPayload: { undo: { tenantId: TENANT_ID, organizationId: ORG_ID, targetId: ENTRY_ID, tagIds: [TAG_ID] } },
          },
          input: { tenantId: TENANT_ID, organizationId: ORG_ID, timeEntryId: OTHER_ENTRY_ID, tagIds: [TAG_ID] },
          ...env,
        })
      })

      it('denies staff.timesheets.task_comments.update redo when input.id disagrees with snapshot/log ID', async () => {
        const commentSnapshot = {
          id: COMMENT_ID,
          taskId: TASK_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          authorKind: 'staff',
          authorUserId: USER_OWNER,
          body: 'Original',
        }
        const env = buildCtx({
          userId: USER_OWNER,
          featuresByUser: { [USER_OWNER]: ['staff.timesheets.tasks.manage'] },
          fixture: {
            teamMembers: [{ id: MEMBER_OWNER, userId: USER_OWNER, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null }],
            projectMembers: [{ timeProjectId: PROJECT_A, staffMemberId: MEMBER_OWNER, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null }],
            timeTasks: [
              { id: TASK_ID, timeProjectId: PROJECT_A, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
              { id: OTHER_TASK_ID, timeProjectId: PROJECT_B, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
            ],
            taskComments: [
              commentSnapshot,
              { id: OTHER_COMMENT_ID, taskId: OTHER_TASK_ID, tenantId: TENANT_ID, organizationId: ORG_ID, authorKind: 'staff', authorUserId: USER_OTHER, body: 'Other' },
            ],
          },
        })
        await expectDenied({
          commandId: 'staff.timesheets.task_comments.update',
          operation: 'redo',
          logEntry: {
            commandId: 'staff.timesheets.task_comments.update',
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            resourceId: COMMENT_ID,
            commandPayload: { undo: { before: commentSnapshot, after: commentSnapshot } },
          },
          input: { id: OTHER_COMMENT_ID, body: 'Tampered' },
          ...env,
        })
      })
    })
  })
})
