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

import { LockMode } from '@mikro-orm/core'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import { Role, RoleAcl, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import {
  findApiKeyIdsReferencingRoles,
  lockLateAuthorizationApiKeyRows,
  lockRoleWriterAuthorizationState,
} from '@open-mercato/core/modules/auth/lib/authorizationStateLocks'
import { lockReplayAuthorizationState } from '@open-mercato/core/modules/auth/lib/commandReplay'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { registerEntityIds, getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import type { EntityIds } from '@open-mercato/shared/lib/encryption/entityIds'

function withTransactionMethods<T extends object>(em: T): T & {
  begin: jest.Mock
  commit: jest.Mock
  rollback: jest.Mock
  flush: jest.Mock
  isInTransaction: () => boolean
} {
  let inTransaction = false
  return Object.assign(em, {
    begin: jest.fn(async () => { inTransaction = true }),
    commit: jest.fn(async () => { inTransaction = false }),
    rollback: jest.fn(async () => { inTransaction = false }),
    flush: jest.fn(async () => undefined),
    isInTransaction: () => inTransaction,
  })
}

async function inTransaction(em: object, phase: () => Promise<void>): Promise<void> {
  await withAtomicFlush(em as never, [phase], { transaction: true })
}

type LockQueryOptions = { lockMode?: LockMode }
type LockWhere = { id?: string | { $in?: string[] }; $and?: unknown; $or?: unknown }

function lockedIds(where: LockWhere): string {
  if (typeof where?.id === 'string') return where.id
  return (where?.id?.$in ?? []).join(',')
}

function entityLabel(entity: unknown): string {
  if (entity === ApiKey) return 'key'
  if (entity === Role) return 'role'
  if (entity === User) return 'user'
  if (entity === Tenant) return 'tenant'
  if (entity === Organization) return 'organization'
  if (entity === UserRole) return 'user-role'
  if (entity === UserAcl) return 'user-acl'
  if (entity === RoleAcl) return 'role-acl'
  return 'unknown'
}

function isReferenceScan(entity: unknown, where: LockWhere, options?: LockQueryOptions): boolean {
  return entity === ApiKey && Array.isArray(where?.$and) && !options?.lockMode
}

describe('authorization state lock ordering', () => {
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

  it('locks referencing API-key parents before role parents with one ordered query per kind', async () => {
    const lockOrder: string[] = []
    const em = withTransactionMethods({
      find: jest.fn(async (entity: unknown, where: LockWhere, options?: LockQueryOptions) => {
        if (options?.lockMode === LockMode.PESSIMISTIC_WRITE) {
          lockOrder.push(`${entityLabel(entity)}:${lockedIds(where)}`)
          const ids = typeof where.id === 'object' ? where.id.$in ?? [] : []
          return ids.map((id) => ({ id }))
        }
        if (isReferenceScan(entity, where, options)) return [{ id: 'key-b' }, { id: 'key-a' }]
        return []
      }),
      findOne: jest.fn(async () => null),
    })

    await lockRoleWriterAuthorizationState(em as never, ['role-b', 'role-a', 'role-b'])

    expect(lockOrder).toEqual([
      'key:key-a,key-b',
      'role:role-a,role-b',
      'role-acl:',
    ])
    expect(em.findOne).not.toHaveBeenCalled()
    expect(em.find).toHaveBeenCalledWith(
      ApiKey,
      {
        deletedAt: null,
        $and: [
          {
            $or: [
              { rolesJson: { $contains: ['role-a'] } },
              { rolesJson: { $contains: ['role-b'] } },
            ],
          },
          { $or: [{ expiresAt: null }, { expiresAt: { $gt: expect.any(Date) } }] },
        ],
      },
      { orderBy: { id: 'ASC' } },
    )
    expect(em.find).toHaveBeenCalledWith(
      Role,
      { id: { $in: ['role-a', 'role-b'] } },
      { lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'ASC' }, refresh: true },
    )
  })

  it('locks an API-key actor before every role referenced by rolesJson', async () => {
    const lockOrder: string[] = []
    const em = withTransactionMethods({
      find: jest.fn(async (entity: unknown, where: LockWhere, options?: LockQueryOptions) => {
        if (options?.lockMode === LockMode.PESSIMISTIC_WRITE) {
          lockOrder.push(`${entityLabel(entity)}:${lockedIds(where)}`)
        }
        if (entity === ApiKey && typeof where?.id === 'object') {
          return [{ id: 'key-actor', rolesJson: ['role-b', 'role-a'] }]
        }
        return []
      }),
      findOne: jest.fn(async (entity: unknown, where: LockWhere, options?: LockQueryOptions) => {
        if (options?.lockMode === LockMode.PESSIMISTIC_WRITE) {
          lockOrder.push(`${entityLabel(entity)}:${lockedIds(where)}`)
        }
        return { id: where.id }
      }),
    })

    await inTransaction(em, () => lockReplayAuthorizationState(
      em as never,
      { auth: { sub: 'api_key:key-actor', tenantId: 'tenant-1', orgId: null } },
      {},
    ))

    expect(lockOrder).toEqual([
      'key:key-actor',
      'role:role-a,role-b',
      'tenant:tenant-1',
      'organization:',
      'role-acl:',
    ])
    expect(em.findOne).toHaveBeenCalledWith(
      Tenant,
      { id: 'tenant-1' },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
    )
    expect(em.find).toHaveBeenCalledWith(
      Organization,
      { tenant: 'tenant-1', deletedAt: null },
      {
        lockMode: LockMode.PESSIMISTIC_WRITE,
        orderBy: { id: 'ASC' },
        refresh: true,
      },
    )
  })

  it('locks the delegated key owner and its ACL before replay authorization', async () => {
    const lockOrder: string[] = []
    const em = withTransactionMethods({
      find: jest.fn(async (entity: unknown, where: LockWhere, options?: LockQueryOptions) => {
        if (options?.lockMode === LockMode.PESSIMISTIC_WRITE) {
          lockOrder.push(`${entityLabel(entity)}:${lockedIds(where)}`)
        }
        if (entity === ApiKey && typeof where.id === 'object') {
          return [{ id: 'key-actor', rolesJson: ['role-a'], sessionUserId: 'owner-1' }]
        }
        return []
      }),
      findOne: jest.fn(async () => null),
    })
    await inTransaction(em, () => lockReplayAuthorizationState(
      em as never,
      { auth: { sub: 'api_key:key-actor', tenantId: null, orgId: null } },
      {},
    ))
    expect(lockOrder).toEqual([
      'key:key-actor', 'user:owner-1', 'role:role-a', 'user-role:', 'user-acl:', 'role-acl:',
    ])
    expect(em.find).toHaveBeenCalledWith(UserAcl, { user: { $in: ['owner-1'] } }, expect.objectContaining({
      lockMode: LockMode.PESSIMISTIC_WRITE,
    }))
  })

  it('locks the actingUserId owner and its ACL before replay authorization (#13909)', async () => {
    const lockOrder: string[] = []
    const em = withTransactionMethods({
      find: jest.fn(async (entity: unknown, where: LockWhere, options?: LockQueryOptions) => {
        if (options?.lockMode === LockMode.PESSIMISTIC_WRITE) {
          lockOrder.push(`${entityLabel(entity)}:${lockedIds(where)}`)
        }
        if (entity === ApiKey && typeof where.id === 'object') {
          return [{ id: 'key-acting', rolesJson: ['role-a'], actingUserId: 'acting-1' }]
        }
        return []
      }),
      findOne: jest.fn(async () => null),
    })
    await inTransaction(em, () => lockReplayAuthorizationState(
      em as never,
      { auth: { sub: 'api_key:key-acting', tenantId: null, orgId: null } },
      {},
    ))
    expect(lockOrder).toEqual([
      'key:key-acting', 'user:acting-1', 'role:role-a', 'user-role:', 'user-acl:', 'role-acl:',
    ])
    expect(em.find).toHaveBeenCalledWith(UserAcl, { user: { $in: ['acting-1'] } }, expect.objectContaining({
      lockMode: LockMode.PESSIMISTIC_WRITE,
    }))
  })

  it('rejects actingUserId drift when locking refreshes the same managed API key', async () => {
    const managedApiKey = { id: 'key-acting', rolesJson: ['role-a'], actingUserId: 'acting-1' }
    const em = withTransactionMethods({
      find: jest.fn(async (entity: unknown, where: LockWhere, options?: LockQueryOptions) => {
        if (entity === ApiKey && typeof where.id === 'object') {
          if (options?.lockMode === LockMode.PESSIMISTIC_WRITE) {
            managedApiKey.actingUserId = 'acting-2'
          }
          return [managedApiKey]
        }
        return []
      }),
      findOne: jest.fn(async () => null),
    })

    await expect(inTransaction(em, () => lockReplayAuthorizationState(
      em as never,
      { auth: { sub: 'api_key:key-acting', tenantId: null, orgId: null } },
      {},
    ))).rejects.toMatchObject({ status: 409 })
  })

  it('rejects an owner binding changed during API-key lock acquisition', async () => {
    let keyReads = 0
    const em = withTransactionMethods({
      find: jest.fn(async (entity: unknown, where: LockWhere) => {
        if (entity === ApiKey && typeof where.id === 'object') {
          keyReads += 1
          return [{ id: 'key-actor', rolesJson: [], sessionUserId: keyReads === 1 ? 'owner-1' : 'owner-2' }]
        }
        return []
      }),
      findOne: jest.fn(async () => null),
    })
    await expect(inTransaction(em, () => lockReplayAuthorizationState(
      em as never,
      { auth: { sub: 'api_key:key-actor', tenantId: null, orgId: null } },
      {},
    ))).rejects.toMatchObject({ status: 409 })
  })

  it.each(['owner', 'roles'] as const)('rejects %s drift when locking refreshes the same managed API key', async (changedField) => {
    const managedApiKey = { id: 'key-actor', rolesJson: ['role-a'], sessionUserId: 'owner-1' }
    const lockedUsers: string[] = []
    const em = withTransactionMethods({
      find: jest.fn(async (entity: unknown, where: LockWhere, options?: LockQueryOptions) => {
        if (entity === User && options?.lockMode === LockMode.PESSIMISTIC_WRITE) {
          lockedUsers.push(lockedIds(where))
        }
        if (entity === ApiKey && typeof where.id === 'object') {
          if (options?.lockMode === LockMode.PESSIMISTIC_WRITE) {
            if (changedField === 'owner') managedApiKey.sessionUserId = 'owner-2'
            else managedApiKey.rolesJson.splice(0, managedApiKey.rolesJson.length, 'role-b')
          }
          return [managedApiKey]
        }
        return []
      }),
      findOne: jest.fn(async () => null),
    })

    await expect(inTransaction(em, () => lockReplayAuthorizationState(
      em as never,
      { auth: { sub: 'api_key:key-actor', tenantId: null, orgId: null } },
      {},
    ))).rejects.toMatchObject({ status: 409 })
    expect(lockedUsers).toEqual([])
  })

  it('rejects a membership phantom instead of appending earlier-rank locks', async () => {
    let userRoleRead = 0
    const em = withTransactionMethods({
      find: jest.fn(async (entity: unknown) => {
        if (entity === UserRole) {
          userRoleRead += 1
          return userRoleRead === 1
            ? []
            : [{ id: 'link-1', user: { id: 'user-a' }, role: { id: 'role-a' } }]
        }
        return []
      }),
      findOne: jest.fn(async (_entity: unknown, where: { id?: string }) => ({ id: where.id })),
    })

    await expect(inTransaction(em, () => lockReplayAuthorizationState(
      em as never,
      { auth: { sub: 'user-a', tenantId: null, orgId: null } },
      {},
    ))).rejects.toMatchObject({ status: 409 })
  })

  it('adds an API key referencing a locked role that committed during writer lock acquisition to the lock set', async () => {
    let referenceRead = 0
    const lockCalls: Array<{ label: string; lockMode?: LockMode }> = []
    const em = withTransactionMethods({
      find: jest.fn(async (entity: unknown, where: LockWhere, options?: LockQueryOptions) => {
        if (options?.lockMode) {
          lockCalls.push({ label: `${entityLabel(entity)}:${lockedIds(where)}`, lockMode: options.lockMode })
          const ids = typeof where.id === 'object' ? where.id.$in ?? [] : []
          return ids.map((id) => ({ id, rolesJson: ['role-a'] }))
        }
        if (isReferenceScan(entity, where, options)) {
          referenceRead += 1
          return referenceRead === 1 ? [] : [{ id: 'inserted-key', rolesJson: ['role-a'] }]
        }
        return []
      }),
      findOne: jest.fn(async (_entity: unknown, where: { id?: string }) => ({ id: where.id })),
    })

    await expect(inTransaction(em, () => lockRoleWriterAuthorizationState(
      em as never,
      ['role-a'],
    ))).resolves.toBeUndefined()

    expect(lockCalls.filter((call) => call.label !== 'role-acl:')).toEqual([
      { label: 'role:role-a', lockMode: LockMode.PESSIMISTIC_WRITE },
      { label: 'key:inserted-key', lockMode: LockMode.PESSIMISTIC_PARTIAL_WRITE },
    ])
  })

  it('rejects a replay when an API key referencing a locked role committed during lock acquisition', async () => {
    let referenceRead = 0
    const em = withTransactionMethods({
      find: jest.fn(async (entity: unknown, where: LockWhere, options?: LockQueryOptions) => {
        if (options?.lockMode) {
          const ids = typeof where.id === 'object' ? where.id.$in ?? [] : []
          return ids.map((id) => ({ id, rolesJson: ['role-a'] }))
        }
        if (isReferenceScan(entity, where, options)) {
          referenceRead += 1
          return referenceRead === 1 ? [] : [{ id: 'inserted-key', rolesJson: ['role-a'] }]
        }
        return []
      }),
      findOne: jest.fn(async (_entity: unknown, where: { id?: string }) => ({ id: where.id })),
    })

    await expect(inTransaction(em, () => lockReplayAuthorizationState(
      em as never,
      { auth: null },
      { targetRoleId: 'role-a' },
    ))).rejects.toMatchObject({ status: 409 })
  })

  it('rejects a late referencing API key that another transaction already holds instead of waiting out of order', async () => {
    let referenceRead = 0
    const em = withTransactionMethods({
      find: jest.fn(async (entity: unknown, where: LockWhere, options?: LockQueryOptions) => {
        if (entity === ApiKey && options?.lockMode === LockMode.PESSIMISTIC_PARTIAL_WRITE) return []
        if (options?.lockMode) {
          const ids = typeof where.id === 'object' ? where.id.$in ?? [] : []
          return ids.map((id) => ({ id }))
        }
        if (isReferenceScan(entity, where, options)) {
          referenceRead += 1
          return referenceRead === 1 ? [] : [{ id: 'contended-key', rolesJson: ['role-a'] }]
        }
        return []
      }),
      findOne: jest.fn(async (_entity: unknown, where: { id?: string }) => ({ id: where.id })),
    })

    await expect(inTransaction(em, () => lockRoleWriterAuthorizationState(
      em as never,
      ['role-a'],
    ))).rejects.toMatchObject({ status: 409 })
  })

  it('allows a removed API-key role reference to reach the post-lock authorization check', async () => {
    let referenceRead = 0
    const em = withTransactionMethods({
      find: jest.fn(async (entity: unknown, where: LockWhere, options?: LockQueryOptions) => {
        if (isReferenceScan(entity, where, options)) {
          referenceRead += 1
          return referenceRead === 1 ? [{ id: 'removed-key', rolesJson: ['role-a'] }] : []
        }
        return []
      }),
      findOne: jest.fn(async (_entity: unknown, where: { id?: string }) => ({ id: where.id })),
    })

    await expect(inTransaction(em, () => lockReplayAuthorizationState(
      em as never,
      { auth: null },
      { targetRoleId: 'role-a' },
    ))).resolves.toBeUndefined()
  })

  it('rejects any late target outside a sealed replay footprint', async () => {
    const em = withTransactionMethods({
      find: jest.fn(async () => []),
      findOne: jest.fn(async (_entity: unknown, where: { id?: string }) => ({ id: where.id })),
    })
    await expect(inTransaction(em, async () => {
      await lockReplayAuthorizationState(
        em as never,
        { auth: { sub: 'user-a', tenantId: null, orgId: null } },
        { targetUserId: 'user-b' },
      )
      await lockRoleWriterAuthorizationState(em as never, ['role-late'])
    })).rejects.toThrow('lock footprint was extended after it was sealed')
  })

  it('releases a replay lease after commit when reusing the same EntityManager', async () => {
    const lockedUsers: string[] = []
    const em = withTransactionMethods({
      find: jest.fn(async (entity: unknown, where: LockWhere, options?: LockQueryOptions) => {
        if (entity === User && options?.lockMode === LockMode.PESSIMISTIC_WRITE) lockedUsers.push(lockedIds(where))
        return []
      }),
      findOne: jest.fn(async (_entity: unknown, where: { id?: string }) => ({ id: where.id })),
    })

    await inTransaction(em, () => lockReplayAuthorizationState(
      em as never,
      { auth: { sub: 'user-a', tenantId: null, orgId: null } },
      { targetUserId: 'user-b' },
    ))
    await inTransaction(em, () => lockReplayAuthorizationState(
      em as never,
      { auth: { sub: 'user-a', tenantId: null, orgId: null } },
      { targetUserId: 'user-b' },
    ))
    await inTransaction(em, () => lockReplayAuthorizationState(
      em as never,
      { auth: { sub: 'user-a', tenantId: null, orgId: null } },
      { targetUserId: 'user-c' },
    ))

    expect(lockedUsers).toEqual(['user-a,user-b', 'user-a,user-b', 'user-a,user-c'])
    expect(em.commit).toHaveBeenCalledTimes(3)
  })

  it('releases a replay lease after rollback when reusing the same EntityManager', async () => {
    const lockedUsers: string[] = []
    const em = withTransactionMethods({
      find: jest.fn(async (entity: unknown, where: LockWhere, options?: LockQueryOptions) => {
        if (entity === User && options?.lockMode === LockMode.PESSIMISTIC_WRITE) lockedUsers.push(lockedIds(where))
        return []
      }),
      findOne: jest.fn(async (_entity: unknown, where: { id?: string }) => ({ id: where.id })),
    })

    await expect(inTransaction(em, async () => {
      await lockReplayAuthorizationState(
        em as never,
        { auth: { sub: 'user-a', tenantId: null, orgId: null } },
        { targetUserId: 'user-b' },
      )
      throw new Error('force rollback')
    })).rejects.toThrow('force rollback')
    await inTransaction(em, () => lockReplayAuthorizationState(
      em as never,
      { auth: { sub: 'user-a', tenantId: null, orgId: null } },
      { targetUserId: 'user-b' },
    ))
    await inTransaction(em, () => lockReplayAuthorizationState(
      em as never,
      { auth: { sub: 'user-a', tenantId: null, orgId: null } },
      { targetUserId: 'user-c' },
    ))

    expect(lockedUsers).toEqual(['user-a,user-b', 'user-a,user-b', 'user-a,user-c'])
    expect(em.rollback).toHaveBeenCalledTimes(1)
    expect(em.commit).toHaveBeenCalledTimes(2)
  })

  it('skips the API-key reference lookup when the api_keys module is disabled', async () => {
    registerEntityIds({})
    const em = withTransactionMethods({
      find: jest.fn(async (entity: unknown, where: LockWhere, options?: LockQueryOptions) => {
        if (options?.lockMode === LockMode.PESSIMISTIC_WRITE) {
          const ids = typeof where.id === 'object' ? where.id.$in ?? [] : []
          return ids.map((id) => ({ id }))
        }
        return []
      }),
      findOne: jest.fn(async () => null),
    })

    await expect(findApiKeyIdsReferencingRoles(em as never, ['role-a'])).resolves.toEqual([])
    await expect(lockRoleWriterAuthorizationState(em as never, ['role-a'])).resolves.toBeUndefined()

    expect(em.find).not.toHaveBeenCalledWith(ApiKey, expect.anything(), expect.anything())
  })

  it('locks session-bound API keys owned by target users (including soft-deleted rows) in id order before locking users', async () => {
    const lockOrder: string[] = []
    const em = withTransactionMethods({
      find: jest.fn(async (entity: unknown, where: LockWhere & { sessionUserId?: { $in?: string[] } }, options?: LockQueryOptions) => {
        if (options?.lockMode === LockMode.PESSIMISTIC_WRITE) {
          lockOrder.push(`${entityLabel(entity)}:${lockedIds(where)}`)
          const ids = typeof where.id === 'object' ? where.id.$in ?? [] : []
          return ids.map((id) => ({ id }))
        }
        if (entity === ApiKey && where?.sessionUserId?.$in?.includes('user-a')) {
          return [{ id: 'key-z' }, { id: 'key-a' }]
        }
        return []
      }),
      findOne: jest.fn(async (_entity: unknown, where: { id?: string }) => ({ id: where.id })),
    })

    await inTransaction(em, () => lockReplayAuthorizationState(
      em as never,
      { auth: { sub: 'user-a', tenantId: null, orgId: null } },
      {},
    ))

    expect(lockOrder.slice(0, 2)).toEqual([
      'key:key-a,key-z',
      'user:user-a',
    ])
    expect(em.find).toHaveBeenCalledWith(
      ApiKey,
      { sessionUserId: { $in: ['user-a'] } },
      { orderBy: { id: 'ASC' } },
    )
  })

  it('does not flag an already-locked owned API key as a late referencing key when sealing replay footprints', async () => {
    const em = withTransactionMethods({
      find: jest.fn(async (entity: unknown, where: LockWhere & { sessionUserId?: { $in?: string[] } }, options?: LockQueryOptions) => {
        if (options?.lockMode) {
          const ids = typeof where.id === 'object' ? where.id.$in ?? [] : []
          return ids.map((id) => ({ id }))
        }
        if (entity === ApiKey && Array.isArray(where?.$or)) {
          return [{ id: 'owned-key-1' }]
        }
        if (isReferenceScan(entity, where, options)) {
          return [{ id: 'owned-key-1', rolesJson: ['role-a'] }]
        }
        return []
      }),
      findOne: jest.fn(async (_entity: unknown, where: { id?: string }) => ({ id: where.id })),
    })

    await expect(inTransaction(em, () => lockReplayAuthorizationState(
      em as never,
      { auth: { sub: 'user-a', tenantId: null, orgId: null } },
      { targetRoleId: 'role-a' },
    ))).resolves.toBeUndefined()
  })

  it('locks late API keys with PESSIMISTIC_PARTIAL_WRITE in id order and throws 409 when any row is skipped', async () => {
    const em = withTransactionMethods({
      find: jest.fn(async (_entity: unknown, where: LockWhere) => {
        const ids = typeof where.id === 'object' ? where.id.$in ?? [] : []
        return ids.map((id) => ({ id }))
      }),
    })

    await expect(lockLateAuthorizationApiKeyRows(em as never, ['key-b', 'key-a', 'key-b'])).resolves.toBeUndefined()
    expect(em.find).toHaveBeenCalledWith(
      ApiKey,
      { id: { $in: ['key-a', 'key-b'] } },
      { lockMode: LockMode.PESSIMISTIC_PARTIAL_WRITE, orderBy: { id: 'ASC' }, refresh: true },
    )

    const contendedEm = withTransactionMethods({
      find: jest.fn(async () => [{ id: 'key-a' }]),
    })
    await expect(lockLateAuthorizationApiKeyRows(contendedEm as never, ['key-a', 'key-b'])).rejects.toMatchObject({
      status: 409,
    })
  })
})
