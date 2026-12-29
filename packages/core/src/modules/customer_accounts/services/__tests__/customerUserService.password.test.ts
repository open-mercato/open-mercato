/** @jest-environment node */
import { hash as bcryptHash } from 'bcryptjs'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CustomerUser, CustomerUserPasswordReset } from '@open-mercato/core/modules/customer_accounts/data/entities'
import {
  createPasswordHasher,
  setPasswordHasher,
} from '@open-mercato/shared/lib/auth/passwordHasher'
import { CustomerUserService } from '@open-mercato/core/modules/customer_accounts/services/customerUserService'

const FAST_ARGON2 = { memoryCost: 1024, timeCost: 1, parallelism: 1 }

function useHasher(algorithm: 'bcrypt' | 'argon2id') {
  setPasswordHasher(createPasswordHasher({ algorithm, bcryptCost: 4, argon2id: { ...FAST_ARGON2 } }))
}

function makeService(nativeUpdate: jest.Mock = jest.fn(async () => 1)) {
  const em = { nativeUpdate, create: jest.fn((_entity: unknown, data: unknown) => data) }
  return { svc: new CustomerUserService(em as unknown as EntityManager), em }
}

const scope = { tenantId: 't1', organizationId: 'o1' }

describe('CustomerUserService password hashing', () => {
  afterEach(() => setPasswordHasher(null))

  it('hashes new portal passwords with bcrypt by default', async () => {
    setPasswordHasher(null)
    delete process.env.OM_PASSWORD_HASH
    const { svc } = makeService()
    const user = await svc.createUser('a@example.com', 'Secret#1', 'A', scope)
    expect(user.passwordHash).toMatch(/^\$2[aby]\$10\$/)
    await expect(svc.verifyPassword(user, 'Secret#1')).resolves.toBe(true)
    await expect(svc.verifyPassword(user, 'wrong')).resolves.toBe(false)
  })

  it('hashes new portal passwords with Argon2id when configured', async () => {
    useHasher('argon2id')
    const { svc } = makeService()
    const user = await svc.createUser('a@example.com', 'Secret#1', 'A', scope)
    expect(user.passwordHash).toMatch(/^\$argon2id\$/)
    await expect(svc.verifyPassword(user, 'Secret#1')).resolves.toBe(true)
  })

  it('keeps verifying existing bcrypt hashes after Argon2id is switched on', async () => {
    useHasher('argon2id')
    const { svc } = makeService()
    const user = Object.assign(new CustomerUser(), { id: 'u1', ...scope, passwordHash: await bcryptHash('Secret#1', 4) })
    await expect(svc.verifyPassword(user, 'Secret#1')).resolves.toBe(true)
    await expect(svc.verifyPassword(user, 'wrong')).resolves.toBe(false)
  })

  it('upgrades a bcrypt hash to Argon2id with a tenant- and organization-scoped compare-and-swap', async () => {
    useHasher('argon2id')
    const { svc, em } = makeService()
    const oldHash = await bcryptHash('Secret#1', 4)
    const user = Object.assign(new CustomerUser(), { id: 'u1', ...scope, passwordHash: oldHash })
    await expect(svc.rehashPasswordIfNeeded(user, 'Secret#1')).resolves.toBe(true)
    const [, where, data] = em.nativeUpdate.mock.calls[0] as unknown as [unknown, Record<string, unknown>, Record<string, string>]
    expect(where).toEqual({
      id: 'u1',
      tenantId: 't1',
      organizationId: 'o1',
      passwordHash: oldHash,
    })
    expect(data.passwordHash).toMatch(/^\$argon2id\$/)
    expect(user.passwordHash).toBe(oldHash)
    await expect(createPasswordHasher({
      algorithm: 'argon2id',
      bcryptCost: 4,
      argon2id: { ...FAST_ARGON2 },
    }).verify('Secret#1', data.passwordHash)).resolves.toBe(true)
    await expect(svc.verifyPassword(user, 'Secret#1')).resolves.toBe(true)
  })

  it('writes nothing under the default bcrypt configuration', async () => {
    useHasher('bcrypt')
    const { svc, em } = makeService()
    const user = Object.assign(new CustomerUser(), { id: 'u1', ...scope, passwordHash: await bcryptHash('Secret#1', 4) })
    await expect(svc.rehashPasswordIfNeeded(user, 'Secret#1')).resolves.toBe(false)
    expect(em.nativeUpdate).not.toHaveBeenCalled()
  })

  it('never throws when the rehash write fails', async () => {
    useHasher('argon2id')
    const { svc } = makeService(jest.fn(async () => { throw new Error('db down') }))
    const user = Object.assign(new CustomerUser(), { id: 'u1', ...scope, passwordHash: await bcryptHash('Secret#1', 4) })
    await expect(svc.rehashPasswordIfNeeded(user, 'Secret#1')).resolves.toBe(false)
  })
})

