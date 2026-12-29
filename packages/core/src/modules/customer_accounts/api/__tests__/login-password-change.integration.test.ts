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
import { verifyAudienceJwt } from '@open-mercato/shared/lib/auth/jwt'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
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
} from '@open-mercato/core/modules/customer_accounts/data/entities'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { emitCustomerAccountsEvent } from '@open-mercato/core/modules/customer_accounts/events'
import {
  CUSTOMER_JWT_AUDIENCE,
  CustomerSessionService,
} from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import { CustomerTokenService } from '@open-mercato/core/modules/customer_accounts/services/customerTokenService'
import { CustomerUserService } from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import { generateSecureToken, hashToken } from '@open-mercato/core/modules/customer_accounts/lib/tokenGenerator'
import { POST as portalLogin } from '@open-mercato/core/modules/customer_accounts/api/login'
import { POST as changePortalPassword } from '@open-mercato/core/modules/customer_accounts/api/portal/password-change'
import { POST as adminResetPassword } from '@open-mercato/core/modules/customer_accounts/api/admin/users/[id]/reset-password'
import { POST as confirmPasswordReset } from '@open-mercato/core/modules/customer_accounts/api/password/reset-confirm'

let activeTenantId = ''
let afterResetLockoutHook: (() => Promise<void>) | null = null
let pauseAfterSessionFlushHook: ((tx: EntityManager) => Promise<void>) | null = null

jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({ getCustomerAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))
jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: jest.fn(async () => undefined),
}))
jest.mock('@open-mercato/core/modules/customer_accounts/lib/rateLimiter', () => ({
  checkAuthRateLimit: jest.fn(async () => ({ error: null, compoundKey: null })),
  resetAuthRateLimit: jest.fn(async () => undefined),
  customerLoginRateLimitConfig: {},
  customerLoginIpRateLimitConfig: {},
}))
jest.mock('@open-mercato/core/modules/customer_accounts/lib/resolveTenantContext', () => {
  class TenantResolutionError extends Error {
    status = 400
  }
  return {
    TenantResolutionError,
    resolveTenantContext: async () => ({ tenantId: activeTenantId }),
  }
})
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async ({ auth }: { auth: { tenantId?: string | null; orgId?: string | null } }) => ({
    selectedId: auth.orgId ?? null,
    filterIds: auth.orgId ? [auth.orgId] : null,
    allowedIds: auth.orgId ? [auth.orgId] : null,
    tenantId: auth.tenantId ?? null,
  })),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
const OLD_PASSWORD = 'OldPortal#Password1'
const NEW_PASSWORD = 'NewPortal#Password2'
const FAST_ARGON2 = { memoryCost: 1024, timeCost: 1, parallelism: 1 }

