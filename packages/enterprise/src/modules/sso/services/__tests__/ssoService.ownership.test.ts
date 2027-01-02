import { randomBytes } from 'node:crypto'
import { SsoDomainProof } from '../../data/entities'
import { EmailNotVerifiedError, resolveSsoCallbackErrorCode } from '../../lib/errors'

const findOneWithDecryption = jest.fn()
const decryptStateCookie = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
  findWithDecryption: jest.fn(),
}))
jest.mock('../../lib/state-cookie', () => ({
  decryptStateCookie: (...args: unknown[]) => decryptStateCookie(...args),
  encryptStateCookie: jest.fn(() => 'encrypted'),
  createFlowState: jest.fn((params: Record<string, unknown>) => ({ state: { state: 's', nonce: 'n', codeVerifier: 'v', ...params } })),
}))
jest.mock('../../events', () => ({ emitSsoEvent: jest.fn(async () => undefined) }))

import { SsoService } from '../ssoService'

const savedCompat = process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION
const savedJwtSecret = process.env.JWT_SECRET

function buildService(
  emFindOne: jest.Mock,
  overrides: {
    idpPayload?: { subject: string; email: string; emailVerified?: boolean }
    resolvedUser?: { id: string; tenantId: string | null; organizationId: string; email: string }
  } = {},
) {
  const user = overrides.resolvedUser ?? {
    id: 'user-1',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    email: overrides.idpPayload?.email ?? 'ceo@a.com',
  }
  const provider = {
    handleCallback: jest.fn(async () => overrides.idpPayload ?? { subject: 'sub-1', email: user.email, emailVerified: true }),
    buildAuthUrl: jest.fn(async () => 'https://idp.example/authorize'),
  }
  const accountLinkingService = {
    resolveUser: jest.fn(async () => ({ user, identity: { id: 'identity-1' } })),
  }
  const authService = {
    getUserRoles: jest.fn(async () => ['employee']),
    updateLastLoginAt: jest.fn(async () => undefined),
    createSession: jest.fn(async () => ({ session: { id: 'session-1' }, token: 'refresh-token' })),
  }
  const service = new SsoService(
    { findOne: emFindOne } as never,
    { resolve: () => provider } as never,
    accountLinkingService as never,
    authService as never,
    { invalidateUserCache: jest.fn(async () => undefined) } as never,
  )
  return { service, provider, accountLinkingService, authService }
}

