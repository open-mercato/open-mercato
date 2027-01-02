import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { CommandBus } from '@open-mercato/shared/lib/commands'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import {
  DEFAULT_ARGON2ID_PARAMS,
  createPasswordHasher,
  getPasswordHasher,
  setPasswordHasher,
} from '@open-mercato/shared/lib/auth/passwordHasher'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { AuthService } from '../../services/authService'
import { RbacService } from '../../services/rbacService'
import authCommands from '../../cli'
import { EmailChangeRequest, LoginToken, PasswordReset, Role, RoleAcl, Session, User, UserAcl, UserRole } from '../../data/entities'
import { Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { computeEmailHash } from '../../lib/emailHash'
import { createPendingEmailChangeRequest, findUsableEmailChangeRequestByToken } from '../../lib/profileEmailChange'
import { generateAuthToken, hashAuthToken } from '../../lib/tokenHash'
import { PUT as updateProfile } from '../../api/profile/route'
import { POST as validateReset } from '../../api/reset/validate'
import { POST as confirmReset } from '../../api/reset/confirm'
import '../users'

jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))
jest.mock('@open-mercato/shared/lib/commands/customFieldSnapshots', () => ({
  loadCustomFieldSnapshot: async () => ({}),
  diffCustomFieldChanges: () => ({}),
}))
jest.mock('@open-mercato/core/modules/auth/lib/rateLimitCheck', () => ({ checkAuthRateLimit: async () => ({}) }))
jest.mock('@open-mercato/core/modules/auth/events', () => ({ emitAuthEvent: async () => undefined }))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
const OLD_PASSWORD = 'Original8!Fixture'
const NEW_PASSWORD = 'Updated4!Fixture'
const RESET_PASSWORD = 'Recovery5!Fixture'

