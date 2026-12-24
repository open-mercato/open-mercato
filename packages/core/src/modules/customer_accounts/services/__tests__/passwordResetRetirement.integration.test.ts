/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import {
  DEFAULT_ARGON2ID_PARAMS,
  createPasswordHasher,
  getPasswordHasher,
  setPasswordHasher,
} from '@open-mercato/shared/lib/auth/passwordHasher'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import { getCustomerAuthFromRequest } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import {
  CustomerRole,
  CustomerRoleAcl,
  CustomerUser,
  CustomerUserAcl,
  CustomerUserEmailVerification,
  CustomerUserPasswordReset,
  CustomerUserRole,
  CustomerUserSession,
} from '../../data/entities'
import { generateSecureToken, hashToken } from '../../lib/tokenGenerator'
import { verifyCustomerEmail } from '../../lib/verifyCustomerEmail'
import { CustomerSessionService } from '../customerSessionService'
import { CustomerTokenService } from '../customerTokenService'
import { CustomerUserService } from '../customerUserService'
import { POST as changePortalPassword } from '../../api/portal/password-change'
import { POST as adminResetPassword } from '../../api/admin/users/[id]/reset-password'
import { POST as confirmPasswordReset } from '../../api/password/reset-confirm'

jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({ getCustomerAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))
jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: jest.fn(async () => undefined),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async ({ auth }: { auth: { tenantId?: string | null; orgId?: string | null } }) => ({
    selectedId: auth.orgId ?? null,
    filterIds: auth.orgId ? [auth.orgId] : null,
    allowedIds: auth.orgId ? [auth.orgId] : null,
    tenantId: auth.tenantId ?? null,
  })),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
const OLD_PASSWORD = 'Original8!Fixture'
const NEW_PASSWORD = 'Updated4!Fixture'
const RESET_PASSWORD = 'Recovery5!Fixture'

