/** @jest-environment node */
import type { AwilixContainer } from 'awilix'
import { CommandBus, commandRegistry } from '@open-mercato/shared/lib/commands'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { User, UserRole, RoleAcl, UserAcl } from '@open-mercato/core/modules/auth/data/entities'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import {
  StaffTeamMember,
  StaffTimeProject,
  StaffTimeProjectMember,
  StaffTimeTask,
  StaffTimeTaskStatus,
} from '../../data/entities'
import { staffTimeTaskCommandIds } from '../timesheets-tasks'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands/helpers')
  return {
    ...actual,
    emitCrudSideEffects: jest.fn(async () => undefined),
    emitCrudUndoSideEffects: jest.fn(async () => undefined),
  }
})

jest.mock('../../events', () => ({
  emitStaffEvent: jest.fn(async () => undefined),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PROJECT_ID = '44444444-4444-4444-8444-444444444444'
const TASK_ID = 'bbbbbbbb-0000-4000-8000-000000000001'
const BACKLOG_ID = 'aaaaaaaa-0000-4000-8000-000000000001'
const DONE_ID = 'aaaaaaaa-0000-4000-8000-000000000004'
const NON_MEMBER_USER_ID = '33333333-3333-4333-8333-333333333301'
const MEMBER_USER_ID = '33333333-3333-4333-8333-333333333302'
const MANAGER_USER_ID = '33333333-3333-4333-8333-333333333303'
const MEMBER_STAFF_ID = '66666666-6666-4666-8666-666666666602'
const NARROW_API_KEY_ID = '77777777-7777-4777-8777-777777777701'
const ROLE_TASKS_ONLY = '88888888-8888-4888-8888-888888888801'
const ROLE_PROJECT_MANAGER = '88888888-8888-4888-8888-888888888802'

function buildBoundaryWorld() {
  const task = {
    id: TASK_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    timeProjectId: PROJECT_ID,
    parentTaskId: null,
    taskStatusId: BACKLOG_ID,
    sequenceNumber: 1,
    reference: 'TT-1',
    title: 'Sensitive task',
    description: null,
    assigneeStaffMemberId: null,
    position: 1000,
    createdByUserId: MANAGER_USER_ID,
    closedAt: null as Date | null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    deletedAt: null,
  }
  const statuses = [
    { id: BACKLOG_ID, tenantId: TENANT_ID, organizationId: ORG_ID, timeProjectId: PROJECT_ID, position: 1000, isDefault: true, isDone: false, deletedAt: null },
    { id: DONE_ID, tenantId: TENANT_ID, organizationId: ORG_ID, timeProjectId: PROJECT_ID, position: 2000, isDefault: false, isDone: true, deletedAt: null },
  ]
  const users: Record<string, { id: string; tenantId: string; organizationId: string; roles: string[] }> = {
    [NON_MEMBER_USER_ID]: { id: NON_MEMBER_USER_ID, tenantId: TENANT_ID, organizationId: ORG_ID, roles: [ROLE_TASKS_ONLY] },
    [MEMBER_USER_ID]: { id: MEMBER_USER_ID, tenantId: TENANT_ID, organizationId: ORG_ID, roles: [ROLE_TASKS_ONLY] },
    [MANAGER_USER_ID]: { id: MANAGER_USER_ID, tenantId: TENANT_ID, organizationId: ORG_ID, roles: [ROLE_PROJECT_MANAGER] },
  }

  const em: Record<string, jest.Mock> = {
    fork: jest.fn(),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
    flush: jest.fn(async () => undefined),
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === StaffTimeTask) {
        return where.id === task.id && where.tenantId === TENANT_ID && where.organizationId === ORG_ID ? task : null
      }
      if (entity === StaffTimeTaskStatus) {
        return statuses.find((s) => s.id === where.id && s.timeProjectId === where.timeProjectId) ?? null
      }
      if (entity === StaffTeamMember) {
        return where.userId === MEMBER_USER_ID
          ? { id: MEMBER_STAFF_ID, userId: MEMBER_USER_ID, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null }
          : null
      }
      if (entity === User) {
        return typeof where.id === 'string' ? users[where.id] ?? null : null
      }
      if (entity === ApiKey && where.id === NARROW_API_KEY_ID) {
        return {
          id: NARROW_API_KEY_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          rolesJson: [ROLE_TASKS_ONLY],
          expiresAt: null,
          deletedAt: null,
        }
      }
      if (entity === UserAcl) return null
      return null
    }),
    find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === UserRole) {
        const userId = typeof where.user === 'string' ? where.user : (where.user as { id?: string } | undefined)?.id
        const record = userId ? users[userId] : undefined
        return (record?.roles ?? []).map((roleId) => ({ role: { id: roleId }, user: { id: userId } }))
      }
      if (entity === RoleAcl) {
        if (where.isSuperAdmin === true) return []
        const allRoleAcls = [
          { role: { id: ROLE_TASKS_ONLY }, tenantId: TENANT_ID, isSuperAdmin: false, featuresJson: ['staff.timesheets.tasks.manage'], organizationsJson: [ORG_ID] },
          { role: { id: ROLE_PROJECT_MANAGER }, tenantId: TENANT_ID, isSuperAdmin: false, featuresJson: ['staff.timesheets.tasks.manage', 'staff.timesheets.projects.manage'], organizationsJson: [ORG_ID] },
        ]
        const roleFilter = where.role as string | { $in?: string[] } | undefined
        if (typeof roleFilter === 'string') {
          return allRoleAcls.filter((row) => row.role.id === roleFilter)
        }
        if (roleFilter && Array.isArray(roleFilter.$in)) {
          const allowed = new Set(roleFilter.$in)
          return allRoleAcls.filter((row) => allowed.has(row.role.id))
        }
        return allRoleAcls
      }
      if (entity === Organization) {
        return [{ id: ORG_ID, tenant: TENANT_ID, ancestorIds: [], descendantIds: [] }]
      }
      if (entity === StaffTimeProjectMember) {
        return where.staffMemberId === MEMBER_STAFF_ID
          ? [{ timeProjectId: PROJECT_ID, staffMemberId: MEMBER_STAFF_ID, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null }]
          : []
      }
      if (entity === StaffTimeProject) {
        return [{ id: PROJECT_ID, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null }]
      }
      if (entity === StaffTimeTask) {
        return [task]
      }
      return []
    }),
  }
  em.fork.mockReturnValue(em)

  const hierarchy = {
    resolveAncestorIds: jest.fn(async () => []),
  }
  const rbacService = new RbacService(em as never, undefined, hierarchy as never)
  const registrations: Record<string, () => unknown> = {
    em: () => em,
    rbacService: () => rbacService,
    dataEngine: () => ({ markOrmEntityChange: jest.fn() }),
    actionLogService: () => null,
    commandBus: () => commandBus,
    tenantEncryptionService: () => null,
  }
  const container = {
    hasRegistration: (name: string) => Object.prototype.hasOwnProperty.call(registrations, name),
    resolve: (name: string) => {
      const factory = registrations[name]
      if (factory) return factory()
      return undefined
    },
  } as unknown as AwilixContainer
  const commandBus = new CommandBus()
  return { task, container, commandBus }
}

