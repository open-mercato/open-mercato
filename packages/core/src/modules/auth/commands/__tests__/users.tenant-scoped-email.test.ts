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

jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/core/modules/auth/emails/InviteUserEmail', () => ({
  __esModule: true,
  default: jest.fn(() => '<email />'),
}))

const mockFindOneWithDecryption = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn((...args: unknown[]) => mockFindOneWithDecryption(...args)),
  findWithDecryption: jest.fn(async () => []),
}))

import '@open-mercato/core/modules/auth/commands/users'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { User } from '@open-mercato/core/modules/auth/data/entities'

const orgId = 'e0e0e0e0-e0e0-4e0e-8e0e-e0e0e0e0e0e0'
const tenantId = 'a0a0a0a0-a0a0-4a0a-8a0a-a0a0a0a0a0a0'
const targetUserId = 'b0b0b0b0-b0b0-4b0b-8b0b-b0b0b0b0b0b0'

function buildContext() {
  const createdUser = {
    id: 'c0c0c0c0-c0c0-4c0c-8c0c-c0c0c0c0c0c0',
    email: 'new-user@example.com',
    emailHash: 'hash',
    passwordHash: 'pw',
    isConfirmed: true,
    organizationId: orgId,
    tenantId,
    name: null,
  } as unknown as User

  const em: any = {
    findOne: jest.fn(async () => null),
    find: jest.fn(async () => []),
    create: jest.fn((_entity: unknown, data: unknown) => data),
    flush: jest.fn(async () => undefined),
    remove: jest.fn(function remove(this: any) { return this }),
    persist: jest.fn(function persist(this: any) { return this }),
    nativeDelete: jest.fn(async () => 0),
    fork: jest.fn(() => em),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
  }

  const dataEngine = {
    createOrmEntity: jest.fn(async () => createdUser) as any,
    setCustomFields: jest.fn(async () => undefined) as DataEngine['setCustomFields'],
    emitOrmEntityEvent: (async () => undefined) as DataEngine['emitOrmEntityEvent'],
    markOrmEntityChange: jest.fn() as any,
    flushOrmEntityChanges: (async () => undefined) as DataEngine['flushOrmEntityChanges'],
  }

  const container = {
    resolve: (token: string) => {
      switch (token) {
        case 'dataEngine': return dataEngine
        case 'em': return em
        case 'rbacService': return {
          invalidateUserCache: jest.fn(async () => {}),
          loadAcl: jest.fn(async () => ({ isSuperAdmin: false, features: [], organizations: null })),
          loadAclWithEntityManager: jest.fn(async () => ({ isSuperAdmin: true, features: ['*'], organizations: null })),
          userHasAllFeaturesWithEntityManager: jest.fn(async () => true),
        }
        case 'cache': return { deleteByTags: jest.fn(async () => {}) }
        case 'notificationService': return { create: jest.fn(async () => ({})) }
        default: throw new Error(`Unexpected dependency: ${token}`)
      }
    },
  }

  const ctx: CommandRuntimeContext = {
    container: container as any,
    auth: { sub: 'd0d0d0d0-d0d0-4d0d-8d0d-d0d0d0d0d0d0', tenantId, orgId } as any,
    organizationScope: null,
    selectedOrganizationId: null,
    organizationIds: null,
    request: undefined as any,
  }

  return { em, dataEngine, ctx }
}

// Returns the where clause of the User duplicate-email lookup (the call carrying `$or`),
// distinguishing it from the plain existing-user lookup the update path also performs.
function findDuplicateCheckWhere(): Record<string, unknown> | undefined {
  const call = mockFindOneWithDecryption.mock.calls.find(
    (args) => args[1] === User && (args[2] as { $or?: unknown })?.$or !== undefined,
  )
  return call?.[2] as Record<string, unknown> | undefined
}

describe('auth.users.create — email uniqueness is scoped to the org tenant (#2934)', () => {
  const handler = commandRegistry.get<Record<string, unknown>, { user: User }>('auth.users.create') as CommandHandler<Record<string, unknown>, { user: User }>

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('scopes the duplicate-email check to the target tenant and allows the create when no same-tenant match exists', async () => {
    const { dataEngine, ctx } = buildContext()
    mockFindOneWithDecryption
      .mockResolvedValueOnce({ id: orgId, tenant: { id: tenantId } }) // organization lookup
      .mockResolvedValueOnce(null) // duplicate check: no live user with this email in this tenant

    await handler.execute({
      email: 'new-user@example.com',
      password: 'StrongSecret123!',
      organizationId: orgId,
    }, ctx)

    const where = findDuplicateCheckWhere()
    expect(where).toBeDefined()
    // The defect: the check used to run globally ({ tenantId: null }). It must now be scoped
    // to the org's tenant so an identical email in another tenant is invisible to it.
    expect(where).toMatchObject({ tenantId, deletedAt: null })
    expect(where!.$or).toBeDefined()
    expect(dataEngine.createOrmEntity).toHaveBeenCalledTimes(1)
  })

  it('still rejects a duplicate email that already exists within the same tenant', async () => {
    const { ctx } = buildContext()
    mockFindOneWithDecryption
      .mockResolvedValueOnce({ id: orgId, tenant: { id: tenantId } }) // organization lookup
      .mockResolvedValueOnce({ id: 'existing-same-tenant', tenantId, email: 'dup@example.com' }) // same-tenant duplicate

    await expect(handler.execute({
      email: 'dup@example.com',
      password: 'StrongSecret123!',
      organizationId: orgId,
    }, ctx)).rejects.toMatchObject({ status: 400 })

    expect(findDuplicateCheckWhere()).toMatchObject({ tenantId })
  })

  it.each([
    `system+communication_channels@${tenantId}.local`,
    `employee@${tenantId}.local`,
    'system+anything@custom.local',
    'principal+wf+org@agent.internal',
  ])('refuses reserved internal email %s on user create (#13873)', async (reservedEmail) => {
    const { dataEngine, ctx } = buildContext()
    mockFindOneWithDecryption.mockResolvedValueOnce({ id: orgId, tenant: { id: tenantId } })

    await expect(handler.execute({
      email: reservedEmail,
      password: 'StrongSecret123!',
      organizationId: orgId,
    }, ctx)).rejects.toMatchObject({ status: 400 })

    expect(dataEngine.createOrmEntity).not.toHaveBeenCalled()
  })
})