describeWithPostgres('Core password changes retire reset and setup credentials', () => {
  const rateLimiter = new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: 'test', trustProxyDepth: 0 })
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver, EntityManager>

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'auth_test', POSTGRES_USER: 'auth_test', POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init<PostgreSqlDriver, EntityManager>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'auth_test',
      user: 'auth_test',
      password,
      entities: [Tenant, User, Role, RoleAcl, UserRole, UserAcl, Session, PasswordReset, LoginToken, EmailChangeRequest],
    })
    await orm.schema.create()
    setPasswordHasher(createPasswordHasher({ algorithm: 'bcrypt', bcryptCost: 4, argon2id: DEFAULT_ARGON2ID_PARAMS }))
  }, 120_000)

  afterAll(async () => {
    setPasswordHasher(null)
    await rateLimiter.destroy()
    await orm?.close(true)
    await postgres?.stop()
  })

  function authFor(user: User) {
    return { sub: user.id, tenantId: user.tenantId ?? null, orgId: null }
  }

  function buildContainer(em: EntityManager) {
    const container = createContainer()
    return container.register({
      em: asValue(em),
      rateLimiterService: asValue(rateLimiter),
      dataEngine: asValue(new DefaultDataEngine(em, container)),
      commandBus: asValue(new CommandBus()),
      authService: asValue(new AuthService(em)),
      rbacService: asValue(new RbacService(em)),
    })
  }

  async function createStaff(tenantId: string = randomUUID(), initialPassword: string | null = OLD_PASSWORD) {
    const em = orm.em.fork()
    const createdAt = new Date()
    const user = em.create(User, {
      email: `${randomUUID()}@example.test`,
      tenantId,
      passwordHash: initialPassword === null ? null : await getPasswordHasher().hash(initialPassword),
      isConfirmed: true,
      createdAt,
    })
    const session = em.create(Session, {
      user,
      token: hashAuthToken(generateAuthToken()),
      expiresAt: new Date(createdAt.getTime() + 60_000),
      createdAt,
    })
    await em.persist([user, session]).flush()
    return { user, session }
  }

  async function issueReset(user: User, em = orm.em.fork()) {
    const issued = await new AuthService(em).requestPasswordReset(user.email)
    if (!issued) throw new Error('[internal] Test staff reset issuance failed')
    return issued.token
  }

  function commandUpdate(actor: User, user: User, changes: { password?: string; name?: string }, em = orm.em.fork()) {
    const container = buildContainer(em)
    return container.resolve<CommandBus>('commandBus').execute('auth.users.update', {
      input: { id: user.id, ...changes },
      ctx: { container, auth: authFor(actor), organizationScope: null, organizationIds: null, selectedOrganizationId: null },
    })
  }

  function profileRequest(currentPassword: string, password: string) {
    return new Request('http://localhost/api/auth/profile', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ currentPassword, password }),
    })
  }

  function resetRequest(action: 'validate' | 'confirm', token: string) {
    return new Request(`http://localhost/api/auth/reset/${action}`, {
      method: 'POST',
      body: new URLSearchParams({ token, password: RESET_PASSWORD }),
    })
  }

  async function passwordMatches(user: User, password: string) {
    const em = orm.em.fork()
    return new AuthService(em).verifyPassword(await em.findOneOrFail(User, user.id), password)
  }

  async function commitWithWaitingWriter<TResult>(
    blocker: EntityManager,
    startWriter: () => Promise<TResult>,
  ): Promise<TResult> {
    const [{ pid }] = await blocker.execute<Array<{ pid: number }>>('select pg_backend_pid() as pid')
    const pending = startWriter()
    const settled = Promise.allSettled([pending])
    try {
      const observer = orm.em.fork()
      for (let attempt = 0; attempt < 160; attempt += 1) {
        const [{ waiting }] = await observer.execute<Array<{ waiting: number }>>(
          `select count(*)::int as waiting from pg_stat_activity
           where ? = any(pg_blocking_pids(pid)) and query ilike '%"users"%'`,
          [pid],
        )
        if (waiting > 0) {
          await blocker.commit()
          return await pending
        }
        await delay(25)
      }
      throw new Error('[internal] The concurrent credential writer did not wait for the user row')
    } finally {
      if (blocker.isInTransaction()) await blocker.rollback()
      await settled
    }
  }

  it('retires only the selected staff user’s outstanding links and sessions after set-password', async () => {
    const { user, session } = await createStaff()
    const unrelated = await createStaff()
    const resetToken = await issueReset(user)
    const unrelatedToken = await issueReset(unrelated.user)
    const fixture = orm.em.fork()
    const now = new Date()
    const softDeletedDuplicate = fixture.create(User, {
      email: user.email,
      tenantId: user.tenantId,
      passwordHash: await getPasswordHasher().hash(OLD_PASSWORD),
      isConfirmed: true,
      createdAt: new Date(now.getTime() - 60_000),
      deletedAt: new Date(now.getTime() - 30_000),
    })
    const inviteToken = generateAuthToken()
    const inviteReset = fixture.create(PasswordReset, {
      user,
      token: hashAuthToken(inviteToken),
      expiresAt: new Date(now.getTime() + 60_000),
      createdAt: now,
    })
    const pendingEmail = `pending-${randomUUID()}@example.test`
    const pendingEmailChange = fixture.create(EmailChangeRequest, {
      user,
      tenantId: user.tenantId,
      organizationId: null,
      newEmail: pendingEmail,
      newEmailHash: computeEmailHash(pendingEmail),
      previousEmailHash: computeEmailHash(user.email),
      token: hashAuthToken(generateAuthToken()),
      expiresAt: new Date(now.getTime() + 60_000),
      usedAt: null,
      createdAt: now,
    })
    const unrelatedPendingEmail = `unrelated-${randomUUID()}@example.test`
    const unrelatedEmailChange = fixture.create(EmailChangeRequest, {
      user: unrelated.user,
      tenantId: unrelated.user.tenantId,
      organizationId: null,
      newEmail: unrelatedPendingEmail,
      newEmailHash: computeEmailHash(unrelatedPendingEmail),
      previousEmailHash: computeEmailHash(unrelated.user.email),
      token: hashAuthToken(generateAuthToken()),
      expiresAt: new Date(now.getTime() + 60_000),
      usedAt: null,
      createdAt: now,
    })
    const usedReset = fixture.create(PasswordReset, {
      user,
      token: hashAuthToken(generateAuthToken()),
      expiresAt: new Date(now.getTime() + 60_000),
      createdAt: now,
      usedAt: now,
    })
    await fixture.persist([softDeletedDuplicate, inviteReset, pendingEmailChange, unrelatedEmailChange, usedReset]).flush()
    jest.mocked(createRequestContainer).mockImplementation(async () => buildContainer(orm.em.fork()))
    const setPassword = authCommands.find((command) => command.command === 'set-password')!
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      await setPassword.run(['--email', user.email, '--password', NEW_PASSWORD])
    } finally {
      log.mockRestore()
    }

    const after = orm.em.fork()
    const auth = new AuthService(after)
    await expect(passwordMatches(user, NEW_PASSWORD)).resolves.toBe(true)
    await expect(passwordMatches(softDeletedDuplicate, OLD_PASSWORD)).resolves.toBe(true)
    await expect(auth.isPasswordResetTokenValid(resetToken)).resolves.toBe(false)
    await expect(auth.isPasswordResetTokenValid(inviteToken)).resolves.toBe(false)
    await expect(auth.isPasswordResetTokenValid(unrelatedToken)).resolves.toBe(true)
    expect(await after.count(PasswordReset, { user: user.id, usedAt: null })).toBe(0)
    expect(await after.count(EmailChangeRequest, { user: user.id, usedAt: null })).toBe(0)
    expect(await after.count(PasswordReset, { id: usedReset.id })).toBe(1)
    expect(await after.count(Session, { id: session.id })).toBe(0)
    expect(await after.count(PasswordReset, { user: unrelated.user.id, usedAt: null })).toBe(1)
    expect(await after.count(EmailChangeRequest, { id: unrelatedEmailChange.id })).toBe(1)
    expect(await after.count(Session, { id: unrelated.session.id })).toBe(1)
  })

  it('retires old reset links on a valid password-only profile update and accepts newly issued links', async () => {
    const { user, session } = await createStaff()
    const token = await issueReset(user)
    const unrelated = await createStaff()
    const unrelatedToken = await issueReset(unrelated.user)
    jest.mocked(getAuthFromRequest).mockResolvedValue(authFor(user))
    jest.mocked(createRequestContainer).mockImplementation(async () => buildContainer(orm.em.fork()))

    expect((await updateProfile(profileRequest(OLD_PASSWORD, NEW_PASSWORD))).status).toBe(200)
    await expect((await validateReset(resetRequest('validate', token))).json()).resolves.toMatchObject({ valid: false })
    expect((await confirmReset(resetRequest('confirm', token))).status).toBe(400)
    await expect(passwordMatches(user, NEW_PASSWORD)).resolves.toBe(true)
    const em = orm.em.fork()
    expect(await em.count(Session, { id: session.id })).toBe(0)
    expect(await em.count(Session, { id: unrelated.session.id })).toBe(1)
    const auth = new AuthService(em)
    await expect(auth.isPasswordResetTokenValid(unrelatedToken)).resolves.toBe(true)
    const freshToken = await issueReset(user)
    const resetUser = await auth.confirmPasswordReset(freshToken, RESET_PASSWORD)
    expect(resetUser?.id).toBe(user.id)
    await expect(passwordMatches(user, RESET_PASSWORD)).resolves.toBe(true)
  })

  it('retires an invitation credential when an administrator sets a password', async () => {
    const tenantId = randomUUID()
    const { user: admin } = await createStaff(tenantId)
    const { user, session } = await createStaff(tenantId, null)
    const token = generateAuthToken()
    const em = orm.em.fork()
    const createdAt = new Date()
    const expiresAt = new Date(createdAt.getTime() + 48 * 60 * 60 * 1000)
    const invitation = em.create(PasswordReset, { user, token: hashAuthToken(token), expiresAt, createdAt })
    const usedCredential = em.create(PasswordReset, {
      user, token: hashAuthToken(generateAuthToken()), expiresAt, createdAt, usedAt: createdAt,
    })
    const adminAcl = em.create(UserAcl, {
      user: admin, tenantId, featuresJson: ['auth.users.edit'], isSuperAdmin: false, createdAt,
    })
    await em.persist([invitation, usedCredential, adminAcl]).flush()

    await commandUpdate(admin, user, { password: NEW_PASSWORD })
    await expect(new AuthService(orm.em.fork()).isPasswordResetTokenValid(token)).resolves.toBe(false)
    expect(await orm.em.fork().count(Session, { id: session.id })).toBe(0)
    expect(await orm.em.fork().count(PasswordReset, { id: usedCredential.id })).toBe(1)
    await expect(passwordMatches(user, NEW_PASSWORD)).resolves.toBe(true)
  })

  it('preserves reset credentials and sessions for rejected changes, unrelated edits and rollback', async () => {
    const { user, session } = await createStaff()
    const token = await issueReset(user)
    const { user: otherTenantUser } = await createStaff()
    jest.mocked(createRequestContainer).mockImplementation(async () => buildContainer(orm.em.fork()))
    jest.mocked(getAuthFromRequest).mockResolvedValueOnce(null).mockResolvedValue(authFor(user))

    expect((await updateProfile(profileRequest(OLD_PASSWORD, NEW_PASSWORD))).status).toBe(401)
    expect((await updateProfile(profileRequest(OLD_PASSWORD, 'short'))).status).toBe(400)
    expect((await updateProfile(profileRequest('Wrong7!Fixture', NEW_PASSWORD))).status).toBe(400)
    await expect(commandUpdate(otherTenantUser, user, { password: NEW_PASSWORD })).rejects.toMatchObject({ status: 404 })
    await commandUpdate(user, user, { name: 'Updated display name' })
    const em = orm.em.fork()
    await em.begin()
    try {
      await commandUpdate(user, user, { password: NEW_PASSWORD }, em)
      expect(await em.count(PasswordReset, { user: user.id, usedAt: null })).toBe(0)
    } finally {
      await em.rollback()
    }

    await expect(new AuthService(orm.em.fork()).isPasswordResetTokenValid(token)).resolves.toBe(true)
    expect(await orm.em.fork().count(Session, { id: session.id })).toBe(1)
    await expect(passwordMatches(user, OLD_PASSWORD)).resolves.toBe(true)
  })

  it('denies repeated profile password attempts with the real limiter while keeping credentials, sessions and other principals intact', async () => {
    const tenantId = randomUUID()
    const { user, session } = await createStaff(tenantId)
    const token = await issueReset(user)
    const { user: other, session: otherSession } = await createStaff(tenantId)
    const otherToken = await issueReset(other)
    jest.mocked(createRequestContainer).mockImplementation(async () => buildContainer(orm.em.fork()))
    jest.mocked(getAuthFromRequest).mockResolvedValue(authFor(user))

    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await updateProfile(profileRequest('Wrong7!Fixture', NEW_PASSWORD))).status).toBe(400)
    }

    const denied = await updateProfile(profileRequest(OLD_PASSWORD, NEW_PASSWORD))
    expect(denied.status).toBe(429)
    expect(Number(denied.headers.get('Retry-After'))).toBeGreaterThan(0)
    await expect(passwordMatches(user, OLD_PASSWORD)).resolves.toBe(true)
    await expect(passwordMatches(user, NEW_PASSWORD)).resolves.toBe(false)
    expect(await orm.em.fork().count(Session, { id: session.id })).toBe(1)
    await expect(new AuthService(orm.em.fork()).isPasswordResetTokenValid(token)).resolves.toBe(true)

    jest.mocked(getAuthFromRequest).mockResolvedValue(authFor(other))
    expect((await updateProfile(profileRequest(OLD_PASSWORD, NEW_PASSWORD))).status).toBe(200)
    await expect(passwordMatches(other, NEW_PASSWORD)).resolves.toBe(true)
    expect(await orm.em.fork().count(Session, { id: otherSession.id })).toBe(0)
    await expect(new AuthService(orm.em.fork()).isPasswordResetTokenValid(otherToken)).resolves.toBe(false)

    await expect(passwordMatches(user, OLD_PASSWORD)).resolves.toBe(true)
    expect(await orm.em.fork().count(Session, { id: session.id })).toBe(1)
    await expect(new AuthService(orm.em.fork()).isPasswordResetTokenValid(token)).resolves.toBe(true)
  })

  it('retires a reset credential issued by a transaction that acquires the user lock first', async () => {
    const { user } = await createStaff()
    const issuer = orm.em.fork()
    await issuer.begin()
    try {
      const token = await issueReset(user, issuer)
      await commitWithWaitingWriter(issuer, () => commandUpdate(user, user, { password: NEW_PASSWORD }))
      await expect(new AuthService(orm.em.fork()).isPasswordResetTokenValid(token)).resolves.toBe(false)
      await expect(passwordMatches(user, NEW_PASSWORD)).resolves.toBe(true)
    } finally {
      if (issuer.isInTransaction()) await issuer.rollback()
    }
  })

  it('keeps the explicit password change when reset confirmation waits for its user lock', async () => {
    const { user } = await createStaff()
    const token = await issueReset(user)
    const updater = orm.em.fork()
    await updater.begin()
    try {
      await commandUpdate(user, user, { password: NEW_PASSWORD }, updater)
      const auth = new AuthService(orm.em.fork())
      const reset = await commitWithWaitingWriter(updater, () => auth.confirmPasswordReset(token, RESET_PASSWORD))
      expect(reset).toBeNull()
      await expect(passwordMatches(user, NEW_PASSWORD)).resolves.toBe(true)
    } finally {
      if (updater.isInTransaction()) await updater.rollback()
    }
  })

  it('rejects pending email-change creation when a concurrent password reset invalidates the verified credential proof before the lock', async () => {
    const seedEm = orm.em.fork()
    const tenant = seedEm.create(Tenant, { name: 'Stale Proof Tenant', isActive: true })
    await seedEm.persist(tenant).flush()
    const { user } = await createStaff(tenant.id)
    const staleProof = Object.freeze({
      userId: String(user.id),
      passwordHash: String(user.passwordHash),
      tenantId: user.tenantId ? String(user.tenantId) : null,
      organizationId: user.organizationId ? String(user.organizationId) : null,
      previousEmailHash: user.emailHash ?? computeEmailHash(user.email),
    })
    const resetToken = await issueReset(user)
    const resetResult = await new AuthService(orm.em.fork()).confirmPasswordReset(resetToken, RESET_PASSWORD)
    expect(resetResult?.id).toBe(user.id)

    await expect(
      createPendingEmailChangeRequest(orm.em.fork(), {
        user,
        newEmail: `hijack-${randomUUID()}@example.test`,
        credentialProof: staleProof,
      }),
    ).rejects.toMatchObject({ status: 400 })

    expect(await orm.em.fork().count(EmailChangeRequest, { user: user.id })).toBe(0)
  })

  it('keeps a valid pending email-change request usable only until password change revokes it', async () => {
    const seedEm = orm.em.fork()
    const tenant = seedEm.create(Tenant, { name: 'Revoke Email Change Tenant', isActive: true })
    await seedEm.persist(tenant).flush()
    const { user } = await createStaff(tenant.id)
    const freshProof = Object.freeze({
      userId: String(user.id),
      passwordHash: String(user.passwordHash),
      tenantId: user.tenantId ? String(user.tenantId) : null,
      organizationId: user.organizationId ? String(user.organizationId) : null,
      previousEmailHash: user.emailHash ?? computeEmailHash(user.email),
    })
    const created = await createPendingEmailChangeRequest(orm.em.fork(), {
      user,
      newEmail: `next-${randomUUID()}@example.test`,
      credentialProof: freshProof,
    })
    expect(await findUsableEmailChangeRequestByToken(orm.em.fork(), created.rawToken)).not.toBeNull()

    await commandUpdate(user, user, { password: NEW_PASSWORD })
    expect(await findUsableEmailChangeRequestByToken(orm.em.fork(), created.rawToken)).toBeNull()
    expect(await orm.em.fork().count(EmailChangeRequest, { user: user.id, usedAt: null })).toBe(0)
  })
})
