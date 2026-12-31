import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { SsoConfig, SsoDomainProof } from '../../data/entities'
import { SsoConfigService, type SsoAdminScope } from '../ssoConfigService'
import { findEligibleConfigForDomain } from '../../lib/domain-proofs'
import { challengeRecordName, deriveChallengeValue, type DnsTxtResolver } from '../../lib/domain-ownership'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown) => em.findOne(entity, where),
  findWithDecryption: (em: { find: (...args: unknown[]) => unknown }, entity: unknown, where: unknown) => em.find(entity, where),
}))
jest.mock('../../events', () => ({ emitSsoEvent: jest.fn(async () => undefined) }))

type Row = Record<string, unknown>

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, expected]) => {
    const actual = row[key] ?? null
    if (expected && typeof expected === 'object' && !(expected instanceof Date) && !Array.isArray(expected)) {
      const operator = expected as { $ne?: unknown; $in?: unknown[] }
      if ('$ne' in operator) return actual !== (operator.$ne ?? null)
      if ('$in' in operator) return (operator.$in ?? []).includes(actual)
    }
    return actual === (expected ?? null)
  })
}

function createFakeEm(configs: SsoConfig[], proofs: SsoDomainProof[] = []) {
  let transactionDepth = 0
  const tables = new Map<unknown, Row[]>([
    [SsoConfig, configs as unknown as Row[]],
    [SsoDomainProof, proofs as unknown as Row[]],
  ])
  const pending: Row[] = []
  const rows = (entity: unknown) => tables.get(entity) ?? []
  const em = {
    findOne: jest.fn(async (entity: unknown, where: Row) => rows(entity).find((row) => matches(row, where)) ?? null),
    find: jest.fn(async (entity: unknown, where: Row) => rows(entity).filter((row) => matches(row, where))),
    count: jest.fn(async (entity: unknown, where: Row) => rows(entity).filter((row) => matches(row, where)).length),
    create: jest.fn((entity: unknown, data: Row) => {
      const row = { id: randomUUID(), ...data }
      pending.push(row)
      return row
    }),
    persist: jest.fn((row: Row) => {
      const proofsTable = rows(SsoDomainProof)
      if (!proofsTable.includes(row)) proofsTable.push(row)
    }),
    flush: jest.fn(async () => {
      for (const row of rows(SsoDomainProof)) row.updatedAt = new Date()
    }),
    execute: jest.fn(async () => []),
    transactional: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      transactionDepth += 1
      try {
        return await fn(em)
      } finally {
        transactionDepth -= 1
      }
    }),
    isInTransaction: jest.fn(() => transactionDepth > 0),
  }
  return em
}

function makeConfig(overrides: Partial<SsoConfig> = {}): SsoConfig {
  return {
    id: randomUUID(),
    tenantId: 'tenant-1',
    organizationId: randomUUID(),
    protocol: 'oidc',
    issuer: 'https://idp.example.com',
    clientId: 'client',
    clientSecretEnc: 'secret',
    allowedDomains: [],
    jitEnabled: true,
    autoLinkByEmail: true,
    isActive: false,
    ssoRequired: false,
    appRoleMappings: {},
    mfaAssuranceAcrValues: [],
    mfaAssuranceAmrValues: [],
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    deletedAt: null,
    ...overrides,
  } as SsoConfig
}

function buildService(em: ReturnType<typeof createFakeEm>, resolver?: DnsTxtResolver) {
  const provider = { validateConfig: jest.fn().mockResolvedValue({ ok: true }) }
  return new SsoConfigService(
    em as unknown as EntityManager,
    { resolve: () => provider } as never,
    {
      assertConfiguration: jest.fn(async (txEm: { isInTransaction: () => boolean }) => {
        if (!txEm.isInTransaction()) throw Object.assign(new Error('[internal] authorization requires a transaction'), { status: 403 })
        return 'tenant-1'
      }),
      assertFeature: jest.fn(async (txEm: { isInTransaction: () => boolean }) => {
        if (!txEm.isInTransaction()) throw Object.assign(new Error('[internal] authorization requires a transaction'), { status: 403 })
        return 'tenant-1'
      }),
    } as never,
    resolver,
  )
}

const superAdmin: SsoAdminScope = { isSuperAdmin: true, organizationId: null, tenantId: null, actorUserId: 'operator-1' }
const tenantAdmin = (config: SsoConfig): SsoAdminScope => ({
  isSuperAdmin: false,
  organizationId: config.organizationId,
  tenantId: config.tenantId ?? null,
  actorUserId: 'admin-1',
})

