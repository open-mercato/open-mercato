/** @jest-environment node */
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

const translate = jest.fn((key: string, fallback?: string) => fallback ?? key)
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate }),
}))

jest.mock('@open-mercato/shared/lib/commands/customFieldSnapshots', () => ({
  loadCustomFieldSnapshot: jest.fn(async () => ({})),
  buildCustomFieldResetMap: jest.fn(() => ({})),
  diffCustomFieldChanges: jest.fn(() => ({})),
}))

import '@open-mercato/core/modules/auth/commands/roles'
import type { Module } from '@open-mercato/shared/modules/registry'
import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { Role } from '@open-mercato/core/modules/auth/data/entities'
import type { CommandHandler, CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'

const GLOBAL_MODULES_KEY = '__openMercatoModulesRegistry__'
const GLOBAL_SNAPSHOT_KEY = '__openMercatoModulesRegistrySnapshot__'

const roleId = '11111111-1111-4111-8111-111111111111'
const tenantA = '22222222-2222-4222-8222-222222222222'
const tenantB = '33333333-3333-4333-8333-333333333333'

const enabledModules: Module[] = [
  {
    id: 'warranty_claims',
    setup: {
      defaultRoleFeatures: {
        admin: ['warranty_claims.*'],
        owner: ['warranty_claims.claim.delete'],
        employee: ['warranty_claims.claim.view'],
      },
    },
  },
  {
    id: 'communication_channels',
    setup: {
      defaultRoleFeatures: {
        manager: ['communication_channels.manage'],
      },
    },
  },
  {
    id: 'wms',
    setup: {
      defaultRoleFeatures: {
        operator: ['wms.view'],
        supervisor: ['wms.manage_inventory'],
      },
    },
  },
]

function clearRegisteredModules() {
  const scope = globalThis as Record<string, unknown>
  scope[GLOBAL_MODULES_KEY] = null
  scope[GLOBAL_SNAPSHOT_KEY] = null
}

function makeCtx(
  dataEngine: Record<string, unknown>,
  em: Record<string, unknown>,
  options: { isSuperAdmin?: boolean } = {},
): CommandRuntimeContext {
  const isSuperAdmin = options.isSuperAdmin ?? false
  const txEm: Record<string, unknown> = {
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
    flush: jest.fn(async () => undefined),
    find: jest.fn(async () => []),
    findOne: jest.fn(async () => null),
    count: jest.fn(async () => 0),
    nativeDelete: jest.fn(async () => 0),
    create: jest.fn((_entity: unknown, data: unknown) => data),
    persist: jest.fn(),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    ...em,
  }
  const rbacService = {
    userHasAllFeatures: jest.fn(async () => true),
    userHasAllFeaturesWithEntityManager: jest.fn(async () => true),
    loadAcl: jest.fn(async () => ({
      isSuperAdmin,
      features: isSuperAdmin ? ['*'] : ['auth.roles.manage', 'auth.roles.view', 'auth.users.view', 'auth.users.edit'],
      organizations: null,
    })),
    loadAclWithEntityManager: jest.fn(async () => ({
      isSuperAdmin,
      features: isSuperAdmin ? ['*'] : ['auth.roles.manage', 'auth.roles.view', 'auth.users.view', 'auth.users.edit'],
      organizations: null,
    })),
  }
  return {
    container: {
      resolve: (token: string) => {
        if (token === 'dataEngine') return dataEngine
        if (token === 'em') return txEm
        if (token === 'rbacService') return rbacService
        throw new Error(`Unexpected token: ${token}`)
      },
    } as CommandRuntimeContext['container'],
    auth: { sub: 'actor-1', tenantId: tenantA, orgId: null, isSuperAdmin } as CommandRuntimeContext['auth'],
    organizationScope: null,
    selectedOrganizationId: null,
    organizationIds: null,
  }
}

describe('auth.roles reserved module-declared role names (#13885)', () => {
  const createHandler = commandRegistry.get<Record<string, unknown>, Role>('auth.roles.create') as CommandHandler<Record<string, unknown>, Role>
  const updateHandler = commandRegistry.get<Record<string, unknown>, Role>('auth.roles.update') as CommandHandler<Record<string, unknown>, Role>
  const deleteHandler = commandRegistry.get<{ body?: Record<string, unknown>; query?: Record<string, unknown> }, Role>('auth.roles.delete') as CommandHandler<{ body?: Record<string, unknown>; query?: Record<string, unknown> }, Role>

  beforeEach(() => {
    jest.clearAllMocks()
    registerModules(enabledModules)
  })

  afterEach(() => {
    clearRegisteredModules()
  })

  it.each([
    'owner',
    'Owner',
    '  OWNER  ',
    'manager',
    'Manager',
    'employee',
    'Employee',
    'operator',
    'supervisor',
    'admin',
    'superadmin',
  ])('rejects creating a custom role named %j when declared by enabled modules', async (reservedName) => {
    const createOrmEntity = jest.fn()
    const ctx = makeCtx({ createOrmEntity, markOrmEntityChange: jest.fn() }, {})

    await expect(createHandler.execute({ name: reservedName }, ctx)).rejects.toMatchObject<Partial<CrudHttpError>>({
      status: 400,
      body: {
        error: 'Role name is reserved',
        fieldErrors: { name: 'Role name is reserved' },
        details: [{ path: ['name'], message: 'Role name is reserved', code: 'reserved', origin: 'validation' }],
      },
    })

    expect(createOrmEntity).not.toHaveBeenCalled()
    expect(translate).toHaveBeenCalledWith('auth.roles.errors.nameReserved', 'Role name is reserved')
  })

  it('allows creating a custom role with a non-reserved name', async () => {
    const created = { id: roleId, name: 'Warranty Desk Lead', tenantId: tenantA } as Role
    const createOrmEntity = jest.fn(async () => created)
    const ctx = makeCtx({ createOrmEntity, markOrmEntityChange: jest.fn() }, {})

    await expect(createHandler.execute({ name: 'Warranty Desk Lead' }, ctx)).resolves.toBe(created)
    expect(createOrmEntity).toHaveBeenCalledWith({
      entity: Role,
      data: { name: 'Warranty Desk Lead', tenantId: tenantA },
    })
  })

  it('does not reserve a role name when the module declaring it is disabled', async () => {
    registerModules(enabledModules.filter((mod) => mod.id !== 'warranty_claims'))
    const created = { id: roleId, name: 'owner', tenantId: tenantA } as Role
    const createOrmEntity = jest.fn(async () => created)
    const ctx = makeCtx({ createOrmEntity, markOrmEntityChange: jest.fn() }, {})

    await expect(createHandler.execute({ name: 'owner' }, ctx)).resolves.toBe(created)
  })

  it.each(['owner', 'Owner', '  MANAGER  ', 'employee', 'operator', 'supervisor'])(
    'rejects renaming a custom role to module-declared reserved name %j',
    async (reservedName) => {
      const existing = { id: roleId, name: 'Custom Role', tenantId: tenantA, seededKey: null, deletedAt: null } as unknown as Role
      const updateOrmEntity = jest.fn()
      const ctx = makeCtx({ updateOrmEntity, markOrmEntityChange: jest.fn() }, {
        findOne: jest.fn(async () => existing),
      })

      await expect(updateHandler.execute({ id: roleId, name: reservedName }, ctx)).rejects.toMatchObject<Partial<CrudHttpError>>({
        status: 400,
        body: { error: 'Role name is reserved' },
      })
      expect(updateOrmEntity).not.toHaveBeenCalled()
    },
  )

  it('allows renaming a seeded role back to its own seededKey while refusing other reserved names', async () => {
    const seededEmployee = {
      id: roleId,
      name: 'Staff Member',
      tenantId: tenantA,
      seededKey: 'employee',
      deletedAt: null,
    } as unknown as Role
    const updateOrmEntity = jest.fn(async ({ apply }: { apply: (entity: Role) => void }) => {
      const copy = { ...seededEmployee } as Role
      apply(copy)
      return copy
    })
    const ctx = makeCtx({ updateOrmEntity, markOrmEntityChange: jest.fn() }, {
      findOne: jest.fn(async () => seededEmployee),
    })

    await expect(updateHandler.execute({ id: roleId, name: 'employee' }, ctx)).resolves.toMatchObject({
      id: roleId,
      name: 'employee',
    })
    await expect(updateHandler.execute({ id: roleId, name: 'owner' }, ctx)).rejects.toMatchObject<Partial<CrudHttpError>>({
      status: 400,
      body: { error: 'Role name is reserved' },
    })
  })

  it('blocks moving a seeded system role to another tenant', async () => {
    const seededRole = {
      id: roleId,
      name: 'employee',
      tenantId: tenantA,
      seededKey: 'employee',
      deletedAt: null,
    } as unknown as Role
    const updateOrmEntity = jest.fn()
    const ctx = makeCtx(
      { updateOrmEntity, markOrmEntityChange: jest.fn() },
      { findOne: jest.fn(async () => seededRole) },
      { isSuperAdmin: true },
    )

    await expect(updateHandler.execute({ id: roleId, tenantId: tenantB }, ctx)).rejects.toMatchObject<Partial<CrudHttpError>>({
      status: 400,
      body: { error: 'Seeded system roles cannot be moved to another tenant' },
    })
    expect(updateOrmEntity).not.toHaveBeenCalled()
  })

  it('blocks create redo for a historical unseeded role whose name is now reserved', async () => {
    const createOrmEntity = jest.fn()
    const ctx = makeCtx({ createOrmEntity, markOrmEntityChange: jest.fn() }, {})
    const logEntry = {
      id: 'log-redo-1',
      resourceId: roleId,
      tenantId: tenantA,
      commandPayload: {
        undo: {
          after: { id: roleId, name: 'owner', tenantId: tenantA, acls: [] },
        },
      },
    } as unknown as CommandUndoLogEntry

    await expect(createHandler.redo!({ input: { name: 'owner' }, logEntry, ctx })).rejects.toMatchObject<Partial<CrudHttpError>>({
      status: 400,
      body: { error: 'Role name is reserved' },
    })
    expect(createOrmEntity).not.toHaveBeenCalled()
  })

  it('blocks update undo that would rename an unseeded role back to a reserved name', async () => {
    const liveRole = { id: roleId, name: 'Renamed Custom', tenantId: tenantA, seededKey: null, deletedAt: null } as unknown as Role
    const updateOrmEntity = jest.fn()
    const ctx = makeCtx(
      { updateOrmEntity, markOrmEntityChange: jest.fn() },
      {
        findOne: jest.fn(async (entity: unknown) => (entity === Role ? liveRole : null)),
      },
    )
    const logEntry = {
      id: 'log-update-undo-1',
      resourceId: roleId,
      tenantId: tenantA,
      commandPayload: {
        __redoInput: { id: roleId, name: 'Renamed Custom' },
        undo: {
          before: { id: roleId, name: 'owner', tenantId: tenantA, acls: [] },
          after: { id: roleId, name: 'Renamed Custom', tenantId: tenantA, acls: [] },
        },
      },
    } as unknown as CommandUndoLogEntry

    await expect(updateHandler.undo!({ input: undefined, logEntry, ctx })).rejects.toMatchObject<Partial<CrudHttpError>>({
      status: 400,
      body: { error: 'Role name is reserved' },
    })
    expect(updateOrmEntity).not.toHaveBeenCalled()
  })

  it('blocks delete undo that would resurrect an unseeded role with a reserved name', async () => {
    const createOrmEntity = jest.fn()
    const ctx = makeCtx(
      { createOrmEntity, markOrmEntityChange: jest.fn() },
      {
        findOne: jest.fn(async () => null),
      },
    )
    const logEntry = {
      id: 'log-delete-undo-1',
      resourceId: roleId,
      tenantId: tenantA,
      commandPayload: {
        undo: {
          before: { id: roleId, name: 'manager', tenantId: tenantA, acls: [] },
        },
      },
    } as unknown as CommandUndoLogEntry

    await expect(deleteHandler.undo!({ input: undefined, logEntry, ctx })).rejects.toMatchObject<Partial<CrudHttpError>>({
      status: 400,
      body: { error: 'Role name is reserved' },
    })
    expect(createOrmEntity).not.toHaveBeenCalled()
  })
})
