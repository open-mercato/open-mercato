/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

import '@open-mercato/core/modules/directory/commands/tenants'
import { asValue, createContainer, InjectionMode } from 'awilix'
import { CommandBus } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler, CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { evaluateCommandReplayAuthorization } from '@open-mercato/shared/lib/commands/replay-authorization'

const ACTOR_TENANT_ID = '11111111-1111-4111-8111-111111111111'
const TARGET_TENANT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ACTOR_ID = '22222222-2222-4222-8222-222222222222'

function makeContext(options: { isSuperAdmin?: boolean; systemActor?: boolean; withAuth?: boolean } = {}) {
  const isSuperAdmin = options.isSuperAdmin === true
  const de = {
    createOrmEntity: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      id: TARGET_TENANT_ID,
      ...data,
    })),
    emitCrudSideEffects: jest.fn(async () => undefined),
    markOrmEntityChange: jest.fn(),
    flushOrmEntityChanges: jest.fn(async () => undefined),
  }
  const tenantRow = {
    id: TARGET_TENANT_ID,
    name: 'Tenant A',
    isActive: true,
    deletedAt: new Date('2026-10-01T00:00:00.000Z'),
    updatedAt: new Date('2026-10-01T00:00:00.000Z'),
  }
  const em = {
    findOne: jest.fn(async () => tenantRow),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    fork: jest.fn(),
  }
  em.fork.mockReturnValue(em)
  const loadAcl = jest.fn(async () => ({
    isSuperAdmin,
    features: isSuperAdmin ? ['*'] : [],
    organizations: null,
  }))
  const rbacService = {
    loadAcl,
    loadAclWithEntityManager: loadAcl,
  }
  const ctx = {
    container: {
      hasRegistration: (key: string) => ['em', 'dataEngine', 'rbacService'].includes(key),
      resolve: (key: string) => {
        if (key === 'em') return em
        if (key === 'dataEngine') return de
        if (key === 'rbacService') return rbacService
        throw new Error(`Unexpected token: ${key}`)
      },
    },
    auth: options.withAuth === false
      ? null
      : {
          sub: ACTOR_ID,
          tenantId: ACTOR_TENANT_ID,
          orgId: null,
          isSuperAdmin,
        },
    systemActor: options.systemActor === true,
    organizationScope: null,
    selectedOrganizationId: null,
    organizationIds: null,
  } as unknown as CommandRuntimeContext

  return { ctx, em, de, rbacService }
}

