import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SsoConfig, SsoDomainProof, SsoIdentity } from '../../data/entities'
import { DOMAIN_OWNERSHIP_COMPAT_ENV } from '../../lib/domain-ownership'
import { AccountLinkingService } from '../accountLinkingService'
import type { SsoAuthorizationService } from '../ssoAuthorizationService'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))
jest.mock('../../events', () => ({ emitSsoEvent: jest.fn().mockResolvedValue(undefined) }))

const version = new Date('2026-12-27T00:00:00.000Z')

function buildFixture(options: {
  autoLinkByEmail?: boolean
  jitEnabled?: boolean
  existingIdentity?: SsoIdentity | null
  existingUser?: User | null
  proof?: Partial<SsoDomainProof> | null
} = {}) {
  const config = {
    id: 'config-1',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    isActive: true,
    updatedAt: version,
    appRoleMappings: {},
    allowedDomains: ['a.com', 'b.com'],
    autoLinkByEmail: options.autoLinkByEmail ?? true,
    jitEnabled: options.jitEnabled ?? true,
    authorizationUserId: 'author-1',
  } as SsoConfig

  const existingUser = options.existingUser === undefined
    ? ({ id: 'user-ceo', tenantId: 'tenant-1', organizationId: 'org-1', email: 'ceo@b.com', kind: 'human' } as User)
    : options.existingUser

  const proof = options.proof === undefined
    ? null
    : options.proof
      ? ({
        id: 'proof-1',
        ssoConfigId: config.id,
        tenantId: config.tenantId,
        organizationId: config.organizationId,
        domain: 'b.com',
        verifiedAt: new Date('2026-12-27T00:00:00.000Z'),
        releasedAt: null,
        ...options.proof,
      } as SsoDomainProof)
      : null

  const em = {
    transactional: jest.fn(async (callback: (manager: EntityManager) => Promise<unknown>) => callback(em as unknown as EntityManager)),
    findOne: jest.fn(async (entity: unknown) => (entity === SsoDomainProof ? proof : null)),
    create: jest.fn((entity: unknown, data: Record<string, unknown>) =>
      entity === User ? { id: 'user-jit', ...data } : { id: 'identity-1', ...data }),
    persist: jest.fn(() => ({ flush: jest.fn().mockResolvedValue(undefined) })),
    flush: jest.fn().mockResolvedValue(undefined),
    find: jest.fn(async () => []),
    count: jest.fn(async () => 0),
  }

  const authorization = {
    resolveTenant: jest.fn(async () => 'tenant-1'),
    authorizeAccount: jest.fn(async () => ({ tenantId: 'tenant-1', mappedRoleIds: [] })),
    assertConfiguration: jest.fn(async () => 'tenant-1'),
  }

  jest.mocked(findOneWithDecryption).mockImplementation(async (_em, entity) => {
    if (entity === SsoConfig) return config
    if (entity === SsoIdentity) return options.existingIdentity ?? null
    if (entity === User) return existingUser
    return null
  })

  return {
    config,
    existingUser,
    em,
    authorization,
    service: new AccountLinkingService(em as unknown as EntityManager, authorization as unknown as SsoAuthorizationService),
  }
}

