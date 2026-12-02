import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { SsoConfig, SsoDomainProof } from '../../data/entities'
import type { SsoDomainTxtResolver } from '../../lib/dns-resolver'
import { computeChallengeDigest, deriveDomainChallengeValue } from '../../lib/domain-proof'
import type { SsoAuthorizationService } from '../ssoAuthorizationService'
import type { SsoAdminScope } from '../ssoConfigService'
import { SsoDomainProofError, SsoDomainProofService } from '../ssoDomainProofService'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

const findOneWithDecryptionMock = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>

function makeConfig(overrides: Partial<SsoConfig> = {}): SsoConfig {
  return {
    id: randomUUID(),
    tenantId: randomUUID(),
    organizationId: randomUUID(),
    name: 'Northwind SSO',
    protocol: 'oidc',
    issuer: 'https://idp.northwind.example',
    clientId: 'client-1',
    clientSecretEnc: 'enc',
    allowedDomains: ['northwind.example'],
    jitEnabled: true,
    autoLinkByEmail: true,
    isActive: false,
    ssoRequired: false,
    appRoleMappings: {},
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    deletedAt: null,
    ...overrides,
  } as SsoConfig
}

function makeHarness(config: SsoConfig, initialProofs: SsoDomainProof[] = []) {
  const proofs = [...initialProofs]
  const events: string[] = []
  let activeTransaction = false

  const txEm = {
    isInTransaction: () => activeTransaction,
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === SsoConfig) {
        if (config.deletedAt) return null
        if (where.id && where.id !== config.id) return null
        if (where.organizationId && where.organizationId !== config.organizationId) return null
        return config
      }
      if (entity === SsoDomainProof) {
        return (
          proofs.find((row) => {
            if (where.ssoConfigId && row.ssoConfigId !== where.ssoConfigId) return false
            if (where.normalizedDomain && row.normalizedDomain !== where.normalizedDomain) return false
            if (where.verifiedAt && typeof where.verifiedAt === 'object' && '$ne' in (where.verifiedAt as Record<string, unknown>)) {
              if (row.verifiedAt == null) return false
            }
            if ('releasedAt' in where && where.releasedAt === null && row.releasedAt != null) return false
            return true
          }) ?? null
        )
      }
      return null
    }),
    find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity !== SsoDomainProof) return []
      return proofs.filter((row) => {
        if (where.ssoConfigId && row.ssoConfigId !== where.ssoConfigId) return false
        if (
          where.normalizedDomain &&
          typeof where.normalizedDomain === 'object' &&
          '$in' in (where.normalizedDomain as Record<string, unknown>)
        ) {
          const allowed = (where.normalizedDomain as { $in: string[] }).$in
          if (!allowed.includes(row.normalizedDomain)) return false
        }
        return true
      })
    }),
    count: jest.fn(async () => 0),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({
      id: randomUUID(),
      ...data,
    })),
    persist: jest.fn((entity: SsoDomainProof) => {
      proofs.push(entity)
      return txEm
    }),
    flush: jest.fn(async () => {
      events.push('flush')
    }),
    getConnection: jest.fn().mockReturnValue({
      execute: jest.fn(async (_sql: string, params: string[]) => {
        events.push(`lock:${params[0]}`)
      }),
    }),
  }

  const em = {
    ...txEm,
    transactional: jest.fn(async <T>(fn: (tx: typeof txEm) => Promise<T>) => {
      events.push('tx:start')
      activeTransaction = true
      try {
        return await fn(txEm)
      } finally {
        activeTransaction = false
        events.push('tx:end')
      }
    }),
  }

  const dnsResolver: jest.Mocked<SsoDomainTxtResolver> = {
    resolveTxt: jest.fn(async () => {
      events.push(`dns:inTx=${activeTransaction}`)
      return { ok: false, code: 'not_found' }
    }),
  }

  const authz: jest.Mocked<Pick<SsoAuthorizationService, 'assertConfiguration'>> = {
    assertConfiguration: jest.fn(async () => config.tenantId!),
  }

  const rbacService: jest.Mocked<Pick<RbacService, 'loadAclWithEntityManager'>> = {
    loadAclWithEntityManager: jest.fn(async () => ({
      isSuperAdmin: true,
      features: ['*'],
      organizations: null,
    })),
  }

  const service = new SsoDomainProofService(
    em as unknown as EntityManager,
    dnsResolver,
    authz as unknown as SsoAuthorizationService,
    rbacService as unknown as RbacService,
  )

  return { service, em, txEm, proofs, dnsResolver, authz, rbacService, events }
}