describe('staff.timesheets.tasks.status_change real CommandBus + RbacService boundary', () => {
  beforeAll(async () => {
    await import('../timesheets-tasks')
    expect(commandRegistry.get(staffTimeTaskCommandIds.statusChange)).toBeDefined()
  })

  it('denies non-member users and narrow API keys invoked directly through CommandBus', async () => {
    const { task, container, commandBus } = buildBoundaryWorld()

    await expect(
      commandBus.execute(staffTimeTaskCommandIds.statusChange, {
        input: { id: TASK_ID, taskStatusId: DONE_ID },
        ctx: {
          container,
          auth: { sub: NON_MEMBER_USER_ID, tenantId: TENANT_ID, orgId: ORG_ID, roles: [], isSuperAdmin: false },
          selectedOrganizationId: ORG_ID,
          organizationScope: null,
          organizationIds: [ORG_ID],
        },
      }),
    ).rejects.toMatchObject({ status: 404 })
    expect(task.taskStatusId).toBe(BACKLOG_ID)
    expect(task.closedAt).toBeNull()

    await expect(
      commandBus.execute(staffTimeTaskCommandIds.statusChange, {
        input: { id: TASK_ID, taskStatusId: DONE_ID },
        ctx: {
          container,
          auth: { sub: `api_key:${NARROW_API_KEY_ID}`, tenantId: TENANT_ID, orgId: ORG_ID, roles: [], isApiKey: true, keyId: NARROW_API_KEY_ID, isSuperAdmin: false },
          selectedOrganizationId: ORG_ID,
          organizationScope: null,
          organizationIds: [ORG_ID],
        },
      }),
    ).rejects.toMatchObject({ status: 404 })
    expect(task.taskStatusId).toBe(BACKLOG_ID)
    expect(task.closedAt).toBeNull()
  })

  it('rejects a project manager in a different organization scope', async () => {
    const { task, container, commandBus } = buildBoundaryWorld()
    const otherOrgId = '22222222-2222-4222-8222-222222222223'
    await expect(commandBus.execute(staffTimeTaskCommandIds.statusChange, {
      input: { id: TASK_ID, taskStatusId: DONE_ID },
      ctx: {
        container,
        auth: { sub: MANAGER_USER_ID, tenantId: TENANT_ID, orgId: ORG_ID, roles: [], isSuperAdmin: false },
        selectedOrganizationId: otherOrgId,
        organizationScope: null,
        organizationIds: [otherOrgId],
      },
    })).rejects.toMatchObject({ status: 404 })
    expect(task.taskStatusId).toBe(BACKLOG_ID)
    expect(task.closedAt).toBeNull()
  })

  it('allows project members and project managers through CommandBus', async () => {
    const memberWorld = buildBoundaryWorld()
    const memberRes = await memberWorld.commandBus.execute(staffTimeTaskCommandIds.statusChange, {
      input: { id: TASK_ID, taskStatusId: DONE_ID, position: 1500 },
      ctx: {
        container: memberWorld.container,
        auth: { sub: MEMBER_USER_ID, tenantId: TENANT_ID, orgId: ORG_ID, roles: [], isSuperAdmin: false },
        selectedOrganizationId: ORG_ID,
        organizationScope: null,
        organizationIds: [ORG_ID],
      },
    })
    expect(memberRes.result).toMatchObject({ taskId: TASK_ID, taskStatusId: DONE_ID })
    expect(memberWorld.task.taskStatusId).toBe(DONE_ID)
    expect(memberWorld.task.closedAt).toBeInstanceOf(Date)

    const managerWorld = buildBoundaryWorld()
    const managerRes = await managerWorld.commandBus.execute(staffTimeTaskCommandIds.statusChange, {
      input: { id: TASK_ID, taskStatusId: DONE_ID, position: 1500 },
      ctx: {
        container: managerWorld.container,
        auth: { sub: MANAGER_USER_ID, tenantId: TENANT_ID, orgId: ORG_ID, roles: [], isSuperAdmin: false },
        selectedOrganizationId: ORG_ID,
        organizationScope: null,
        organizationIds: [ORG_ID],
      },
    })
    expect(managerRes.result).toMatchObject({ taskId: TASK_ID, taskStatusId: DONE_ID })
    expect(managerWorld.task.taskStatusId).toBe(DONE_ID)
    expect(managerWorld.task.closedAt).toBeInstanceOf(Date)
  })
})
