/** @jest-environment node */
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  CustomerUser,
  CustomerUserAcl,
  CustomerUserEmailVerification,
  CustomerUserInvitation,
  CustomerUserPasswordReset,
  CustomerUserRole,
  CustomerUserSession,
} from '@open-mercato/core/modules/customer_accounts/data/entities'
import { CustomerUserService } from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import { hashForLookup, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

const findOneWithDecryptionMock = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG_ID = '33333333-3333-4333-8333-333333333333'
const USER_ID = '44444444-4444-4444-8444-444444444444'
const COMPANY_ID = '55555555-5555-4555-8555-555555555555'
const PERSON_ID = '66666666-6666-4666-8666-666666666666'

function makeUser(overrides: Partial<CustomerUser> = {}): CustomerUser {
  const email = overrides.email ?? 'alice@example.com'
  return {
    id: USER_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    email,
    emailHash: overrides.emailHash ?? hashForLookup(email),
    passwordHash: '$2a$10$secret-hash',
    displayName: 'Alice Example',
    emailVerifiedAt: new Date('2026-01-01T00:00:00.000Z'),
    failedLoginAttempts: 3,
    lockedUntil: new Date('2026-12-31T00:00:00.000Z'),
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

function makeEm() {
  const tx = {
    nativeDelete: jest.fn(async () => 1),
    nativeUpdate: jest.fn(async () => 0),
    flush: jest.fn(async () => undefined),
  }
  const em = {
    findOne: jest.fn(async () => null),
    nativeDelete: jest.fn(async () => 0),
    nativeUpdate: jest.fn(async () => 0),
    fork: jest.fn(),
    transactional: jest.fn(async (cb: (txEm: unknown) => Promise<unknown>) => cb(tx)),
  }
  em.fork.mockReturnValue(em)
  return { em, tx }
}

describe('CustomerUserService.softDelete', () => {
  beforeEach(() => {
    findOneWithDecryptionMock.mockReset()
  })

  it('delegates to anonymize with explicit scope, clears credentials/children, and writes placeholders via managed flush', async () => {
    const user = makeUser({ email: 'alice@example.com', emailHash: 'legacy-hash-value' })
    const { em, tx } = makeEm()
    findOneWithDecryptionMock.mockResolvedValue(user as never)
    const service = new CustomerUserService(em as unknown as EntityManager)

    await service.softDelete(USER_ID, { tenantId: TENANT_ID, organizationId: ORG_ID })

    expect(em.fork).toHaveBeenCalledTimes(1)
    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
      tx,
      CustomerUser,
      { id: USER_ID, tenantId: TENANT_ID, organizationId: ORG_ID },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )

    expect(tx.nativeDelete).toHaveBeenCalledWith(CustomerUserSession, { user: USER_ID })
    expect(tx.nativeDelete).toHaveBeenCalledWith(CustomerUserEmailVerification, { user: USER_ID })
    expect(tx.nativeDelete).toHaveBeenCalledWith(CustomerUserPasswordReset, { user: USER_ID })
    expect(tx.nativeDelete).toHaveBeenCalledWith(CustomerUserRole, { user: USER_ID })
    expect(tx.nativeDelete).toHaveBeenCalledWith(CustomerUserAcl, { user: USER_ID, tenantId: TENANT_ID })
    expect(tx.nativeDelete).toHaveBeenCalledWith(CustomerUserInvitation, {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      emailHash: {
        $in: expect.arrayContaining([...lookupHashCandidates('alice@example.com'), 'legacy-hash-value']),
      },
    })

    const expectedPlaceholder = `erased+${USER_ID}@erased.invalid`
    expect(user.email).toBe(expectedPlaceholder)
    expect(user.emailHash).toBe(hashForLookup(expectedPlaceholder))
    expect(user.displayName).toBe('Anonymized user')
    expect(user.passwordHash).toBeNull()
    expect(user.personEntityId).toBeNull()
    expect(user.customerEntityId).toBe(COMPANY_ID)
    expect(user.isActive).toBe(false)
    expect(user.deletedAt).toBeInstanceOf(Date)
    expect(user.anonymizedAt).toBeInstanceOf(Date)
    expect(user.sessionsRevokedAt).toBeInstanceOf(Date)
    expect(user.failedLoginAttempts).toBe(0)
    expect(user.lockedUntil).toBeNull()
    expect(user.deletionCleanupPendingAt).toBeInstanceOf(Date)
    expect(user.deletionCleanupNextAttemptAt).toBeInstanceOf(Date)
    expect(user.deletionCleanupDeletedBy).toBeNull()
    expect(user.deletionCleanupAttempts).toBe(0)

    expect(tx.flush).toHaveBeenCalledTimes(1)
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(tx.nativeUpdate).not.toHaveBeenCalled()
  })

  it('resolves tenant and organization scope when legacy callers omit scope', async () => {
    const user = makeUser()
    const { em, tx } = makeEm()
    em.findOne.mockResolvedValue({ id: USER_ID, tenantId: TENANT_ID, organizationId: ORG_ID } as never)
    findOneWithDecryptionMock.mockResolvedValue(user as never)
    const service = new CustomerUserService(em as unknown as EntityManager)

    await service.softDelete(USER_ID)

    expect(em.findOne).toHaveBeenCalledWith(
      CustomerUser,
      { id: USER_ID },
      { fields: ['id', 'tenantId', 'organizationId'] },
    )
    expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
      tx,
      CustomerUser,
      { id: USER_ID, tenantId: TENANT_ID, organizationId: ORG_ID },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(user.email).toBe(`erased+${USER_ID}@erased.invalid`)
    expect(user.passwordHash).toBeNull()
    expect(tx.flush).toHaveBeenCalledTimes(1)
  })

  it('no-ops without touching child tables when scope does not match', async () => {
    const { em, tx } = makeEm()
    findOneWithDecryptionMock.mockResolvedValue(null as never)
    const service = new CustomerUserService(em as unknown as EntityManager)

    await service.softDelete(USER_ID, { tenantId: TENANT_ID, organizationId: OTHER_ORG_ID })

    expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
      tx,
      CustomerUser,
      { id: USER_ID, tenantId: TENANT_ID, organizationId: OTHER_ORG_ID },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      { tenantId: TENANT_ID, organizationId: OTHER_ORG_ID },
    )
    expect(tx.nativeDelete).not.toHaveBeenCalled()
    expect(tx.flush).not.toHaveBeenCalled()
  })

  it('preserves an existing deletedAt timestamp when anonymizing an already soft-deleted row', async () => {
    const originalDeletedAt = new Date('2026-03-01T12:00:00.000Z')
    const user = makeUser({ deletedAt: originalDeletedAt })
    const { em, tx } = makeEm()
    findOneWithDecryptionMock.mockResolvedValue(user as never)
    const service = new CustomerUserService(em as unknown as EntityManager)

    await service.softDelete(USER_ID, { tenantId: TENANT_ID, organizationId: ORG_ID })

    expect(user.deletedAt).toBe(originalDeletedAt)
    expect(user.anonymizedAt).toBeInstanceOf(Date)
    expect(user.deletionCleanupPendingAt).toBeInstanceOf(Date)
    expect(tx.flush).toHaveBeenCalledTimes(1)
  })

  it('records deletedBy atomically when staff soft-deletes a user and leaves cleanup intent unset on direct anonymize', async () => {
    const actorId = '77777777-7777-4777-8777-777777777777'
    const staffDeletedUser = makeUser()
    const { em, tx } = makeEm()
    findOneWithDecryptionMock.mockResolvedValueOnce(staffDeletedUser as never)
    const service = new CustomerUserService(em as unknown as EntityManager)

    await service.softDelete(USER_ID, { tenantId: TENANT_ID, organizationId: ORG_ID }, { deletedBy: actorId })

    expect(staffDeletedUser.deletionCleanupPendingAt).toBeInstanceOf(Date)
    expect(staffDeletedUser.deletionCleanupDeletedBy).toBe(actorId)
    expect(staffDeletedUser.deletionCleanupNextAttemptAt).toBeInstanceOf(Date)
    expect(staffDeletedUser.deletionCleanupAttempts).toBe(0)

    const privacyUser = makeUser()
    findOneWithDecryptionMock.mockResolvedValueOnce(privacyUser as never)
    await service.anonymize(USER_ID, { tenantId: TENANT_ID, organizationId: ORG_ID })

    expect(privacyUser.deletionCleanupPendingAt).toBeUndefined()
    expect(tx.flush).toHaveBeenCalledTimes(2)
  })

  it('reuses a caller-supplied ownerTx without opening a nested fork or transaction', async () => {
    const user = makeUser()
    const { em, tx } = makeEm()
    findOneWithDecryptionMock.mockResolvedValueOnce(user as never)
    const service = new CustomerUserService(em as unknown as EntityManager)

    await service.softDelete(
      USER_ID,
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      { ownerTx: tx as unknown as EntityManager },
    )

    expect(em.fork).not.toHaveBeenCalled()
    expect(em.transactional).not.toHaveBeenCalled()
    expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
      tx,
      CustomerUser,
      { id: USER_ID, tenantId: TENANT_ID, organizationId: ORG_ID },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(tx.flush).toHaveBeenCalledTimes(1)
  })
})
