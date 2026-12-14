import type { EntityManager } from '@mikro-orm/postgresql'
import { Role, User, UserConsent, UserRole } from '../../data/entities'
import { createAuthPrivacyHandler } from '../privacy'
import { verifyConsentIntegrityHash } from '../consentIntegrity'
import { lockUserRoleWriterAuthorizationState } from '../authorizationStateLocks'

jest.mock('../authorizationStateLocks', () => ({
  lockUserRoleWriterAuthorizationState: jest.fn(async () => undefined),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '44444444-4444-4444-8444-444444444444'

function makeAuthEm(options: {
  kind?: 'human' | 'agent' | 'service'
  protectedRoleFloorHit?: boolean
  hasConsent?: boolean
} = {}) {
  const user = {
    id: USER_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    email: 'staff@example.com',
    emailHash: 'oldhash',
    name: 'Staff Member',
    passwordHash: 'bcrypt',
    isConfirmed: true,
    kind: options.kind ?? 'human',
    deletedAt: null as Date | null,
    anonymizedAt: null as Date | null,
  }
  const consent = {
    id: 'consent-1',
    userId: USER_ID,
    consentType: 'terms',
    isGranted: true,
    grantedAt: new Date('2026-01-01T00:00:00Z'),
    withdrawnAt: null,
    ipAddress: '192.168.1.5',
    source: 'web-signup',
    integrityHash: 'old-hmac',
  }
  const nativeDelete = jest.fn(async () => 1)
  const nativeUpdate = jest.fn(async () => 1)
  const flush = jest.fn(async () => undefined)

  const find = jest.fn(async (entity: unknown) => {
    if (entity === Role) {
      return options.protectedRoleFloorHit ? [{ id: 'role-sa', minActiveHolders: 1 }] : []
    }
    if (entity === UserRole) {
      return options.protectedRoleFloorHit ? [{ user: USER_ID }] : []
    }
    if (entity === UserConsent) {
      return options.hasConsent ? [consent] : []
    }
    return []
  })
  const findOne = jest.fn(async (entity: unknown) => (entity === User ? user : null))
  const count = jest.fn(async (entity: unknown) => (entity === UserConsent && options.hasConsent ? 1 : 0))

  const tx = { find, findOne, count, nativeDelete, nativeUpdate, flush }
  const em = {
    find,
    findOne,
    count,
    nativeDelete,
    nativeUpdate,
    flush,
    fork: jest.fn(),
    transactional: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
  }
  em.fork.mockReturnValue(em)
  return { em: em as unknown as EntityManager, user, consent, nativeDelete, nativeUpdate, flush }
}

describe('authPrivacyHandler.lockSubject & eraseSubject', () => {
  it('blocks protected_principal (agent/service accounts) with zero writes', async () => {
    const { em, nativeDelete } = makeAuthEm({ kind: 'agent' })
    const handler = createAuthPrivacyHandler(em)

    const locked = await handler.lockSubject!(
      { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, subject: { kind: 'auth:user', id: USER_ID }, lookup: {} },
      { runId: 'r1', receiptId: 'rc1', leaseToken: 'l1' },
    )
    expect(locked).toEqual({
      locked: false,
      blockers: [expect.objectContaining({ reason: 'protected_principal' })],
    })

    const result = await handler.eraseSubject!(
      { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, subject: { kind: 'auth:user', id: USER_ID }, lookup: {} },
      { dryRun: false, mode: 'hard_delete', fallbackToAnonymize: true },
    )
    expect(result.blockers).toEqual([
      expect.objectContaining({ reason: 'protected_principal', canFallbackAnonymize: false }),
    ])
    expect(nativeDelete).not.toHaveBeenCalled()
  })

  it('blocks protected_role_floor (last protected admin) in both modes', async () => {
    const { em, nativeDelete } = makeAuthEm({ protectedRoleFloorHit: true })
    const handler = createAuthPrivacyHandler(em)

    const lock = await handler.lockSubject!(
      { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, subject: { kind: 'auth:user', id: USER_ID }, lookup: {} },
      { runId: 'r1', receiptId: 'rc1', leaseToken: 'l1' },
    )
    expect(lock).toEqual({ locked: false, blockers: [expect.objectContaining({ reason: 'protected_role_floor' })] })
    expect(lockUserRoleWriterAuthorizationState).toHaveBeenCalledWith(
      expect.anything(),
      { userIds: [USER_ID], roleIds: ['role-sa'] },
    )

    const result = await handler.eraseSubject!(
      { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, subject: { kind: 'auth:user', id: USER_ID }, lookup: {} },
      { dryRun: false, mode: 'anonymize' },
    )
    expect(result.blockers).toEqual([
      expect.objectContaining({ reason: 'protected_role_floor', canFallbackAnonymize: false }),
    ])
    expect(nativeDelete).not.toHaveBeenCalled()
  })

  it('anonymizes user and scrubs user_consents PII with recomputed integrityHash', async () => {
    const { em, user, consent } = makeAuthEm({ hasConsent: true })
    const handler = createAuthPrivacyHandler(em)

    const result = await handler.eraseSubject!(
      { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, subject: { kind: 'auth:user', id: USER_ID }, lookup: {} },
      { dryRun: false, mode: 'anonymize' },
    )
    expect(result.blockers).toEqual([])
    expect(result.anonymized).toBe(1)
    expect(result.retained).toEqual([
      expect.objectContaining({ table: 'user_consents', reason: 'legal_retention', disposition: 'independent_evidence' }),
    ])
    expect(user.email).toBe(`erased+${USER_ID}@erased.invalid`)
    expect(user.name).toBeNull()
    expect(user.passwordHash).toBeNull()
    expect(user.anonymizedAt).toBeInstanceOf(Date)
    expect(consent.ipAddress).toBeNull()
    expect(consent.source).toBeNull()
    expect(
      verifyConsentIntegrityHash(
        {
          userId: consent.userId,
          consentType: consent.consentType,
          isGranted: consent.isGranted,
          grantedAt: consent.grantedAt,
          withdrawnAt: consent.withdrawnAt,
          ipAddress: null,
          source: null,
        },
        consent.integrityHash,
      ),
    ).toBe(true)
  })

  it('hard-deletes user while retaining scrubbed user_consents proof', async () => {
    const { em, nativeDelete } = makeAuthEm({ hasConsent: true })
    const handler = createAuthPrivacyHandler(em)

    const result = await handler.eraseSubject!(
      { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, subject: { kind: 'auth:user', id: USER_ID }, lookup: {} },
      { dryRun: false, mode: 'hard_delete' },
    )
    expect(result.blockers).toEqual([])
    expect(result.deletedRefs).toEqual([{ entityType: 'auth:user', recordId: USER_ID, organizationId: ORG_ID }])
    expect(nativeDelete).toHaveBeenCalledWith(User, expect.objectContaining({ id: USER_ID }))
  })
})
