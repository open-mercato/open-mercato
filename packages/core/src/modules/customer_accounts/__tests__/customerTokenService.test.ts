import { CustomerUserEmailVerification, CustomerUserPasswordReset } from '../data/entities'
import { CustomerTokenService } from '../services/customerTokenService'

jest.mock('@open-mercato/core/modules/customer_accounts/lib/tokenGenerator', () => ({
  generateSecureToken: () => 'raw-token',
  hashToken: (t: string) => `hashed-${t}`,
}))

describe('CustomerTokenService – atomic token consumption', () => {
  function createKyselyChain(updateResult: number) {
    const builder = {
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      executeTakeFirst: jest
        .fn()
        .mockResolvedValue({ numUpdatedRows: BigInt(updateResult) }),
    }
    const calls: string[] = []
    const lockQuery = {
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      forUpdate: jest.fn().mockReturnThis(),
      executeTakeFirst: jest.fn(async (): Promise<{ id: string } | undefined> => {
        calls.push('lock-user')
        return { id: 'user-2' }
      }),
    }
    builder.executeTakeFirst.mockImplementation(async () => {
      calls.push('consume-token')
      return { numUpdatedRows: BigInt(updateResult) }
    })
    const db = {
      updateTable: jest.fn().mockReturnValue(builder),
      selectFrom: jest.fn().mockReturnValue(lockQuery),
    }
    return { builder, db, lockQuery, calls }
  }

  function createEm(overrides: {
    findOneResult?: unknown
    knexUpdateResult: number
  }) {
    const { builder, db, lockQuery, calls } = createKyselyChain(overrides.knexUpdateResult)
    const em = {
      findOne: jest.fn().mockResolvedValue(overrides.findOneResult ?? null),
      getKysely: jest.fn().mockReturnValue(db),
      flush: jest.fn(),
    } as any
    return { em, db, builder, lockQuery, calls }
  }

  describe('verifyEmailToken', () => {
    const validRecord = {
      id: 'ver-1',
      token: 'hashed-abc',
      purpose: 'email_verification',
      usedAt: null,
      expiresAt: new Date(Date.now() + 60000),
      user: { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' },
    }

    it('checks the stored tenant before consuming an email token in the supplied transaction (#9162)', async () => {
      const { em } = createEm({ knexUpdateResult: 0 })
      const { em: transaction, db } = createEm({ findOneResult: validRecord, knexUpdateResult: 1 })
      const service = new CustomerTokenService(em)
      const unavailable = new Error('portal disabled')
      const guard = jest.fn(async () => { throw unavailable })

      await expect(service.verifyEmailToken('abc', 'email_verification', undefined, transaction, guard)).rejects.toBe(unavailable)
      expect(guard).toHaveBeenCalledWith('tenant-1')
      expect(db.updateTable).not.toHaveBeenCalled()
    })

    it('performs atomic UPDATE SET used_at WHERE used_at IS NULL', async () => {
      const { em } = createEm({ knexUpdateResult: 0 })
      const { em: transaction, db, builder } = createEm({ findOneResult: validRecord, knexUpdateResult: 1 })
      const service = new CustomerTokenService(em)

      const result = await service.verifyEmailToken('abc', 'email_verification', undefined, transaction)

      expect(em.findOne).not.toHaveBeenCalled()
      expect(db.updateTable).toHaveBeenCalledWith('customer_user_email_verifications')
      expect(builder.set).toHaveBeenCalledWith({ used_at: expect.any(Date) })
      expect(builder.where).toHaveBeenCalledWith('id', '=', 'ver-1')
      expect(builder.where).toHaveBeenCalledWith('used_at', 'is', null)
      expect(builder.where).toHaveBeenCalledWith('expires_at', '>', expect.any(Date))
      expect(result).toEqual({ userId: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' })
    })

    it('returns null when atomic UPDATE affects 0 rows (concurrent race)', async () => {
      const { em } = createEm({ findOneResult: validRecord, knexUpdateResult: 0 })
      const service = new CustomerTokenService(em)

      const result = await service.verifyEmailToken('abc', 'email_verification')

      expect(result).toBeNull()
    })

    it('returns null when token is already used (usedAt set)', async () => {
      const usedRecord = { ...validRecord, usedAt: new Date() }
      const { em } = createEm({ findOneResult: usedRecord, knexUpdateResult: 0 })
      const service = new CustomerTokenService(em)

      const result = await service.verifyEmailToken('abc', 'email_verification')

      expect(result).toBeNull()
    })

    it('returns null when token is expired', async () => {
      const expiredRecord = { ...validRecord, expiresAt: new Date(Date.now() - 60000) }
      const { em } = createEm({ findOneResult: expiredRecord, knexUpdateResult: 0 })
      const service = new CustomerTokenService(em)

      const result = await service.verifyEmailToken('abc', 'email_verification')

      expect(result).toBeNull()
    })

    it('returns null when token is not found', async () => {
      const { em } = createEm({ findOneResult: null, knexUpdateResult: 0 })
      const service = new CustomerTokenService(em)

      const result = await service.verifyEmailToken('abc', 'email_verification')

      expect(result).toBeNull()
    })

    it('locks the user row before consuming an email_verification token to prevent deadlocks', async () => {
      const { em, db, lockQuery, calls } = createEm({ findOneResult: validRecord, knexUpdateResult: 1 })
      const service = new CustomerTokenService(em)

      const result = await service.verifyEmailToken('abc', 'email_verification', 'tenant-1')

      expect(result).toEqual({ userId: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' })
      expect(db.selectFrom).toHaveBeenCalledWith('customer_users')
      expect(lockQuery.where).toHaveBeenCalledWith('id', '=', 'user-1')
      expect(lockQuery.where).toHaveBeenCalledWith('tenant_id', '=', 'tenant-1')
      expect(lockQuery.where).toHaveBeenCalledWith('organization_id', '=', 'org-1')
      expect(lockQuery.forUpdate).toHaveBeenCalled()
      expect(calls).toEqual(['lock-user', 'consume-token'])
    })

    it('does not consume an email_verification token if the owner no longer matches the scope', async () => {
      const { em, db, lockQuery } = createEm({ findOneResult: validRecord, knexUpdateResult: 1 })
      lockQuery.executeTakeFirst.mockResolvedValueOnce(undefined)

      await expect(new CustomerTokenService(em).verifyEmailToken('abc', 'email_verification', 'tenant-1')).resolves.toBeNull()
      expect(db.updateTable).not.toHaveBeenCalled()
    })

    it('returns null when tenant does not match', async () => {
      const { em } = createEm({ findOneResult: validRecord, knexUpdateResult: 1 })
      const service = new CustomerTokenService(em)

      const result = await service.verifyEmailToken('abc', 'email_verification', 'other-tenant')

      expect(result).toBeNull()
    })
  })

  describe('verifyPasswordResetToken', () => {
    const validRecord = {
      id: 'rst-1',
      token: 'hashed-xyz',
      usedAt: null,
      expiresAt: new Date(Date.now() + 60000),
      user: { id: 'user-2', tenantId: 'tenant-2', organizationId: 'org-2' },
    }

    it('checks the stored tenant before consuming a password reset token in the supplied transaction (#9162)', async () => {
      const { em } = createEm({ knexUpdateResult: 0 })
      const { em: transaction, db } = createEm({ findOneResult: validRecord, knexUpdateResult: 1 })
      const service = new CustomerTokenService(em)
      const unavailable = new Error('portal disabled')
      const guard = jest.fn(async () => { throw unavailable })

      await expect(service.verifyPasswordResetToken('xyz', undefined, transaction, guard)).rejects.toBe(unavailable)
      expect(guard).toHaveBeenCalledWith('tenant-2')
      expect(db.updateTable).not.toHaveBeenCalled()
    })

    it('performs atomic UPDATE SET used_at WHERE used_at IS NULL', async () => {
      const { em, db, builder } = createEm({ findOneResult: validRecord, knexUpdateResult: 1 })
      const service = new CustomerTokenService(em)

      const result = await service.verifyPasswordResetToken('xyz')

      expect(db.updateTable).toHaveBeenCalledWith('customer_user_password_resets')
      expect(builder.set).toHaveBeenCalledWith({ used_at: expect.any(Date) })
      expect(builder.where).toHaveBeenCalledWith('id', '=', 'rst-1')
      expect(builder.where).toHaveBeenCalledWith('used_at', 'is', null)
      expect(result).toEqual({ userId: 'user-2', tenantId: 'tenant-2' })
    })

    it('locks the user row before consuming the link', async () => {
      const { em, db, lockQuery, calls } = createEm({ findOneResult: validRecord, knexUpdateResult: 1 })
      const service = new CustomerTokenService(em)

      await service.verifyPasswordResetToken('xyz', 'tenant-2')

      expect(db.selectFrom).toHaveBeenCalledWith('customer_users')
      expect(lockQuery.where).toHaveBeenCalledWith('id', '=', 'user-2')
      expect(lockQuery.where).toHaveBeenCalledWith('tenant_id', '=', 'tenant-2')
      expect(lockQuery.where).toHaveBeenCalledWith('organization_id', '=', 'org-2')
      expect(lockQuery.forUpdate).toHaveBeenCalled()
      expect(calls).toEqual(['lock-user', 'consume-token'])
    })

    it('does not consume the link if the owner no longer matches the scope', async () => {
      const { em, db, lockQuery } = createEm({ findOneResult: validRecord, knexUpdateResult: 1 })
      lockQuery.executeTakeFirst.mockResolvedValueOnce(undefined)

      await expect(new CustomerTokenService(em).verifyPasswordResetToken('xyz', 'tenant-2')).resolves.toBeNull()
      expect(db.updateTable).not.toHaveBeenCalled()
    })

    it('locks nothing when the link belongs to another tenant', async () => {
      const { em, db } = createEm({ findOneResult: validRecord, knexUpdateResult: 1 })
      const service = new CustomerTokenService(em)

      await expect(service.verifyPasswordResetToken('xyz', 'other-tenant')).resolves.toBeNull()
      expect(db.selectFrom).not.toHaveBeenCalled()
      expect(db.updateTable).not.toHaveBeenCalled()
    })

    it('returns null when atomic UPDATE affects 0 rows (concurrent race)', async () => {
      const { em } = createEm({ findOneResult: validRecord, knexUpdateResult: 0 })
      const service = new CustomerTokenService(em)

      const result = await service.verifyPasswordResetToken('xyz')

      expect(result).toBeNull()
    })

    it('returns null when token is already used', async () => {
      const usedRecord = { ...validRecord, usedAt: new Date() }
      const { em } = createEm({ findOneResult: usedRecord, knexUpdateResult: 0 })
      const service = new CustomerTokenService(em)

      const result = await service.verifyPasswordResetToken('xyz')

      expect(result).toBeNull()
    })

    it('returns null when token is expired', async () => {
      const expiredRecord = { ...validRecord, expiresAt: new Date(Date.now() - 60000) }
      const { em } = createEm({ findOneResult: expiredRecord, knexUpdateResult: 0 })
      const service = new CustomerTokenService(em)

      const result = await service.verifyPasswordResetToken('xyz')

      expect(result).toBeNull()
    })
  })
})

describe('CustomerTokenService.createPasswordReset', () => {
  it('inserts the new link, then retires the user\'s earlier unused ones, in one transaction', async () => {
    const calls: string[] = []
    const tx = {
      nativeDelete: jest.fn(async () => { calls.push('delete'); return 2 }),
      create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: 'new-link', ...data })),
      persist: jest.fn(() => tx),
      flush: jest.fn(async () => { calls.push('insert') }),
    }
    const em = {
      transactional: jest.fn(async (work: (trx: typeof tx) => Promise<unknown>) => work(tx)),
      nativeDelete: jest.fn(),
      persist: jest.fn(),
      lock: jest.fn(),
      findOne: jest.fn(),
    }
    const service = new CustomerTokenService(em as unknown as ConstructorParameters<typeof CustomerTokenService>[0])

    const rawToken = await service.createPasswordReset('user-1', 'tenant-1')

    expect(rawToken).toBe('raw-token')
    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(calls).toEqual(['insert', 'delete'])
    expect(tx.nativeDelete).toHaveBeenCalledWith(CustomerUserPasswordReset, { user: 'user-1', usedAt: null, id: { $ne: 'new-link' } })
    expect(tx.create).toHaveBeenCalledWith(CustomerUserPasswordReset, expect.objectContaining({
      user: 'user-1',
      token: 'hashed-raw-token',
      expiresAt: expect.any(Date),
    }))
    expect(em.nativeDelete).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.lock).not.toHaveBeenCalled()
    expect(em.findOne).not.toHaveBeenCalled()
  })
})

describe('CustomerTokenService.createEmailVerification', () => {
  it('inserts without extra transaction or deletion by default', async () => {
    const em = {
      transactional: jest.fn(),
      nativeDelete: jest.fn(),
      create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: 'ver-default', ...data })),
      persist: jest.fn(() => em),
      flush: jest.fn(async () => undefined),
    }
    const service = new CustomerTokenService(em as unknown as ConstructorParameters<typeof CustomerTokenService>[0])
    const createdAt = new Date('2026-01-01T00:00:00.000Z')

    const rawToken = await service.createEmailVerification('user-1', 'tenant-1', createdAt)

    expect(rawToken).toBe('raw-token')
    expect(em.transactional).not.toHaveBeenCalled()
    expect(em.nativeDelete).not.toHaveBeenCalled()
    expect(em.create).toHaveBeenCalledWith(CustomerUserEmailVerification, expect.objectContaining({
      user: 'user-1',
      token: 'hashed-raw-token',
      purpose: 'email_verification',
      createdAt,
    }))
  })

  it('inserts the new verification link and retires earlier unused ones in one transaction when replaceUnused is true', async () => {
    const calls: string[] = []
    const tx = {
      nativeDelete: jest.fn(async () => { calls.push('delete'); return 1 }),
      create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: 'ver-new', ...data })),
      persist: jest.fn(() => tx),
      flush: jest.fn(async () => { calls.push('insert') }),
    }
    const em = {
      transactional: jest.fn(async (work: (trx: typeof tx) => Promise<unknown>) => work(tx)),
      nativeDelete: jest.fn(),
      persist: jest.fn(),
    }
    const service = new CustomerTokenService(em as unknown as ConstructorParameters<typeof CustomerTokenService>[0])

    const rawToken = await service.createEmailVerification('user-1', 'tenant-1', new Date(), undefined, { replaceUnused: true })

    expect(rawToken).toBe('raw-token')
    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(calls).toEqual(['insert', 'delete'])
    expect(tx.nativeDelete).toHaveBeenCalledWith(CustomerUserEmailVerification, {
      user: 'user-1',
      purpose: 'email_verification',
      usedAt: null,
      id: { $ne: 'ver-new' },
    })
    expect(em.nativeDelete).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
  })
})