describeWithPostgres('portal sign-in overlapping password change (#14644)', () => {
  const rateLimiter = new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: 'test-14644', trustProxyDepth: 0 })
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver, EntityManager>
  let tenantId = ''
  let organizationId = ''

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'portal-login-password-race-test-secret-0123456789'
    const { GenericContainer, Wait } = await import('testcontainers')
    const dbPassword = randomUUID()
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({
        POSTGRES_DB: 'portal_login_race_test',
        POSTGRES_USER: 'portal_login_race_test',
        POSTGRES_PASSWORD: dbPassword,
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()

    orm = await MikroORM.init<PostgreSqlDriver, EntityManager>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'portal_login_race_test',
      user: 'portal_login_race_test',
      password: dbPassword,
      entities: [
        Tenant,
        Organization,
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

    const em = orm.em.fork()
    const tenant = em.create(Tenant, { name: 'Race Test Tenant', isActive: true })
    await em.flush()
    tenantId = String(tenant.id)
    activeTenantId = tenantId
    const organization = em.create(Organization, { tenant, name: 'Race Test Org', isActive: true })
    await em.flush()
    organizationId = String(organization.id)

    setPasswordHasher(createPasswordHasher({ algorithm: 'bcrypt', bcryptCost: 4, argon2id: DEFAULT_ARGON2ID_PARAMS }))
    jest.mocked(createRequestContainer).mockImplementation(async () => buildContainer(orm.em.fork()) as never)
  }, 120_000)

  afterAll(async () => {
    afterResetLockoutHook = null
    pauseAfterSessionFlushHook = null
    setPasswordHasher(null)
    await rateLimiter.destroy()
    await orm?.close(true)
    await postgres?.stop()
  })

  beforeEach(async () => {
    afterResetLockoutHook = null
    pauseAfterSessionFlushHook = null
    activeTenantId = tenantId
    delete process.env.MAX_CUSTOMER_SESSIONS_PER_USER
    jest.mocked(emitCustomerAccountsEvent).mockClear()
    await orm.em.fork().nativeUpdate(Tenant, { id: tenantId }, { isActive: true, deletedAt: null })
    setPasswordHasher(createPasswordHasher({ algorithm: 'bcrypt', bcryptCost: 4, argon2id: DEFAULT_ARGON2ID_PARAMS }))
  })

  function wrapSessionEm(em: EntityManager): EntityManager {
    const originalFork = em.fork.bind(em)
    return new Proxy(em, {
      get(target, prop, receiver) {
        if (prop === 'fork') {
          return (...args: Parameters<EntityManager['fork']>) => {
            const forked = originalFork(...args)
            const originalTransactional = forked.transactional.bind(forked)
            forked.transactional = ((cb: (tx: EntityManager) => Promise<unknown>, options?: unknown) =>
              originalTransactional(async (tx) => {
                const hook = pauseAfterSessionFlushHook
                if (!hook) return cb(tx)
                const originalPersist = tx.persist.bind(tx)
                tx.persist = ((entity: unknown) => {
                  const chain = originalPersist(entity as never)
                  const originalFlush = chain.flush.bind(chain)
                  chain.flush = async () => {
                    await originalFlush()
                    const activeHook = pauseAfterSessionFlushHook
                    if (activeHook) {
                      pauseAfterSessionFlushHook = null
                      await activeHook(tx)
                    }
                  }
                  return chain
                }) as EntityManager['persist']
                return cb(tx)
              }, options as never)) as EntityManager['transactional']
            return forked
          }
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }

  function buildContainer(em: EntityManager) {
    const baseUserService = new CustomerUserService(em)
    const originalReset = baseUserService.resetFailedAttemptsUnlessLocked.bind(baseUserService)
    baseUserService.resetFailedAttemptsUnlessLocked = async (user: CustomerUser) => {
      const result = await originalReset(user)
      const hook = afterResetLockoutHook
      if (hook) {
        afterResetLockoutHook = null
        await hook()
      }
      return result
    }

    const services: Record<string, unknown> = {
      em,
      rateLimiterService: rateLimiter,
      customerUserService: baseUserService,
      customerSessionService: new CustomerSessionService(wrapSessionEm(em)),
      customerTokenService: new CustomerTokenService(em),
      customerRbacService: { getEffectiveFeatures: async () => ['portal.account.manage'] },
      rbacService: { userHasAllFeatures: async () => true },
    }
    return { resolve: (name: string) => services[name], dispose: async () => undefined }
  }

  async function createVerifiedCustomer(password = OLD_PASSWORD): Promise<CustomerUser> {
    const em = orm.em.fork()
    const email = `${randomUUID()}@example.test`
    const user = em.create(CustomerUser, {
      tenantId,
      organizationId,
      email,
      emailHash: hashForLookup(email),
      passwordHash: await getPasswordHasher().hash(password),
      displayName: 'Portal Race Fixture',
      emailVerifiedAt: new Date(),
      isActive: true,
      failedLoginAttempts: 0,
      createdAt: new Date(),
    })
    await em.persist(user).flush()
    return user
  }

  async function seedActiveSessions(user: CustomerUser, count: number): Promise<void> {
    const em = orm.em.fork()
    const now = new Date()
    const expiresAt = new Date(now.getTime() + 60 * 60 * 1000)
    for (let index = 0; index < count; index += 1) {
      em.persist(em.create(CustomerUserSession, {
        user: em.getReference(CustomerUser, user.id),
        tokenHash: hashToken(generateSecureToken()),
        expiresAt,
        createdAt: new Date(now.getTime() - (count - index) * 1000),
      }))
    }
    await em.flush()
  }

  function jsonRequest(path: string, body: Record<string, unknown>) {
    return new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  }

  function loginAs(user: CustomerUser, password = OLD_PASSWORD) {
    return portalLogin(jsonRequest('/api/customer_accounts/login', {
      email: user.email,
      password,
      tenantId: user.tenantId,
    }))
  }

  function runPortalPasswordChange(user: CustomerUser, currentPassword = OLD_PASSWORD, newPassword = NEW_PASSWORD) {
    jest.mocked(getCustomerAuthFromRequest).mockResolvedValue({
      sub: user.id,
      tenantId: user.tenantId,
      orgId: user.organizationId,
    } as never)
    return changePortalPassword(jsonRequest('/api/customer_accounts/portal/password-change', {
      currentPassword,
      newPassword,
    }))
  }

  function runAdminPasswordReset(user: CustomerUser, newPassword = NEW_PASSWORD) {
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

  async function runEmailLinkPasswordReset(user: CustomerUser, newPassword = NEW_PASSWORD) {
    const token = await new CustomerTokenService(orm.em.fork()).createPasswordReset(user.id, user.tenantId)
    return confirmPasswordReset(jsonRequest('/api/customer_accounts/password/reset-confirm', {
      token,
      password: newPassword,
    }))
  }

  async function countLiveSessions(userId: string): Promise<number> {
    return orm.em.fork().count(CustomerUserSession, { user: userId, deletedAt: null })
  }

  async function backendPid(em: EntityManager): Promise<number> {
    const [{ pid }] = await em.execute<Array<{ pid: number }>>('select pg_backend_pid() as pid')
    return pid
  }

  async function waitUntilBlockedBy(pid: number, statement: string): Promise<void> {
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
    throw new Error(`[internal] No concurrent query waited on ${statement}`)
  }

  it('rejects a portal sign-in with 401, leaves zero live sessions, and preserves last_login_at when portal password-change overlaps it', async () => {
    const user = await createVerifiedCustomer()
    afterResetLockoutHook = async () => {
      const changeRes = await runPortalPasswordChange(user)
      expect(changeRes.status).toBe(200)
    }

    const res = await loginAs(user, OLD_PASSWORD)
    const body = await res.json()

    expect(res.status).toBe(401)
    expect(body).toEqual({ ok: false, error: 'Invalid email or password' })
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(await countLiveSessions(user.id)).toBe(0)
    const reloaded = await orm.em.fork().findOneOrFail(CustomerUser, { id: user.id })
    expect(reloaded.lastLoginAt).toBeNull()
    expect(jest.mocked(emitCustomerAccountsEvent)).toHaveBeenCalledWith(
      'customer_accounts.login.failed',
      { email: user.email, reason: 'invalid_credentials', tenantId },
      { tenantId, organizationId },
    )
    expect(jest.mocked(emitCustomerAccountsEvent).mock.calls.map(([eventId]) => eventId))
      .not.toContain('customer_accounts.login.success')

    const freshRes = await loginAs(user, NEW_PASSWORD)
    expect(freshRes.status).toBe(200)
    expect(await countLiveSessions(user.id)).toBe(1)
  })

  it('rejects a portal sign-in when an admin password reset completes before session creation', async () => {
    const user = await createVerifiedCustomer()
    afterResetLockoutHook = async () => {
      const resetRes = await runAdminPasswordReset(user)
      expect(resetRes.status).toBe(200)
    }

    const res = await loginAs(user, OLD_PASSWORD)

    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ ok: false, error: 'Invalid email or password' })
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(await countLiveSessions(user.id)).toBe(0)
    expect((await orm.em.fork().findOneOrFail(CustomerUser, { id: user.id })).lastLoginAt).toBeNull()
  })

  it('rejects a portal sign-in when an email-link password reset completes before session creation', async () => {
    const user = await createVerifiedCustomer()
    afterResetLockoutHook = async () => {
      const resetRes = await runEmailLinkPasswordReset(user)
      expect(resetRes.status).toBe(200)
    }

    const res = await loginAs(user, OLD_PASSWORD)

    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ ok: false, error: 'Invalid email or password' })
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(await countLiveSessions(user.id)).toBe(0)
    expect((await orm.em.fork().findOneOrFail(CustomerUser, { id: user.id })).lastLoginAt).toBeNull()
  })

  it('rejects a portal sign-in when changeEmail, deactivation, revokeAllUserSessions, or tenant deactivation overlaps it', async () => {
    // 1. Overlapping email change
    const emailUser = await createVerifiedCustomer()
    afterResetLockoutHook = async () => {
      await new CustomerUserService(orm.em.fork()).changeEmail(
        emailUser.id,
        { tenantId, organizationId },
        `${randomUUID()}@example.test`,
      )
    }
    expect((await loginAs(emailUser, OLD_PASSWORD)).status).toBe(401)
    expect(await countLiveSessions(emailUser.id)).toBe(0)
    expect((await orm.em.fork().findOneOrFail(CustomerUser, { id: emailUser.id })).lastLoginAt).toBeNull()

    // 2. Overlapping admin deactivation
    const deactivatedUser = await createVerifiedCustomer()
    afterResetLockoutHook = async () => {
      await orm.em.fork().nativeUpdate(CustomerUser, { id: deactivatedUser.id }, { isActive: false })
    }
    expect((await loginAs(deactivatedUser, OLD_PASSWORD)).status).toBe(401)
    expect(await countLiveSessions(deactivatedUser.id)).toBe(0)
    expect((await orm.em.fork().findOneOrFail(CustomerUser, { id: deactivatedUser.id })).lastLoginAt).toBeNull()

    // 3. Overlapping standalone revokeAllUserSessions (password hash unchanged)
    const revokedUser = await createVerifiedCustomer()
    afterResetLockoutHook = async () => {
      await new CustomerSessionService(orm.em.fork()).revokeAllUserSessions(revokedUser.id)
    }
    expect((await loginAs(revokedUser, OLD_PASSWORD)).status).toBe(401)
    expect(await countLiveSessions(revokedUser.id)).toBe(0)
    expect((await orm.em.fork().findOneOrFail(CustomerUser, { id: revokedUser.id })).lastLoginAt).toBeNull()

    // 4. Overlapping tenant deactivation
    const tenantUser = await createVerifiedCustomer()
    afterResetLockoutHook = async () => {
      await orm.em.fork().nativeUpdate(Tenant, { id: tenantId }, { isActive: false })
    }
    expect((await loginAs(tenantUser, OLD_PASSWORD)).status).toBe(401)
    expect(await countLiveSessions(tenantUser.id)).toBe(0)
  })

  it('serializes createSession FOR UPDATE against an uncommitted password change holding the customer_users row lock', async () => {
    const user = await createVerifiedCustomer()
    const holder = orm.em.fork()
    let holderPid = 0
    let lockHeldResolve: (() => void) | null = null
    const lockHeld = new Promise<void>((resolve) => { lockHeldResolve = resolve })

    afterResetLockoutHook = async () => {
      await holder.begin()
      holderPid = await backendPid(holder)
      await new CustomerUserService(holder).updatePassword(user, NEW_PASSWORD, holder)
      await new CustomerSessionService(holder).revokeAllUserSessions(user.id, holder)
      lockHeldResolve?.()
    }

    let loginPromise: Promise<Response> | null = null
    try {
      loginPromise = loginAs(user, OLD_PASSWORD)
      await lockHeld
      await waitUntilBlockedBy(holderPid, 'for update')
      await holder.commit()

      const res = await loginPromise
      expect(res.status).toBe(401)
      expect(res.headers.get('set-cookie')).toBeNull()
      expect(await countLiveSessions(user.id)).toBe(0)
      expect((await orm.em.fork().findOneOrFail(CustomerUser, { id: user.id })).lastLoginAt).toBeNull()
    } finally {
      if (holder.isInTransaction()) await holder.rollback()
      if (loginPromise) await Promise.allSettled([loginPromise])
    }
  })

  it('concurrently revokes a session that won the row lock first while at the session cap without deadlocking', async () => {
    process.env.MAX_CUSTOMER_SESSIONS_PER_USER = '2'
    const user = await createVerifiedCustomer()
    await seedActiveSessions(user, 2)

    let loginTxPid = 0
    let sessionFlushedResolve: (() => void) | null = null
    let releaseLoginTxResolve: (() => void) | null = null
    const sessionFlushed = new Promise<void>((resolve) => { sessionFlushedResolve = resolve })
    const releaseLoginTx = new Promise<void>((resolve) => { releaseLoginTxResolve = resolve })

    pauseAfterSessionFlushHook = async (tx) => {
      loginTxPid = await backendPid(tx)
      sessionFlushedResolve?.()
      await releaseLoginTx
    }

    const loginPromise = loginAs(user, OLD_PASSWORD)
    let changePromise: Promise<Response> | null = null
    try {
      await sessionFlushed

      changePromise = runPortalPasswordChange(user)
      await waitUntilBlockedBy(loginTxPid, 'for update')

      releaseLoginTxResolve?.()
      const [loginRes, changeRes] = await Promise.all([loginPromise, changePromise])

      expect(loginRes.status).toBe(200)
      expect(changeRes.status).toBe(200)
      expect(await countLiveSessions(user.id)).toBe(0)

      const jwt = /customer_auth_token=([^;]+)/.exec(loginRes.headers.get('set-cookie') ?? '')?.[1] ?? ''
      const claims = verifyAudienceJwt(CUSTOMER_JWT_AUDIENCE, jwt) as { sid?: string } | null
      expect(claims?.sid).toBeTruthy()
      const active = await new CustomerSessionService(orm.em.fork()).findActiveSessionForClaims({
        sessionId: claims!.sid!,
        userId: user.id,
        tenantId,
        organizationId,
      })
      expect(active).toBeNull()
    } finally {
      releaseLoginTxResolve?.()
      await Promise.allSettled(changePromise ? [loginPromise, changePromise] : [loginPromise])
    }
  })

  it('allows sign-in when another customer in the same tenant changes their password concurrently', async () => {
    const userA = await createVerifiedCustomer()
    const userB = await createVerifiedCustomer()
    afterResetLockoutHook = async () => {
      const changeRes = await runPortalPasswordChange(userB)
      expect(changeRes.status).toBe(200)
    }

    const res = await loginAs(userA, OLD_PASSWORD)

    expect(res.status).toBe(200)
    expect(await countLiveSessions(userA.id)).toBe(1)
  })

  it('allows a normal sign-in without an overlapping password change', async () => {
    const user = await createVerifiedCustomer()

    const res = await loginAs(user, OLD_PASSWORD)

    expect(res.status).toBe(200)
    expect(res.headers.get('set-cookie')).toContain('customer_auth_token=')
    expect(res.headers.get('set-cookie')).toContain('customer_session_token=')
    expect(await countLiveSessions(user.id)).toBe(1)
    expect((await orm.em.fork().findOneOrFail(CustomerUser, { id: user.id })).lastLoginAt).toBeInstanceOf(Date)
  })

  it('allows a sign-in that opportunistically upgrades an outdated password hash to Argon2id', async () => {
    const user = await createVerifiedCustomer()
    expect(user.passwordHash).toMatch(/^\$2[aby]\$/)

    setPasswordHasher(createPasswordHasher({ algorithm: 'argon2id', bcryptCost: 4, argon2id: FAST_ARGON2 }))

    const res = await loginAs(user, OLD_PASSWORD)

    expect(res.status).toBe(200)
    expect(await countLiveSessions(user.id)).toBe(1)
    const fresh = await orm.em.fork().findOneOrFail(CustomerUser, { id: user.id })
    expect(fresh.passwordHash).toMatch(/^\$argon2id\$/)
    await expect(getPasswordHasher().verify(OLD_PASSWORD, fresh.passwordHash ?? '')).resolves.toBe(true)
  })

  it('still creates sessions for non-password flows (magic link / invitation) without a password proof', async () => {
    const user = await createVerifiedCustomer()
    const sessionService = new CustomerSessionService(orm.em.fork())

    const created = await sessionService.createSession(user, ['portal.account.manage'], '127.0.0.1', 'test-agent')

    expect(created.session.id).toBeTruthy()
    expect(created.jwt).toBeTruthy()
    expect(await countLiveSessions(user.id)).toBe(1)
  })
})
