import * as findMod from '@open-mercato/shared/lib/encryption/find'
import {
  CustomerUserEmailVerification,
  CustomerUserInvitation,
  CustomerUserPasswordReset,
  CustomerUserSession,
} from '../../data/entities'
import { createCustomerAccountsPrivacyHandler } from '../privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

const findWithDecryptionMock = findMod.findWithDecryption as jest.Mock
const findOneWithDecryptionMock = findMod.findOneWithDecryption as jest.Mock

describe('customerAccountsPrivacyHandler', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const orgId = '00000000-0000-4000-8000-000000000002'
  const portalUserId = '00000000-0000-4000-8000-000000000030'
  const personId = '00000000-0000-4000-8000-000000000020'

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
    findOneWithDecryptionMock.mockReset()
  })

  it('resolves portal user by email and portal_user_id', async () => {
    findWithDecryptionMock.mockResolvedValue([
      { id: portalUserId, email: 'Jane@Example.com', tenantId, organizationId: orgId },
    ])
    const handler = createCustomerAccountsPrivacyHandler({} as any)
    const subjects = await handler.findSubjects!(
      { tenantId, organizationId: orgId },
      { identifiers: [{ kind: 'email', value: 'jane@example.com' }] },
    )
    expect(subjects).toEqual([{ kind: 'customer_accounts:user', id: portalUserId }])
  })

  it('exports portal user without secrets and reports linked CRM person in related', async () => {
    findOneWithDecryptionMock.mockResolvedValue({
      id: portalUserId,
      tenantId,
      organizationId: orgId,
      email: 'jane@example.com',
      emailHash: 'v2:portal-email-hash',
      passwordHash: '$argon2id$portal-secret',
      displayName: 'Jane Portal',
      personEntityId: personId,
      customerEntityId: null,
      failedLoginAttempts: 0,
      isActive: true,
      createdAt: new Date('2026-12-01T10:00:00.000Z'),
      updatedAt: new Date('2026-12-01T10:00:00.000Z'),
    })

    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === CustomerUserSession) {
        return [{ id: 's-1', tokenHash: 'secret-token-hash', ipAddress: '10.0.0.1', userAgent: 'Mozilla', expiresAt: new Date('2026-12-10T00:00:00.000Z'), createdAt: new Date('2026-12-01T00:00:00.000Z') }]
      }
      if (entity === CustomerUserEmailVerification) {
        return [{ id: 'ev-1', token: 'secret-verify-token', purpose: 'email_verification', expiresAt: new Date('2026-12-02T00:00:00.000Z'), createdAt: new Date('2026-12-01T00:00:00.000Z') }]
      }
      if (entity === CustomerUserPasswordReset) {
        return [{ id: 'pr-1', token: 'secret-reset-token', expiresAt: new Date('2026-12-02T00:00:00.000Z'), createdAt: new Date('2026-12-01T00:00:00.000Z') }]
      }
      if (entity === CustomerUserInvitation) {
        return [{ id: 'inv-1', email: 'jane@example.com', emailHash: 'v2:inv-hash', token: 'secret-inv-token', displayName: 'Jane', expiresAt: new Date('2026-12-15T00:00:00.000Z'), createdAt: new Date('2026-12-01T00:00:00.000Z') }]
      }
      return []
    })

    const em = {
      count: jest.fn(async (entity: unknown) => {
        if (
          entity === CustomerUserSession ||
          entity === CustomerUserEmailVerification ||
          entity === CustomerUserPasswordReset ||
          entity === CustomerUserInvitation
        ) {
          return 1
        }
        return 0
      }),
    } as any

    const handler = createCustomerAccountsPrivacyHandler(em)
    const count = await handler.countSubject!({
      scope: { tenantId, organizationId: orgId },
      subject: { kind: 'customer_accounts:user', id: portalUserId },
      lookup: {},
    })
    expect(count.sections.reduce((s, x) => s + x.records, 0)).toBe(5)

    const exported = await handler.exportSubject({
      scope: { tenantId, organizationId: orgId },
      subject: { kind: 'customer_accounts:user', id: portalUserId },
      lookup: {},
    })
    expect(exported.related).toEqual([{ kind: 'customers:person', id: personId }])
    const serialized = JSON.stringify(exported)
    expect(serialized).not.toContain('portal-secret')
    expect(serialized).not.toContain('portal-email-hash')
    expect(serialized).not.toContain('secret-token-hash')
    expect(serialized).not.toContain('secret-verify-token')
    expect(serialized).not.toContain('secret-reset-token')
    expect(serialized).not.toContain('secret-inv-token')
  })
})