describeWithPostgres('customer password changes retire outstanding reset links', () => {
  const rateLimiter = new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: 'test', trustProxyDepth: 0 })
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver, EntityManager>

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: 'portal_reset_test', POSTGRES_USER: 'portal_reset_test', POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init<PostgreSqlDriver, EntityManager>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'portal_reset_test',
      user: 'portal_reset_test',
      password,
      entities: [
        CustomerUser,
        CustomerRole,
        CustomerRoleAcl,
        CustomerUserRole,
        CustomerUserAcl,
        CustomerUserSession,
        CustomerUserEmailVerification,
        CustomerUserPasswordReset,
      ],
    })
    await orm.schema.create()
    setPasswordHasher(createPasswordHasher({ algorithm: 'bcrypt', bcryptCost: 4, argon2id: DEFAULT_ARGON2ID_PARAMS }))
    jest.mocked(createRequestContainer).mockImplementation(async () => buildContainer(orm.em.fork()) as never)
  }, 120_000)

  afterAll(async () => {
    setPasswordHasher(null)
    await rateLimiter.destroy()
    await orm?.close(true)
    await postgres?.stop()
  })

  function buildContainer(em: EntityManager) {
    const services: Record<string, unknown> = {
      em,
      rateLimiterService: rateLimiter,
      customerUserService: new CustomerUserService(em),
      customerSessionService: new CustomerSessionService(em),
      customerTokenService: new CustomerTokenService(em),
      rbacService: { userHasAllFeatures: async () => true },
    }
    return { resolve: (name: string) => services[name], dispose: async () => undefined }
  }

  async function createCustomer(tenantId: string = randomUUID(), options: { verified?: boolean } = {}) {
    const em = orm.em.fork()
    const email = `${randomUUID()}@example.test`
    const user = em.create(CustomerUser, {
      tenantId,
      organizationId: randomUUID(),
      email,
      emailHash: hashForLookup(email),
      passwordHash: await getPasswordHasher().hash(OLD_PASSWORD),
      displayName: 'Reset Fixture',
      emailVerifiedAt: options.verified === false ? null : new Date(),
      isActive: true,
      failedLoginAttempts: 0,
      createdAt: new Date(),
    })
    await em.persist(user).flush()
    return user
  }

  async function insertResetLink(user: CustomerUser, usedAt: Date | null = null) {
    const em = orm.em.fork()
    const token = generateSecureToken()
    const createdAt = new Date()
    em.create(CustomerUserPasswordReset, {
      user: user.id,
      token: hashToken(token),
      expiresAt: new Date(createdAt.getTime() + 60 * 60 * 1000),
      createdAt,
      usedAt,
    } as never)
    await em.flush()
    return token
  }

  function issueResetLink(user: CustomerUser) {
    return new CustomerTokenService(orm.em.fork()).createPasswordReset(user.id, user.tenantId)
  }

  async function linkIsActive(token: string) {
    return (await new CustomerTokenService(orm.em.fork()).findActiveTokenTenant(token, 'password_reset')) !== null
  }

  async function passwordMatches(user: CustomerUser, password: string) {
    const fresh = await orm.em.fork().findOneOrFail(CustomerUser, { id: user.id })
    return getPasswordHasher().verify(password, fresh.passwordHash ?? '')
  }

  function jsonRequest(path: string, body: Record<string, unknown>) {
    return new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  }

  function portalChange(user: CustomerUser, currentPassword: string, newPassword: string) {
    jest.mocked(getCustomerAuthFromRequest).mockResolvedValue({
      sub: user.id,
      tenantId: user.tenantId,
      orgId: user.organizationId,
    } as never)
    return changePortalPassword(jsonRequest('/api/customer_accounts/portal/password-change', { currentPassword, newPassword }))
  }

  function adminReset(user: CustomerUser, newPassword: string) {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: randomUUID(),
      tenantId: user.tenantId,
      orgId: user.organizationId,
    } as never)
    return adminResetPassword(
      jsonRequest(`/api/customer_accounts/admin/users/${user.id}/reset-password`, { newPassword }),
      { params: { id: user.id } },
    )
  }

  function redeem(token: string, password = RESET_PASSWORD) {
    return confirmPasswordReset(jsonRequest('/api/customer_accounts/password/reset-confirm', { token, password }))
  }

  async function backendPid(em: EntityManager) {
    const [{ pid }] = await em.execute<Array<{ pid: number }>>('select pg_backend_pid() as pid')
    return pid
  }

  async function waitUntilBlockedBy(pid: number, statement: string) {
    const observer = orm.em.fork()
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const [{ waiting }] = await observer.execute<Array<{ waiting: number }>>(
        `select count(*)::int as waiting from pg_stat_activity
         where ? = any(pg_blocking_pids(pid)) and query ilike ?`,
        [pid, `%${statement}%`],
      )
      if (waiting > 0) return
      await delay(25)
    }
    throw new Error(`[internal] No concurrent writer waited at ${statement}`)
  }

  async function raceAgainstHeldTransaction<TResult>(
    holder: EntityManager,
    blockedStatement: string,
    startRacer: () => Promise<TResult>,
    finishHolder: () => Promise<void>,
  ): Promise<TResult> {
    const pid = await backendPid(holder)
    const racer = startRacer()
    const settled = Promise.allSettled([racer])
    try {
      await waitUntilBlockedBy(pid, blockedStatement)
      await finishHolder()
      await holder.commit()
      return await racer
    } finally {
      if (holder.isInTransaction()) await holder.rollback()
      await settled
    }
  }

  function redeemWithin(em: EntityManager, identity: { userId: string; tenantId: string }) {
    return verifyCustomerEmail(em, identity, new CustomerSessionService(em), {
      password: RESET_PASSWORD,
      users: new CustomerUserService(em),
      reset: true,
    })
  }

  async function verifyEmailSettingPassword(em: EntityManager, user: CustomerUser) {
    const emailToken = await new CustomerTokenService(orm.em.fork()).createEmailVerification(user.id, user.tenantId)
    const identity = await new CustomerTokenService(em).verifyEmailToken(emailToken, 'email_verification', user.tenantId, em)
    expect(identity).not.toBeNull()
    const verified = await verifyCustomerEmail(em, identity!, new CustomerSessionService(em), {
      password: RESET_PASSWORD,
      users: new CustomerUserService(em),
    })
    expect(verified?.newlyVerified).toBe(true)
  }

  it('retires earlier unused links when a new reset link is issued, for that user only', async () => {
    const tenantId = randomUUID()
    const user = await createCustomer(tenantId)
    const sameTenantUser = await createCustomer(tenantId)
    const otherTenantUser = await createCustomer()
    const first = await issueResetLink(user)
    const sameTenantLink = await issueResetLink(sameTenantUser)
    const otherTenantLink = await issueResetLink(otherTenantUser)

    const second = await issueResetLink(user)

    expect(await linkIsActive(first)).toBe(false)
    expect(await linkIsActive(second)).toBe(true)
    expect(await linkIsActive(sameTenantLink)).toBe(true)
    expect(await linkIsActive(otherTenantLink)).toBe(true)
  })

  it('retires outstanding links after a portal password change and keeps other customers\' links', async () => {
    const tenantId = randomUUID()
    const user = await createCustomer(tenantId)
    const sameTenantUser = await createCustomer(tenantId)
    const otherTenantUser = await createCustomer()
    const linkA = await insertResetLink(user)
    const linkB = await insertResetLink(user)
    const usedLink = await insertResetLink(user, new Date())
    const sameTenantLink = await insertResetLink(sameTenantUser)
    const otherTenantLink = await insertResetLink(otherTenantUser)

    expect((await portalChange(user, OLD_PASSWORD, NEW_PASSWORD)).status).toBe(200)

    expect(await linkIsActive(linkA)).toBe(false)
    expect(await linkIsActive(linkB)).toBe(false)
    expect((await redeem(linkA)).status).toBe(400)
    await expect(passwordMatches(user, NEW_PASSWORD)).resolves.toBe(true)
    expect(await orm.em.fork().count(CustomerUserPasswordReset, { token: hashToken(usedLink) })).toBe(1)
    expect(await linkIsActive(sameTenantLink)).toBe(true)
    expect(await linkIsActive(otherTenantLink)).toBe(true)

    const fresh = await issueResetLink(user)
    expect((await redeem(fresh)).status).toBe(200)
    await expect(passwordMatches(user, RESET_PASSWORD)).resolves.toBe(true)
  })

  it('retires outstanding links after an administrator sets the password', async () => {
    const user = await createCustomer()
    const otherTenantUser = await createCustomer()
    const link = await issueResetLink(user)
    const otherTenantLink = await issueResetLink(otherTenantUser)

    expect((await adminReset(user, NEW_PASSWORD)).status).toBe(200)

    expect(await linkIsActive(link)).toBe(false)
    expect((await redeem(link)).status).toBe(400)
    await expect(passwordMatches(user, NEW_PASSWORD)).resolves.toBe(true)
    expect(await linkIsActive(otherTenantLink)).toBe(true)
  })

  it('retires the other outstanding links when one reset link is redeemed', async () => {
    const tenantId = randomUUID()
    const user = await createCustomer(tenantId)
    const sameTenantUser = await createCustomer(tenantId)
    const redeemed = await insertResetLink(user)
    const sibling = await insertResetLink(user)
    const sameTenantLink = await insertResetLink(sameTenantUser)

    expect((await redeem(redeemed)).status).toBe(200)

    await expect(passwordMatches(user, RESET_PASSWORD)).resolves.toBe(true)
    expect(await linkIsActive(sibling)).toBe(false)
    expect((await redeem(sibling, NEW_PASSWORD)).status).toBe(400)
    await expect(passwordMatches(user, RESET_PASSWORD)).resolves.toBe(true)
    expect(await linkIsActive(sameTenantLink)).toBe(true)
  })

  it.each(['tenantId', 'organizationId'] as const)('preserves the password and link on a stale %s', async (field) => {
    const user = await createCustomer()
    const link = await issueResetLink(user)
    const stale = Object.assign(new CustomerUser(), user, { [field]: randomUUID() })
    const em = orm.em.fork()

    await expect(em.transactional((tx) => new CustomerUserService(tx).updatePassword(stale, NEW_PASSWORD, tx)))
      .rejects.toThrow('password owner not found')

    expect(await linkIsActive(link)).toBe(true)
    await expect(passwordMatches(user, OLD_PASSWORD)).resolves.toBe(true)
  })

  it('keeps outstanding links when a password change is rejected or rolled back', async () => {
    const user = await createCustomer()
    const link = await issueResetLink(user)

    expect((await portalChange(user, 'Wrong7!Fixture', NEW_PASSWORD)).status).toBe(400)
    expect((await portalChange(user, OLD_PASSWORD, 'short')).status).toBe(400)
    expect((await adminReset(user, 'short')).status).toBe(400)
    expect((await redeem(generateSecureToken())).status).toBe(400)

    const em = orm.em.fork()
    await em.begin()
    try {
      await new CustomerUserService(em).updatePassword(user, NEW_PASSWORD, em)
      expect(await em.count(CustomerUserPasswordReset, { user: user.id, usedAt: null })).toBe(0)
    } finally {
      await em.rollback()
    }

    expect(await linkIsActive(link)).toBe(true)
    await expect(passwordMatches(user, OLD_PASSWORD)).resolves.toBe(true)
  })

  it('denies repeated portal password attempts with the real limiter while keeping credentials, sessions and other customers intact', async () => {
    const tenantId = randomUUID()
    const user = await createCustomer(tenantId)
    const other = await createCustomer(tenantId)
    const link = await issueResetLink(user)
    const otherLink = await issueResetLink(other)
    const sessionEm = orm.em.fork()
    const now = new Date()
    const expiresAt = new Date(now.getTime() + 60 * 60 * 1000)
    const userSession = sessionEm.create(CustomerUserSession, {
      user: sessionEm.getReference(CustomerUser, user.id),
      tokenHash: hashToken(generateSecureToken()),
      expiresAt,
      createdAt: now,
    })
    const otherSession = sessionEm.create(CustomerUserSession, {
      user: sessionEm.getReference(CustomerUser, other.id),
      tokenHash: hashToken(generateSecureToken()),
      expiresAt,
      createdAt: now,
    })
    await sessionEm.persist([userSession, otherSession]).flush()

    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await portalChange(user, 'Wrong7!Fixture', NEW_PASSWORD)).status).toBe(400)
    }

    const denied = await portalChange(user, OLD_PASSWORD, NEW_PASSWORD)
    expect(denied.status).toBe(429)
    expect(Number(denied.headers.get('Retry-After'))).toBeGreaterThan(0)
    await expect(passwordMatches(user, OLD_PASSWORD)).resolves.toBe(true)
    await expect(passwordMatches(user, NEW_PASSWORD)).resolves.toBe(false)
    expect(await orm.em.fork().count(CustomerUserSession, { id: userSession.id, deletedAt: null })).toBe(1)
    expect(await linkIsActive(link)).toBe(true)

    expect((await portalChange(other, OLD_PASSWORD, NEW_PASSWORD)).status).toBe(200)
    await expect(passwordMatches(other, NEW_PASSWORD)).resolves.toBe(true)
    expect(await orm.em.fork().count(CustomerUserSession, { id: otherSession.id, deletedAt: null })).toBe(0)
    expect(await linkIsActive(otherLink)).toBe(false)

    await expect(passwordMatches(user, OLD_PASSWORD)).resolves.toBe(true)
    expect(await orm.em.fork().count(CustomerUserSession, { id: userSession.id, deletedAt: null })).toBe(1)
    expect(await linkIsActive(link)).toBe(true)
  })

  it('serializes a redemption and a portal password change on the user row while another link is live', async () => {
    const user = await createCustomer()
    const redeemed = await insertResetLink(user)
    const sibling = await insertResetLink(user)
    const redeemer = orm.em.fork()
    await redeemer.begin()
    const identity = await new CustomerTokenService(redeemer).verifyPasswordResetToken(redeemed, user.tenantId, redeemer)
    expect(identity).toEqual({ userId: user.id, tenantId: user.tenantId })

    const change = await raceAgainstHeldTransaction(
      redeemer,
      'from "customer_users"',
      () => portalChange(user, OLD_PASSWORD, NEW_PASSWORD),
      async () => {
        const result = await redeemWithin(redeemer, identity!)
        expect(result?.user.id).toBe(user.id)
      },
    )

    expect(change.status).toBe(200)
    await expect(passwordMatches(user, NEW_PASSWORD)).resolves.toBe(true)
    expect(await linkIsActive(redeemed)).toBe(false)
    expect(await linkIsActive(sibling)).toBe(false)
  })

  it('redeems one of two links used at the same time and rejects the other', async () => {
    const user = await createCustomer()
    const first = await insertResetLink(user)
    const second = await insertResetLink(user)
    const redeemer = orm.em.fork()
    await redeemer.begin()
    const identity = await new CustomerTokenService(redeemer).verifyPasswordResetToken(first, user.tenantId, redeemer)
    expect(identity).not.toBeNull()

    const competing = await raceAgainstHeldTransaction(
      redeemer,
      'from "customer_users"',
      () => redeem(second, NEW_PASSWORD),
      async () => {
        await redeemWithin(redeemer, identity!)
      },
    )

    expect(competing.status).toBe(400)
    await expect(passwordMatches(user, RESET_PASSWORD)).resolves.toBe(true)
    expect(await linkIsActive(second)).toBe(false)
  })

  it('serializes an email verification that sets a password with a staff password reset', async () => {
    const user = await createCustomer(randomUUID(), { verified: false })
    const link = await issueResetLink(user)
    const verifier = orm.em.fork()
    await verifier.begin()
    await verifyEmailSettingPassword(verifier, user)

    const reset = await raceAgainstHeldTransaction(
      verifier,
      'from "customer_users"',
      () => adminReset(user, NEW_PASSWORD),
      async () => undefined,
    )

    expect(reset.status).toBe(200)
    await expect(passwordMatches(user, NEW_PASSWORD)).resolves.toBe(true)
    expect(await linkIsActive(link)).toBe(false)
  })

  it('issues a reset link after an email verification that holds the user row commits', async () => {
    const user = await createCustomer(randomUUID(), { verified: false })
    const earlier = await issueResetLink(user)
    const verifier = orm.em.fork()
    await verifier.begin()
    await verifyEmailSettingPassword(verifier, user)

    const issued = await raceAgainstHeldTransaction(
      verifier,
      'insert into "customer_user_password_resets"',
      () => issueResetLink(user),
      async () => undefined,
    )

    expect(await linkIsActive(earlier)).toBe(false)
    expect(await linkIsActive(issued)).toBe(true)
    await expect(passwordMatches(user, RESET_PASSWORD)).resolves.toBe(true)
  })

  it('retires a link whose issuance was still uncommitted when a portal password change started', async () => {
    const user = await createCustomer()
    const issuer = orm.em.fork()
    await issuer.begin()
    const issued = await new CustomerTokenService(issuer).createPasswordReset(user.id, user.tenantId)

    const change = await raceAgainstHeldTransaction(
      issuer,
      'from "customer_users"',
      () => portalChange(user, OLD_PASSWORD, NEW_PASSWORD),
      async () => undefined,
    )

    expect(change.status).toBe(200)
    expect(await linkIsActive(issued)).toBe(false)
    await expect(passwordMatches(user, NEW_PASSWORD)).resolves.toBe(true)
  })

  it('rejects a redemption that waits on an uncommitted password change', async () => {
    const user = await createCustomer()
    const link = await issueResetLink(user)
    const updater = orm.em.fork()
    await updater.begin()
    await new CustomerUserService(updater).updatePassword(user, NEW_PASSWORD, updater)
    await new CustomerSessionService(updater).revokeAllUserSessions(user.id, updater)

    const redemption = await raceAgainstHeldTransaction(
      updater,
      'from "customer_users"',
      () => redeem(link),
      async () => undefined,
    )

    expect(redemption.status).toBe(400)
    await expect(passwordMatches(user, NEW_PASSWORD)).resolves.toBe(true)
    expect(await linkIsActive(link)).toBe(false)
  })
})