describe('SsoDomainProofService', () => {
  const savedSecret = process.env.SSO_STATE_SECRET
  beforeAll(() => {
    process.env.SSO_STATE_SECRET = 'test-secret-0123456789abcdef0123456789abcdef'
  })
  afterAll(() => {
    if (savedSecret === undefined) delete process.env.SSO_STATE_SECRET
    else process.env.SSO_STATE_SECRET = savedSecret
  })

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('issues a challenge, runs DNS lookup outside the transaction, and verifies atomically on exact match', async () => {
    const config = makeConfig()
    const { service, dnsResolver, events } = makeHarness(config)
    const scope: SsoAdminScope = {
      actorUserId: randomUUID(),
      isSuperAdmin: false,
      organizationId: config.organizationId,
      tenantId: config.tenantId ?? null,
    }
    const now = new Date('2026-12-02T12:00:00.000Z')

    const issued = await service.issueChallenge(scope, config.id, 'Northwind.EXAMPLE', { now })
    expect(issued.proof.status).toBe('pending')
    expect(issued.proof.recordName).toBe('_open-mercato-sso.northwind.example')
    expect(issued.proof.recordValue).toMatch(/^open-mercato-sso-verify=[0-9a-f]{40}$/)

    events.length = 0
    dnsResolver.resolveTxt.mockImplementationOnce(async () => {
      events.push('dns:called')
      return { ok: true, records: ['v=spf1 -all', issued.proof.recordValue!] }
    })

    const verified = await service.verifyChallenge(scope, config.id, 'northwind.example', { now })
    expect(verified.verified).toBe(true)
    expect(verified.checkOutcome).toBe('verified')
    expect(verified.proof.status).toBe('verified')
    expect(verified.proof.recordValue).toBeNull()
    expect(events).toEqual([
      'tx:start',
      'tx:end',
      'dns:called',
      'tx:start',
      `lock:sso:sso_config:${config.id}`,
      'lock:sso:verified_domain:northwind.example',
      'flush',
      'tx:end',
    ])
  })

  it('keeps claim pending when DNS record is missing and permits retry', async () => {
    const config = makeConfig()
    const { service, dnsResolver } = makeHarness(config)
    const scope: SsoAdminScope = {
      actorUserId: randomUUID(),
      isSuperAdmin: false,
      organizationId: config.organizationId,
      tenantId: config.tenantId ?? null,
    }
    const now = new Date('2026-12-02T12:00:00.000Z')

    const issued = await service.issueChallenge(scope, config.id, 'northwind.example', { now })
    dnsResolver.resolveTxt.mockResolvedValueOnce({ ok: false, code: 'not_found' })
    const firstAttempt = await service.verifyChallenge(scope, config.id, 'northwind.example', { now })
    expect(firstAttempt.verified).toBe(false)
    expect(firstAttempt.checkOutcome).toBe('not_found')
    expect(firstAttempt.proof.status).toBe('pending')
    expect(firstAttempt.proof.lastCheckStatus).toBe('not_found')

    dnsResolver.resolveTxt.mockResolvedValueOnce({ ok: true, records: [issued.proof.recordValue!] })
    const retry = await service.verifyChallenge(scope, config.id, 'northwind.example', { now })
    expect(retry.verified).toBe(true)
    expect(retry.proof.status).toBe('verified')
  })

  it('rejects verification with a stale-proof conflict when the challenge rotated while DNS lookup was in flight', async () => {
    const config = makeConfig()
    const { service, dnsResolver, proofs } = makeHarness(config)
    const scope: SsoAdminScope = {
      actorUserId: randomUUID(),
      isSuperAdmin: false,
      organizationId: config.organizationId,
      tenantId: config.tenantId ?? null,
    }
    const now = new Date('2026-12-02T12:00:00.000Z')

    const issued = await service.issueChallenge(scope, config.id, 'northwind.example', { now })
    dnsResolver.resolveTxt.mockImplementationOnce(async () => {
      proofs[0]!.challengeVersion += 1
      return { ok: true, records: [issued.proof.recordValue!] }
    })

    await expect(
      service.verifyChallenge(scope, config.id, 'northwind.example', { now }),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'stale_proof',
    } satisfies Partial<SsoDomainProofError>)
  })

  it('returns a generic conflict without organization identifiers when another configuration already verified the domain', async () => {
    const config = makeConfig()
    const otherConfigId = randomUUID()
    const otherOrgId = randomUUID()
    const existingWinner = {
      id: randomUUID(),
      ssoConfigId: otherConfigId,
      tenantId: randomUUID(),
      organizationId: otherOrgId,
      normalizedDomain: 'northwind.example',
      challengeDigest: 'winner-digest',
      challengeVersion: 1,
      expiresAt: new Date('2026-12-05T00:00:00.000Z'),
      verifiedAt: new Date('2026-12-02T10:00:00.000Z'),
      releasedAt: null,
      createdAt: new Date('2026-12-01T00:00:00.000Z'),
      updatedAt: new Date('2026-12-02T10:00:00.000Z'),
    } as SsoDomainProof
    const { service, dnsResolver } = makeHarness(config, [existingWinner])
    const scope: SsoAdminScope = {
      actorUserId: randomUUID(),
      isSuperAdmin: false,
      organizationId: config.organizationId,
      tenantId: config.tenantId ?? null,
    }
    const now = new Date('2026-12-02T12:00:00.000Z')

    const issued = await service.issueChallenge(scope, config.id, 'northwind.example', { now })
    dnsResolver.resolveTxt.mockResolvedValueOnce({ ok: true, records: [issued.proof.recordValue!] })

    let caught: unknown
    try {
      await service.verifyChallenge(scope, config.id, 'northwind.example', { now })
    } catch (err) {
      caught = err
    }

    expect(caught).toMatchObject({
      statusCode: 409,
      code: 'domain_already_verified',
    })
    const message = (caught as Error).message
    expect(message).not.toContain(otherConfigId)
    expect(message).not.toContain(otherOrgId)
  })

  it('rejects concurrent in-flight verification checks for the same claim', async () => {
    const config = makeConfig()
    const { service, dnsResolver } = makeHarness(config)
    const scope: SsoAdminScope = {
      actorUserId: randomUUID(),
      isSuperAdmin: false,
      organizationId: config.organizationId,
      tenantId: config.tenantId ?? null,
    }
    const now = new Date('2026-12-02T12:00:00.000Z')

    const issued = await service.issueChallenge(scope, config.id, 'northwind.example', { now })
    let releaseLookup!: () => void
    dnsResolver.resolveTxt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseLookup = () => resolve({ ok: true, records: [issued.proof.recordValue!] })
        }),
    )

    const first = service.verifyChallenge(scope, config.id, 'northwind.example', { now })
    await new Promise((resolve) => setTimeout(resolve, 10))

    await expect(
      service.verifyChallenge(scope, config.id, 'northwind.example', { now }),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'check_in_flight',
    })

    releaseLookup()
    await expect(first).resolves.toMatchObject({ verified: true })
  })

  it('enforces optimistic locking on stale proof edits', async () => {
    const config = makeConfig()
    const { service } = makeHarness(config)
    const scope: SsoAdminScope = {
      actorUserId: randomUUID(),
      isSuperAdmin: false,
      organizationId: config.organizationId,
      tenantId: config.tenantId ?? null,
    }
    const now = new Date('2026-12-02T12:00:00.000Z')
    await service.issueChallenge(scope, config.id, 'northwind.example', { now })

    let caught: unknown
    try {
      await service.issueChallenge(scope, config.id, 'northwind.example', {
        now,
        expectedUpdatedAt: '2026-11-01T00:00:00.000Z',
      })
    } catch (err) {
      caught = err
    }
    expect(isCrudHttpError(caught)).toBe(true)
    expect((caught as { status: number }).status).toBe(409)
  })

  it('allows only an authoritative super-admin to release a disputed claim with an audit reason', async () => {
    const config = makeConfig()
    const now = new Date('2026-12-02T12:00:00.000Z')
    const expiresAt = new Date('2026-12-05T12:00:00.000Z')
    const value = deriveDomainChallengeValue({
      ssoConfigId: config.id,
      tenantId: config.tenantId!,
      organizationId: config.organizationId,
      normalizedDomain: 'northwind.example',
      challengeVersion: 1,
      expiresAt,
    })
    const verifiedProof = {
      id: randomUUID(),
      ssoConfigId: config.id,
      tenantId: config.tenantId!,
      organizationId: config.organizationId,
      normalizedDomain: 'northwind.example',
      challengeDigest: computeChallengeDigest(value),
      challengeVersion: 1,
      expiresAt,
      verifiedAt: now,
      releasedAt: null,
      releasedByUserId: null,
      releaseReason: null,
      createdAt: now,
      updatedAt: now,
    } as SsoDomainProof

    const { service, rbacService } = makeHarness(config, [verifiedProof])
    const scopedAdminId = randomUUID()
    findOneWithDecryptionMock.mockResolvedValue({
      id: scopedAdminId,
      tenantId: config.tenantId,
      organizationId: config.organizationId,
    })
    rbacService.loadAclWithEntityManager.mockResolvedValueOnce({
      isSuperAdmin: false,
      features: ['sso.config.manage'],
      organizations: [config.organizationId],
    })

    await expect(
      service.releaseClaimBySuperAdmin(
        {
          actorUserId: scopedAdminId,
          isSuperAdmin: false,
          organizationId: config.organizationId,
          tenantId: config.tenantId ?? null,
        },
        config.id,
        'northwind.example',
        'Dispute ticket #1234',
        { now },
      ),
    ).rejects.toMatchObject({ statusCode: 403 })

    const superAdminId = randomUUID()
    findOneWithDecryptionMock.mockResolvedValue({
      id: superAdminId,
      tenantId: null,
      organizationId: null,
    })
    rbacService.loadAclWithEntityManager.mockResolvedValueOnce({
      isSuperAdmin: true,
      features: ['*'],
      organizations: null,
    })

    const released = await service.releaseClaimBySuperAdmin(
      {
        actorUserId: superAdminId,
        isSuperAdmin: true,
        organizationId: null,
        tenantId: null,
      },
      config.id,
      'northwind.example',
      'Verified domain ownership dispute ticket #1234',
      { now },
    )

    expect(released.released).toBe(true)
    expect(released.proof.status).toBe('unverified')
    expect(verifiedProof.releasedByUserId).toBe(superAdminId)
    expect(verifiedProof.releaseReason).toBe('Verified domain ownership dispute ticket #1234')
    expect(verifiedProof.verifiedAt).toBeNull()
    expect(verifiedProof.challengeDigest).toBeNull()
  })

  it('releases all proofs when soft-deleting a configuration', async () => {
    const config = makeConfig()
    const now = new Date('2026-12-02T12:00:00.000Z')
    const proof = {
      id: randomUUID(),
      ssoConfigId: config.id,
      tenantId: config.tenantId!,
      organizationId: config.organizationId,
      normalizedDomain: 'northwind.example',
      challengeDigest: 'digest',
      challengeVersion: 1,
      expiresAt: new Date('2026-12-05T12:00:00.000Z'),
      verifiedAt: now,
      releasedAt: null,
      createdAt: now,
      updatedAt: now,
    } as SsoDomainProof
    const { service, txEm } = makeHarness(config, [proof])
    const actorId = randomUUID()

    await service.releaseAllProofsForConfig(
      txEm as unknown as EntityManager,
      config,
      actorId,
      'config_deleted',
      now,
    )

    expect(proof.verifiedAt).toBeNull()
    expect(proof.releasedAt).toBe(now)
    expect(proof.releasedByUserId).toBe(actorId)
    expect(proof.releaseReason).toBe('config_deleted')
    expect(proof.challengeDigest).toBeNull()
    expect(proof.challengeVersion).toBe(2)
  })
})
