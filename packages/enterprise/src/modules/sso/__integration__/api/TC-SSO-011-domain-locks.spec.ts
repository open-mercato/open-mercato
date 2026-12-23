import { randomUUID } from 'node:crypto'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import { expect, test } from '@playwright/test'
import { resolveIntegrationDatabaseUrl } from '@open-mercato/core/helpers/integration/dbFixtures'
import { SsoConfig, SsoDomainProof } from '@open-mercato/enterprise/modules/sso/data/entities'
import { deriveChallengeValue } from '@open-mercato/enterprise/modules/sso/lib/domain-ownership'
import { SsoConfigService } from '@open-mercato/enterprise/modules/sso/services/ssoConfigService'
import type { SsoAuthorizationService } from '@open-mercato/enterprise/modules/sso/services/ssoAuthorizationService'

async function seedClaim(em: EntityManager, domain: string) {
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const config = Object.assign(new SsoConfig(), {
    id: randomUUID(), tenantId, organizationId, protocol: 'oidc', allowedDomains: [domain],
  })
  const proof = Object.assign(new SsoDomainProof(), {
    id: randomUUID(), ssoConfigId: config.id, tenantId, organizationId, domain, challengeIssuedAt: new Date(),
  })
  em.persist([config, proof])
  await em.flush()
  const record = deriveChallengeValue({ ...proof, proofId: proof.id })
  const authorization: Pick<SsoAuthorizationService, 'assertConfiguration'> = { assertConfiguration: async () => tenantId }
  return {
    id: config.id,
    verify(manager: EntityManager) {
      const service = new SsoConfigService(manager, {} as never, {} as never, authorization as SsoAuthorizationService, {
        resolveTxt: async () => [[record]],
      })
      return service.verifyDomain({ tenantId, organizationId, isSuperAdmin: false }, config.id, domain)
    },
  }
}

for (const outcome of ['commit', 'rollback'] as const) {
  test(`TC-SSO-011: competing verification waits for domain lock until ${outcome}`, async () => {
    const schema = `sso_locks_${randomUUID().replaceAll('-', '')}`
    const domain = `${randomUUID()}.example.com`
    const orm = await MikroORM.init({
      clientUrl: resolveIntegrationDatabaseUrl(),
      entities: [SsoConfig, SsoDomainProof],
      metadataProvider: ReflectMetadataProvider,
      schema,
      driverOptions: { options: `-c search_path=${schema} -c lock_timeout=8000` },
    })
    const previousSecret = process.env.SSO_DOMAIN_VERIFICATION_SECRET
    process.env.SSO_DOMAIN_VERIFICATION_SECRET = randomUUID()
    try {
      await orm.schema.create()
      const fixtures = orm.em.fork()
      await fixtures.execute(`create unique index sso_domain_proofs_verified_domain_uq
        on "${schema}".sso_domain_proofs (domain) where verified_at is not null and released_at is null`)
      const first = await seedClaim(fixtures, domain)
      const second = await seedClaim(fixtures, domain)
      const holder = orm.em.fork()
      await holder.begin()
      let contender
      try {
        expect((await first.verify(holder)).result).toBe('verified')
        contender = Promise.allSettled([second.verify(orm.em.fork())])
        await expect.poll(async () => {
          const [row] = await holder.execute<{ waiting: boolean }[]>(`
            select exists (
              select 1 from pg_locks
              where locktype = 'advisory' and not granted
                and pg_backend_pid() = any(pg_blocking_pids(pid))
            ) as waiting`)
          return row.waiting
        }, { timeout: 5_000 }).toBe(true)
        await holder[outcome]()
      } finally {
        if (holder.isInTransaction()) await holder.rollback()
        await contender
      }

      const [result] = await contender
      if (outcome === 'commit') {
        expect(result).toMatchObject({
          status: 'rejected',
          reason: {
            statusCode: 409,
            translationKey: 'sso.errors.domainVerificationConflict',
            message: 'This domain cannot be verified for this configuration',
          },
        })
      } else {
        expect(result).toMatchObject({ status: 'fulfilled', value: { result: 'verified' } })
      }
      const owners = await fixtures.execute<{ sso_config_id: string }[]>(
        'select sso_config_id from sso_domain_proofs where domain = ? and verified_at is not null and released_at is null',
        [domain],
      )
      expect(owners).toEqual([{ sso_config_id: outcome === 'commit' ? first.id : second.id }])
    } finally {
      if (previousSecret === undefined) delete process.env.SSO_DOMAIN_VERIFICATION_SECRET
      else process.env.SSO_DOMAIN_VERIFICATION_SECRET = previousSecret
      try {
        await orm.em.getConnection().execute(`drop schema if exists "${schema}" cascade`)
      } finally {
        await orm.close(true)
      }
    }
  })
}
