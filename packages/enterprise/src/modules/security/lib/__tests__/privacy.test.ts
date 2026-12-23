import type { EntityManager } from '@mikro-orm/postgresql'
import { PrincipalType } from '../../data/entities'
import { createSecurityPrivacyHandler } from '../privacy'
import handleUserDeleted from '../../subscribers/user-deleted-cleanup'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'

const mockedFind = findWithDecryption as jest.Mock

function createMockEm() {
  const nativeDelete = jest.fn(async () => 1)
  const tx = { nativeDelete } as unknown as EntityManager
  const em = {
    nativeDelete,
    fork: jest.fn(() => ({
      transactional: jest.fn(async (fn: (txEm: EntityManager) => Promise<unknown>) => fn(tx)),
    })),
  } as unknown as EntityManager
  return { em, nativeDelete }
}

describe('security privacy handler & subscriber', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('exports MFA methods without secrets and counts unused recovery codes', async () => {
    const { em } = createMockEm()
    mockedFind
      .mockResolvedValueOnce([
        {
          id: 'm1',
          type: 'totp',
          label: 'Work Authenticator',
          secret: 'SUPER-SECRET-TOTP',
          secretHash: 'hash',
          providerMetadata: { email: 'alice@example.com' },
          isActive: true,
          createdAt: new Date('2026-01-01T00:00:00Z'),
          lastUsedAt: null,
          organizationId: 'org-1',
        },
      ])
      .mockResolvedValueOnce([
        { id: 'rc1', isUsed: false, codeHash: 'hash1' },
        { id: 'rc2', isUsed: true, codeHash: 'hash2' },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])

    const handler = createSecurityPrivacyHandler(em)
    const exported = await handler.exportSubject({
      scope: { tenantId: 't1', organizationId: 'org-1' },
      subject: { kind: 'auth:user', id: 'u1' },
      lookup: {},
    })

    const json = JSON.stringify(exported)
    expect(json).not.toContain('SUPER-SECRET-TOTP')
    expect(json).not.toContain('hash1')
    expect(exported.sections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'user_mfa_methods',
          records: [expect.objectContaining({ id: 'm1', type: 'totp', label: 'Work Authenticator' })],
        }),
        expect.objectContaining({
          key: 'mfa_recovery_codes',
          records: [{ unusedCount: 1, totalCount: 2 }],
        }),
      ]),
    )
  })

  it('erases all user MFA rows on apply and does not write on dryRun', async () => {
    const { em, nativeDelete } = createMockEm()
    const setupRows = () => {
      mockedFind
        .mockResolvedValueOnce([{ id: 'm1', organizationId: 'org-1' }])
        .mockResolvedValueOnce([{ id: 'rc1' }])
        .mockResolvedValueOnce([{ id: 'ch1', organizationId: 'org-1' }])
        .mockResolvedValueOnce([{ id: 'vs1' }])
        .mockResolvedValueOnce([{ id: 'ss1', scopeOrganizationId: 'org-1' }])
        .mockResolvedValueOnce([{ id: 'sa1', organizationId: 'org-1' }])
        .mockResolvedValueOnce([{ id: 'kd1' }])
        .mockResolvedValueOnce([{ id: 'mr1' }])
        .mockResolvedValueOnce([{ id: 'ni1', organizationId: 'org-1' }])
    }

    const handler = createSecurityPrivacyHandler(em)
    setupRows()
    const preview = await handler.eraseSubject!(
      { scope: { tenantId: 't1' }, subject: { kind: 'auth:user', id: 'u1' }, lookup: {} },
      { dryRun: true, mode: 'hard_delete' },
    )
    expect(preview.deleted).toBe(9)
    expect(nativeDelete).not.toHaveBeenCalled()

    setupRows()
    const applied = await handler.eraseSubject!(
      { scope: { tenantId: 't1' }, subject: { kind: 'auth:user', id: 'u1' }, lookup: {} },
      { dryRun: false, mode: 'hard_delete' },
    )
    expect(applied.deleted).toBe(9)
    expect(nativeDelete).toHaveBeenCalledTimes(9)
  })

  it('deletes user MFA rows from auth.user.deleted subscriber reading canonical id', async () => {
    const { em, nativeDelete } = createMockEm()
    await handleUserDeleted(
      { id: 'u1', tenantId: 't1', organizationId: 'org-1' },
      { resolve: () => em },
    )
    expect(nativeDelete).toHaveBeenCalledTimes(9)
    expect(nativeDelete).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ principalType: PrincipalType.USER, userId: 'u1' }),
    )
  })
})