describe('auth.users.update — email uniqueness is scoped to the user tenant (#2934)', () => {
  const handler = commandRegistry.get<Record<string, unknown>, User>('auth.users.update') as CommandHandler<Record<string, unknown>, User>

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('scopes the duplicate-email check to the user existing tenant when the organization is unchanged', async () => {
    const { ctx } = buildContext()
    mockFindOneWithDecryption.mockImplementation(async (
      _em: unknown,
      entity: unknown,
      where: { id?: unknown; tenantId?: unknown; $or?: unknown },
    ) => {
      if (entity !== User) return null
      if (where.id === targetUserId) {
        return { id: targetUserId, tenantId, organizationId: orgId, deletedAt: null, email: 'current@example.com' }
      }
      if (where.$or !== undefined && where.tenantId === tenantId) {
        return { id: 'someone-else', tenantId, email: 'dup@example.com' }
      }
      return null
    })

    await expect(handler.execute({
      id: targetUserId,
      email: 'dup@example.com',
    }, ctx)).rejects.toMatchObject({ status: 400 })

    const where = findDuplicateCheckWhere()
    expect(where).toBeDefined()
    expect(where).toMatchObject({ tenantId, id: { $ne: targetUserId } })
  })

  it.each([
    `system+communication_channels@${tenantId}.local`,
    `employee@${tenantId}.local`,
    'system@foo.local',
    'agent+task@agent.internal',
  ])('refuses reserved internal email %s on user update (#13873)', async (reservedEmail) => {
    const { ctx } = buildContext()
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: { id?: unknown }) => {
      if (entity === User && where.id === targetUserId) {
        return { id: targetUserId, tenantId, organizationId: orgId, deletedAt: null, email: 'current@example.com', kind: 'human' }
      }
      return null
    })

    await expect(handler.execute({
      id: targetUserId,
      email: reservedEmail,
    }, ctx)).rejects.toMatchObject({ status: 400 })
  })

  it('refuses restoring a reserved internal email on auth.users.update undo (#13873)', async () => {
    const { ctx } = buildContext()
    const undo = handler.undo
    expect(undo).toBeDefined()

    await expect(undo!({
      input: { id: targetUserId, email: 'normal@example.com' },
      ctx,
      logEntry: {
        commandPayload: {
          undo: {
            before: {
              id: targetUserId,
              email: `system+communication_channels@${tenantId}.local`,
              organizationId: orgId,
              tenantId,
              name: 'Squatter',
              isConfirmed: true,
              timezone: null,
              roles: [],
              acls: [],
            },
          },
        },
      },
    } as any)).rejects.toMatchObject({ status: 400 })
  })
})

describe('auth.users.delete undo — reserved email protection (#13873)', () => {
  const deleteHandler = commandRegistry.get<Record<string, unknown>, User>('auth.users.delete') as CommandHandler<Record<string, unknown>, User>

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('refuses resurrecting a deleted human user with a reserved internal email on undo', async () => {
    const { ctx, em, dataEngine } = buildContext()
    em.transactional = jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(em))
    ctx.auth = { ...ctx.auth, isSuperAdmin: true } as any
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === User) return null
      return { id: orgId, tenant: { id: tenantId }, deletedAt: null }
    })

    const undo = deleteHandler.undo
    expect(undo).toBeDefined()

    await expect(undo!({
      input: { query: { id: targetUserId } },
      ctx,
      logEntry: {
        id: 'log-1',
        tenantId,
        organizationId: orgId,
        actorUserId: ctx.auth?.sub,
        commandPayload: {
          undo: {
            before: {
              id: targetUserId,
              email: `system+communication_channels@${tenantId}.local`,
              organizationId: orgId,
              tenantId,
              name: 'Squatter',
              isConfirmed: true,
              timezone: null,
              roles: [],
              acls: [],
            },
          },
        },
      },
    } as any)).rejects.toMatchObject({ status: 400 })

    expect(dataEngine.createOrmEntity).not.toHaveBeenCalled()
  })
})
