const mockEmitAuthEvent = jest.fn(async (_eventId: string, _payload: Record<string, unknown>, _options?: Record<string, unknown>) => undefined)

jest.mock('@open-mercato/core/modules/auth/events', () => ({
  emitAuthEvent: (eventId: string, payload: Record<string, unknown>, options?: Record<string, unknown>) =>
    mockEmitAuthEvent(eventId, payload, options),
}))

import '@open-mercato/core/modules/auth/commands/users'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { EntityManager } from '@mikro-orm/postgresql'
import { EmailChangeRequest, LoginToken, PasswordReset, Session, User } from '../../data/entities'

const USER_ID = '523e4567-e89b-12d3-a456-426614174901'
const ADMIN_ID = '523e4567-e89b-12d3-a456-426614174902'

function buildHarness() {
  const updateOrmEntity = jest.fn(async (opts: Parameters<DataEngine['updateOrmEntity']>[0]) => {
    const entity = {
      id: USER_ID,
      email: 'ada@example.com',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      passwordHash: null,
      name: 'Ada',
      isConfirmed: true,
      roles: [],
      acls: [],
    } as unknown as User

    await (opts.apply as (current: User) => Promise<void> | void)(entity)
    return entity
  }) as DataEngine['updateOrmEntity']

  const dataEngine: Pick<DataEngine, 'updateOrmEntity' | 'setCustomFields' | 'emitOrmEntityEvent' | 'markOrmEntityChange' | 'flushOrmEntityChanges'> = {
    updateOrmEntity,
    setCustomFields: jest.fn(async () => undefined) as DataEngine['setCustomFields'],
    emitOrmEntityEvent: (async () => undefined) as DataEngine['emitOrmEntityEvent'],
    markOrmEntityChange: jest.fn() as never,
    flushOrmEntityChanges: (async () => undefined) as DataEngine['flushOrmEntityChanges'],
  }

  const em = {
    find: async () => [],
    begin: async () => undefined,
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
    remove: () => undefined,
    persist: () => undefined,
    flush: async () => undefined,
    nativeDelete: jest.fn(async () => 0),
    create: (_entity: unknown, data: unknown) => data,
    findOne: async (entity: unknown, where: Record<string, unknown>) => (entity === User && !where?.$or
      ? {
          id: USER_ID,
          email: 'ada@example.com',
          organizationId: 'org-1',
          tenantId: 'tenant-1',
          deletedAt: null,
        }
      : null),
  } as unknown as EntityManager

  const container = {
    resolve: (token: string) => {
      switch (token) {
        case 'dataEngine':
          return dataEngine
        case 'em':
          return em
        case 'rbacService':
          return { invalidateUserCache: jest.fn(async () => {}) }
        case 'cache':
          return { deleteByTags: jest.fn(async () => {}) }
        default:
          throw new Error(`Unexpected dependency: ${token}`)
      }
    },
  }

  return { container }
}

function buildContext(actorId: string | null, options: { systemActor?: boolean } = {}): CommandRuntimeContext {
  const { container } = buildHarness()
  return {
    container: container as never,
    auth: actorId ? ({ sub: actorId, tenantId: 'tenant-1', orgId: null } as never) : (null as never),
    systemActor: options.systemActor,
    organizationScope: null,
    selectedOrganizationId: null,
    organizationIds: null,
    request: undefined as never,
  }
}

function getUpdateHandler(): CommandHandler {
  const handler = commandRegistry.get<Record<string, unknown>, unknown>('auth.users.update') as CommandHandler
  expect(handler).toBeDefined()
  return handler
}

const passwordChangedEventOptions = { persistent: true, tenantId: 'tenant-1', organizationId: 'org-1' }

