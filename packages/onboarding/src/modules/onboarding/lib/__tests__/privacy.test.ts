import * as findMod from '@open-mercato/shared/lib/encryption/find'
import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import { OnboardingExistingAccountNotice, OnboardingRequest } from '../../data/entities'
import { privacy } from '../../privacy'
import userDeletedCleanup, { metadata as subscriberMetadata } from '../../subscribers/user-deleted-cleanup'
import { createOnboardingPrivacyHandler } from '../privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

const findWithDecryptionMock = findMod.findWithDecryption as jest.Mock

describe('onboardingPrivacyHandler', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const orgId = '00000000-0000-4000-8000-000000000002'
  const userId = '00000000-0000-4000-8000-000000000010'

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
  })

  it('reports an expired subject-resolution scan before running the fallback query', async () => {
    findWithDecryptionMock.mockResolvedValue([])
    const handler = createOnboardingPrivacyHandler({} as never)
    const markScanIncomplete = jest.fn()
    await expect(handler.findSubjects!(
      { tenantId, organizationId: orgId },
      { emails: ['jane@example.com'] },
      { deadlineMs: 0, markScanIncomplete },
    )).resolves.toEqual([])
    expect(markScanIncomplete).toHaveBeenCalledTimes(1)
    expect(findWithDecryptionMock).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])('fails closed on unreadable lookup ciphertext when dryRun is %s', async (dryRun) => {
    findWithDecryptionMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'opaque-row', email: 'AAAAAAAAAAAAAAAA:AAAA:AAAAAAAAAAAAAAAAAAAAAA==:v1' }])
    const em = { nativeDelete: jest.fn() }
    const handler = createOnboardingPrivacyHandler(em as never)
    const request = { scope: { tenantId, organizationId: orgId }, lookup: { emails: ['jane@example.com'] } }

    await expect(handler.eraseSubject!(request, { dryRun, mode: 'hard_delete' }))
      .rejects.toThrow('Onboarding privacy scan did not complete')
    expect(em.nativeDelete).not.toHaveBeenCalled()
  })

  it('declares a valid privacy module declaration with existing-account notices exempt and operationally pruned', () => {
    const validated = validatePrivacyDeclaration('onboarding', privacy)
    expect(validated.dataClasses).toHaveLength(1)
    expect(validated.dataClasses[0]?.id).toBe('onboarding.requests')
    expect(validated.dataClasses[0]?.tables).toEqual(['onboarding_requests'])
    expect(validated.dataClasses[0]?.identifierKinds).toEqual(['user_id', 'email'])
    expect(validated.exemptTables?.onboarding_existing_account_notices?.reason).toMatch(/cross-tenant|operational retention/i)
    expect(validated.operationalRetention?.[0]?.tables).toEqual([
      'onboarding_requests',
      'onboarding_existing_account_notices',
    ])
    expect(validated.tenantPurge?.onboarding_existing_account_notices).toEqual({
      kind: 'global',
      reason: expect.any(String),
    })
  })

  it('never queries or deletes onboarding_existing_account_notices during erasure preview or apply', async () => {
    findWithDecryptionMock.mockResolvedValue([])
    const nativeDelete = jest.fn().mockResolvedValue(0)
    const handler = createOnboardingPrivacyHandler({ nativeDelete } as any)
    const registeredInOtherTenant = {
      scope: { tenantId, organizationId: orgId },
      lookup: { emails: ['registered-elsewhere@example.com'] },
    }
    const unregistered = {
      scope: { tenantId, organizationId: orgId },
      lookup: { emails: ['unregistered@example.com'] },
    }

    const dryRegistered = await handler.eraseSubject!(registeredInOtherTenant, { dryRun: true, mode: 'hard_delete' })
    const dryUnregistered = await handler.eraseSubject!(unregistered, { dryRun: true, mode: 'hard_delete' })
    expect(dryRegistered).toEqual(dryUnregistered)
    expect(dryRegistered.deleted).toBe(0)
    expect(dryRegistered.tableBreakdown).toEqual([])
    expect(dryRegistered.deletedRefs).toEqual([])

    const applied = await handler.eraseSubject!(registeredInOtherTenant, { dryRun: false, mode: 'hard_delete' })
    expect(applied.deleted).toBe(0)
    expect(applied.tableBreakdown).toEqual([])
    expect(nativeDelete).not.toHaveBeenCalled()
    for (const call of findWithDecryptionMock.mock.calls) {
      expect(call[1]).toBe(OnboardingRequest)
      expect(call[1]).not.toBe(OnboardingExistingAccountNotice)
    }
  })

  it('erases tenant-scoped onboarding requests matched by email without querying or deleting notice rows', async () => {
    findWithDecryptionMock
      .mockResolvedValueOnce([
        { id: 'req-email-1', email: 'tenant-user@example.com', tenantId, organizationId: orgId },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: 'req-email-1', email: 'tenant-user@example.com', tenantId, organizationId: orgId },
      ])
      .mockResolvedValueOnce([])
    const nativeDelete = jest.fn().mockResolvedValue(1)
    const handler = createOnboardingPrivacyHandler({ nativeDelete } as any)
    const request = {
      scope: { tenantId, organizationId: orgId },
      lookup: { emails: ['tenant-user@example.com'] },
    }

    const dry = await handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete' })
    expect(nativeDelete).not.toHaveBeenCalled()
    expect(dry.deleted).toBe(1)
    expect(dry.tableBreakdown).toEqual([
      { table: 'onboarding_requests', action: 'delete', count: 1 },
    ])

    const applied = await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete' })
    expect(applied.deleted).toBe(1)
    expect(nativeDelete).toHaveBeenCalledTimes(1)
    expect(nativeDelete).toHaveBeenCalledWith(OnboardingRequest, {
      id: { $in: ['req-email-1'] },
      tenantId,
    })
    for (const call of findWithDecryptionMock.mock.calls) {
      expect(call[1]).toBe(OnboardingRequest)
    }
  })

  it('finds auth:user subjects by email within tenant scope', async () => {
    findWithDecryptionMock
      .mockResolvedValueOnce([
        {
          id: 'req-1',
          email: 'Jane.Doe@Example.com',
          tenantId,
          organizationId: orgId,
          userId,
        },
      ])
      .mockResolvedValueOnce([])

    const handler = createOnboardingPrivacyHandler({} as any)
    const found = await handler.findSubjects!(
      { tenantId, organizationId: orgId },
      { identifiers: [{ kind: 'email', value: '  jane.doe@example.com ' }] },
    )
    expect(found).toEqual([{ kind: 'auth:user', id: userId }])
  })

  it('exports onboarding requests while omitting passwordHash, emailHash, and tokenHash', async () => {
    findWithDecryptionMock.mockResolvedValue([
      {
        id: 'req-1',
        email: 'jane@example.com',
        emailHash: 'v2:secret-email-hash',
        tokenHash: 'sha256-secret-token-hash',
        passwordHash: '$argon2id$secret-password-hash',
        status: 'completed',
        firstName: 'Jane',
        lastName: 'Doe',
        organizationName: 'Acme Corp',
        locale: 'en',
        termsAccepted: true,
        marketingConsent: false,
        tenantId,
        organizationId: orgId,
        userId,
        expiresAt: new Date('2026-12-02T10:00:00.000Z'),
        completedAt: new Date('2026-12-01T11:00:00.000Z'),
        lastEmailSentAt: new Date('2026-12-01T10:00:00.000Z'),
        createdAt: new Date('2026-12-01T10:00:00.000Z'),
        updatedAt: new Date('2026-12-01T11:00:00.000Z'),
        deletedAt: null,
      },
    ])

    const handler = createOnboardingPrivacyHandler({} as any)
    const request = {
      scope: { tenantId, organizationId: orgId },
      subject: { kind: 'auth:user', id: userId },
      lookup: {},
    }

    const count = await handler.countSubject!(request)
    expect(count).toEqual({
      sections: [{ key: 'onboarding_requests', records: 1 }],
      files: 0,
    })

    const exported = await handler.exportSubject(request)
    const serialized = JSON.stringify(exported)
    expect(serialized).not.toContain('passwordHash')
    expect(serialized).not.toContain('$argon2id$secret-password-hash')
    expect(serialized).not.toContain('emailHash')
    expect(serialized).not.toContain('v2:secret-email-hash')
    expect(serialized).not.toContain('tokenHash')
    expect(serialized).not.toContain('sha256-secret-token-hash')
    expect(exported.sections[0]?.records[0]).toMatchObject({
      id: 'req-1',
      email: 'jane@example.com',
      firstName: 'Jane',
      lastName: 'Doe',
      organizationName: 'Acme Corp',
      organizationId: orgId,
    })
  })

  it('supports dryRun and deletes matched onboarding requests on erase', async () => {
    findWithDecryptionMock.mockResolvedValue([
      { id: 'req-1', userId, tenantId, organizationId: null },
    ])
    const nativeDelete = jest.fn().mockResolvedValue(1)
    const handler = createOnboardingPrivacyHandler({ nativeDelete } as any)
    const request = {
      scope: { tenantId, organizationId: orgId },
      subject: { kind: 'auth:user', id: userId },
      lookup: {},
    }

    const dry = await handler.eraseSubject!(request, { dryRun: true })
    expect(nativeDelete).not.toHaveBeenCalled()
    expect(dry.deleted).toBe(1)
    expect(dry.deletedRefs).toEqual([
      { entityType: 'onboarding:onboarding_request', recordId: 'req-1', organizationId: null },
    ])
    expect(dry.tableBreakdown).toEqual([
      { table: 'onboarding_requests', action: 'delete', count: 1 },
    ])

    const applied = await handler.eraseSubject!(request, { dryRun: false })
    expect(applied.deleted).toBe(1)
    expect(nativeDelete).toHaveBeenCalledWith(OnboardingRequest, {
      id: { $in: ['req-1'] },
      tenantId,
    })
  })

  it('cleans up onboarding requests on auth.user.deleted and fails closed when invalid', async () => {
    expect(subscriberMetadata).toEqual({
      event: 'auth.user.deleted',
      persistent: true,
      id: 'onboarding:user-deleted-cleanup',
    })

    const nativeDelete = jest.fn().mockResolvedValue(1)
    const em = { fork: jest.fn(() => ({ nativeDelete })) }
    const ctx = { resolve: jest.fn(() => em) }

    await userDeletedCleanup({ id: userId }, ctx)
    expect(em.fork).not.toHaveBeenCalled()

    findWithDecryptionMock.mockResolvedValue([{ id: 'req-1', organizationId: orgId }])
    await userDeletedCleanup({ id: userId, tenantId }, ctx)
    expect(nativeDelete).toHaveBeenCalledWith(OnboardingRequest, {
      id: { $in: ['req-1'] },
      tenantId,
    })
  })
})
