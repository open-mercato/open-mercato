jest.mock('#generated/entities.ids.generated', () => ({
  E: {
    auth: { user: 'auth:user', role: 'auth:role' },
    directory: { organization: 'directory:organization' },
  },
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: async (
    em: { findOne: (...args: unknown[]) => unknown },
    entity: unknown,
    where: unknown,
    options?: unknown,
  ) => em.findOne(entity, where, options),
  findWithDecryption: async (
    em: { find: (...args: unknown[]) => unknown },
    entity: unknown,
    where: unknown,
    options?: unknown,
  ) => em.find(entity, where, options),
}))

jest.mock('@open-mercato/shared/lib/commands/customFieldSnapshots', () => {
  const actual = jest.requireActual(
    '@open-mercato/shared/lib/commands/customFieldSnapshots',
  )
  return {
    ...actual,
    loadCustomFieldSnapshot: jest.fn(async () => ({})),
  }
})

import '@open-mercato/core/modules/auth/commands/users'
import '@open-mercato/core/modules/auth/commands/roles'
import { CommandBus, commandRegistry } from '@open-mercato/shared/lib/commands'
import {
  evaluateCommandReplayAuthorization,
  resolveEffectiveReplayScope,
} from '@open-mercato/shared/lib/commands/replay-authorization'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import {
  Role,
  RoleAcl,
  User,
  UserAcl,
  UserRole,
} from '@open-mercato/core/modules/auth/data/entities'
import type {
  CommandHandler,
  CommandRuntimeContext,
} from '@open-mercato/shared/lib/commands'
import { lockReplayAuthorizationState } from '@open-mercato/core/modules/auth/lib/commandReplay'
import { computeEmailHash } from '@open-mercato/core/modules/auth/lib/emailHash'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { registerEntityIds, getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import type { EntityIds } from '@open-mercato/shared/lib/encryption/entityIds'

const tenantA = '11111111-1111-4111-8111-111111111111'
const tenantB = '22222222-2222-4222-8222-222222222222'
const organizationA = '33333333-3333-4333-8333-333333333333'
const organizationB = '44444444-4444-4444-8444-444444444444'
const actorId = '55555555-5555-4555-8555-555555555555'
const userId = '66666666-6666-4666-8666-666666666666'
const roleId = '77777777-7777-4777-8777-777777777777'
const unrelatedProtectedRoleId = '88888888-8888-4888-8888-888888888888'

type ReplayState = {
  user: Record<string, unknown> | null
  role: Record<string, unknown> | null
  roles: Array<Record<string, unknown>>
  userRoles: Array<Record<string, unknown>>
  userAcls: Array<Record<string, unknown>>
  roleAcls: Array<Record<string, unknown>>
}

function userSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    id: userId,
    email: 'person@example.com',
    organizationId: organizationA,
    tenantId: tenantA,
    passwordHash: 'hash-current',
    name: 'Person',
    isConfirmed: true,
    roles: [],
    acls: [],
    ...overrides,
  }
}

function roleSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    id: roleId,
    name: 'After',
    tenantId: tenantA,
    acls: [],
    ...overrides,
  }
}

function makeHarness(
  initial: Partial<ReplayState> = {},
  options: {
    featureAllowed?: boolean
    actorSuperAdmin?: boolean
    actorTenantId?: string | null
    actorOrganizationId?: string | null
    actorFeatures?: string[]
    actorOrganizations?: string[] | null
  } = {},
) {
  const actorTenantId = options.actorTenantId !== undefined ? options.actorTenantId : tenantA
  const actorOrganizationId = options.actorOrganizationId !== undefined ? options.actorOrganizationId : organizationA
  const actorSuperAdmin = options.actorSuperAdmin ?? false
  const actorFeatures = options.actorFeatures ?? (
    options.featureAllowed === false
      ? []
      : ['auth.users.*', 'auth.roles.manage', 'auth.acl.manage']
  )
  const actorOrganizations = options.actorOrganizations !== undefined ? options.actorOrganizations : null
  const hasAllActorFeatures = (
    required: string[],
    scope?: { tenantId?: string | null; organizationId?: string | null },
  ): boolean => {
    if (options.featureAllowed === false && options.actorFeatures === undefined) return false
    if (actorSuperAdmin) return true
    const scopeAllowed = actorOrganizations === null
      || actorOrganizations.includes('__all__')
      || (scope?.organizationId
        ? actorOrganizations.includes(scope.organizationId)
        : actorOrganizations.length > 0)
    return authorizeFeatures(required, {
      grantedFeatures: actorFeatures,
      unrestricted: actorSuperAdmin,
      scopeAllowed,
    })
  }
  const state: ReplayState = {
    user: null,
    role: null,
    roles: [],
    userRoles: [],
    userAcls: [],
    roleAcls: [],
    ...initial,
  }
  const nativeDelete = jest.fn(async () => 0)
  const deleteOrmEntity = jest.fn(async ({ entity }: { entity: unknown }) => {
    if (entity !== User || !state.user) return null
    const deleted = state.user
    state.user = null
    return deleted
  })
  const updateOrmEntity = jest.fn(
    async ({
      entity,
      apply,
    }: {
      entity: unknown
      apply: (record: Record<string, unknown>) => void | Promise<void>
    }) => {
      const record =
        entity === User ? state.user : entity === Role ? state.role : null
      if (!record) return null
      await apply(record)
      return record
    },
  )
  const markOrmEntityChange = jest.fn()
  const flushOrmEntityChanges = jest.fn(async () => undefined)
  let inTransaction = false
  const lockEvents: string[] = []
  const entityName = (entity: unknown): string => {
    if (entity === User) return 'User'
    if (entity === Role) return 'Role'
    if (entity === Tenant) return 'Tenant'
    if (entity === Organization) return 'Organization'
    if (entity === UserRole) return 'UserRole'
    if (entity === UserAcl) return 'UserAcl'
    if (entity === RoleAcl) return 'RoleAcl'
    return 'Unknown'
  }
  const em = {
    findOne: jest.fn(
      async (entity: unknown, where: Record<string, unknown>, queryOptions?: Record<string, unknown>) => {
        if (queryOptions?.lockMode) lockEvents.push(entityName(entity))
        if (entity === User) return state.user
        if (entity === Role) {
          const candidates = [...state.roles, ...(state.role ? [state.role] : [])]
          return candidates.find((role) => (
            (typeof where?.id !== 'string' || role.id === where.id)
            && (typeof where?.name !== 'string' || role.name === where.name)
            && (typeof where?.tenantId !== 'string' || role.tenantId === where.tenantId)
          )) ?? null
        }
        if (entity === UserAcl) {
          return where?.isSuperAdmin === true
            ? (state.userAcls.find((acl) => acl.isSuperAdmin === true) ?? null)
            : (state.userAcls[0] ?? null)
        }
        if (entity === RoleAcl) {
          return where?.isSuperAdmin === true
            ? (state.roleAcls.find((acl) => acl.isSuperAdmin === true) ?? null)
            : (state.roleAcls[0] ?? null)
        }
        if (entity === Organization) {
          const organizationId = where?.id
          return organizationId === organizationA ||
            organizationId === organizationB
            ? {
                id: organizationId,
                tenant: {
                  id: organizationId === organizationA ? tenantA : tenantB,
                },
              }
            : null
        }
        return null
      },
    ),
    find: jest.fn(async (entity: unknown, where?: Record<string, unknown>, queryOptions?: Record<string, unknown>) => {
      if (queryOptions?.lockMode) lockEvents.push(entityName(entity))
      if (entity === UserRole) return state.userRoles
      if (entity === UserAcl) return state.userAcls
      if (entity === RoleAcl) return state.roleAcls
      if (entity === Role) {
        const candidates = [...state.roles, ...(state.role ? [state.role] : [])]
        const ids = where?.id && typeof where.id === 'object'
          ? (where.id as { $in?: unknown }).$in
          : undefined
        return candidates.filter((role) => (
          (typeof where?.tenantId !== 'string' || role.tenantId === where.tenantId)
          && (!Array.isArray(ids) || ids.includes(role.id))
          && (!where?.minActiveHolders || Number(role.minActiveHolders ?? 0) > 0)
          && (where?.deletedAt !== null || role.deletedAt == null)
        ))
      }
      return []
    }),
    fork: () => em,
    flush: jest.fn(async () => undefined),
    isInTransaction: jest.fn(() => inTransaction),
    begin: jest.fn(async () => { inTransaction = true }),
    commit: jest.fn(async () => { inTransaction = false }),
    rollback: jest.fn(async () => { inTransaction = false }),
    nativeDelete,
    count: jest.fn(async () => 0),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => data),
    persist: jest.fn(),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
  }
  const rbacService = {
    userHasAllFeatures: jest.fn(
      async (
        _userId: string,
        required: string[],
        scope?: { tenantId?: string | null; organizationId?: string | null },
      ) => hasAllActorFeatures(required, scope),
    ),
    userHasAllFeaturesWithEntityManager: jest.fn(
      async (
        _em: unknown,
        _userId: string,
        required: string[],
        scope?: { tenantId?: string | null; organizationId?: string | null },
      ) => hasAllActorFeatures(required, scope),
    ),
    loadAcl: jest.fn(async () => ({
      isSuperAdmin: actorSuperAdmin,
      features: actorFeatures,
      organizations: actorOrganizations,
    })),
    loadAclWithEntityManager: jest.fn(async () => ({
      isSuperAdmin: actorSuperAdmin,
      features: actorFeatures,
      organizations: actorOrganizations,
    })),
    invalidateUserCache: jest.fn(async () => undefined),
  }
  const actionLogService = {
    findByUndoToken: jest.fn(),
    claimForUndo: jest.fn(async () => true),
    claimForRedo: jest.fn(async () => true),
    releaseUndoClaim: jest.fn(async () => true),
    markUndone: jest.fn(async () => undefined),
    log: jest.fn(async () => ({ id: 'new-log' })),
  }
  const dataEngine = {
    updateOrmEntity,
    deleteOrmEntity,
    createOrmEntity: jest.fn(),
    markOrmEntityChange,
    flushOrmEntityChanges,
    setCustomFields: jest.fn(async () => undefined),
  }
  const container = {
    hasRegistration: (name: string) => ['em', 'rbacService', 'actionLogService', 'dataEngine', 'cache', 'tenantEncryptionService'].includes(name),
    resolve: (name: string) => {
      if (name === 'em') return em
      if (name === 'rbacService') return rbacService
      if (name === 'actionLogService') return actionLogService
      if (name === 'dataEngine') return dataEngine
      if (name === 'cache')
        return { deleteByTags: jest.fn(async () => undefined) }
      if (name === 'tenantEncryptionService') return undefined
      throw new Error(`Unexpected dependency: ${name}`)
    },
  }
  const ctx: CommandRuntimeContext = {
    container: container as CommandRuntimeContext['container'],
    auth: {
      sub: actorId,
      tenantId: actorTenantId,
      orgId: actorOrganizationId,
    } as CommandRuntimeContext['auth'],
    organizationScope: actorTenantId
      ? {
          tenantId: actorTenantId,
          selectedId: actorOrganizationId,
          filterIds: actorOrganizationId ? [actorOrganizationId] : null,
          allowedIds: actorOrganizations,
        }
      : null,
    selectedOrganizationId: actorOrganizationId,
    organizationIds: actorOrganizations ?? (actorOrganizationId ? [actorOrganizationId] : null),
  }
  return {
    state,
    ctx,
    em,
    rbacService,
    actionLogService,
    dataEngine,
    nativeDelete,
    updateOrmEntity,
    deleteOrmEntity,
    markOrmEntityChange,
    lockEvents,
  }
}