function publishing(resolveValue: () => string | null): DnsTxtResolver {
  return {
    resolveTxt: async () => {
      const value = resolveValue()
      if (!value) throw Object.assign(new Error('missing'), { code: 'ENODATA' })
      return [['unrelated'], [value]]
    },
  }
}

describe('SSO domain ownership verification (#10684)', () => {
  const previous = process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION
  beforeEach(() => {
    delete process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-domain-verification-0123456789'
  })
  afterAll(() => {
    if (previous === undefined) delete process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION
    else process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION = previous
  })

  it('refuses activation without a verified domain even when discovery works', async () => {
    const config = makeConfig({ allowedDomains: ['victimcorp.com'] })
    const service = buildService(createFakeEm([config]))

    await expect(service.activate(tenantAdmin(config), config.id, true)).rejects.toMatchObject({
      statusCode: 400,
      translationKey: 'sso.errors.noVerifiedDomainForActivation',
    })
    expect(config.isActive).toBe(false)
  })

  it('lets two active configurations list the same candidate; only the DNS owner verifies and routes', async () => {
    const attacker = makeConfig({ allowedDomains: ['owned-by-attacker.com'], isActive: true, tenantId: 'tenant-x' })
    const owner = makeConfig({ allowedDomains: ['owned-by-owner.com'], isActive: true, tenantId: 'tenant-y' })
    const em = createFakeEm([attacker, owner])
    let published: string | null = null
    const service = buildService(em, publishing(() => published))

    await service.addDomain(tenantAdmin(attacker), attacker.id, 'victimcorp.com')
    await service.addDomain(tenantAdmin(owner), owner.id, 'victimcorp.com')
    expect(attacker.allowedDomains).toContain('victimcorp.com')
    expect(owner.allowedDomains).toContain('victimcorp.com')

    const attackerChallenge = await service.issueDomainChallenge(tenantAdmin(attacker), attacker.id, 'victimcorp.com')
    const ownerChallenge = await service.issueDomainChallenge(tenantAdmin(owner), owner.id, 'victimcorp.com')
    expect(ownerChallenge.recordName).toBe(challengeRecordName('victimcorp.com'))
    expect(ownerChallenge.recordValue).not.toBe(attackerChallenge.recordValue)

    published = ownerChallenge.recordValue
    const attackerCheck = await service.verifyDomain(tenantAdmin(attacker), attacker.id, 'victimcorp.com', attackerChallenge.challengeVersion)
    expect(attackerCheck.result).toBe('mismatch')
    expect(attackerCheck.verification.status).toBe('pending')

    const ownerCheck = await service.verifyDomain(tenantAdmin(owner), owner.id, 'victimcorp.com', ownerChallenge.challengeVersion)
    expect(ownerCheck.result).toBe('verified')
    expect(ownerCheck.verification.status).toBe('verified')

    await expect(findEligibleConfigForDomain(em as unknown as EntityManager, { domain: 'VictimCorp.com' })).resolves.toBe(owner)
    await expect(findEligibleConfigForDomain(em as unknown as EntityManager, { domain: 'victimcorp.com', tenantId: 'tenant-x' })).resolves.toBeNull()
    await expect(findEligibleConfigForDomain(em as unknown as EntityManager, { domain: 'victimcorp.com', configId: attacker.id })).resolves.toBeNull()

    published = attackerChallenge.recordValue
    await expect(service.verifyDomain(tenantAdmin(attacker), attacker.id, 'victimcorp.com')).rejects.toMatchObject({
      statusCode: 409,
      translationKey: 'sso.errors.domainVerificationConflict',
    })
  })

  it('keeps the domain pending on DNS failure and rejects a check for a rotated challenge', async () => {
    const config = makeConfig({ allowedDomains: ['example.org'] })
    const em = createFakeEm([config])
    const service = buildService(em, { resolveTxt: async () => { throw Object.assign(new Error('servfail'), { code: 'ESERVFAIL' }) } })
    const first = await service.issueDomainChallenge(tenantAdmin(config), config.id, 'example.org')

    const check = await service.verifyDomain(tenantAdmin(config), config.id, 'example.org', first.challengeVersion)
    expect(check.result).toBe('unavailable')
    expect(check.verification.lastCheckResult).toBe('unavailable')

    await new Promise((resolve) => setTimeout(resolve, 5))
    await service.issueDomainChallenge(tenantAdmin(config), config.id, 'example.org')
    await expect(service.verifyDomain(tenantAdmin(config), config.id, 'example.org', first.challengeVersion)).rejects.toMatchObject({
      statusCode: 409,
      translationKey: 'sso.errors.domainProofStale',
    })
  })

  it('refuses a check before a challenge exists and for domains outside the configuration', async () => {
    const config = makeConfig({ allowedDomains: ['example.org'] })
    const service = buildService(createFakeEm([config]))
    await expect(service.verifyDomain(tenantAdmin(config), config.id, 'example.org')).rejects.toMatchObject({ translationKey: 'sso.errors.domainChallengeMissing' })
    await expect(service.issueDomainChallenge(tenantAdmin(config), config.id, 'other.org')).rejects.toMatchObject({ statusCode: 404 })
  })

  it('retains verified ownership across deactivation, allows reactivation, and releases it on removal', async () => {
    const config = makeConfig({ allowedDomains: ['retained.org'] })
    const em = createFakeEm([config])
    let published: string | null = null
    const service = buildService(em, publishing(() => published))
    const challenge = await service.issueDomainChallenge(tenantAdmin(config), config.id, 'retained.org')
    published = challenge.recordValue
    await service.verifyDomain(tenantAdmin(config), config.id, 'retained.org')

    await service.activate(tenantAdmin(config), config.id, true)
    expect(config.isActive).toBe(true)
    await service.activate(tenantAdmin(config), config.id, false)
    await service.activate(tenantAdmin(config), config.id, true)
    expect(config.isActive).toBe(true)

    await service.removeDomain(tenantAdmin(config), config.id, 'retained.org')
    await expect(findEligibleConfigForDomain(em as unknown as EntityManager, { domain: 'retained.org' })).resolves.toBeNull()
    const proofs = await em.find(SsoDomainProof, { domain: 'retained.org' })
    expect(proofs.every((proof) => (proof as SsoDomainProof).releasedAt instanceof Date)).toBe(true)
  })

  it('lets only a platform operator release a verified claim, with an audited reason', async () => {
    const config = makeConfig({ allowedDomains: ['disputed.org'] })
    const em = createFakeEm([config])
    let published: string | null = null
    const service = buildService(em, publishing(() => published))
    const challenge = await service.issueDomainChallenge(tenantAdmin(config), config.id, 'disputed.org')
    published = challenge.recordValue
    await service.verifyDomain(tenantAdmin(config), config.id, 'disputed.org')

    await expect(service.releaseDomainClaim(tenantAdmin(config), 'disputed.org', 'mine')).rejects.toMatchObject({ statusCode: 403 })
    await expect(service.releaseDomainClaim(superAdmin, 'disputed.org', '  ')).rejects.toMatchObject({ statusCode: 400 })
    await expect(service.releaseDomainClaim(superAdmin, 'disputed.org', 'Ownership dispute ticket 42')).resolves.toEqual({ released: 1 })
    await expect(findEligibleConfigForDomain(em as unknown as EntityManager, { domain: 'disputed.org' })).resolves.toBeNull()
    await expect(service.releaseDomainClaim(superAdmin, 'disputed.org', 'again')).rejects.toMatchObject({ statusCode: 404 })
  })

  it('preserves pre-cutover exclusivity and activation in compatibility mode', async () => {
    process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION = 'true'
    const config = makeConfig({ allowedDomains: ['legacy.org'] })
    const service = buildService(createFakeEm([config]))
    await service.activate(tenantAdmin(config), config.id, true)
    expect(config.isActive).toBe(true)
  })

  it('derives the published value from the stored proof binding', async () => {
    const config = makeConfig({ allowedDomains: ['binding.org'] })
    const em = createFakeEm([config])
    const service = buildService(em)
    const view = await service.issueDomainChallenge(tenantAdmin(config), config.id, 'binding.org')
    const proof = (await em.findOne(SsoDomainProof, { domain: 'binding.org' })) as SsoDomainProof
    expect(view.recordValue).toBe(deriveChallengeValue({
      proofId: proof.id,
      ssoConfigId: config.id,
      tenantId: config.tenantId ?? null,
      organizationId: config.organizationId,
      domain: 'binding.org',
      challengeIssuedAt: proof.challengeIssuedAt as Date,
    }))
  })
})
