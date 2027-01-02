import * as findMod from '@open-mercato/shared/lib/encryption/find'
import {
  EmailChangeRequest,
  LoginToken,
  PasswordReset,
  Session,
  SidebarVariant,
  User,
  UserAcl,
  UserConsent,
  UserRole,
  UserSidebarPreference,
} from '../../data/entities'
import { createAuthPrivacyHandler } from '../privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

const findWithDecryptionMock = findMod.findWithDecryption as jest.Mock
const findOneWithDecryptionMock = findMod.findOneWithDecryption as jest.Mock

describe('authPrivacyHandler', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const userId = '00000000-0000-4000-8000-000000000010'

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
    findOneWithDecryptionMock.mockReset()
  })

  it('finds staff user by email (case-insensitive) and user_id within tenant scope', async () => {
    findWithDecryptionMock.mockResolvedValue([
      { id: userId, email: 'Jane.Doe@Example.com', tenantId, organizationId: null },
    ])
    const handler = createAuthPrivacyHandler({} as any)
    const found = await handler.findSubjects!(
      { tenantId },
      { identifiers: [{ kind: 'email', value: '  jane.doe@example.com ' }] },
    )
    expect(found).toEqual([{ kind: 'auth:user', id: userId }])
  })

  it('exports user sections while excluding passwordHash, emailHash, tokens and integrityHash', async () => {
    findOneWithDecryptionMock.mockResolvedValue({
      id: userId,
      email: 'jane@example.com',
      emailHash: 'v2:secret-hash',
      passwordHash: '$argon2id$secret',
      name: 'Jane Doe',
      kind: 'human',
      tenantId,
      organizationId: null,
      isConfirmed: true,
      lastLoginAt: new Date('2026-12-01T10:00:00.000Z'),
      createdAt: new Date('2026-11-01T10:00:00.000Z'),
      updatedAt: new Date('2026-12-01T10:00:00.000Z'),
      deletedAt: null,
    })

    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === UserRole) return [{ id: 'ur-1', role: { id: 'r-1', name: 'admin' }, createdAt: new Date('2026-11-01T10:00:00.000Z') }]
      if (entity === UserAcl) return []
      if (entity === UserConsent) {
        return [{ id: 'c-1', consentType: 'terms', isGranted: true, grantedAt: new Date('2026-11-01T10:00:00.000Z'), integrityHash: 'hmac-secret', createdAt: new Date('2026-11-01T10:00:00.000Z') }]
      }
      if (entity === Session) return [{ id: 's-1', token: 'secret-session-token', expiresAt: new Date('2026-12-10T00:00:00.000Z'), createdAt: new Date('2026-12-01T00:00:00.000Z') }]
      if (entity === PasswordReset) return [{ id: 'pr-1', token: 'secret-reset-token', expiresAt: new Date('2026-12-02T00:00:00.000Z'), createdAt: new Date('2026-12-01T00:00:00.000Z') }]
      if (entity === LoginToken) return [{ id: 'lt-1', tenantId, organizationId: null, token: 'secret-login-token-hash', expiresAt: new Date('2026-12-02T00:00:00.000Z'), embedded: true, createdAt: new Date('2026-12-01T00:00:00.000Z') }]
      if (entity === EmailChangeRequest) return [{ id: 'ecr-1', tenantId, organizationId: null, newEmail: 'new@example.com', token: 'secret-email-change-token-hash', expiresAt: new Date('2026-12-02T00:00:00.000Z'), createdAt: new Date('2026-12-01T00:00:00.000Z') }]
      if (entity === UserSidebarPreference) return []
      if (entity === SidebarVariant) return []
      return []
    })

    const em = {
      count: jest.fn(async (entity: unknown) => {
        if (entity === UserRole || entity === UserConsent || entity === Session || entity === PasswordReset || entity === LoginToken || entity === EmailChangeRequest) return 1
        return 0
      }),
    } as any

    const handler = createAuthPrivacyHandler(em)
    const count = await handler.countSubject!({
      scope: { tenantId },
      subject: { kind: 'auth:user', id: userId },
      lookup: {},
    })
    expect(count.sections.reduce((s, x) => s + x.records, 0)).toBe(7)

    const exported = await handler.exportSubject({
      scope: { tenantId },
      subject: { kind: 'auth:user', id: userId },
      lookup: {},
    })
    const serialized = JSON.stringify(exported)
    expect(serialized).not.toContain('passwordHash')
    expect(serialized).not.toContain('$argon2id$secret')
    expect(serialized).not.toContain('v2:secret-hash')
    expect(serialized).not.toContain('secret-session-token')
    expect(serialized).not.toContain('secret-reset-token')
    expect(serialized).not.toContain('secret-login-token-hash')
    expect(serialized).not.toContain('secret-email-change-token-hash')
    expect(serialized).not.toContain('hmac-secret')
    expect(exported.sections.find((s) => s.key === 'email_change_requests')?.records[0]).toMatchObject({
      id: 'ecr-1',
      tenantId,
      newEmail: 'new@example.com',
    })
    expect(exported.sections.find((s) => s.key === 'login_tokens')?.records[0]).toMatchObject({
      id: 'lt-1',
      tenantId,
      embedded: true,
    })
    expect(exported.sections.find((s) => s.key === 'users')?.records[0]).toMatchObject({
      id: userId,
      email: 'jane@example.com',
      name: 'Jane Doe',
    })
  })
})