describe('auth command replay authorization', () => {
  // The api_keys module is optional (see module-decoupling.test.ts): its entity
  // metadata is only registered with the ORM when the module is enabled. This
  // suite exercises the API-key-referencing path, so it owns its own snapshot of
  // the process-global entity id registry instead of relying on whatever the
  // surrounding run happens to have registered.
  let previousEntityIds: EntityIds | null = null

  beforeEach(() => {
    previousEntityIds = getEntityIds(false)
    registerEntityIds({ api_keys: { api_key: 'api_keys:api_key' } })
  })

  afterEach(() => {
    registerEntityIds(previousEntityIds ?? ({} as EntityIds))
    previousEntityIds = null
  })

  it('locks authorization parents and children in the canonical anti-phantom order', async () => {
    const harness = makeHarness({
      userRoles: [
        { user: { id: actorId }, role: { id: roleId } },
      ],
    })

    await withAtomicFlush(harness.em as never, [() => lockReplayAuthorizationState(
      harness.em as never,
      harness.ctx,
      { targetUserId: userId, targetRoleId: roleId },
    )], { transaction: true })

    expect(harness.lockEvents).toEqual([
      'User',
      'Role',
      'Tenant',
      'Organization',
      'UserRole',
      'UserAcl',
      'RoleAcl',
    ])
    expect(harness.em.find.mock.calls.map(([entity]) => entity)).toEqual([
      UserRole,
      ApiKey,
      User,
      UserRole,
      Role,
      ApiKey,
      Organization,
      UserRole,
      UserAcl,
      RoleAcl,
    ])
    expect(harness.em.find).toHaveBeenCalledWith(
      User,
      { id: { $in: [actorId, userId].sort((left, right) => left.localeCompare(right)) } },
      expect.objectContaining({ lockMode: expect.anything(), orderBy: { id: 'ASC' }, refresh: true }),
    )
    expect(harness.em.find).toHaveBeenCalledWith(
      Role,
      { id: { $in: [roleId] } },
      expect.objectContaining({ lockMode: expect.anything(), orderBy: { id: 'ASC' }, refresh: true }),
    )
  })

  it.each(['create', 'update'] as const)(
    'prelocks unrelated protected tenant roles before authorization children during %s undo',
    async (commandKind) => {
      const protectedRoles = [
        { id: roleId, name: 'Protected A', tenantId: tenantA, minActiveHolders: 1, deletedAt: null },
        { id: unrelatedProtectedRoleId, name: 'Protected B', tenantId: tenantA, minActiveHolders: 1, deletedAt: null },
      ]
      const current = userSnapshot({
        passwordHash: null,
        isConfirmed: true,
      })
      const harness = makeHarness({ user: current, roles: protectedRoles })
      const before = userSnapshot({ passwordHash: null, isConfirmed: false })
      const after = userSnapshot({ passwordHash: null, isConfirmed: true })
      const log = commandKind === 'create'
        ? {
            id: 'create-protected-role-log',
            commandId: 'auth.users.create',
            resourceId: userId,
            tenantId: tenantA,
            commandPayload: {
              __redoInput: { email: before.email, organizationId: organizationA, sendInviteEmail: true },
              undo: { after },
            },
            snapshotAfter: after,
          }
        : {
            id: 'update-protected-role-log',
            commandId: 'auth.users.update',
            resourceId: userId,
            tenantId: tenantA,
            commandPayload: {
              __redoInput: { id: userId, isConfirmed: true },
              undo: { before, after },
            },
          }
      harness.actionLogService.findByUndoToken.mockResolvedValue(log)

      await new CommandBus().undo(`${commandKind}-protected-role-token`, harness.ctx)

      const roleLockCalls = harness.em.find.mock.calls
        .filter(([entity, , queryOptions]) => entity === Role && queryOptions?.lockMode)
      expect(roleLockCalls.map(([, where]) => where)).toEqual([
        { id: { $in: [roleId, unrelatedProtectedRoleId] } },
      ])
      expect(harness.lockEvents.indexOf('Role')).toBeLessThan(harness.lockEvents.indexOf('UserRole'))
      expect(harness.em.findOne.mock.calls).not.toContainEqual([
        Role,
        expect.anything(),
        expect.objectContaining({ lockMode: expect.anything() }),
      ])
    },
  )

  it.each(['update', 'delete'] as const)(
    'reuses prelocked unrelated protected tenant roles during %s redo',
    async (commandKind) => {
      const protectedRoles = [
        { id: roleId, name: 'Protected A', tenantId: tenantA, minActiveHolders: 1, deletedAt: null },
        { id: unrelatedProtectedRoleId, name: 'Protected B', tenantId: tenantA, minActiveHolders: 1, deletedAt: null },
      ]
      const before = userSnapshot({ passwordHash: null, isConfirmed: true })
      const after = userSnapshot({ passwordHash: null, isConfirmed: false })
      const harness = makeHarness({ user: { ...before }, roles: protectedRoles })
      const input = commandKind === 'update'
        ? { id: userId, isConfirmed: false }
        : { id: userId }
      const sourceLog = {
        id: `${commandKind}-protected-role-redo-log`,
        commandId: `auth.users.${commandKind}`,
        resourceId: userId,
        tenantId: tenantA,
        organizationId: organizationA,
        commandPayload: commandKind === 'update'
          ? { __redoInput: input, undo: { before, after } }
          : { __redoInput: input, undo: { before } },
        snapshotBefore: before,
        snapshotAfter: commandKind === 'update' ? after : null,
        executionState: 'undone',
      }

      await new CommandBus().execute(sourceLog.commandId, {
        input,
        ctx: harness.ctx,
        redoLogEntry: sourceLog,
      })

      const roleLockCalls = harness.em.find.mock.calls
        .filter(([entity, , queryOptions]) => entity === Role && queryOptions?.lockMode)
      expect(roleLockCalls.map(([, where]) => where)).toEqual([
        { id: { $in: [roleId, unrelatedProtectedRoleId] } },
      ])
      expect(harness.lockEvents.indexOf('Role')).toBeLessThan(harness.lockEvents.indexOf('UserRole'))
    },
  )

  it('denies create undo after the user moved to a foreign tenant before claiming or deleting', async () => {
    const currentUser = userSnapshot({
      tenantId: tenantB,
      organizationId: organizationB,
      passwordHash: null,
    })
    const harness = makeHarness({ user: currentUser })
    const log = {
      id: 'create-log',
      commandId: 'auth.users.create',
      resourceId: userId,
      commandPayload: {
        __redoInput: {
          email: 'person@example.com',
          organizationId: organizationA,
        },
        undo: { after: userSnapshot({ passwordHash: null }) },
      },
    }
    harness.actionLogService.findByUndoToken.mockResolvedValue(log)

    await expect(
      new CommandBus().undo('create-token', harness.ctx),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({ status: 404 })

    expect(harness.actionLogService.claimForUndo).not.toHaveBeenCalled()
    expect(harness.deleteOrmEntity).not.toHaveBeenCalled()
    expect(harness.nativeDelete).not.toHaveBeenCalled()
    expect(harness.markOrmEntityChange).not.toHaveBeenCalled()
  })

  it('revalidates under a target lock after claim and rejects a concurrent foreign-tenant move without writes or events', async () => {
    const harness = makeHarness({
      user: userSnapshot({ passwordHash: null }),
    })
    const log = {
      id: 'create-race-log',
      commandId: 'auth.users.create',
      resourceId: userId,
      commandPayload: {
        __redoInput: {
          email: 'person@example.com',
          organizationId: organizationA,
          sendInviteEmail: true,
        },
        undo: { after: userSnapshot({ passwordHash: null }) },
      },
    }
    harness.actionLogService.findByUndoToken.mockResolvedValue(log)
    harness.actionLogService.claimForUndo.mockImplementation(async () => {
      harness.state.user = userSnapshot({
        tenantId: tenantB,
        organizationId: organizationB,
        passwordHash: null,
      })
      return true
    })

    await expect(
      new CommandBus().undo('create-race-token', harness.ctx),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({ status: 404 })

    expect(harness.actionLogService.claimForUndo).toHaveBeenCalledTimes(1)
    expect(harness.em.begin).toHaveBeenCalledTimes(1)
    expect(harness.em.rollback).toHaveBeenCalledTimes(1)
    expect(harness.em.commit).not.toHaveBeenCalled()
    expect(harness.em.find).toHaveBeenCalledWith(
      User,
      { id: { $in: expect.arrayContaining([userId]) } },
      expect.objectContaining({ lockMode: expect.anything(), refresh: true }),
    )
    expect(harness.deleteOrmEntity).not.toHaveBeenCalled()
    expect(harness.nativeDelete).not.toHaveBeenCalled()
    expect(harness.markOrmEntityChange).not.toHaveBeenCalled()
    expect(harness.dataEngine.flushOrmEntityChanges).not.toHaveBeenCalled()
    expect(harness.actionLogService.markUndone).not.toHaveBeenCalled()
  })

  it('fails closed for historical password-bearing user create undo before claim', async () => {
    const harness = makeHarness({ user: userSnapshot() })
    const log = {
      id: 'legacy-password-create-log',
      commandId: 'auth.users.create',
      resourceId: userId,
      commandPayload: {
        __redoInput: {
          email: 'person@example.com',
          organizationId: organizationA,
          password: 'legacy-plain-text',
        },
        undo: { after: userSnapshot({ passwordHash: 'legacy-password-hash' }) },
      },
    }
    harness.actionLogService.findByUndoToken.mockResolvedValue(log)

    await expect(
      new CommandBus().undo('legacy-password-create-token', harness.ctx),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({ status: 400 })

    expect(harness.actionLogService.claimForUndo).not.toHaveBeenCalled()
    expect(harness.deleteOrmEntity).not.toHaveBeenCalled()
    expect(harness.nativeDelete).not.toHaveBeenCalled()
  })

  it('fails closed for historical password-bearing user create redo before mutation or logging', async () => {
    const harness = makeHarness({ user: null })
    const sourceLog = {
      id: 'legacy-password-create-redo-log',
      commandId: 'auth.users.create',
      resourceId: userId,
      commandPayload: {
        __redoInput: {
          email: 'person@example.com',
          organizationId: organizationA,
          password: 'legacy-plain-text',
        },
        undo: { after: userSnapshot({ passwordHash: 'legacy-password-hash' }) },
      },
    }

    await expect(
      new CommandBus().execute('auth.users.create', {
        input: sourceLog.commandPayload.__redoInput,
        ctx: harness.ctx,
        redoLogEntry: sourceLog,
      }),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({ status: 400 })

    expect(harness.dataEngine.createOrmEntity).not.toHaveBeenCalled()
    expect(harness.actionLogService.log).not.toHaveBeenCalled()
    expect(harness.markOrmEntityChange).not.toHaveBeenCalled()
  })

  it('denies a create redo into an organization outside the actor scope before mutation or logging', async () => {
    const scopedOrganization = '99999999-9999-4999-8999-999999999999'
    const harness = makeHarness({ user: null })
    harness.ctx.organizationScope = {
      tenantId: tenantA,
      selectedId: scopedOrganization,
      filterIds: [scopedOrganization],
      allowedIds: [scopedOrganization],
    }
    harness.ctx.organizationIds = [scopedOrganization]
    const sourceLog = {
      id: 'out-of-scope-create-redo-log',
      commandId: 'auth.users.create',
      resourceId: userId,
      commandPayload: {
        __redoInput: {
          email: 'person@example.com',
          organizationId: organizationA,
        },
        undo: { after: userSnapshot({ passwordHash: null }) },
      },
    }

    await expect(
      new CommandBus().execute('auth.users.create', {
        input: sourceLog.commandPayload.__redoInput,
        ctx: harness.ctx,
        redoLogEntry: sourceLog,
      }),
    ).rejects.toMatchObject({
      status: 403,
      body: { error: 'Cannot assign user to a destination organization outside actor scope.' },
    })

    expect(harness.dataEngine.createOrmEntity).not.toHaveBeenCalled()
    expect(harness.actionLogService.log).not.toHaveBeenCalled()
    expect(harness.markOrmEntityChange).not.toHaveBeenCalled()
  })

  it('denies role undo when current role-management privilege was revoked', async () => {
    const harness = makeHarness(
      { role: roleSnapshot() },
      { featureAllowed: false },
    )
    const log = {
      id: 'role-log',
      commandId: 'auth.roles.update',
      resourceId: roleId,
      commandPayload: {
        __redoInput: { id: roleId, name: 'After' },
        undo: {
          before: roleSnapshot({ name: 'Before' }),
          after: roleSnapshot(),
        },
      },
    }
    harness.actionLogService.findByUndoToken.mockResolvedValue(log)

    await expect(
      new CommandBus().undo('role-token', harness.ctx),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({ status: 403 })

    expect(harness.actionLogService.claimForUndo).not.toHaveBeenCalled()
    expect(harness.updateOrmEntity).not.toHaveBeenCalled()
    expect(harness.nativeDelete).not.toHaveBeenCalled()
    expect(harness.markOrmEntityChange).not.toHaveBeenCalled()
  })

  it('denies role undo when the current role ACL is now superadmin', async () => {
    const harness = makeHarness({
      role: roleSnapshot(),
      roleAcls: [
        {
          id: 'acl-superadmin',
          role: roleId,
          tenantId: tenantA,
          featuresJson: ['*'],
          isSuperAdmin: true,
          organizationsJson: null,
        },
      ],
    })
    const log = {
      id: 'role-superadmin-log',
      commandId: 'auth.roles.update',
      resourceId: roleId,
      commandPayload: {
        __redoInput: { id: roleId, name: 'After' },
        undo: {
          before: roleSnapshot({ name: 'Before' }),
          after: roleSnapshot(),
        },
      },
    }
    harness.actionLogService.findByUndoToken.mockResolvedValue(log)

    await expect(
      new CommandBus().undo('role-superadmin-token', harness.ctx),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({ status: 403 })

    expect(harness.actionLogService.claimForUndo).not.toHaveBeenCalled()
    expect(harness.updateOrmEntity).not.toHaveBeenCalled()
    expect(harness.nativeDelete).not.toHaveBeenCalled()
    expect(harness.markOrmEntityChange).not.toHaveBeenCalled()
  })

  it('keeps a later role ACL unchanged during an authorized scalar undo of a historical log', async () => {
    const currentAcl = {
      id: 'acl-current',
      tenantId: tenantA,
      featuresJson: ['auth.roles.list'],
      isSuperAdmin: false,
      organizationsJson: null,
    }
    const harness = makeHarness({
      role: roleSnapshot(),
      roleAcls: [currentAcl],
    })
    const historicalAcl = {
      id: 'acl-historical',
      tenantId: tenantA,
      features: ['*'],
      isSuperAdmin: true,
      organizations: null,
    }
    const log = {
      id: 'role-history-log',
      commandId: 'auth.roles.update',
      resourceId: roleId,
      commandPayload: {
        __redoInput: { id: roleId, name: 'After' },
        undo: {
          before: roleSnapshot({ name: 'Before', acls: [historicalAcl] }),
          after: roleSnapshot({ acls: [historicalAcl] }),
        },
      },
    }
    harness.actionLogService.findByUndoToken.mockResolvedValue(log)

    await new CommandBus().undo('role-history-token', harness.ctx)

    expect(harness.state.role).toMatchObject({ name: 'Before' })
    expect(harness.state.roleAcls).toEqual([currentAcl])
    expect(harness.nativeDelete).not.toHaveBeenCalledWith(
      RoleAcl,
      expect.anything(),
    )
    expect(harness.actionLogService.markUndone).toHaveBeenCalledTimes(1)
  })

  it('rejects a historical password redo before reading or mutating the promoted user', async () => {
    const harness = makeHarness({
      user: userSnapshot(),
      userRoles: [
        {
          user: { id: userId },
          role: { id: roleId, name: 'Admin', tenantId: tenantA },
        },
      ],
      roleAcls: [
        {
          role: roleId,
          tenantId: tenantA,
          isSuperAdmin: true,
          featuresJson: ['*'],
        },
      ],
    })
    const sourceLog = {
      id: 'password-log',
      commandId: 'auth.users.update',
      resourceId: userId,
      commandPayload: {
        __redoInput: { id: userId, password: 'known-old-password' },
        undo: {
          before: userSnapshot({ passwordHash: 'hash-before' }),
          after: userSnapshot({ passwordHash: 'hash-known' }),
        },
      },
    }

    await expect(
      new CommandBus().execute('auth.users.update', {
        input: { id: userId, password: 'known-old-password' },
        ctx: harness.ctx,
        redoLogEntry: sourceLog,
      }),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({ status: 400 })

    expect(harness.em.findOne).not.toHaveBeenCalled()
    expect(harness.updateOrmEntity).not.toHaveBeenCalled()
    expect(harness.markOrmEntityChange).not.toHaveBeenCalled()
    expect(harness.actionLogService.log).not.toHaveBeenCalled()
  })

  it('rejects a historical password undo before claiming the log or restoring credentials', async () => {
    const harness = makeHarness({ user: userSnapshot() })
    const log = {
      id: 'password-undo-log',
      commandId: 'auth.users.update',
      resourceId: userId,
      commandPayload: {
        __redoInput: { id: userId, password: 'known-old-password' },
        undo: {
          before: userSnapshot({ passwordHash: 'hash-before' }),
          after: userSnapshot({ passwordHash: 'hash-known' }),
        },
      },
    }
    harness.actionLogService.findByUndoToken.mockResolvedValue(log)

    await expect(
      new CommandBus().undo('password-undo-token', harness.ctx),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({ status: 400 })

    expect(harness.actionLogService.claimForUndo).not.toHaveBeenCalled()
    expect(harness.em.findOne).not.toHaveBeenCalled()
    expect(harness.updateOrmEntity).not.toHaveBeenCalled()
    expect(harness.markOrmEntityChange).not.toHaveBeenCalled()
  })

  it('rejects stale user update undo before the log claim and secondary effects', async () => {
    const harness = makeHarness({
      user: userSnapshot({ email: 'later@example.com' }),
    })
    const log = {
      id: 'stale-user-log',
      commandId: 'auth.users.update',
      resourceId: userId,
      commandPayload: {
        __redoInput: { id: userId, email: 'after@example.com' },
        undo: {
          before: userSnapshot({ email: 'before@example.com' }),
          after: userSnapshot({ email: 'after@example.com' }),
        },
      },
    }
    harness.actionLogService.findByUndoToken.mockResolvedValue(log)

    await expect(
      new CommandBus().undo('stale-user-token', harness.ctx),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({ status: 409 })

    expect(harness.actionLogService.claimForUndo).not.toHaveBeenCalled()
    expect(harness.updateOrmEntity).not.toHaveBeenCalled()
    expect(harness.markOrmEntityChange).not.toHaveBeenCalled()
  })

  it('rejects stale user update redo before mutation, logging, or events', async () => {
    const harness = makeHarness({
      user: userSnapshot({ email: 'intervening@example.com' }),
    })
    const sourceLog = {
      id: 'stale-redo-log',
      commandId: 'auth.users.update',
      resourceId: userId,
      commandPayload: {
        __redoInput: { id: userId, email: 'after@example.com' },
        undo: {
          before: userSnapshot({ email: 'before@example.com' }),
          after: userSnapshot({ email: 'after@example.com' }),
        },
      },
    }

    await expect(
      new CommandBus().execute('auth.users.update', {
        input: { id: userId, email: 'after@example.com' },
        ctx: harness.ctx,
        redoLogEntry: sourceLog,
      }),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({ status: 409 })

    expect(harness.updateOrmEntity).not.toHaveBeenCalled()
    expect(harness.markOrmEntityChange).not.toHaveBeenCalled()
    expect(harness.actionLogService.log).not.toHaveBeenCalled()
  })

  it('keeps staff email undo within the current direct grant ceiling', async () => {
    const before = userSnapshot({ email: 'before@example.com' })
    const after = userSnapshot({ email: 'after@example.com' })
    const harness = makeHarness({
      user: { ...after },
      userAcls: [{ tenantId: tenantA, featuresJson: ['example.manage'] }],
    })
    harness.actionLogService.findByUndoToken.mockResolvedValue({
      id: 'staff-email-log',
      commandId: 'auth.users.update',
      resourceId: userId,
      commandPayload: {
        __redoInput: { id: userId, email: after.email },
        undo: { before, after },
      },
    })

    await expect(new CommandBus().undo('staff-email-token', harness.ctx))
      .rejects.toMatchObject<Partial<CrudHttpError>>({ status: 403 })

    expect(harness.state.user).toEqual(after)
    expect(harness.updateOrmEntity).not.toHaveBeenCalled()
    expect(harness.actionLogService.markUndone).not.toHaveBeenCalled()
  })

  it('allows a fresh self-service email undo and preserves normal side effects', async () => {
    const harness = makeHarness({
      user: userSnapshot({ id: actorId, email: 'after@example.com' }),
    })
    harness.ctx.auth = {
      sub: actorId,
      tenantId: tenantA,
      orgId: organizationA,
    } as CommandRuntimeContext['auth']
    const log = {
      id: 'safe-user-log',
      commandId: 'auth.users.update',
      resourceId: actorId,
      commandPayload: {
        __redoInput: { id: actorId, email: 'after@example.com' },
        undo: {
          before: userSnapshot({ id: actorId, email: 'before@example.com' }),
          after: userSnapshot({ id: actorId, email: 'after@example.com' }),
        },
      },
      snapshotBefore: { email: 'before@example.com' },
      snapshotAfter: { email: 'after@example.com' },
    }
    harness.actionLogService.findByUndoToken.mockResolvedValue(log)

    await new CommandBus().undo('safe-user-token', harness.ctx)

    expect(harness.state.user).toMatchObject({ email: 'before@example.com' })
    expect(harness.actionLogService.claimForUndo).toHaveBeenCalledTimes(1)
    expect(harness.actionLogService.markUndone).toHaveBeenCalledTimes(1)
    expect(harness.markOrmEntityChange).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'updated' }),
    )
    expect(harness.dataEngine.flushOrmEntityChanges).toHaveBeenCalledTimes(1)
  })

  function selfTimeZoneLog(id: string, after: Record<string, unknown> = {}) {
    return {
      id,
      commandId: 'auth.users.update',
      resourceId: actorId,
      commandPayload: {
        __redoInput: { id: actorId, timezone: 'Asia/Tokyo', ...after },
        undo: {
          before: userSnapshot({ id: actorId, timezone: null }),
          after: userSnapshot({ id: actorId, timezone: 'Asia/Tokyo', ...after }),
        },
      },
    }
  }

  function selfServiceHarness(user: Record<string, unknown>) {
    const harness = makeHarness({ user: userSnapshot({ id: actorId, ...user }) }, { featureAllowed: false })
    harness.ctx.auth = {
      sub: actorId,
      tenantId: tenantA,
      orgId: organizationA,
    } as CommandRuntimeContext['auth']
    return harness
  }

  it('lets a user without auth.users.edit undo their own time zone change', async () => {
    const harness = selfServiceHarness({ timezone: 'Asia/Tokyo' })
    harness.actionLogService.findByUndoToken.mockResolvedValue(selfTimeZoneLog('self-tz-log'))

    await new CommandBus().undo('self-tz-token', harness.ctx)

    expect(harness.state.user).toMatchObject({ timezone: null })
    expect(harness.actionLogService.markUndone).toHaveBeenCalledTimes(1)
  })

  it('lets a user without auth.users.edit redo their own time zone change', async () => {
    const harness = selfServiceHarness({ timezone: null })
    const sourceLog = selfTimeZoneLog('self-tz-redo-log')

    await new CommandBus().execute('auth.users.update', {
      input: { id: actorId, timezone: 'Asia/Tokyo' },
      ctx: harness.ctx,
      redoLogEntry: sourceLog,
    })

    expect(harness.state.user).toMatchObject({ timezone: 'Asia/Tokyo' })
  })

  it('still requires auth.users.edit when a self time zone undo also restores a name', async () => {
    const harness = selfServiceHarness({ timezone: 'Asia/Tokyo', name: 'Renamed' })
    harness.actionLogService.findByUndoToken.mockResolvedValue(
      selfTimeZoneLog('self-tz-name-log', { name: 'Renamed' }),
    )

    await expect(
      new CommandBus().undo('self-tz-name-token', harness.ctx),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({ status: 403 })

    expect(harness.updateOrmEntity).not.toHaveBeenCalled()
  })

  it('rejects a time zone undo after a newer time zone change', async () => {
    const harness = makeHarness({ user: userSnapshot({ timezone: 'Europe/Warsaw' }) })
    harness.actionLogService.findByUndoToken.mockResolvedValue({
      id: 'stale-tz-log',
      commandId: 'auth.users.update',
      resourceId: userId,
      commandPayload: {
        __redoInput: { id: userId, timezone: 'Asia/Tokyo' },
        undo: {
          before: userSnapshot({ timezone: null }),
          after: userSnapshot({ timezone: 'Asia/Tokyo' }),
        },
      },
    })

    await expect(
      new CommandBus().undo('stale-tz-token', harness.ctx),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({ status: 409 })

    expect(harness.actionLogService.claimForUndo).not.toHaveBeenCalled()
    expect(harness.updateOrmEntity).not.toHaveBeenCalled()
  })

  it('requires current canonical superadmin authority to undo an empty-ACL role tenant move', async () => {
    const harness = makeHarness({
      role: roleSnapshot({ tenantId: tenantB, acls: [] }),
    }, { actorSuperAdmin: false })
    harness.ctx.auth = {
      sub: actorId,
      tenantId: tenantB,
      orgId: organizationB,
      isSuperAdmin: true,
    } as CommandRuntimeContext['auth']
    const log = {
      id: 'empty-acl-role-move-undo-log',
      commandId: 'auth.roles.update',
      resourceId: roleId,
      commandPayload: {
        __redoInput: { id: roleId, tenantId: tenantB },
        undo: {
          before: roleSnapshot({ tenantId: tenantA, acls: [] }),
          after: roleSnapshot({ tenantId: tenantB, acls: [] }),
        },
      },
    }
    harness.actionLogService.findByUndoToken.mockResolvedValue(log)

    await expect(
      new CommandBus().undo('empty-acl-role-move-undo-token', harness.ctx),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({ status: 403 })

    expect(harness.rbacService.loadAcl).not.toHaveBeenCalled()
    expect(harness.rbacService.loadAclWithEntityManager).toHaveBeenCalledWith(
      harness.em,
      actorId,
      expect.objectContaining({ tenantId: tenantB }),
    )
    expect(harness.actionLogService.claimForUndo).not.toHaveBeenCalled()
    expect(harness.updateOrmEntity).not.toHaveBeenCalled()
  })

  it('requires current canonical superadmin authority to redo an empty-ACL role tenant move', async () => {
    const harness = makeHarness({
      role: roleSnapshot({ tenantId: tenantA, acls: [] }),
    }, { actorSuperAdmin: false })
    harness.ctx.auth = {
      sub: actorId,
      tenantId: tenantA,
      orgId: organizationA,
      isSuperAdmin: true,
    } as CommandRuntimeContext['auth']
    const sourceLog = {
      id: 'empty-acl-role-move-redo-log',
      commandId: 'auth.roles.update',
      resourceId: roleId,
      commandPayload: {
        __redoInput: { id: roleId, tenantId: tenantB },
        undo: {
          before: roleSnapshot({ tenantId: tenantA, acls: [] }),
          after: roleSnapshot({ tenantId: tenantB, acls: [] }),
        },
      },
    }

    await expect(
      new CommandBus().execute('auth.roles.update', {
        input: sourceLog.commandPayload.__redoInput,
        ctx: harness.ctx,
        redoLogEntry: sourceLog,
      }),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({ status: 403 })

    expect(harness.rbacService.loadAcl).not.toHaveBeenCalled()
    expect(harness.rbacService.loadAclWithEntityManager).toHaveBeenCalledWith(
      harness.em,
      actorId,
      expect.objectContaining({ tenantId: tenantA }),
    )
    expect(harness.updateOrmEntity).not.toHaveBeenCalled()
    expect(harness.actionLogService.log).not.toHaveBeenCalled()
  })

  it.each(['Asia/Tokyo', null, undefined])('restores the email lookup hash and personal time zone %s when undoing a hard delete and permits redo', async (timezone) => {
    const harness = makeHarness({ user: null })
    const before = userSnapshot({ timezone })
    const handler = commandRegistry.get('auth.users.delete') as CommandHandler
    const logEntry = {
      commandId: 'auth.users.delete',
      resourceId: userId,
      tenantId: tenantA,
      commandPayload: { undo: { before } },
    }
    harness.dataEngine.createOrmEntity.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
      harness.state.user = data
      return data
    })

    await handler.undo!({ input: { id: userId }, logEntry, ctx: harness.ctx })

    expect(harness.state.user?.timezone).toBe(timezone ?? null)
    expect(harness.dataEngine.createOrmEntity).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ emailHash: computeEmailHash(before.email), timezone: timezone ?? null }),
    }))
    await expect(handler.authorizeReplay!({
      operation: 'redo',
      input: { id: userId },
      logEntry,
      ctx: { ...harness.ctx, transactionalEm: harness.em as never },
    })).resolves.toBeUndefined()
  })

  it('restores the personal time zone when redoing a user create', async () => {
    const harness = makeHarness({ user: null })
    const after = userSnapshot({ timezone: 'Asia/Tokyo', passwordHash: null })
    const handler = commandRegistry.get('auth.users.create') as CommandHandler
    const logEntry = {
      commandId: 'auth.users.create',
      resourceId: userId,
      tenantId: tenantA,
      commandPayload: { undo: { after } },
    }
    harness.dataEngine.createOrmEntity.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
      harness.state.user = data
      return data
    })

    await handler.redo!({ input: {}, logEntry, ctx: harness.ctx })

    expect(harness.state.user?.timezone).toBe('Asia/Tokyo')
  })

  it('keeps password-bearing create logs undoable while omitting every credential', async () => {
    const handler = commandRegistry.get('auth.users.create') as CommandHandler<
      Record<string, unknown>,
      { user: User }
    >
    const harness = makeHarness()
    const result = userSnapshot() as unknown as User
    const metadata = await handler.buildLog!({
      input: {
        email: 'person@example.com',
        organizationId: organizationA,
        password: 'new-secret-password',
      },
      result: { user: result },
      ctx: harness.ctx,
      snapshots: {},
    })

    // Undoing a create only deletes the row, so it stays available: the entry
    // keeps its undo token and its after-snapshot (which carries the original id
    // so a redo restores it). Only the credentials are withheld.
    expect(metadata?.replayable).toBeUndefined()
    expect(metadata?.payload).toBeDefined()
    expect(
      (metadata as { redoInput?: Record<string, unknown> } | null | undefined)?.redoInput,
    ).not.toHaveProperty('password')
    expect(JSON.stringify(metadata)).not.toContain('new-secret-password')
    expect(JSON.stringify(metadata)).not.toContain('hash-current')
  })

  it('marks new password update logs non-replayable and omits credential snapshots', async () => {
    const handler = commandRegistry.get('auth.users.update') as CommandHandler<
      Record<string, unknown>,
      User
    >
    const harness = makeHarness()
    const result = userSnapshot() as unknown as User
    const metadata = await handler.buildLog!({
      input: { id: userId, password: 'new-secret-password' },
      result,
      ctx: harness.ctx,
      snapshots: {
        before: {
          view: {
            email: 'person@example.com',
            organizationId: organizationA,
            tenantId: tenantA,
            roles: [],
            name: 'Person',
            isConfirmed: true,
          },
          undo: userSnapshot({ passwordHash: 'hash-before' }),
        },
      },
    })

    expect(metadata).toMatchObject({ replayable: false })
    expect(metadata?.payload).toBeUndefined()
    expect(JSON.stringify(metadata)).not.toContain('new-secret-password')
    expect(JSON.stringify(metadata)).not.toContain('hash-before')
  })

  it('denies cross-organization user update undo when actor only holds auth.users.edit in the selected organization (#13872)', async () => {
    const handler = commandRegistry.get('auth.users.update') as CommandHandler<
      Record<string, unknown>,
      User
    >
    const harness = makeHarness({
      user: userSnapshot({ organizationId: organizationA, tenantId: tenantA, name: 'After' }),
    })
    harness.ctx.selectedOrganizationId = organizationB
    harness.ctx.organizationScope = {
      tenantId: tenantA,
      selectedId: organizationB,
      filterIds: [organizationB],
      allowedIds: [organizationA, organizationB],
    }
    harness.rbacService.userHasAllFeaturesWithEntityManager.mockImplementation(
      async (_em: unknown, _sub: string, _features: string[], scope: { organizationId: string | null }) =>
        scope.organizationId === organizationB,
    )

    const logEntry = {
      id: 'log-cross-org-undo',
      commandId: 'auth.users.update',
      resourceId: userId,
      tenantId: tenantA,
      organizationId: organizationA,
      commandPayload: {
        __redoInput: { id: userId, name: 'After' },
        undo: {
          before: userSnapshot({ organizationId: organizationA, tenantId: tenantA, name: 'Before' }),
          after: userSnapshot({ organizationId: organizationA, tenantId: tenantA, name: 'After' }),
        },
      },
    }

    await expect(
      handler.undo!({ input: {}, logEntry: logEntry as never, ctx: harness.ctx }),
    ).rejects.toMatchObject({ status: 403 })
    expect(harness.updateOrmEntity).not.toHaveBeenCalled()
  })

  it('denies cross-organization user delete undo when actor lacks auth.users.create in the restored organization (#13872)', async () => {
    const handler = commandRegistry.get('auth.users.delete') as CommandHandler<
      Record<string, unknown>,
      User
    >
    const harness = makeHarness({ user: null })
    harness.ctx.selectedOrganizationId = organizationB
    harness.ctx.organizationScope = {
      tenantId: tenantA,
      selectedId: organizationB,
      filterIds: [organizationB],
      allowedIds: [organizationA, organizationB],
    }
    harness.rbacService.userHasAllFeaturesWithEntityManager.mockImplementation(
      async (_em: unknown, _sub: string, _features: string[], scope: { organizationId: string | null }) =>
        scope.organizationId === organizationB,
    )

    const logEntry = {
      id: 'log-cross-org-delete-undo',
      commandId: 'auth.users.delete',
      resourceId: userId,
      tenantId: tenantA,
      organizationId: organizationA,
      commandPayload: {
        undo: {
          before: userSnapshot({ organizationId: organizationA, tenantId: tenantA, name: 'Deleted Org A User' }),
        },
      },
    }

    await expect(
      handler.undo!({ input: {}, logEntry: logEntry as never, ctx: harness.ctx }),
    ).rejects.toMatchObject({ status: 403 })
    expect(harness.dataEngine.createOrmEntity).not.toHaveBeenCalled()
  })

  describe('declarative replayAuthorization and resolveScope', () => {
    it('declares expected policies on auth.users.{create,update,delete} and auth.roles.{create,update,delete}', () => {
      const createUser = commandRegistry.get('auth.users.create') as CommandHandler
      const updateUser = commandRegistry.get('auth.users.update') as CommandHandler
      const deleteUser = commandRegistry.get('auth.users.delete') as CommandHandler
      const createRole = commandRegistry.get('auth.roles.create') as CommandHandler
      const updateRole = commandRegistry.get('auth.roles.update') as CommandHandler
      const deleteRole = commandRegistry.get('auth.roles.delete') as CommandHandler

      expect(createUser.replayAuthorization).toMatchObject({
        undoFeatures: ['auth.users.delete'],
        redoFeatures: ['auth.users.create'],
      })
      expect(updateUser.replayAuthorization).toMatchObject({ custom: true })
      expect(deleteUser.replayAuthorization).toMatchObject({
        undoFeatures: ['auth.users.create'],
        redoFeatures: ['auth.users.delete'],
      })
      for (const roleHandler of [createRole, updateRole, deleteRole]) {
        expect(roleHandler.replayAuthorization).toMatchObject({
          features: ['auth.roles.manage'],
          tenantWide: true,
        })
        expect(typeof (roleHandler.replayAuthorization as { resolveScope?: unknown }).resolveScope).toBe('function')
      }
    })

    it('auth.users.create requires auth.users.delete on undo and auth.users.create on redo', async () => {
      const handler = commandRegistry.get('auth.users.create') as CommandHandler
      const harness = makeHarness({ user: userSnapshot() })
      harness.rbacService.userHasAllFeaturesWithEntityManager.mockImplementation(
        async (_em: unknown, _uid: string, features: string[]) => features.includes('auth.users.create'),
      )
      const logEntry = {
        id: 'log-user-create',
        commandId: 'auth.users.create',
        resourceId: userId,
        tenantId: tenantA,
        organizationId: organizationA,
        actorUserId: actorId,
        commandPayload: {
          undo: { after: userSnapshot({ passwordHash: undefined }) },
        },
      }

      const undoEval = await evaluateCommandReplayAuthorization({
        handler,
        operation: 'undo',
        logEntry,
        ctx: harness.ctx,
        em: harness.em,
        rbacService: harness.rbacService,
      })
      expect(undoEval.allowed).toBe(false)
      expect(undoEval.reason).toBe('missing_features')

      const redoEval = await evaluateCommandReplayAuthorization({
        handler,
        operation: 'redo',
        logEntry,
        ctx: harness.ctx,
        em: harness.em,
        rbacService: harness.rbacService,
      })
      expect(redoEval.allowed).toBe(true)
    })

    it('auth.users.update delegates to authorizeReplay via custom policy', async () => {
      const handler = commandRegistry.get('auth.users.update') as CommandHandler
      const harness = makeHarness({
        user: userSnapshot({ id: actorId, email: 'after@example.com' }),
      })
      const selfProfileLog = {
        id: 'log-self-profile',
        commandId: 'auth.users.update',
        resourceId: actorId,
        tenantId: tenantA,
        organizationId: organizationA,
        commandPayload: {
          __redoInput: { id: actorId, email: 'after@example.com' },
          undo: {
            before: userSnapshot({ id: actorId, email: 'before@example.com', passwordHash: undefined }),
            after: userSnapshot({ id: actorId, email: 'after@example.com', passwordHash: undefined }),
          },
        },
      }
      const evaluated = await evaluateCommandReplayAuthorization({
        handler,
        operation: 'undo',
        logEntry: selfProfileLog,
        ctx: harness.ctx,
        em: harness.em,
        rbacService: harness.rbacService,
      })
      expect(evaluated).toEqual({ allowed: true, reason: 'custom' })
    })

    it('auth.roles.* resolveScope is tenant-wide, denies org-restricted manager, allows unrestricted admin and same-tenant superadmin, and denies cross-tenant superadmin', async () => {
      const updateRole = commandRegistry.get('auth.roles.update') as CommandHandler

      const roleLog = {
        id: 'log-role-org',
        commandId: 'auth.roles.update',
        resourceId: roleId,
        tenantId: tenantA,
        organizationId: organizationA,
        commandPayload: {
          __redoInput: { id: roleId, name: 'Renamed' },
          undo: {
            before: roleSnapshot({ name: 'Before', tenantId: tenantA }),
            after: roleSnapshot({ name: 'Renamed', tenantId: tenantA }),
          },
        },
      }

      // 1. resolveScope derives tenantId from live Role row and is tenant-wide
      const liveHarness = makeHarness({ role: { id: roleId, name: 'Current Stale Name', tenantId: tenantB } })
      const resolved = await resolveEffectiveReplayScope({
        policy: updateRole.replayAuthorization,
        operation: 'undo',
        ctx: liveHarness.ctx,
        logEntry: roleLog,
        em: liveHarness.em,
      })
      expect(resolved).toMatchObject({
        tenantId: tenantB,
        organizationId: null,
        isTenantWide: true,
      })

      // 2. Org-restricted manager is denied
      const restrictedHarness = makeHarness({ role: { id: roleId, name: 'Stale', tenantId: tenantA } })
      const restrictedRbac = {
        ...restrictedHarness.rbacService,
        resolveFeatureOrganizationAccessWithEntityManager: jest.fn(async () => ({
          unrestricted: false,
          filterOrganizationIds: (c: readonly { id: string }[]) => c.filter((x) => x.id === organizationA).map((x) => x.id),
        })),
      }
      const restrictedResult = await evaluateCommandReplayAuthorization({
        handler: updateRole,
        operation: 'undo',
        logEntry: roleLog,
        ctx: restrictedHarness.ctx,
        em: restrictedHarness.em,
        rbacService: restrictedRbac,
      })
      expect(restrictedResult.allowed).toBe(false)
      expect(restrictedResult.reason).toBe('missing_features')

      // 3. Unrestricted tenant admin with concrete org selected is allowed
      const unrestrictedHarness = makeHarness({ role: { id: roleId, name: 'Stale', tenantId: tenantA } })
      const unrestrictedRbac = {
        ...unrestrictedHarness.rbacService,
        resolveFeatureOrganizationAccessWithEntityManager: jest.fn(async () => ({
          unrestricted: true,
          filterOrganizationIds: (c: readonly { id: string }[]) => c.map((x) => x.id),
        })),
      }
      const unrestrictedResult = await evaluateCommandReplayAuthorization({
        handler: updateRole,
        operation: 'undo',
        logEntry: roleLog,
        ctx: unrestrictedHarness.ctx,
        em: unrestrictedHarness.em,
        rbacService: unrestrictedRbac,
      })
      expect(unrestrictedResult.allowed).toBe(true)

      // 4a. Global superadmin in the SAME tenant is allowed
      const tenantBRoleLog = { ...roleLog, tenantId: tenantB }
      const sameTenantSuperHarness = makeHarness(
        { role: { id: roleId, name: 'Tenant B Role', tenantId: tenantB } },
        { actorSuperAdmin: true, actorTenantId: tenantB },
      )
      const sameTenantSuperRbac = {
        ...sameTenantSuperHarness.rbacService,
        resolveFeatureOrganizationAccessWithEntityManager: jest.fn(async () => ({
          unrestricted: true,
          filterOrganizationIds: (c: readonly { id: string }[]) => c.map((x) => x.id),
        })),
      }
      const sameTenantSuperResult = await evaluateCommandReplayAuthorization({
        handler: updateRole,
        operation: 'undo',
        logEntry: tenantBRoleLog,
        ctx: sameTenantSuperHarness.ctx,
        em: sameTenantSuperHarness.em,
        rbacService: sameTenantSuperRbac,
      })
      expect(sameTenantSuperResult.allowed).toBe(true)

      // 4b. Global superadmin signed into tenantA (or null) replaying a tenantB role is DENIED (tenant_mismatch)
      for (const foreignActorTenantId of [tenantA, null] as const) {
        const crossTenantSuperHarness = makeHarness(
          { role: { id: roleId, name: 'Tenant B Role', tenantId: tenantB } },
          { actorSuperAdmin: true, actorTenantId: foreignActorTenantId },
        )
        const crossTenantSuperRbac = {
          ...crossTenantSuperHarness.rbacService,
          resolveFeatureOrganizationAccessWithEntityManager: jest.fn(async () => ({
            unrestricted: true,
            filterOrganizationIds: (c: readonly { id: string }[]) => c.map((x) => x.id),
          })),
        }
        const crossTenantSuperResult = await evaluateCommandReplayAuthorization({
          handler: updateRole,
          operation: 'undo',
          logEntry: tenantBRoleLog,
          ctx: crossTenantSuperHarness.ctx,
          em: crossTenantSuperHarness.em,
          rbacService: crossTenantSuperRbac,
        })
        expect(crossTenantSuperResult.allowed).toBe(false)
        expect(crossTenantSuperResult.reason).toBe('tenant_mismatch')
      }

      // 4c. Cross-tenant role move redo (before=A, after=B, logEntry=B, liveRole restored to A) resolves tenantId=B
      const crossTenantMoveRedoLog = {
        id: 'log-role-move-redo',
        commandId: 'auth.roles.update',
        resourceId: roleId,
        tenantId: tenantB,
        organizationId: null,
        commandPayload: {
          __redoInput: { id: roleId, tenantId: tenantB },
          undo: {
            before: roleSnapshot({ name: 'Moved', tenantId: tenantA }),
            after: roleSnapshot({ name: 'Moved', tenantId: tenantB }),
          },
        },
      }
      const moveRedoHarness = makeHarness(
        { role: { id: roleId, name: 'Moved', tenantId: tenantA } },
        { actorSuperAdmin: true, actorTenantId: tenantB },
      )
      const moveRedoScope = await resolveEffectiveReplayScope({
        policy: updateRole.replayAuthorization,
        operation: 'redo',
        ctx: moveRedoHarness.ctx,
        logEntry: crossTenantMoveRedoLog,
        em: moveRedoHarness.em,
      })
      expect(moveRedoScope).toMatchObject({
        tenantId: tenantB,
        organizationId: null,
        isTenantWide: true,
      })
      const moveRedoRbac = {
        ...moveRedoHarness.rbacService,
        resolveFeatureOrganizationAccessWithEntityManager: jest.fn(async () => ({
          unrestricted: true,
          filterOrganizationIds: (c: readonly { id: string }[]) => c.map((x) => x.id),
        })),
      }
      const moveRedoResult = await evaluateCommandReplayAuthorization({
        handler: updateRole,
        operation: 'redo',
        logEntry: crossTenantMoveRedoLog,
        ctx: moveRedoHarness.ctx,
        em: moveRedoHarness.em,
        rbacService: moveRedoRbac,
      })
      expect(moveRedoResult.allowed).toBe(true)
    })

    it('denies non-superadmin with null actor tenantId when undoing hard-deleted auth.roles.delete', async () => {
      const deleteRole = commandRegistry.get('auth.roles.delete') as CommandHandler
      const harness = makeHarness(
        { role: null },
        { actorFeatures: ['auth.roles.manage'], actorSuperAdmin: false, actorTenantId: null },
      )
      harness.ctx.transactionalEm = harness.em
      const deleteRoleLog = {
        id: 'log-role-delete-null-tenant',
        commandId: 'auth.roles.delete',
        resourceId: roleId,
        tenantId: tenantA,
        organizationId: null,
        commandPayload: {
          undo: {
            before: {
              id: roleId,
              name: 'Tenant A Role',
              tenantId: tenantA,
              acls: [],
              custom: null,
            },
          },
        },
      }
      await expect(
        deleteRole.authorizeReplay!({ operation: 'undo', input: {}, ctx: harness.ctx, logEntry: deleteRoleLog }),
      ).rejects.toMatchObject({ status: 404 })
    })

    it('allows multi-org non-superadmin with selectedOrganizationId !== auth.orgId to replay auth.users.update in selected org and denies when org is omitted from ACL', async () => {
      const updateUser = commandRegistry.get('auth.users.update') as CommandHandler
      const targetUser = userSnapshot({
        id: userId,
        tenantId: tenantA,
        organizationId: organizationB,
        email: 'after@example.com',
        passwordHash: undefined,
      })
      const harness = makeHarness(
        { user: targetUser },
        {
          actorTenantId: tenantA,
          actorOrganizationId: organizationA,
          actorFeatures: ['auth.users.edit'],
          actorOrganizations: [organizationA, organizationB],
        },
      )
      harness.ctx.transactionalEm = harness.em
      harness.ctx.selectedOrganizationId = organizationB
      harness.ctx.organizationScope = {
        tenantId: tenantA,
        selectedId: organizationB,
        filterIds: [organizationB],
        allowedIds: [organizationA, organizationB],
      }
      const logEntry = {
        id: 'log-user-multi-org',
        commandId: 'auth.users.update',
        resourceId: userId,
        tenantId: tenantA,
        organizationId: organizationB,
        commandPayload: {
          __redoInput: { id: userId, email: 'after@example.com' },
          undo: {
            before: userSnapshot({ id: userId, tenantId: tenantA, organizationId: organizationB, email: 'before@example.com', passwordHash: undefined }),
            after: targetUser,
          },
        },
      }
      await expect(
        updateUser.authorizeReplay!({ operation: 'undo', input: {}, ctx: harness.ctx, logEntry }),
      ).resolves.toBeUndefined()
      expect(harness.rbacService.userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(
        harness.em,
        actorId,
        ['auth.users.edit'],
        expect.objectContaining({ organizationId: organizationB }),
      )

      const deniedHarness = makeHarness(
        { user: targetUser },
        {
          actorTenantId: tenantA,
          actorOrganizationId: organizationA,
          actorFeatures: ['auth.users.edit'],
          actorOrganizations: [organizationA],
        },
      )
      deniedHarness.ctx.transactionalEm = deniedHarness.em
      deniedHarness.ctx.selectedOrganizationId = organizationB
      deniedHarness.ctx.organizationScope = {
        tenantId: tenantA,
        selectedId: organizationB,
        filterIds: [organizationB],
        allowedIds: [organizationA, organizationB],
      }
      await expect(
        updateUser.authorizeReplay!({ operation: 'undo', input: {}, ctx: deniedHarness.ctx, logEntry }),
      ).rejects.toMatchObject({ status: 403 })
    })
  })
})
