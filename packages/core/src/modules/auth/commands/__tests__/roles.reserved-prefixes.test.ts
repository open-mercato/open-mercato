jest.mock('#generated/entities.ids.generated', () => ({
  E: {
    auth: {
      user: 'auth:user',
      role: 'auth:role',
    },
    directory: {
      organization: 'directory:organization',
    },
  },
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

import '@open-mercato/core/modules/auth/commands/roles'
import '@open-mercato/core/modules/auth/commands/users'
import { assertActorCanGrantRoles } from '@open-mercato/core/modules/auth/lib/grantChecks'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { Role, User } from '../../data/entities'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'

const roleId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const tenantId = '33333333-3333-4333-8333-333333333333'
const orgId = '44444444-4444-4444-8444-444444444444'

function makeCtx(dataEngine: object, em: object, isSuperAdmin = false): CommandRuntimeContext {
  const txEm = em as Record<string, unknown>
  if (typeof txEm.begin !== 'function') txEm.begin = jest.fn(async () => undefined)
  if (typeof txEm.commit !== 'function') txEm.commit = jest.fn(async () => undefined)
  if (typeof txEm.rollback !== 'function') txEm.rollback = jest.fn(async () => undefined)
  if (typeof txEm.flush !== 'function') txEm.flush = jest.fn(async () => undefined)
  if (typeof txEm.find !== 'function') txEm.find = jest.fn(async () => [])
  if (typeof txEm.findOne !== 'function') txEm.findOne = jest.fn(async () => null)
  if (typeof txEm.count !== 'function') txEm.count = jest.fn(async () => 0)
  if (typeof txEm.nativeDelete !== 'function') txEm.nativeDelete = jest.fn(async () => 0)
  if (typeof txEm.persist !== 'function') txEm.persist = jest.fn()
  if (typeof txEm.remove !== 'function') txEm.remove = jest.fn()
  if (typeof txEm.create !== 'function') txEm.create = jest.fn((_e: unknown, d: unknown) => d)
  if (typeof txEm.getReference !== 'function') txEm.getReference = jest.fn((_e: unknown, id: unknown) => ({ id }))

  const rbacService = {
    loadAcl: jest.fn(async () => ({ isSuperAdmin, features: ['auth.roles.manage', 'auth.users.edit'], organizations: [orgId] })),
    loadAclWithEntityManager: jest.fn(async () => ({ isSuperAdmin, features: ['auth.roles.manage', 'auth.users.edit'], organizations: [orgId] })),
    userHasAllFeatures: jest.fn(async () => true),
    userHasAllFeaturesWithEntityManager: jest.fn(async () => true),
    invalidateUserCache: jest.fn(async () => undefined),
  }

  return {
    container: {
      resolve: (token: string) => {
        if (token === 'dataEngine') return dataEngine
        if (token === 'em') return em
        if (token === 'rbacService') return rbacService
        if (token === 'eventBus') return { emitEvent: jest.fn(async () => undefined) }
        if (token === 'cache') return { deleteByTags: jest.fn(async () => undefined) }
        throw new Error(`Unexpected dependency: ${token}`)
      },
    } as never,
    auth: { sub: 'actor-1', tenantId, orgId, isSuperAdmin } as never,
    organizationScope: { tenantId, allowedIds: [orgId], filterIds: [orgId], selectedId: orgId } as never,
    selectedOrganizationId: orgId,
    organizationIds: [orgId],
    request: undefined as never,
  }
}

describe('reserved execution-principal role prefixes in auth.roles.* (#13927)', () => {
  const createHandler = commandRegistry.get<Record<string, unknown>, Role>('auth.roles.create') as CommandHandler<Record<string, unknown>, Role>
  const updateHandler = commandRegistry.get<Record<string, unknown>, Role>('auth.roles.update') as CommandHandler<Record<string, unknown>, Role>
  const deleteHandler = commandRegistry.get<{ body?: Record<string, unknown>; query?: Record<string, unknown> }, Role>('auth.roles.delete') as CommandHandler<{ body?: Record<string, unknown>; query?: Record<string, unknown> }, Role>

  it.each([
    'principal:workflow:11111111-1111-4111-8111-111111111111',
    'PRINCIPAL:workflow:11111111-1111-4111-8111-111111111111',
    '  principal:custom  ',
    'agent:support@22222222-2222-4222-8222-222222222222',
    'AGENT:legacy',
    '  agent:foo',
  ])('refuses creating a role named %j with HTTP 400', async (name) => {
    const createOrmEntity = jest.fn()
    const ctx = makeCtx({ createOrmEntity, markOrmEntityChange: jest.fn() }, {})

    await expect(createHandler.execute({ name }, ctx)).rejects.toMatchObject<Partial<CrudHttpError>>({
      status: 400,
      body: { error: 'Role name is reserved' },
    })
    expect(createOrmEntity).not.toHaveBeenCalled()
  })

  it.each([
    'principal:workflow:11111111-1111-4111-8111-111111111111',
    'PRINCIPAL:workflow:11111111-1111-4111-8111-111111111111',
    'agent:support@22222222-2222-4222-8222-222222222222',
    'AGENT:legacy',
  ])('refuses renaming a custom role to %j with HTTP 400', async (name) => {
    const existingRole = { id: roleId, name: 'Custom Role', tenantId, deletedAt: null } as Role
    const updateOrmEntity = jest.fn()
    const em = { findOne: jest.fn(async () => existingRole) }
    const ctx = makeCtx({ updateOrmEntity, markOrmEntityChange: jest.fn() }, em)

    await expect(updateHandler.execute({ id: roleId, name }, ctx)).rejects.toMatchObject<Partial<CrudHttpError>>({
      status: 400,
      body: { error: 'Role name is reserved' },
    })
    expect(updateOrmEntity).not.toHaveBeenCalled()
  })

  it.each(['Principal Engineer', 'Sales Agent', 'principal_lead', 'agent_reviewer'])(
    'allows creating ordinary role %j without reserved colon prefix',
    async (name) => {
      const created = { id: roleId, name, tenantId } as Role
      const createOrmEntity = jest.fn(async () => created)
      const ctx = makeCtx({ createOrmEntity, markOrmEntityChange: jest.fn() }, {})

      await expect(createHandler.execute({ name }, ctx)).resolves.toBe(created)
      expect(createOrmEntity).toHaveBeenCalledWith({
        entity: Role,
        data: { name, tenantId },
      })
    },
  )

  it('refuses replaying create.redo for a reserved execution-principal role name', async () => {
    const createOrmEntity = jest.fn()
    const ctx = makeCtx({ createOrmEntity, markOrmEntityChange: jest.fn() }, {}, true)
    const logEntry = {
      resourceId: roleId,
      tenantId,
      commandPayload: {
        undo: {
          after: { id: roleId, name: 'principal:workflow:def-1', tenantId, acls: [] },
        },
      },
    }

    await expect(createHandler.redo!({ input: {}, logEntry: logEntry as never, ctx })).rejects.toMatchObject({
      status: 400,
      body: { error: 'Role name is reserved' },
    })
    expect(createOrmEntity).not.toHaveBeenCalled()
  })

  it('refuses undoing a rename back to a reserved execution-principal role name', async () => {
    const liveRole = { id: roleId, name: 'Renamed Role', tenantId, deletedAt: null } as Role
    const updateOrmEntity = jest.fn()
    const em = {
      findOne: jest.fn(async (entity: unknown) => (entity === Role ? liveRole : null)),
    }
    const ctx = makeCtx({ updateOrmEntity, markOrmEntityChange: jest.fn() }, em, true)
    const logEntry = {
      resourceId: roleId,
      tenantId,
      commandPayload: {
        undo: {
          before: { id: roleId, name: 'agent:legacy-agent', tenantId, acls: [] },
          after: { id: roleId, name: 'Renamed Role', tenantId, acls: [] },
        },
      },
    }

    await expect(updateHandler.undo!({ input: {}, logEntry: logEntry as never, ctx })).rejects.toMatchObject({
      status: 400,
      body: { error: 'Role name is reserved' },
    })
    expect(updateOrmEntity).not.toHaveBeenCalled()
  })

  it('refuses undoing deletion of a reserved execution-principal role name', async () => {
    const createOrmEntity = jest.fn()
    const ctx = makeCtx({ createOrmEntity, markOrmEntityChange: jest.fn() }, {}, true)
    const logEntry = {
      resourceId: roleId,
      tenantId,
      commandPayload: {
        undo: {
          before: { id: roleId, name: 'principal:workflow:def-1', tenantId, acls: [] },
        },
      },
    }

    await expect(deleteHandler.undo!({ input: {}, logEntry: logEntry as never, ctx })).rejects.toMatchObject({
      status: 400,
      body: { error: 'Role name is reserved' },
    })
    expect(createOrmEntity).not.toHaveBeenCalled()
  })
})

describe('human assignment of reserved execution-principal roles in auth.users.update (#13927)', () => {
  const updateUserHandler = commandRegistry.get<Record<string, unknown>, User>('auth.users.update') as CommandHandler<Record<string, unknown>, User>

  it('refuses assigning a principal:* role to a human user', async () => {
    const humanUser = {
      id: userId,
      email: 'role-manager@example.com',
      kind: 'human',
      tenantId,
      organizationId: orgId,
      isConfirmed: true,
      deletedAt: null,
    } as User
    const principalRole = {
      id: roleId,
      name: 'principal:workflow:def-1',
      tenantId,
      deletedAt: null,
    } as Role

    const em = {
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === User) return humanUser
        if (entity === Role) return principalRole
        return null
      }),
      find: jest.fn(async (entity: unknown) => {
        if (entity === Role) return [principalRole]
        return []
      }),
      persist: jest.fn(),
      remove: jest.fn(),
    }
    const updateOrmEntity = jest.fn(async () => humanUser)
    const ctx = makeCtx({ updateOrmEntity, markOrmEntityChange: jest.fn() }, em, true)

    await expect(
      updateUserHandler.execute({ id: userId, roles: ['principal:workflow:def-1'] }, ctx),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({
      status: 400,
      body: { error: 'Execution principal roles cannot be assigned to human users' },
    })
    expect(em.persist).not.toHaveBeenCalled()
  })

  it('refuses assigning an agent:* role by UUID to a human user', async () => {
    const humanUser = {
      id: userId,
      email: 'role-manager@example.com',
      kind: 'human',
      tenantId,
      organizationId: orgId,
      isConfirmed: true,
      deletedAt: null,
    } as User
    const agentRole = {
      id: roleId,
      name: `agent:support@${orgId}`,
      tenantId,
      deletedAt: null,
    } as Role

    const em = {
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === User) return humanUser
        if (entity === Role) return agentRole
        return null
      }),
      find: jest.fn(async (entity: unknown) => {
        if (entity === Role) return [agentRole]
        return []
      }),
      persist: jest.fn(),
      remove: jest.fn(),
    }
    const updateOrmEntity = jest.fn(async () => humanUser)
    const ctx = makeCtx({ updateOrmEntity, markOrmEntityChange: jest.fn() }, em, true)

    await expect(
      updateUserHandler.execute({ id: userId, roles: [roleId] }, ctx),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({
      status: 400,
      body: { error: 'Execution principal roles cannot be assigned to human users' },
    })
    expect(em.persist).not.toHaveBeenCalled()
  })
})

describe('assertActorCanGrantRoles — reserved execution-principal roles (#13927)', () => {
  it.each([
    ['principal:workflow:def-1', false],
    ['PRINCIPAL:workflow:def-1', true],
    [`agent:support@${orgId}`, false],
    ['AGENT:legacy', true],
  ])('refuses granting %j (isSuperAdmin=%s) with HTTP 403', async (roleName, isSuperAdmin) => {
    const rbacService = {
      loadAcl: jest.fn(async () => ({ isSuperAdmin, features: ['*'], organizations: null })),
      loadAclWithEntityManager: jest.fn(async () => ({ isSuperAdmin, features: ['*'], organizations: null })),
    }
    const em = { findOne: jest.fn(async () => null) }

    await expect(
      assertActorCanGrantRoles({
        em: em as never,
        rbacService: rbacService as never,
        actorUserId: 'actor-1',
        tenantId,
        organizationId: orgId,
        roles: [{ id: roleId, name: roleName, tenantId } as Role],
      }),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({
      status: 403,
      body: { error: 'Execution principal roles cannot be granted directly.' },
    })
  })
})