describe('SsoService domain ownership binding (#10684, #13943)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION
    process.env.JWT_SECRET = randomBytes(32).toString('hex')
  })
  afterAll(() => {
    if (savedCompat === undefined) delete process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION
    else process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION = savedCompat
    if (savedJwtSecret === undefined) delete process.env.JWT_SECRET
    else process.env.JWT_SECRET = savedJwtSecret
  })

  it('refuses unbound initiation and an initiation whose domain claim is not verified', async () => {
    const { service, provider } = buildService(jest.fn(async () => null))
    await expect(service.initiateLogin('config-1', '/backend', 'https://app/callback')).rejects.toThrow('verified discovery binding')
    await expect(service.initiateLogin('config-1', '/backend', 'https://app/callback', { domain: 'victimcorp.com', tenantId: null }))
      .rejects.toThrow('not eligible')
    expect(provider.buildAuthUrl).not.toHaveBeenCalled()
  })

  it('rejects a callback whose flow state was not bound to a verified domain', async () => {
    decryptStateCookie.mockReturnValue({ state: 'flow-state', nonce: 'n', codeVerifier: 'v', configId: 'config-1', returnUrl: '/backend' })
    const { service, provider } = buildService(jest.fn())
    await expect(service.handleOidcCallback({ state: 'flow-state' }, 'cookie', 'https://app/callback')).rejects.toThrow('not bound to a verified domain')
    expect(provider.handleCallback).not.toHaveBeenCalled()
  })

  it('rejects a callback when the bound claim was released after initiation', async () => {
    decryptStateCookie.mockReturnValue({
      state: 'flow-state', nonce: 'n', codeVerifier: 'v', configId: 'config-1', returnUrl: '/backend', domain: 'victimcorp.com', tenantId: null,
    })
    const { service, provider } = buildService(jest.fn(async () => null))
    await expect(service.handleOidcCallback({ state: 'flow-state' }, 'cookie', 'https://app/callback')).rejects.toThrow('no longer eligible')
    expect(provider.handleCallback).not.toHaveBeenCalled()
  })

  it('rejects a callback when the returned email domain is listed but unverified (#13943)', async () => {
    const config = {
      id: 'config-1',
      protocol: 'oidc',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      allowedDomains: ['a.com', 'b.com'],
      isActive: true,
      deletedAt: null,
      updatedAt: new Date('2026-12-27T00:00:00.000Z'),
      clientSecretEnc: null,
    }
    decryptStateCookie.mockReturnValue({
      state: 'flow-state', nonce: 'n', codeVerifier: 'v', configId: 'config-1', returnUrl: '/backend', domain: 'a.com', tenantId: 'tenant-1',
    })
    findOneWithDecryption.mockResolvedValue(config)
    const emFindOne = jest.fn(async (entity: unknown, where: { domain?: string }) => {
      if (entity === SsoDomainProof && where.domain === 'a.com') {
        return {
          id: 'proof-a',
          ssoConfigId: 'config-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          domain: 'a.com',
          verifiedAt: new Date(),
          releasedAt: null,
        }
      }
      return null
    })
    const { service, accountLinkingService, authService } = buildService(emFindOne, {
      idpPayload: { subject: 'sub-ceo', email: 'ceo@b.com', emailVerified: true },
    })

    await expect(service.handleOidcCallback({ state: 'flow-state' }, 'cookie', 'https://app/callback'))
      .rejects.toThrow('Returned email domain is not verified')

    expect(accountLinkingService.resolveUser).not.toHaveBeenCalled()
    expect(authService.createSession).not.toHaveBeenCalled()
  })

  it('rejects a callback when the returned email domain is verified by another configuration (#13943)', async () => {
    const config = {
      id: 'config-1',
      protocol: 'oidc',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      allowedDomains: ['a.com', 'b.com'],
      isActive: true,
      deletedAt: null,
      updatedAt: new Date('2026-12-27T00:00:00.000Z'),
      clientSecretEnc: null,
    }
    decryptStateCookie.mockReturnValue({
      state: 'flow-state', nonce: 'n', codeVerifier: 'v', configId: 'config-1', returnUrl: '/backend', domain: 'a.com', tenantId: 'tenant-1',
    })
    findOneWithDecryption.mockResolvedValue(config)
    const emFindOne = jest.fn(async (entity: unknown, where: { domain?: string }) => {
      if (entity !== SsoDomainProof) return null
      if (where.domain === 'a.com') {
        return { id: 'proof-a', ssoConfigId: 'config-1', tenantId: 'tenant-1', organizationId: 'org-1', domain: 'a.com', verifiedAt: new Date(), releasedAt: null }
      }
      if (where.domain === 'b.com') {
        return { id: 'proof-b', ssoConfigId: 'config-other', tenantId: 'tenant-1', organizationId: 'org-other', domain: 'b.com', verifiedAt: new Date(), releasedAt: null }
      }
      return null
    })
    const { service, accountLinkingService } = buildService(emFindOne, {
      idpPayload: { subject: 'sub-ceo', email: 'ceo@b.com', emailVerified: true },
    })

    await expect(service.handleOidcCallback({ state: 'flow-state' }, 'cookie', 'https://app/callback'))
      .rejects.toThrow('Returned email domain is not verified')

    expect(accountLinkingService.resolveUser).not.toHaveBeenCalled()
  })

  it('rejects a callback with a malformed multi-at returned email (#13943)', async () => {
    const config = {
      id: 'config-1',
      protocol: 'oidc',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      allowedDomains: ['a.com', 'b.com'],
      isActive: true,
      deletedAt: null,
      updatedAt: new Date('2026-12-27T00:00:00.000Z'),
      clientSecretEnc: null,
    }
    decryptStateCookie.mockReturnValue({
      state: 'flow-state', nonce: 'n', codeVerifier: 'v', configId: 'config-1', returnUrl: '/backend', domain: 'a.com', tenantId: 'tenant-1',
    })
    findOneWithDecryption.mockResolvedValue(config)
    const emFindOne = jest.fn(async (entity: unknown, where: { domain?: string }) => {
      if (entity === SsoDomainProof && where.domain === 'a.com') {
        return { id: 'proof-a', ssoConfigId: 'config-1', tenantId: 'tenant-1', organizationId: 'org-1', domain: 'a.com', verifiedAt: new Date(), releasedAt: null }
      }
      return null
    })
    const { service, accountLinkingService } = buildService(emFindOne, {
      idpPayload: { subject: 'sub-ceo', email: 'ceo@a.com@b.com', emailVerified: true },
    })

    await expect(service.handleOidcCallback({ state: 'flow-state' }, 'cookie', 'https://app/callback'))
      .rejects.toThrow('Returned email domain is not verified')

    expect(accountLinkingService.resolveUser).not.toHaveBeenCalled()
  })

  it.each(['ceo@ a.com', 'ceo @a.com'])('rejects a callback with internal whitespace in returned email %j (#13943)', async (badEmail) => {
    const config = {
      id: 'config-1',
      protocol: 'oidc',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      allowedDomains: ['a.com'],
      isActive: true,
      deletedAt: null,
      updatedAt: new Date('2026-12-27T00:00:00.000Z'),
      clientSecretEnc: null,
    }
    decryptStateCookie.mockReturnValue({
      state: 'flow-state', nonce: 'n', codeVerifier: 'v', configId: 'config-1', returnUrl: '/backend', domain: 'a.com', tenantId: 'tenant-1',
    })
    findOneWithDecryption.mockResolvedValue(config)
    const emFindOne = jest.fn(async (entity: unknown, where: { domain?: string }) => {
      if (entity === SsoDomainProof && where.domain === 'a.com') {
        return { id: 'proof-a', ssoConfigId: 'config-1', tenantId: 'tenant-1', organizationId: 'org-1', domain: 'a.com', verifiedAt: new Date(), releasedAt: null }
      }
      return null
    })
    const { service, accountLinkingService } = buildService(emFindOne, {
      idpPayload: { subject: 'sub-ceo', email: badEmail, emailVerified: true },
    })

    await expect(service.handleOidcCallback({ state: 'flow-state' }, 'cookie', 'https://app/callback'))
      .rejects.toThrow('Returned email domain is not verified')
    expect(accountLinkingService.resolveUser).not.toHaveBeenCalled()
  })

  it('propagates EmailNotVerifiedError on verified domains while returning generic sso_failed on unverified domains (#13943)', async () => {
    const config = {
      id: 'config-1',
      protocol: 'oidc',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      allowedDomains: ['a.com', 'b.com'],
      isActive: true,
      deletedAt: null,
      updatedAt: new Date('2026-12-27T00:00:00.000Z'),
      clientSecretEnc: null,
    }
    decryptStateCookie.mockReturnValue({
      state: 'flow-state', nonce: 'n', codeVerifier: 'v', configId: 'config-1', returnUrl: '/backend', domain: 'a.com', tenantId: 'tenant-1',
    })
    findOneWithDecryption.mockResolvedValue(config)
    const emFindOne = jest.fn(async (entity: unknown, where: { domain?: string }) => {
      if (entity === SsoDomainProof && where.domain === 'a.com') {
        return { id: 'proof-a', ssoConfigId: 'config-1', tenantId: 'tenant-1', organizationId: 'org-1', domain: 'a.com', verifiedAt: new Date(), releasedAt: null }
      }
      return null
    })

    const verifiedCase = buildService(emFindOne, {
      idpPayload: { subject: 'sub-a', email: 'alice@a.com', emailVerified: false },
    })
    verifiedCase.accountLinkingService.resolveUser.mockRejectedValueOnce(new EmailNotVerifiedError('[internal] unverified email'))
    let verifiedErr: unknown
    try {
      await verifiedCase.service.handleOidcCallback({ state: 'flow-state' }, 'cookie', 'https://app/callback')
    } catch (err) {
      verifiedErr = err
    }
    expect(resolveSsoCallbackErrorCode(verifiedErr)).toBe('sso_email_not_verified')

    const unverifiedCase = buildService(emFindOne, {
      idpPayload: { subject: 'sub-b', email: 'ceo@b.com', emailVerified: false },
    })
    let unverifiedErr: unknown
    try {
      await unverifiedCase.service.handleOidcCallback({ state: 'flow-state' }, 'cookie', 'https://app/callback')
    } catch (err) {
      unverifiedErr = err
    }
    expect(resolveSsoCallbackErrorCode(unverifiedErr)).toBe('sso_failed')
  })

  it('handles nullable-tenant configurations for both verified and unverified returned domains (#13943)', async () => {
    const config = {
      id: 'config-1',
      protocol: 'oidc',
      tenantId: null,
      organizationId: 'org-1',
      allowedDomains: ['a.com', 'b.com'],
      isActive: true,
      deletedAt: null,
      updatedAt: new Date('2026-12-27T00:00:00.000Z'),
      clientSecretEnc: null,
    }
    decryptStateCookie.mockReturnValue({
      state: 'flow-state', nonce: 'n', codeVerifier: 'v', configId: 'config-1', returnUrl: '/backend', domain: 'a.com', tenantId: null,
    })
    findOneWithDecryption.mockResolvedValue(config)
    const emFindOne = jest.fn(async (entity: unknown, where: { domain?: string }) => {
      if (entity === SsoDomainProof && where.domain === 'a.com') {
        return { id: 'proof-a', ssoConfigId: 'config-1', tenantId: null, organizationId: 'org-1', domain: 'a.com', verifiedAt: new Date(), releasedAt: null }
      }
      return null
    })

    const refused = buildService(emFindOne, {
      idpPayload: { subject: 'sub-b', email: 'ceo@b.com', emailVerified: true },
      resolvedUser: { id: 'user-1', tenantId: null, organizationId: 'org-1', email: 'ceo@b.com' },
    })
    await expect(refused.service.handleOidcCallback({ state: 'flow-state' }, 'cookie', 'https://app/callback'))
      .rejects.toThrow('Returned email domain is not verified')

    const allowed = buildService(emFindOne, {
      idpPayload: { subject: 'sub-a', email: 'alice@a.com', emailVerified: true },
      resolvedUser: { id: 'user-1', tenantId: null, organizationId: 'org-1', email: 'alice@a.com' },
    })
    const login = await allowed.service.handleOidcCallback({ state: 'flow-state' }, 'cookie', 'https://app/callback')
    expect(login.sessionToken).toBe('refresh-token')
  })

  it('skips returned-domain ownership lookup when compatibility mode disables enforcement (#13943)', async () => {
    process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION = 'true'
    const config = {
      id: 'config-1',
      protocol: 'oidc',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      allowedDomains: ['a.com', 'b.com'],
      isActive: true,
      deletedAt: null,
      updatedAt: new Date('2026-12-27T00:00:00.000Z'),
      clientSecretEnc: null,
    }
    decryptStateCookie.mockReturnValue({
      state: 'flow-state', nonce: 'n', codeVerifier: 'v', configId: 'config-1', returnUrl: '/backend',
    })
    findOneWithDecryption.mockResolvedValue(config)
    const emFindOne = jest.fn(async () => null)
    const { service, accountLinkingService } = buildService(emFindOne, {
      idpPayload: { subject: 'sub-b', email: 'ceo@b.com', emailVerified: true },
    })

    const login = await service.handleOidcCallback({ state: 'flow-state' }, 'cookie', 'https://app/callback')
    expect(login.sessionToken).toBe('refresh-token')
    expect(emFindOne).not.toHaveBeenCalled()
    expect(accountLinkingService.resolveUser).toHaveBeenCalledTimes(1)
  })

  it('completes sign-in when the returned email domain is also verified for the same configuration (#13943)', async () => {
    const config = {
      id: 'config-1',
      protocol: 'oidc',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      allowedDomains: ['a.com', 'b.com'],
      isActive: true,
      deletedAt: null,
      updatedAt: new Date('2026-12-27T00:00:00.000Z'),
      clientSecretEnc: null,
    }
    decryptStateCookie.mockReturnValue({
      state: 'flow-state', nonce: 'n', codeVerifier: 'v', configId: 'config-1', returnUrl: '/backend', domain: 'a.com', tenantId: 'tenant-1',
    })
    findOneWithDecryption.mockResolvedValue(config)
    const emFindOne = jest.fn(async (entity: unknown, where: { domain?: string }) => {
      if (entity !== SsoDomainProof) return null
      if (where.domain === 'a.com' || where.domain === 'b.com') {
        return {
          id: `proof-${where.domain}`,
          ssoConfigId: 'config-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          domain: where.domain,
          verifiedAt: new Date(),
          releasedAt: null,
        }
      }
      return null
    })
    const { service, accountLinkingService, authService } = buildService(emFindOne, {
      idpPayload: { subject: 'sub-ceo', email: 'ceo@B.COM', emailVerified: true },
    })

    const login = await service.handleOidcCallback({ state: 'flow-state' }, 'cookie', 'https://app/callback')

    expect(accountLinkingService.resolveUser).toHaveBeenCalledWith(
      config,
      { subject: 'sub-ceo', email: 'ceo@B.COM', emailVerified: true },
      'tenant-1',
      config.updatedAt.getTime(),
    )
    expect(authService.createSession).toHaveBeenCalledTimes(1)
    expect(login.sessionToken).toBe('refresh-token')
  })
})