describe('AccountLinkingService returned email domain verification (#13943)', () => {
  const savedCompat = process.env[DOMAIN_OWNERSHIP_COMPAT_ENV]

  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env[DOMAIN_OWNERSHIP_COMPAT_ENV]
  })

  afterAll(() => {
    if (savedCompat === undefined) delete process.env[DOMAIN_OWNERSHIP_COMPAT_ENV]
    else process.env[DOMAIN_OWNERSHIP_COMPAT_ENV] = savedCompat
  })

  it('refuses auto-linking by email when the returned domain is listed but unverified and acquires a shared proof lock', async () => {
    const { config, em, authorization, service } = buildFixture({ autoLinkByEmail: true, jitEnabled: false, proof: null })

    await expect(
      service.resolveUser(config, { subject: 'sub-ceo', email: 'ceo@b.com', emailVerified: true }, 'tenant-1'),
    ).rejects.toThrow('Email domain is not verified')

    expect(em.findOne).toHaveBeenCalledWith(
      SsoDomainProof,
      {
        ssoConfigId: config.id,
        organizationId: config.organizationId,
        tenantId: config.tenantId,
        domain: 'b.com',
        verifiedAt: { $ne: null },
        releasedAt: null,
      },
      { refresh: true, lockMode: LockMode.PESSIMISTIC_READ },
    )
    expect(authorization.authorizeAccount).not.toHaveBeenCalled()
    expect(em.create).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
  })

  it('refuses even an already-linked SsoIdentity when the returned domain proof is missing or released under enforcement', async () => {
    const existingIdentity = { id: 'identity-existing', userId: 'user-ceo', lastLoginAt: null } as SsoIdentity
    const { config, em, authorization, service } = buildFixture({ existingIdentity, proof: null })

    await expect(
      service.resolveUser(config, { subject: 'sub-ceo', email: 'ceo@b.com', emailVerified: true }, 'tenant-1'),
    ).rejects.toThrow('Email domain is not verified')

    expect(authorization.authorizeAccount).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('refuses JIT provisioning when the returned domain is listed but unverified', async () => {
    const { config, em, authorization, service } = buildFixture({
      autoLinkByEmail: false,
      jitEnabled: true,
      existingUser: null,
      proof: null,
    })

    await expect(
      service.resolveUser(config, { subject: 'sub-new', email: 'new@b.com', emailVerified: true }, 'tenant-1'),
    ).rejects.toThrow('Email domain is not verified')

    expect(authorization.assertConfiguration).not.toHaveBeenCalled()
    expect(em.create).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
  })

  it.each([
    ['different config', { ssoConfigId: 'config-other' }],
    ['different organization', { organizationId: 'org-other' }],
    ['different tenant', { tenantId: 'tenant-other' }],
  ])('refuses linking when the verified proof belongs to a %s', async (_label, proofOverrides) => {
    const { config, em, authorization, service } = buildFixture({ proof: proofOverrides })

    await expect(
      service.resolveUser(config, { subject: 'sub-ceo', email: 'ceo@b.com', emailVerified: true }, 'tenant-1'),
    ).rejects.toThrow('Email domain is not verified')

    expect(authorization.authorizeAccount).not.toHaveBeenCalled()
    expect(em.create).not.toHaveBeenCalled()
  })

  it.each(['ceo@a.com@b.com', 'ceo@ b.com', 'ceo @b.com'])('refuses malformed returned email address %j', async (badEmail) => {
    const { config, em, service } = buildFixture({ proof: { domain: 'b.com' } })

    await expect(
      service.resolveUser(config, { subject: 'sub-ceo', email: badEmail, emailVerified: true }, 'tenant-1'),
    ).rejects.toThrow('Email domain is not in the allowed domains')

    expect(em.findOne).not.toHaveBeenCalled()
  })

  it('links an existing account by email when the returned domain has a verified proof for the config', async () => {
    const { config, existingUser, em, service } = buildFixture({
      autoLinkByEmail: true,
      jitEnabled: false,
      proof: { domain: 'b.com' },
    })

    const resolved = await service.resolveUser(
      config,
      { subject: 'sub-ceo', email: 'CEO@B.COM', emailVerified: true },
      'tenant-1',
    )

    expect(resolved.user).toBe(existingUser)
    expect(resolved.identity.id).toBe('identity-1')
    expect(em.persist).toHaveBeenCalledTimes(1)
  })

  it('JIT-provisions a user when the returned domain has a verified proof for the config', async () => {
    const { config, em, service } = buildFixture({
      autoLinkByEmail: false,
      jitEnabled: true,
      existingUser: null,
      proof: { domain: 'b.com' },
    })

    const resolved = await service.resolveUser(
      config,
      { subject: 'sub-new', email: 'new@b.com', emailVerified: true },
      'tenant-1',
    )

    expect(resolved.user.id).toBe('user-jit')
    expect(resolved.identity.id).toBe('identity-1')
  })

  it('preserves allowedDomains-only linking when compatibility mode disables domain ownership enforcement', async () => {
    process.env[DOMAIN_OWNERSHIP_COMPAT_ENV] = 'true'
    const { config, existingUser, em, service } = buildFixture({ autoLinkByEmail: true, proof: null })

    const resolved = await service.resolveUser(
      config,
      { subject: 'sub-ceo', email: 'ceo@b.com', emailVerified: true },
      'tenant-1',
    )

    expect(resolved.user).toBe(existingUser)
    expect(em.findOne).not.toHaveBeenCalled()
  })
})
