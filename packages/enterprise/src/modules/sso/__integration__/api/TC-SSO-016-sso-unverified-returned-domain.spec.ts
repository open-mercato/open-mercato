import { randomBytes, randomUUID } from 'node:crypto'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import { expect, test } from '@playwright/test'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { computeEmailHash } from '@open-mercato/core/modules/auth/lib/emailHash'
import { resolveIntegrationDatabaseUrl } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  ScimToken,
  SsoConfig,
  SsoDomainProof,
  SsoIdentity,
  SsoUserDeactivation,
} from '@open-mercato/enterprise/modules/sso/data/entities'
import { DOMAIN_OWNERSHIP_COMPAT_ENV } from '@open-mercato/enterprise/modules/sso/lib/domain-ownership'
import { releaseDomainProofs } from '@open-mercato/enterprise/modules/sso/lib/domain-proofs'
import { AccountLinkingService } from '@open-mercato/enterprise/modules/sso/services/accountLinkingService'
import type { SsoAuthorizationService } from '@open-mercato/enterprise/modules/sso/services/ssoAuthorizationService'
import { SsoService } from '@open-mercato/enterprise/modules/sso/services/ssoService'

test.describe('TC-SSO-016: SSO sign-in requires verified ownership for the returned email domain (#13943)', () => {
  test('refuses auto-linking and JIT provisioning on unverified returned domains and allows verified domains', async () => {
    const schema = `sso_retdom_${randomUUID().replaceAll('-', '')}`
    const stamp = randomUUID().slice(0, 8)
    const verifiedDomain = `verified-${stamp}.example.com`
    const unverifiedDomain = `unverified-${stamp}.example.com`
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const otherOrgId = randomUUID()

    const previousCompat = process.env[DOMAIN_OWNERSHIP_COMPAT_ENV]
    const previousJwtSecret = process.env.JWT_SECRET
    const previousStateSecret = process.env.SSO_STATE_SECRET
    let orm: MikroORM | null = null

    try {
      delete process.env[DOMAIN_OWNERSHIP_COMPAT_ENV]
      process.env.JWT_SECRET = process.env.JWT_SECRET || randomBytes(32).toString('hex')
      process.env.SSO_STATE_SECRET = process.env.SSO_STATE_SECRET || randomBytes(32).toString('hex')

      orm = await MikroORM.init({
        clientUrl: resolveIntegrationDatabaseUrl(),
        entities: [Tenant, Organization, User, SsoConfig, SsoDomainProof, SsoIdentity, SsoUserDeactivation, ScimToken],
        metadataProvider: ReflectMetadataProvider,
        schema,
        driverOptions: { options: `-c search_path=${schema} -c lock_timeout=8000` },
      })
      await orm.schema.create()
      const setupEm = orm.em.fork()
      await setupEm.execute(`create unique index sso_domain_proofs_verified_domain_uq
        on "${schema}".sso_domain_proofs (domain) where verified_at is not null and released_at is null`)

      const now = new Date()
      const config = Object.assign(new SsoConfig(), {
        id: randomUUID(),
        tenantId,
        organizationId,
        protocol: 'oidc',
        issuer: 'https://idp.example.com',
        clientId: 'client-1',
        allowedDomains: [verifiedDomain, unverifiedDomain],
        autoLinkByEmail: true,
        jitEnabled: true,
        isActive: true,
        appRoleMappings: {},
        createdAt: now,
        updatedAt: now,
      })
      const otherConfig = Object.assign(new SsoConfig(), {
        id: randomUUID(),
        tenantId,
        organizationId: otherOrgId,
        protocol: 'oidc',
        issuer: 'https://idp-other.example.com',
        clientId: 'client-2',
        allowedDomains: [unverifiedDomain],
        autoLinkByEmail: true,
        jitEnabled: true,
        isActive: true,
        appRoleMappings: {},
        createdAt: now,
        updatedAt: now,
      })
      const verifiedProof = Object.assign(new SsoDomainProof(), {
        id: randomUUID(),
        ssoConfigId: config.id,
        tenantId,
        organizationId,
        domain: verifiedDomain,
        challengeIssuedAt: now,
        challengeExpiresAt: new Date(now.getTime() + 3_600_000),
        verifiedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      const pendingProof = Object.assign(new SsoDomainProof(), {
        id: randomUUID(),
        ssoConfigId: config.id,
        tenantId,
        organizationId,
        domain: unverifiedDomain,
        challengeIssuedAt: now,
        challengeExpiresAt: new Date(now.getTime() + 3_600_000),
        verifiedAt: null,
        createdAt: now,
        updatedAt: now,
      })
      const ceoEmail = `ceo@${unverifiedDomain}`
      const aliceEmail = `alice@${verifiedDomain}`
      const ceoUser = Object.assign(new User(), {
        id: randomUUID(),
        tenantId,
        organizationId,
        email: ceoEmail,
        emailHash: computeEmailHash(ceoEmail),
        name: 'Prepositioned CEO',
        kind: 'human' as const,
        isConfirmed: true,
        createdAt: now,
      })
      const aliceUser = Object.assign(new User(), {
        id: randomUUID(),
        tenantId,
        organizationId,
        email: aliceEmail,
        emailHash: computeEmailHash(aliceEmail),
        name: 'Verified Alice',
        kind: 'human' as const,
        isConfirmed: true,
        createdAt: now,
      })
      setupEm.persist([config, otherConfig, verifiedProof, pendingProof, ceoUser, aliceUser])
      await setupEm.flush()

      const authorization: Pick<SsoAuthorizationService, 'resolveTenant' | 'assertConfiguration' | 'authorizeAccount'> = {
        resolveTenant: async () => tenantId,
        assertConfiguration: async () => tenantId,
        authorizeAccount: async () => ({ tenantId, mappedRoleIds: [] }),
      }

      const buildServices = (em: EntityManager, returnedEmail: string, returnedSubject: string) => {
        let capturedState = ''
        const provider = {
          buildAuthUrl: async (_cfg: SsoConfig, params: { state: string }) => {
            capturedState = params.state
            return `https://idp.example.com/authorize?state=${encodeURIComponent(params.state)}`
          },
          handleCallback: async () => ({
            subject: returnedSubject,
            email: returnedEmail,
            emailVerified: true,
          }),
        }
        const sessionsCreated: Array<{ userId: string }> = []
        const authService = {
          getUserRoles: async () => ['employee'],
          updateLastLoginAt: async () => undefined,
          createSession: async (account: User) => {
            sessionsCreated.push({ userId: account.id })
            return { session: { id: randomUUID() }, token: `refresh-${randomUUID()}` }
          },
        }
        const linking = new AccountLinkingService(em, authorization as SsoAuthorizationService)
        const sso = new SsoService(
          em,
          { resolve: () => provider } as never,
          linking,
          authService as never,
          { invalidateUserCache: async () => undefined } as never,
        )
        return { sso, linking, getState: () => capturedState, sessionsCreated }
      }

      // 1. Callback starting on verified a.com returning unverified b.com must be refused without linking or creating a session.
      const unverifiedRun = buildServices(orm.em.fork(), ceoEmail, 'sub-ceo-unverified')
      const initiated1 = await unverifiedRun.sso.initiateLogin(
        config.id,
        '/backend',
        'https://app.example/api/sso/callback/oidc',
        { domain: verifiedDomain, tenantId },
      )
      await expect(
        unverifiedRun.sso.handleOidcCallback(
          { state: unverifiedRun.getState(), code: 'code-1' },
          initiated1.stateCookie,
          'https://app.example/api/sso/callback/oidc',
        ),
      ).rejects.toThrow('Returned email domain is not verified')
      expect(unverifiedRun.sessionsCreated).toEqual([])

      // 2. Direct AccountLinkingService calls must also refuse both email auto-linking and JIT provisioning on unverified b.com.
      const directLinking = new AccountLinkingService(orm.em.fork(), authorization as SsoAuthorizationService)
      await expect(
        directLinking.resolveUser(
          config,
          { subject: 'sub-ceo-direct', email: ceoEmail, emailVerified: true },
          tenantId,
          config.updatedAt.getTime(),
        ),
      ).rejects.toThrow('Email domain is not verified')

      await expect(
        directLinking.resolveUser(
          config,
          { subject: 'sub-jit-direct', email: `new-jit@${unverifiedDomain}`, emailVerified: true },
          tenantId,
          config.updatedAt.getTime(),
        ),
      ).rejects.toThrow('Email domain is not verified')

      const checkEm1 = orm.em.fork()
      expect(await checkEm1.count(SsoIdentity, { ssoConfigId: config.id })).toBe(0)
      expect(await checkEm1.count(User, { organizationId })).toBe(2)

      // 3. Even if another organization verifies b.com, the first config must still refuse linking on b.com.
      const otherProofEm = orm.em.fork()
      const otherVerifiedProof = Object.assign(new SsoDomainProof(), {
        id: randomUUID(),
        ssoConfigId: otherConfig.id,
        tenantId,
        organizationId: otherOrgId,
        domain: unverifiedDomain,
        challengeIssuedAt: now,
        challengeExpiresAt: new Date(now.getTime() + 3_600_000),
        verifiedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      otherProofEm.persist(otherVerifiedProof)
      await otherProofEm.flush()

      const foreignProofRun = buildServices(orm.em.fork(), ceoEmail, 'sub-ceo-foreign-proof')
      const initiated2 = await foreignProofRun.sso.initiateLogin(
        config.id,
        '/backend',
        'https://app.example/api/sso/callback/oidc',
        { domain: verifiedDomain, tenantId },
      )
      await expect(
        foreignProofRun.sso.handleOidcCallback(
          { state: foreignProofRun.getState(), code: 'code-2' },
          initiated2.stateCookie,
          'https://app.example/api/sso/callback/oidc',
        ),
      ).rejects.toThrow('Returned email domain is not verified')
      expect(await orm.em.fork().count(SsoIdentity, { ssoConfigId: config.id })).toBe(0)

      // 4. Verified domain control (same domain a.com): login and account linking succeed.
      const verifiedSameDomainRun = buildServices(orm.em.fork(), aliceEmail, 'sub-alice')
      const initiated3 = await verifiedSameDomainRun.sso.initiateLogin(
        config.id,
        '/backend',
        'https://app.example/api/sso/callback/oidc',
        { domain: verifiedDomain, tenantId },
      )
      const aliceLogin = await verifiedSameDomainRun.sso.handleOidcCallback(
        { state: verifiedSameDomainRun.getState(), code: 'code-3' },
        initiated3.stateCookie,
        'https://app.example/api/sso/callback/oidc',
      )
      expect(aliceLogin.token).toBeTruthy()
      expect(verifiedSameDomainRun.sessionsCreated).toEqual([{ userId: aliceUser.id }])
      expect(await orm.em.fork().count(SsoIdentity, { ssoConfigId: config.id, userId: aliceUser.id })).toBe(1)

      // 5. Verified secondary domain control: once b.com is verified by this config, login starting on a.com and returning ceo@b.com links cleanly.
      const verifyEm = orm.em.fork()
      await releaseDomainProofs(verifyEm, { ssoConfigId: otherConfig.id, domain: unverifiedDomain, reason: 'transfer_to_owner' })
      const ownedPending = await verifyEm.findOneOrFail(SsoDomainProof, { id: pendingProof.id })
      ownedPending.verifiedAt = new Date()
      await verifyEm.flush()

      const verifiedCrossDomainRun = buildServices(orm.em.fork(), ceoEmail, 'sub-ceo-verified')
      const initiated4 = await verifiedCrossDomainRun.sso.initiateLogin(
        config.id,
        '/backend',
        'https://app.example/api/sso/callback/oidc',
        { domain: verifiedDomain, tenantId },
      )
      const ceoLogin = await verifiedCrossDomainRun.sso.handleOidcCallback(
        { state: verifiedCrossDomainRun.getState(), code: 'code-4' },
        initiated4.stateCookie,
        'https://app.example/api/sso/callback/oidc',
      )
      expect(ceoLogin.token).toBeTruthy()
      expect(verifiedCrossDomainRun.sessionsCreated).toEqual([{ userId: ceoUser.id }])
      expect(await orm.em.fork().count(SsoIdentity, { ssoConfigId: config.id, userId: ceoUser.id })).toBe(1)

      // 6. After releasing b.com's proof, both already-linked and unlinked logins returning b.com are refused.
      const releaseEm = orm.em.fork()
      await releaseDomainProofs(releaseEm, { ssoConfigId: config.id, domain: unverifiedDomain, reason: 'dispute_release' })

      const postReleaseLinkedRun = buildServices(orm.em.fork(), ceoEmail, 'sub-ceo-verified')
      const initiated5 = await postReleaseLinkedRun.sso.initiateLogin(
        config.id,
        '/backend',
        'https://app.example/api/sso/callback/oidc',
        { domain: verifiedDomain, tenantId },
      )
      await expect(
        postReleaseLinkedRun.sso.handleOidcCallback(
          { state: postReleaseLinkedRun.getState(), code: 'code-5' },
          initiated5.stateCookie,
          'https://app.example/api/sso/callback/oidc',
        ),
      ).rejects.toThrow('Returned email domain is not verified')

      const directPostReleaseLinking = new AccountLinkingService(orm.em.fork(), authorization as SsoAuthorizationService)
      await expect(
        directPostReleaseLinking.resolveUser(
          config,
          { subject: 'sub-ceo-verified', email: ceoEmail, emailVerified: true },
          tenantId,
          config.updatedAt.getTime(),
        ),
      ).rejects.toThrow('Email domain is not verified')

      const postReleaseUnlinkedRun = buildServices(orm.em.fork(), `after-release@${unverifiedDomain}`, 'sub-after-release')
      const initiated6 = await postReleaseUnlinkedRun.sso.initiateLogin(
        config.id,
        '/backend',
        'https://app.example/api/sso/callback/oidc',
        { domain: verifiedDomain, tenantId },
      )
      await expect(
        postReleaseUnlinkedRun.sso.handleOidcCallback(
          { state: postReleaseUnlinkedRun.getState(), code: 'code-6' },
          initiated6.stateCookie,
          'https://app.example/api/sso/callback/oidc',
        ),
      ).rejects.toThrow('Returned email domain is not verified')
    } finally {
      if (previousCompat === undefined) delete process.env[DOMAIN_OWNERSHIP_COMPAT_ENV]
      else process.env[DOMAIN_OWNERSHIP_COMPAT_ENV] = previousCompat
      if (previousJwtSecret === undefined) delete process.env.JWT_SECRET
      else process.env.JWT_SECRET = previousJwtSecret
      if (previousStateSecret === undefined) delete process.env.SSO_STATE_SECRET
      else process.env.SSO_STATE_SECRET = previousStateSecret
      if (orm) {
        try {
          await orm.em.getConnection().execute(`drop schema if exists "${schema}" cascade`)
        } finally {
          await orm.close(true)
        }
      }
    }
  })
})