describe('directory.tenants replay authorization', () => {
  const createHandler = commandRegistry.get('directory.tenants.create') as CommandHandler
  const deleteHandler = commandRegistry.get('directory.tenants.delete') as CommandHandler

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('declares requireSuperAdmin + tenantWide on both directory.tenants.create and directory.tenants.delete', () => {
    expect(createHandler.replayAuthorization).toEqual({
      requireSuperAdmin: true,
      tenantWide: true,
    })
    expect(deleteHandler.replayAuthorization).toEqual({
      requireSuperAdmin: true,
      tenantWide: true,
    })
    expect(typeof createHandler.authorizeReplay).toBe('function')
    expect(typeof deleteHandler.authorizeReplay).toBe('function')
  })

  it('rejects non-superadmin on create redo and delete undo via evaluator, authorizeReplay, and direct redo/undo', async () => {
    const { ctx, em, de, rbacService } = makeContext({ isSuperAdmin: false })
    const createLog: CommandUndoLogEntry = {
      id: 'log-create-tenant',
      commandId: 'directory.tenants.create',
      resourceId: TARGET_TENANT_ID,
      tenantId: ACTOR_TENANT_ID,
      commandPayload: {
        undo: {
          after: { id: TARGET_TENANT_ID, name: 'Tenant A', isActive: true, createdAt: null, updatedAt: null, deletedAt: null },
        },
      },
    }
    const deleteLog: CommandUndoLogEntry = {
      id: 'log-delete-tenant',
      commandId: 'directory.tenants.delete',
      resourceId: TARGET_TENANT_ID,
      tenantId: ACTOR_TENANT_ID,
      commandPayload: {
        undo: {
          before: { id: TARGET_TENANT_ID, name: 'Tenant A', isActive: true, createdAt: null, updatedAt: null, deletedAt: null },
        },
      },
    }

    const createEval = await evaluateCommandReplayAuthorization({
      handler: createHandler,
      operation: 'redo',
      logEntry: createLog,
      ctx,
      em,
      rbacService,
    })
    expect(createEval.allowed).toBe(false)
    expect(createEval.reason).toBe('superadmin_required')

    const deleteEval = await evaluateCommandReplayAuthorization({
      handler: deleteHandler,
      operation: 'undo',
      logEntry: deleteLog,
      ctx,
      em,
      rbacService,
    })
    expect(deleteEval.allowed).toBe(false)
    expect(deleteEval.reason).toBe('superadmin_required')

    await expect(
      createHandler.authorizeReplay!({ operation: 'redo', input: {}, ctx, logEntry: createLog }),
    ).rejects.toMatchObject({ status: 403 })
    await expect(
      createHandler.redo!({ input: {}, ctx, logEntry: createLog }),
    ).rejects.toMatchObject({ status: 403 })
    expect(de.createOrmEntity).not.toHaveBeenCalled()

    await expect(
      deleteHandler.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry: deleteLog }),
    ).rejects.toMatchObject({ status: 403 })
    await expect(
      deleteHandler.undo!({ input: {}, ctx, logEntry: deleteLog }),
    ).rejects.toMatchObject({ status: 403 })
  })

  it('allows superadmin and trusted systemActor without auth on create redo and delete undo', async () => {
    const createLog: CommandUndoLogEntry = {
      id: 'log-create-tenant',
      commandId: 'directory.tenants.create',
      resourceId: TARGET_TENANT_ID,
      tenantId: ACTOR_TENANT_ID,
      commandPayload: {
        undo: {
          after: { id: TARGET_TENANT_ID, name: 'Tenant A', isActive: true, createdAt: null, updatedAt: null, deletedAt: null },
        },
      },
    }
    const deleteLog: CommandUndoLogEntry = {
      id: 'log-delete-tenant',
      commandId: 'directory.tenants.delete',
      resourceId: TARGET_TENANT_ID,
      tenantId: ACTOR_TENANT_ID,
      commandPayload: {
        undo: {
          before: { id: TARGET_TENANT_ID, name: 'Tenant A', isActive: true, createdAt: null, updatedAt: null, deletedAt: null },
        },
      },
    }

    const superAdmin = makeContext({ isSuperAdmin: true })
    await expect(evaluateCommandReplayAuthorization({
      handler: createHandler,
      operation: 'redo',
      logEntry: createLog,
      ctx: superAdmin.ctx,
      em: superAdmin.em,
      rbacService: superAdmin.rbacService,
    })).resolves.toMatchObject({ allowed: true })
    await expect(
      createHandler.authorizeReplay!({ operation: 'redo', input: {}, ctx: superAdmin.ctx, logEntry: createLog }),
    ).resolves.toBeUndefined()
    await expect(
      deleteHandler.authorizeReplay!({ operation: 'undo', input: {}, ctx: superAdmin.ctx, logEntry: deleteLog }),
    ).resolves.toBeUndefined()

    const system = makeContext({ systemActor: true, withAuth: false })
    await expect(evaluateCommandReplayAuthorization({
      handler: deleteHandler,
      operation: 'undo',
      logEntry: deleteLog,
      ctx: system.ctx,
      em: system.em,
      rbacService: system.rbacService,
    })).resolves.toMatchObject({ allowed: true, reason: 'system_actor' })
    await expect(
      createHandler.authorizeReplay!({ operation: 'redo', input: {}, ctx: system.ctx, logEntry: createLog }),
    ).resolves.toBeUndefined()
    await expect(
      deleteHandler.undo!({ input: {}, ctx: system.ctx, logEntry: deleteLog }),
    ).resolves.toBeUndefined()
  })

  it('enforces 403 via real CommandBus for non-superadmin on directory.tenants.create redo and directory.tenants.delete undo/redo', async () => {
    const { ctx, em, de, rbacService } = makeContext({ isSuperAdmin: false })
    const deleteLog: CommandUndoLogEntry = {
      id: 'log-bus-delete-tenant',
      commandId: 'directory.tenants.delete',
      resourceId: TARGET_TENANT_ID,
      tenantId: ACTOR_TENANT_ID,
      commandPayload: {
        undo: {
          before: { id: TARGET_TENANT_ID, name: 'Tenant A', isActive: true, createdAt: null, updatedAt: null, deletedAt: null },
        },
      },
    }
    const createLog: CommandUndoLogEntry = {
      id: 'log-bus-create-tenant',
      commandId: 'directory.tenants.create',
      resourceId: TARGET_TENANT_ID,
      tenantId: ACTOR_TENANT_ID,
      commandPayload: {
        undo: {
          after: { id: TARGET_TENANT_ID, name: 'Tenant A', isActive: true, createdAt: null, updatedAt: null, deletedAt: null },
        },
      },
    }
    const actionLogService = {
      findByUndoToken: jest.fn(async () => deleteLog),
      claimForUndo: jest.fn(async () => true),
      releaseUndoClaim: jest.fn(async () => true),
      markUndone: jest.fn(async () => undefined),
      claimForRedo: jest.fn(async () => true),
      releaseRedoClaim: jest.fn(async () => true),
      log: jest.fn(async () => ({ id: 'log-new' })),
    }
    const busContainer = createContainer({ injectionMode: InjectionMode.CLASSIC })
    busContainer.register({
      em: asValue(em),
      dataEngine: asValue(de),
      rbacService: asValue(rbacService),
      actionLogService: asValue(actionLogService),
    })
    const busCtx: CommandRuntimeContext = {
      ...ctx,
      container: busContainer,
    }
    const bus = new CommandBus()

    await expect(
      bus.execute('directory.tenants.create', {
        input: { name: 'Tenant A' },
        ctx: busCtx,
        redoLogEntry: createLog,
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      bus.undo('undo-tenant-delete', busCtx),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      bus.execute('directory.tenants.delete', {
        input: { body: { id: TARGET_TENANT_ID }, query: {} },
        ctx: busCtx,
        redoLogEntry: deleteLog,
      }),
    ).rejects.toMatchObject({ status: 403 })

    expect(actionLogService.claimForUndo).not.toHaveBeenCalled()
    expect(actionLogService.claimForRedo).not.toHaveBeenCalled()
    expect(de.createOrmEntity).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })
})
