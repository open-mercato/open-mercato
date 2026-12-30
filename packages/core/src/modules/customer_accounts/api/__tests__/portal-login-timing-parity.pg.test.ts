/** @jest-environment node */
import { Client as PgClient } from 'pg'
import { MikroORM, type PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import {
  CustomerRole,
  CustomerRoleAcl,
  CustomerUser,
  CustomerUserAcl,
  CustomerUserRole,
  CustomerUserSession,
} from '@open-mercato/core/modules/customer_accounts/data/entities'
import { CustomerSessionService } from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import { CustomerUserService } from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'

type RequestContainer = { resolve: (name: string) => unknown; dispose?: () => Promise<void> }

let mockRequestContainer: (() => RequestContainer) | null = null
let mockTenantId = ''

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => {
    if (!mockRequestContainer) throw new Error('[internal] no request container configured')
    return mockRequestContainer()
  },
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? '',
  }),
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
    resolveTenantContext: async () => ({ tenantId: mockTenantId }),
  }
})
jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: jest.fn(async () => undefined),
}))

const { POST } = require('@open-mercato/core/modules/customer_accounts/api/login') as {
  POST: (req: Request) => Promise<Response>
}

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

type SqlOperation = { kind: 'select' | 'insert' | 'update' | 'delete' | 'other'; table: string }

function classifySql(sql: string): SqlOperation | null {
  const normalized = sql.trim().replace(/\s+/g, ' ').toLowerCase()
  if (/^(begin|commit|rollback|savepoint|release|set )/.test(normalized)) return null
  if (normalized.startsWith('select ')) {
    const match = normalized.match(/\bfrom\s+"?([a-z0-9_]+)"?/)
    return { kind: 'select', table: match?.[1] ?? 'unknown' }
  }
  if (normalized.startsWith('update ')) {
    const match = normalized.match(/^update\s+"?([a-z0-9_]+)"?/)
    return { kind: 'update', table: match?.[1] ?? 'unknown' }
  }
  if (normalized.startsWith('insert ')) {
    const match = normalized.match(/^insert\s+into\s+"?([a-z0-9_]+)"?/)
    return { kind: 'insert', table: match?.[1] ?? 'unknown' }
  }
  if (normalized.startsWith('delete ')) {
    const match = normalized.match(/^delete\s+from\s+"?([a-z0-9_]+)"?/)
    return { kind: 'delete', table: match?.[1] ?? 'unknown' }
  }
  return { kind: 'other', table: 'unknown' }
}