describe('auth.users.update — auth.password.changed event', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('reports changedBy self when the actor updates their own password', async () => {
    await getUpdateHandler().execute({ id: USER_ID, password: 'New-Passw0rd!' }, buildContext(USER_ID))

    expect(mockEmitAuthEvent).toHaveBeenCalledWith('auth.password.changed', {
      id: USER_ID,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      changedBy: 'self',
      changedById: USER_ID,
      at: expect.any(String),
    }, passwordChangedEventOptions)
  })

  it('reports changedBy admin when another user sets the password', async () => {
    await getUpdateHandler().execute({ id: USER_ID, password: 'New-Passw0rd!' }, buildContext(ADMIN_ID))

    expect(mockEmitAuthEvent).toHaveBeenCalledWith(
      'auth.password.changed',
      expect.objectContaining({ id: USER_ID, changedBy: 'admin', changedById: ADMIN_ID }),
      passwordChangedEventOptions,
    )
  })

  it('reports changedBy system when the command runs without an auth context', async () => {
    await getUpdateHandler().execute({ id: USER_ID, password: 'New-Passw0rd!' }, buildContext(null))

    expect(mockEmitAuthEvent).toHaveBeenCalledWith(
      'auth.password.changed',
      expect.objectContaining({ id: USER_ID, changedBy: 'system', changedById: null }),
      passwordChangedEventOptions,
    )
  })

  it('reports changedBy system for internal automation even when an actor is present', async () => {
    await getUpdateHandler().execute({ id: USER_ID, password: 'New-Passw0rd!' }, buildContext(ADMIN_ID, { systemActor: true }))

    expect(mockEmitAuthEvent).toHaveBeenCalledWith(
      'auth.password.changed',
      expect.objectContaining({ id: USER_ID, changedBy: 'system', changedById: ADMIN_ID }),
      passwordChangedEventOptions,
    )
  })

  it('identifies the user by id only, keeping the email out of the durable payload', async () => {
    await getUpdateHandler().execute({ id: USER_ID, password: 'New-Passw0rd!' }, buildContext(USER_ID))

    expect(mockEmitAuthEvent).toHaveBeenCalledTimes(1)
    const payload = mockEmitAuthEvent.mock.calls[0]?.[1] as Record<string, unknown>
    expect(payload).not.toHaveProperty('email')
    expect(JSON.stringify(payload)).not.toContain('ada@example.com')
  })

  it('does not emit when the update carries no password', async () => {
    await getUpdateHandler().execute({ id: USER_ID, name: 'Ada Lovelace' }, buildContext(ADMIN_ID))

    expect(mockEmitAuthEvent).not.toHaveBeenCalled()
  })

  it('completes the update even when the event bus rejects', async () => {
    mockEmitAuthEvent.mockRejectedValueOnce(new Error('event bus down'))

    await expect(
      getUpdateHandler().execute({ id: USER_ID, password: 'New-Passw0rd!' }, buildContext(USER_ID)),
    ).resolves.toBeDefined()
  })
})

describe('auth.users.update — credential revocation', () => {
  beforeEach(() => jest.clearAllMocks())

  it.each([{ password: 'New-Passw0rd!' }, { email: 'changed@example.com' }])(
    'deletes sessions and unused reset credentials before committing a credential change',
    async (changes) => {
      const ctx = buildContext(ADMIN_ID)
      const em = ctx.container.resolve('em') as EntityManager
      await getUpdateHandler().execute({ id: USER_ID, ...changes }, ctx)
      expect(em.nativeDelete).toHaveBeenNthCalledWith(1, Session, { user: USER_ID })
      expect(em.nativeDelete).toHaveBeenNthCalledWith(2, PasswordReset, { user: USER_ID, usedAt: null })
      expect(em.nativeDelete).toHaveBeenNthCalledWith(3, LoginToken, { user: USER_ID, usedAt: null })
      expect(em.nativeDelete).toHaveBeenNthCalledWith(4, EmailChangeRequest, { user: USER_ID, usedAt: null })
      expect(jest.mocked(em.nativeDelete).mock.invocationCallOrder[3]).toBeLessThan(jest.mocked(em.commit).mock.invocationCallOrder[0])
    },
  )

  it.each([{ name: 'Ada Lovelace' }, { email: 'ada@example.com' }])('preserves credentials when they do not change', async (changes) => {
    const ctx = buildContext(USER_ID)
    const em = ctx.container.resolve('em') as EntityManager
    await getUpdateHandler().execute({ id: USER_ID, ...changes }, ctx)
    expect(em.nativeDelete).not.toHaveBeenCalled()
  })

  it('rolls the transaction back if session revocation fails', async () => {
    const ctx = buildContext(USER_ID)
    const em = ctx.container.resolve('em') as EntityManager
    jest.mocked(em.nativeDelete).mockRejectedValueOnce(new Error('revocation unavailable'))
    await expect(getUpdateHandler().execute({ id: USER_ID, email: 'changed@example.com' }, ctx)).rejects.toThrow('revocation unavailable')
    expect(em.rollback).toHaveBeenCalled()
    expect(em.commit).not.toHaveBeenCalled()
  })
})
