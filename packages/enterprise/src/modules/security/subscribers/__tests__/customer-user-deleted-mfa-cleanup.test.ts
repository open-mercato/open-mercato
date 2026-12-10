import cleanupSubscriber, { metadata } from '../customer-user-deleted-mfa-cleanup'
import { MfaChallenge, MfaRecoveryCode, PrincipalType, UserMfaMethod } from '../../data/entities'

const USER_ID = '7b0d7a9e-3c35-4d8e-9a43-1f8b2a6c4d10'
const TENANT_ID = '2f1c3b4a-5d6e-4f70-8a91-b2c3d4e5f601'
const ORG_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d'

function createContext() {
  const emFork = {
    nativeUpdate: jest.fn(async () => 1),
    nativeDelete: jest.fn(async () => 1),
  }
  const ctx = {
    resolve: jest.fn((name: string) => {
      if (name === 'em') return { fork: () => emFork }
      return undefined
    }),
  }
  return { emFork, ctx }
}

describe('customer user deleted MFA cleanup subscriber', () => {
  test('subscribes persistently to the customer user deletion event', () => {
    expect(metadata).toEqual({
      event: 'customer_accounts.user.deleted',
      persistent: true,
      id: 'security:customer-user-deleted-mfa-cleanup',
    })
  })

  test('soft-deletes methods, deletes recovery codes and expires open challenges for the customer principal', async () => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date('2026-12-02T10:00:00.000Z'))
    const { emFork, ctx } = createContext()

    await cleanupSubscriber({ id: USER_ID, tenantId: TENANT_ID, organizationId: ORG_ID, email: 'buyer@example.com' }, ctx)

    const now = new Date('2026-12-02T10:00:00.000Z')
    const principalScope = { principalType: PrincipalType.CUSTOMER_USER, userId: USER_ID, tenantId: TENANT_ID }
    expect(emFork.nativeUpdate).toHaveBeenCalledWith(
      UserMfaMethod,
      { ...principalScope, deletedAt: null },
      { isActive: false, deletedAt: now, updatedAt: now },
    )
    expect(emFork.nativeDelete).toHaveBeenCalledWith(MfaRecoveryCode, principalScope)
    expect(emFork.nativeUpdate).toHaveBeenCalledWith(
      MfaChallenge,
      { ...principalScope, verifiedAt: null, expiresAt: { $gt: now } },
      { expiresAt: now },
    )
    jest.useRealTimers()
  })

  test('never touches backoffice user principals', async () => {
    const { emFork, ctx } = createContext()
    await cleanupSubscriber({ id: USER_ID, tenantId: TENANT_ID }, ctx)
    const filters = [
      ...emFork.nativeUpdate.mock.calls.map((call) => call[1]),
      ...emFork.nativeDelete.mock.calls.map((call) => call[1]),
    ] as Array<Record<string, unknown>>
    expect(filters).toHaveLength(3)
    for (const filter of filters) {
      expect(filter.principalType).toBe(PrincipalType.CUSTOMER_USER)
      expect(filter.tenantId).toBe(TENANT_ID)
    }
  })

  test.each([
    ['missing payload', undefined],
    ['missing id', { tenantId: TENANT_ID }],
    ['missing tenant', { id: USER_ID }],
    ['non-uuid id', { id: 'not-a-uuid', tenantId: TENANT_ID }],
  ])('ignores an invalid payload (%s)', async (_label, payload) => {
    const { emFork, ctx } = createContext()
    await cleanupSubscriber(payload, ctx)
    expect(ctx.resolve).not.toHaveBeenCalled()
    expect(emFork.nativeUpdate).not.toHaveBeenCalled()
    expect(emFork.nativeDelete).not.toHaveBeenCalled()
  })
})