describeWithPostgres('POST /api/customer_accounts/login — PostgreSQL query and write parity (#13969)', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver> | undefined
  let querySpy: jest.SpyInstance | undefined
  let recordedSql: SqlOperation[] = []
  let activeTenantId = ''
  let inactiveTenantId = ''
  let activeUserId = ''
  let inactiveUserId = ''
  let lockedUserId = ''
  let unverifiedUserId = ''
  const password = 'Strong#Portal1!'
  const activeEmail = 'portal-active@example.test'
  const noPasswordEmail = 'portal-nopass@example.test'
  const inactiveEmail = 'portal-inactive@example.test'
  const lockedEmail = 'portal-locked@example.test'
  const unverifiedEmail = 'portal-unverified@example.test'
  const inactiveTenantEmail = 'portal-inactive-tenant@example.test'
  const originalEnv = { ...process.env }

  beforeAll(async () => {
    process.env.JWT_SECRET = 'portal-login-timing-parity-pg-test-secret'
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({
        POSTGRES_DB: 'portal_timing_test',
        POSTGRES_USER: 'portal_timing_test',
        POSTGRES_PASSWORD: 'portal_timing_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()

    orm = await MikroORM.init({
      entities: [
        CustomerUser,
        CustomerUserSession,
        CustomerRole,
        CustomerRoleAcl,
        CustomerUserRole,
        CustomerUserAcl,
        Tenant,
        Organization,
      ],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'portal_timing_test',
      user: 'portal_timing_test',
      password: 'portal_timing_test',
    })
    await orm.schema.create()

    const originalQuery = PgClient.prototype.query
    querySpy = jest.spyOn(PgClient.prototype, 'query').mockImplementation(function (this: PgClient, ...args: unknown[]) {
      const first = args[0]
      const sql = typeof first === 'string' ? first : (typeof first === 'object' && first !== null && 'text' in first ? String((first as { text?: unknown }).text ?? '') : '')
      const op = classifySql(sql)
      if (op) recordedSql.push(op)
      return (originalQuery as (...inner: unknown[]) => unknown).apply(this, args)
    } as never)

    const em = orm.em.fork()
    const activeTenant = em.create(Tenant, { name: 'Portal Active Tenant', isActive: true })
    const inactiveTenant = em.create(Tenant, { name: 'Portal Inactive Tenant', isActive: false })
    await em.flush()
    activeTenantId = String(activeTenant.id)
    inactiveTenantId = String(inactiveTenant.id)
    mockTenantId = activeTenantId

    const activeOrg = em.create(Organization, { tenant: activeTenant, name: 'Portal Active Org', isActive: true })
    const inactiveOrg = em.create(Organization, { tenant: inactiveTenant, name: 'Portal Inactive Org', isActive: true })
    await em.flush()

    const service = new CustomerUserService(em)
    const activeScope = { tenantId: activeTenantId, organizationId: String(activeOrg.id) }
    const inactiveScope = { tenantId: inactiveTenantId, organizationId: String(inactiveOrg.id) }

    const activeUser = await service.createUser(activeEmail, password, 'Active User', activeScope)
    activeUser.emailVerifiedAt = new Date()

    const noPasswordUser = await service.createUser(noPasswordEmail, null, 'No Password User', activeScope)
    noPasswordUser.emailVerifiedAt = new Date()

    const inactiveUser = await service.createUser(inactiveEmail, password, 'Inactive User', activeScope)
    inactiveUser.isActive = false
    inactiveUser.emailVerifiedAt = new Date()

    const lockedUser = await service.createUser(lockedEmail, password, 'Locked User', activeScope)
    lockedUser.emailVerifiedAt = new Date()
    lockedUser.failedLoginAttempts = 5
    lockedUser.lockedUntil = new Date(Date.now() + 15 * 60 * 1000)

    const unverifiedUser = await service.createUser(unverifiedEmail, password, 'Unverified User', activeScope)
    unverifiedUser.emailVerifiedAt = null

    const inactiveTenantUser = await service.createUser(inactiveTenantEmail, password, 'Inactive Tenant User', inactiveScope)
    inactiveTenantUser.emailVerifiedAt = new Date()

    await em.flush()
    activeUserId = String(activeUser.id)
    inactiveUserId = String(inactiveUser.id)
    lockedUserId = String(lockedUser.id)
    unverifiedUserId = String(unverifiedUser.id)

    mockRequestContainer = () => {
      const reqEm = orm!.em.fork()
      const customerUserService = new CustomerUserService(reqEm)
      const customerSessionService = new CustomerSessionService(reqEm)
      return {
        dispose: async () => undefined,
        resolve: (name: string) => {
          if (name === 'em') return reqEm
          if (name === 'customerUserService') return customerUserService
          if (name === 'customerSessionService') return customerSessionService
          if (name === 'customerRbacService') return { getEffectiveFeatures: async () => [] }
          return undefined
        },
      }
    }
  }, 120_000)

  afterAll(async () => {
    mockRequestContainer = null
    querySpy?.mockRestore()
    process.env = { ...originalEnv }
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  async function runPortalLoginAndCaptureSql(email: string, pwd: string, tenantId = activeTenantId) {
    mockTenantId = tenantId
    recordedSql = []
    const response = await POST(new Request('http://localhost/api/customer_accounts/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: pwd, tenantId }),
    }))
    return {
      status: response.status,
      body: await response.json(),
      sql: [...recordedSql],
    }
  }

  async function readFailedAttempts(userId: string): Promise<number> {
    const rows = await orm!.em.getConnection().execute(
      'select failed_login_attempts from customer_users where id = ?',
      [userId],
    )
    return Number(rows[0]?.failed_login_attempts ?? -1)
  }

  it('executes identical SQL query and write counts across every failed portal login branch while keeping lockout/valid controls intact', async () => {
    const expectedSql: SqlOperation[] = [
      { kind: 'select', table: 'customer_users' },
      { kind: 'select', table: 'tenants' },
      { kind: 'update', table: 'customer_users' },
    ]
    const expectedBody = { ok: false, error: 'Invalid email or password' }

    const wrongPassword = await runPortalLoginAndCaptureSql(activeEmail, 'Wrong#Portal1!')
    const unknown = await runPortalLoginAndCaptureSql('nobody@example.test', 'Wrong#Portal1!')
    const noPassword = await runPortalLoginAndCaptureSql(noPasswordEmail, 'Wrong#Portal1!')
    const inactiveTenant = await runPortalLoginAndCaptureSql(inactiveTenantEmail, password, inactiveTenantId)
    const inactive = await runPortalLoginAndCaptureSql(inactiveEmail, password)
    const locked = await runPortalLoginAndCaptureSql(lockedEmail, password)
    const unverified = await runPortalLoginAndCaptureSql(unverifiedEmail, password)

    for (const outcome of [wrongPassword, unknown, noPassword, inactiveTenant, inactive, locked, unverified]) {
      expect(outcome.status).toBe(401)
      expect(outcome.body).toEqual(expectedBody)
      expect(outcome.sql).toEqual(expectedSql)
    }

    // Only the real active user with a wrong password had its counter incremented.
    expect(await readFailedAttempts(activeUserId)).toBe(1)
    expect(await readFailedAttempts(inactiveUserId)).toBe(0)
    expect(await readFailedAttempts(lockedUserId)).toBe(5)
    expect(await readFailedAttempts(unverifiedUserId)).toBe(0)

    // Valid login succeeds and resets failed_login_attempts back to 0.
    const valid = await runPortalLoginAndCaptureSql(activeEmail, password)
    expect(valid.status).toBe(200)
    expect(valid.body).toMatchObject({ ok: true })
    expect(await readFailedAttempts(activeUserId)).toBe(0)
  })
})
