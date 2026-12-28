import type { EntityManager } from '@mikro-orm/postgresql'
import { ConsentEvent, ConsentSubject, Role, User, UserConsent, UserRole } from '../../data/entities'
import { createAuthPrivacyHandler } from '../privacy'
import { deriveConsentSubjectRef, verifyConsentIntegrityHash } from '../consentIntegrity'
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
  hasConsentSubject?: boolean
  consentEventCount?: number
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
  const consentSubject = {
    id: 'consent-subject-1',
    userId: USER_ID.toLowerCase(),
    tenantId: TENANT_ID,
    subjectSalt: 'dGVzdC1zYWx0LXZhbHVlLTAwMDAwMDAwMDAwMDAwMDA=',
  }
  const nativeDelete = jest.fn(async () => 1)
  const nativeUpdate = jest.fn(async () => 1)
  const flush = jest.fn(async () => undefined)
  const execute = jest.fn(async () => [])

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
  const findOne = jest.fn(async (entity: unknown) => {
    if (entity === User) return user
    if (entity === ConsentSubject && options.hasConsentSubject) return consentSubject
    return null
  })
  const count = jest.fn(async (entity: unknown) => {
    if (entity === UserConsent && options.hasConsent) return 1
    if (entity === ConsentEvent && options.hasConsentSubject) return options.consentEventCount ?? 2
    return 0
  })

  const tx = { find, findOne, count, nativeDelete, nativeUpdate, flush, execute }
  const em = {
    find,
    findOne,
    count,
    nativeDelete,
    nativeUpdate,
    flush,
    execute,
    fork: jest.fn(),
    transactional: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
  }
  em.fork.mockReturnValue(em)
  return { em: em as unknown as EntityManager, tx, user, consent, consentSubject, nativeDelete, nativeUpdate, flush }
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

  it('destroys ConsentSubject and UserConsent projections and retains anonymized consent_events when ConsentSubject exists', async () => {
    const { em, tx, consentSubject, nativeDelete, nativeUpdate } = makeAuthEm({
      hasConsent: true,
      hasConsentSubject: true,
      consentEventCount: 3,
    })
    const eraseConsentSubject = jest.fn(async ({ userId, tenantId, tx: passedTx }) => {
      expect(passedTx).toBe(tx)
      expect(userId).toBe(USER_ID)
      expect(tenantId).toBe(TENANT_ID)
      return { found: true, eventsAnonymized: 3, projectionsDeleted: 1, subjectDeleted: true }
    })
    const handler = createAuthPrivacyHandler(em, null, { eraseConsentSubject })

    const dryRun = await handler.eraseSubject!(
      { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, subject: { kind: 'auth:user', id: USER_ID }, lookup: {} },
      { dryRun: true, mode: 'anonymize' },
    )
    expect(dryRun.retained).toEqual([
      expect.objectContaining({
        table: 'consent_events',
        count: 3,
        reason: 'legal_retention',
        disposition: 'independent_evidence',
      }),
    ])
    expect(dryRun.tableBreakdown).toEqual(
      expect.arrayContaining([
        { table: 'consent_subjects', action: 'delete', count: 1 },
        { table: 'user_consents', action: 'delete', count: 1 },
        { table: 'consent_events', action: 'retain', count: 3, reason: 'legal_retention' },
      ]),
    )
    expect(eraseConsentSubject).not.toHaveBeenCalled()

    const applied = await handler.eraseSubject!(
      { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, subject: { kind: 'auth:user', id: USER_ID }, lookup: {} },
      { dryRun: false, mode: 'anonymize' },
    )
    expect(applied.blockers).toEqual([])
    expect(eraseConsentSubject).toHaveBeenCalledTimes(1)

    // Fallback when consentLogService is omitted runs createConsentLogService(tx) inside the transaction
    const fallbackHandler = createAuthPrivacyHandler(em)
    await fallbackHandler.eraseSubject!(
      { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, subject: { kind: 'auth:user', id: USER_ID }, lookup: {} },
      { dryRun: false, mode: 'anonymize' },
    )
    const expectedSubjectRef = deriveConsentSubjectRef(consentSubject.subjectSalt, USER_ID.toLowerCase())
    expect(nativeUpdate).toHaveBeenCalledWith(
      ConsentEvent,
      { subjectRef: expectedSubjectRef, tenantId: TENANT_ID },
      expect.objectContaining({ ipAddress: null, anonymizedAt: expect.any(Date) }),
    )
    expect(nativeDelete).toHaveBeenCalledWith(UserConsent, { userId: USER_ID.toLowerCase(), tenantId: TENANT_ID })
    expect(nativeDelete).toHaveBeenCalledWith(ConsentSubject, { id: consentSubject.id })
  })

  it('does not match organizationId:null users in organization-scoped lockSubject or eraseSubject, but still matches them in tenant-wide erasure', async () => {
    const orglessUser = {
      id: USER_ID,
      tenantId: TENANT_ID,
      organizationId: null as string | null,
      email: 'tenant-staff@example.com',
      emailHash: 'oldhash',
      name: 'Tenant Staff',
      passwordHash: 'bcrypt',
      isConfirmed: true,
      kind: 'human' as const,
      deletedAt: null as Date | null,
      anonymizedAt: null as Date | null,
    }
    const matchesUserWhere = (where: Record<string, unknown>) => {
      if (where.id !== orglessUser.id) return false
      if (where.tenantId !== orglessUser.tenantId) return false
      if ('$or' in where) {
        const clauses = where.$or as Array<Record<string, unknown>>
        return clauses.some((clause) => clause.organizationId === orglessUser.organizationId)
      }
      if ('organizationId' in where) {
        return where.organizationId === orglessUser.organizationId
      }
      return true
    }

    const nativeDelete = jest.fn(async () => 1)
    const nativeUpdate = jest.fn(async () => 1)
    const flush = jest.fn(async () => undefined)
    const findOne = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === User) return matchesUserWhere(where) ? orglessUser : null
      return null
    })
    const find = jest.fn(async () => [])
    const count = jest.fn(async () => 0)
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
    const handler = createAuthPrivacyHandler(em as unknown as EntityManager)

    // Organization-scoped lockSubject and eraseSubject MUST NOT match organizationId: null
    const orgScopedLock = await handler.lockSubject!(
      { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, subject: { kind: 'auth:user', id: USER_ID }, lookup: {} },
      { runId: 'r-org', receiptId: 'rc-org', leaseToken: 'l-org' },
    )
    expect(orgScopedLock).toEqual({ locked: false })

    const orgScopedDryRun = await handler.eraseSubject!(
      { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, subject: { kind: 'auth:user', id: USER_ID }, lookup: {} },
      { dryRun: true, mode: 'anonymize' },
    )
    expect(orgScopedDryRun.anonymized).toBe(0)
    expect(orgScopedDryRun.deleted).toBe(0)

    const orgScopedErase = await handler.eraseSubject!(
      { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, subject: { kind: 'auth:user', id: USER_ID }, lookup: {} },
      { dryRun: false, mode: 'hard_delete' },
    )
    expect(orgScopedErase.deleted).toBe(0)
    expect(nativeDelete).not.toHaveBeenCalled()
    expect(nativeUpdate).not.toHaveBeenCalled()

    // Verify no User lookup query included $or with organizationId: null
    const userQueries = findOne.mock.calls
      .filter(([entity]) => entity === User)
      .map(([, where]) => where)
    expect(userQueries.length).toBeGreaterThan(0)
    for (const where of userQueries) {
      expect(where).toEqual({ id: USER_ID, tenantId: TENANT_ID, organizationId: ORG_ID })
    }

    // Tenant-wide erasure (no organizationId) still matches organizationId: null
    const tenantWideLock = await handler.lockSubject!(
      { scope: { tenantId: TENANT_ID }, subject: { kind: 'auth:user', id: USER_ID }, lookup: {} },
      { runId: 'r-tenant', receiptId: 'rc-tenant', leaseToken: 'l-tenant' },
    )
    expect(tenantWideLock).toEqual({ locked: true })

    const tenantWideErase = await handler.eraseSubject!(
      { scope: { tenantId: TENANT_ID }, subject: { kind: 'auth:user', id: USER_ID }, lookup: {} },
      { dryRun: false, mode: 'anonymize' },
    )
    expect(tenantWideErase.anonymized).toBe(1)
    expect(orglessUser.email).toBe(`erased+${USER_ID}@erased.invalid`)
  })
})
