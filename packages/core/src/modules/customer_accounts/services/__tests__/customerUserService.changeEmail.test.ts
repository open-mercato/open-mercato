/** @jest-environment node */
import { LockMode, UniqueConstraintViolationException } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  CustomerUser,
  CustomerUserEmailVerification,
  CustomerUserPasswordReset,
} from '@open-mercato/core/modules/customer_accounts/data/entities'
import {
  CustomerUserService,
  isCustomerEmailChangeError,
} from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import type { CustomerSessionService } from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import type { CustomerTokenService } from '@open-mercato/core/modules/customer_accounts/services/customerTokenService'
import { hashForLookup, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

const findOneWithDecryptionMock = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_TENANT_ID = '33333333-3333-4333-8333-333333333333'
const USER_ID = '44444444-4444-4444-8444-444444444444'
const OTHER_USER_ID = '55555555-5555-4555-8555-555555555555'
const PERSON_ID = '66666666-6666-4666-8666-666666666666'
const COMPANY_ID = '77777777-7777-4777-8777-777777777777'

function makeUser(overrides: Partial<CustomerUser> = {}): CustomerUser {
  const email = overrides.email ?? 'old@example.com'
  return {
    id: USER_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    email,
    emailHash: overrides.emailHash ?? hashForLookup(email),
    passwordHash: '$2a$10$existing-password-hash',
    displayName: 'Alice Example',
    emailVerifiedAt: new Date('2026-01-01T00:00:00.000Z'),
    failedLoginAttempts: 0,
    lockedUntil: null,
    lastLoginAt: new Date('2026-06-01T00:00:00.000Z'),
    sessionsRevokedAt: null,
    personEntityId: PERSON_ID,
    customerEntityId: COMPANY_ID,
    isActive: true,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-06-01T00:00:00.000Z'),
    deletedAt: null,
    anonymizedAt: null,
    ...overrides,
  } as CustomerUser
}

function makeHarness() {
  const tx = {
    findOne: jest.fn(async () => null),
    nativeDelete: jest.fn(async () => 1),
    nativeUpdate: jest.fn(async () => 1),
    flush: jest.fn(async () => undefined),
  }
  const em = {
    fork: jest.fn(),
    transactional: jest.fn(async (cb: (txEm: unknown) => Promise<unknown>) => cb(tx)),
  }
  em.fork.mockReturnValue(em)

  const customerSessionService = {
    revokeAllUserSessions: jest.fn(async () => undefined),
  } as unknown as CustomerSessionService

  const customerTokenService = {
    createEmailVerification: jest.fn(async () => 'fresh-verification-token'),
  } as unknown as CustomerTokenService

  return { em, tx, customerSessionService, customerTokenService }
}

describe('CustomerUserService.changeEmail', () => {
  beforeEach(() => {
    findOneWithDecryptionMock.mockReset()
  })

  it('atomically updates email, hash, verification state, revokes sessions, deletes unused tokens, and issues a verification token', async () => {
    const user = makeUser({ email: 'old@example.com' })
    const { em, tx, customerSessionService, customerTokenService } = makeHarness()
    findOneWithDecryptionMock.mockResolvedValue(user as never)
    const service = new CustomerUserService(em as unknown as EntityManager)

    const result = await service.changeEmail(
      USER_ID,
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      '  New.Address@Example.COM ',
      { customerSessionService, customerTokenService },
    )

    expect(em.fork).toHaveBeenCalledTimes(1)
    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
      tx,
      CustomerUser,
      { id: USER_ID, tenantId: TENANT_ID, organizationId: ORG_ID },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(tx.findOne).toHaveBeenCalledWith(
      CustomerUser,
      {
        tenantId: TENANT_ID,
        emailHash: { $in: lookupHashCandidates('new.address@example.com') },
        deletedAt: null,
        id: { $ne: USER_ID },
      },
      { fields: ['id'] },
    )

    expect(user.email).toBe('new.address@example.com')
    expect(user.emailHash).toBe(hashForLookup('new.address@example.com'))
    expect(user.emailVerifiedAt).toBeNull()
    expect(user.sessionsRevokedAt).toBeInstanceOf(Date)
    expect(user.updatedAt).toBeInstanceOf(Date)
    // Existing relationships and credentials stay intact.
    expect(user.personEntityId).toBe(PERSON_ID)
    expect(user.customerEntityId).toBe(COMPANY_ID)
    expect(user.passwordHash).toBe('$2a$10$existing-password-hash')
    expect(user.displayName).toBe('Alice Example')
    expect(user.isActive).toBe(true)

    expect(tx.flush).toHaveBeenCalledTimes(1)
    expect(customerSessionService.revokeAllUserSessions).toHaveBeenCalledWith(USER_ID, tx)
    expect(tx.nativeDelete).toHaveBeenCalledWith(CustomerUserEmailVerification, {
      user: USER_ID,
      usedAt: null,
    })
    expect(tx.nativeDelete).toHaveBeenCalledWith(CustomerUserPasswordReset, {
      user: USER_ID,
      usedAt: null,
    })
    expect(customerTokenService.createEmailVerification).toHaveBeenCalledWith(
      USER_ID,
      TENANT_ID,
      result.updatedAt,
      tx,
    )
    expect(result).toMatchObject({
      previousEmail: 'old@example.com',
      newEmail: 'new.address@example.com',
      verificationToken: 'fresh-verification-token',
    })
  })

  it('rejects a taken address in the same tenant with 409 customer_accounts.email_taken', async () => {
    const user = makeUser({ email: 'old@example.com' })
    const { em, tx, customerSessionService, customerTokenService } = makeHarness()
    findOneWithDecryptionMock.mockResolvedValue(user as never)
    tx.findOne.mockResolvedValueOnce({ id: OTHER_USER_ID } as never)
    const service = new CustomerUserService(em as unknown as EntityManager)

    let caught: unknown
    try {
      await service.changeEmail(
        USER_ID,
        { tenantId: TENANT_ID, organizationId: ORG_ID },
        'taken@example.com',
        { customerSessionService, customerTokenService },
      )
    } catch (err) {
      caught = err
    }

    expect(isCustomerEmailChangeError(caught)).toBe(true)
    expect(caught).toMatchObject({
      reason: 'email_taken',
      status: 409,
      code: 'customer_accounts.email_taken',
    })
    expect(tx.flush).not.toHaveBeenCalled()
    expect(customerSessionService.revokeAllUserSessions).not.toHaveBeenCalled()
    expect(tx.nativeDelete).not.toHaveBeenCalled()
    expect(customerTokenService.createEmailVerification).not.toHaveBeenCalled()
  })

  it('converts a concurrent unique-index violation on flush into 409 customer_accounts.email_taken', async () => {
    const user = makeUser({ email: 'old@example.com' })
    const { em, tx, customerSessionService, customerTokenService } = makeHarness()
    findOneWithDecryptionMock.mockResolvedValue(user as never)
    tx.flush.mockRejectedValueOnce(
      new UniqueConstraintViolationException(new Error('duplicate key value violates unique constraint')),
    )
    const service = new CustomerUserService(em as unknown as EntityManager)

    let caught: unknown
    try {
      await service.changeEmail(
        USER_ID,
        { tenantId: TENANT_ID, organizationId: ORG_ID },
        'race@example.com',
        { customerSessionService, customerTokenService },
      )
    } catch (err) {
      caught = err
    }

    expect(isCustomerEmailChangeError(caught)).toBe(true)
    expect(caught).toMatchObject({
      reason: 'email_taken',
      status: 409,
      code: 'customer_accounts.email_taken',
    })
    expect(customerSessionService.revokeAllUserSessions).not.toHaveBeenCalled()
    expect(customerTokenService.createEmailVerification).not.toHaveBeenCalled()
  })

  it('rejects an anonymized user with 409 customer_accounts.user_anonymized', async () => {
    const user = makeUser({
      anonymizedAt: new Date('2026-05-01T00:00:00.000Z'),
      deletedAt: new Date('2026-05-01T00:00:00.000Z'),
    })
    const { em, tx, customerSessionService, customerTokenService } = makeHarness()
    findOneWithDecryptionMock.mockResolvedValue(user as never)
    const service = new CustomerUserService(em as unknown as EntityManager)

    let caught: unknown
    try {
      await service.changeEmail(
        USER_ID,
        { tenantId: TENANT_ID, organizationId: ORG_ID },
        'new@example.com',
        { customerSessionService, customerTokenService },
      )
    } catch (err) {
      caught = err
    }

    expect(isCustomerEmailChangeError(caught)).toBe(true)
    expect(caught).toMatchObject({
      reason: 'user_anonymized',
      status: 409,
      code: 'customer_accounts.user_anonymized',
    })
    expect(tx.flush).not.toHaveBeenCalled()
    expect(customerSessionService.revokeAllUserSessions).not.toHaveBeenCalled()
  })

  it('rejects an unchanged email (case- and whitespace-insensitive) with 400', async () => {
    const user = makeUser({ email: 'old@example.com' })
    const { em, tx, customerSessionService, customerTokenService } = makeHarness()
    findOneWithDecryptionMock.mockResolvedValue(user as never)
    const service = new CustomerUserService(em as unknown as EntityManager)

    let caught: unknown
    try {
      await service.changeEmail(
        USER_ID,
        { tenantId: TENANT_ID, organizationId: ORG_ID },
        '  OLD@Example.com ',
        { customerSessionService, customerTokenService },
      )
    } catch (err) {
      caught = err
    }

    expect(isCustomerEmailChangeError(caught)).toBe(true)
    expect(caught).toMatchObject({
      reason: 'email_unchanged',
      status: 400,
      code: 'customer_accounts.email_unchanged',
    })
    expect(tx.flush).not.toHaveBeenCalled()
  })

  it('returns 404 for a user in another tenant or soft-deleted without anonymization', async () => {
    const { em, tx, customerSessionService, customerTokenService } = makeHarness()
    findOneWithDecryptionMock.mockResolvedValueOnce(null as never)
    const service = new CustomerUserService(em as unknown as EntityManager)

    let foreignErr: unknown
    try {
      await service.changeEmail(
        USER_ID,
        { tenantId: OTHER_TENANT_ID, organizationId: ORG_ID },
        'new@example.com',
        { customerSessionService, customerTokenService },
      )
    } catch (err) {
      foreignErr = err
    }
    expect(isCustomerEmailChangeError(foreignErr)).toBe(true)
    expect(foreignErr).toMatchObject({ reason: 'not_found', status: 404 })

    findOneWithDecryptionMock.mockResolvedValueOnce(
      makeUser({ deletedAt: new Date('2026-05-01T00:00:00.000Z'), anonymizedAt: null }) as never,
    )
    let deletedErr: unknown
    try {
      await service.changeEmail(
        USER_ID,
        { tenantId: TENANT_ID, organizationId: ORG_ID },
        'new@example.com',
        { customerSessionService, customerTokenService },
      )
    } catch (err) {
      deletedErr = err
    }
    expect(isCustomerEmailChangeError(deletedErr)).toBe(true)
    expect(deletedErr).toMatchObject({ reason: 'not_found', status: 404 })
    expect(tx.flush).not.toHaveBeenCalled()
  })
})