describe('CustomerUserService.updatePassword reset link retirement', () => {
  afterEach(() => setPasswordHasher(null))

  function makeTransaction() {
    const calls: string[] = []
    const lockQuery = {
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      forUpdate: jest.fn().mockReturnThis(),
      executeTakeFirst: jest.fn(async () => { calls.push('lock'); return { id: 'u1' } }),
    }
    const kysely = { selectFrom: jest.fn(() => lockQuery) }
    const tx = {
      getKysely: jest.fn(() => kysely),
      nativeDelete: jest.fn(async () => { calls.push('delete'); return 1 }),
      nativeUpdate: jest.fn(async () => { calls.push('update'); return 1 }),
    }
    return { tx, calls, kysely, lockQuery }
  }

  it('locks and writes the user row, then retires only the user\'s unused reset links, in the caller transaction', async () => {
    useHasher('bcrypt')
    const { svc, em } = makeService()
    const { tx, calls, kysely, lockQuery } = makeTransaction()
    const user = Object.assign(new CustomerUser(), { id: 'u1', ...scope, passwordHash: 'old' })

    await svc.updatePassword(user, 'Secret#2', tx as unknown as EntityManager)

    expect(calls).toEqual(['lock', 'update', 'delete'])
    expect(kysely.selectFrom).toHaveBeenCalledWith('customer_users')
    expect(lockQuery.where).toHaveBeenCalledWith('id', '=', 'u1')
    expect(lockQuery.where).toHaveBeenCalledWith('tenant_id', '=', scope.tenantId)
    expect(lockQuery.where).toHaveBeenCalledWith('organization_id', '=', scope.organizationId)
    expect(lockQuery.forUpdate).toHaveBeenCalled()
    expect(tx.nativeDelete).toHaveBeenCalledWith(CustomerUserPasswordReset, { user: 'u1', usedAt: null })
    expect(tx.nativeUpdate).toHaveBeenCalledWith(
      CustomerUser,
      { id: 'u1', tenantId: 't1', organizationId: 'o1' },
      { passwordHash: expect.any(String) },
    )
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    await expect(svc.verifyPassword(user, 'Secret#2')).resolves.toBe(true)
  })

  it('preserves links and the in-memory hash when the password write misses', async () => {
    useHasher('bcrypt')
    const { svc } = makeService()
    const { tx } = makeTransaction()
    tx.nativeUpdate.mockResolvedValueOnce(0)
    const user = Object.assign(new CustomerUser(), { id: 'u1', ...scope, passwordHash: 'old' })

    await expect(svc.updatePassword(user, 'Secret#2', tx as unknown as EntityManager)).rejects.toThrow('password update failed')

    expect(tx.nativeDelete).not.toHaveBeenCalled()
    expect(user.passwordHash).toBe('old')
  })

  it('writes nothing when the new password cannot be hashed', async () => {
    setPasswordHasher({
      hash: jest.fn(async () => { throw new Error('hasher down') }),
      verify: jest.fn(),
      needsRehash: jest.fn(),
    } as unknown as Parameters<typeof setPasswordHasher>[0])
    const { svc } = makeService()
    const { tx } = makeTransaction()
    const user = Object.assign(new CustomerUser(), { id: 'u1', ...scope, passwordHash: 'old' })

    await expect(svc.updatePassword(user, 'Secret#2', tx as unknown as EntityManager)).rejects.toThrow('hasher down')

    expect(tx.getKysely).not.toHaveBeenCalled()
    expect(tx.nativeDelete).not.toHaveBeenCalled()
    expect(tx.nativeUpdate).not.toHaveBeenCalled()
    expect(user.passwordHash).toBe('old')
  })
})
