/** @jest-environment node */
import { hash as bcryptHash } from 'bcryptjs'
import { Client as PgClient } from 'pg'
import { MikroORM, type PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { Role, Session, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { AuthService } from '@open-mercato/core/modules/auth/services/authService'
import { computeEmailHash } from '@open-mercato/core/modules/auth/lib/emailHash'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'

type RequestContainer = { resolve: (name: string) => unknown }

let mockRequestContainer: (() => RequestContainer) | null = null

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
jest.mock('@open-mercato/core/modules/auth/lib/rateLimitCheck', () => ({
  checkAuthRateLimit: jest.fn(async () => ({ error: null, compoundKey: null })),
  resetAuthRateLimit: jest.fn(async () => undefined),
}))
jest.mock('@open-mercato/core/modules/auth/events', () => ({
  emitAuthEvent: jest.fn(async () => undefined),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => null),
}))

const { POST: loginPost } = require('@open-mercato/core/modules/auth/api/login') as {
  POST: (req: Request) => Promise<Response>
}
const { GET: autologinGet } = require('@open-mercato/core/modules/auth/api/autologin') as {
  GET: (req: Request) => Promise<Response>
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

describeWithPostgres('POST /api/auth/login & GET /api/auth/autologin — PostgreSQL query parity (#13969)', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver> | undefined
  let querySpy: jest.SpyInstance | undefined
  let recordedSql: SqlOperation[] = []
  let activeTenantId = ''
  let inactiveTenantId = ''
  const password = 'Strong#Password1!'
  const activeEmail = 'timing-active@example.test'
  const deactivatedEmail = 'timing-deactivated@example.test'
  const inactiveTenantEmail = 'timing-inactive-tenant@example.test'
  const multiTenantEmail = 'timing-multi@example.test'
  const originalEnv = { ...process.env }

  beforeAll(async () => {
    process.env.JWT_SECRET = 'staff-login-timing-parity-pg-test-secret'
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({
        POSTGRES_DB: 'auth_timing_test',
        POSTGRES_USER: 'auth_timing_test',
        POSTGRES_PASSWORD: 'auth_timing_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()

    orm = await MikroORM.init({
      entities: [User, Role, UserRole, UserAcl, Session, Tenant, Organization],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'auth_timing_test',
      user: 'auth_timing_test',
      password: 'auth_timing_test',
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
    const activeTenant = em.create(Tenant, { name: 'Active Tenant', isActive: true })
    const secondTenant = em.create(Tenant, { name: 'Second Tenant', isActive: true })
    const inactiveTenant = em.create(Tenant, { name: 'Inactive Tenant', isActive: false })
    await em.flush()
    activeTenantId = String(activeTenant.id)
    inactiveTenantId = String(inactiveTenant.id)

    const activeOrg = em.create(Organization, { tenant: activeTenant, name: 'Active Org', isActive: true })
    const secondOrg = em.create(Organization, { tenant: secondTenant, name: 'Second Org', isActive: true })
    const inactiveOrg = em.create(Organization, { tenant: inactiveTenant, name: 'Inactive Org', isActive: true })
    await em.flush()

    const passwordHash = await bcryptHash(password, 4)
    em.create(User, {
      email: activeEmail,
      emailHash: computeEmailHash(activeEmail),
      passwordHash,
      tenantId: activeTenantId,
      organizationId: String(activeOrg.id),
      isConfirmed: true,
    })
    em.create(User, {
      email: deactivatedEmail,
      emailHash: computeEmailHash(deactivatedEmail),
      passwordHash,
      tenantId: activeTenantId,
      organizationId: String(activeOrg.id),
      isConfirmed: false,
    })
    em.create(User, {
      email: inactiveTenantEmail,
      emailHash: computeEmailHash(inactiveTenantEmail),
      passwordHash,
      tenantId: inactiveTenantId,
      organizationId: String(inactiveOrg.id),
      isConfirmed: true,
    })
    em.create(User, {
      email: multiTenantEmail,
      emailHash: computeEmailHash(multiTenantEmail),
      passwordHash,
      tenantId: activeTenantId,
      organizationId: String(activeOrg.id),
      isConfirmed: true,
    })
    em.create(User, {
      email: multiTenantEmail,
      emailHash: computeEmailHash(multiTenantEmail),
      passwordHash,
      tenantId: String(secondTenant.id),
      organizationId: String(secondOrg.id),
      isConfirmed: true,
    })
    await em.flush()

    mockRequestContainer = () => {
      const reqEm = orm!.em.fork()
      const authService = new AuthService(reqEm)
      return {
        resolve: (name: string) => {
          if (name === 'em') return reqEm
          if (name === 'authService') return authService
          if (name === 'eventBus') return { emitEvent: async () => undefined }
          return null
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

  function loginRequest(fields: Record<string, string>) {
    return new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    })
  }

  async function runLoginAndCaptureSql(fields: Record<string, string>) {
    recordedSql = []
    const response = await loginPost(loginRequest(fields))
    return {
      status: response.status,
      body: await response.json(),
      sql: [...recordedSql],
    }
  }

  it('executes the exact same SQL queries on unknown, multi-tenant, deactivated, inactive-tenant, and wrong-password staff logins', async () => {
    const expectedSql: SqlOperation[] = [
      { kind: 'select', table: 'users' },
      { kind: 'select', table: 'tenants' },
    ]
    const expectedBody = { ok: false, error: 'Invalid email or password' }

    const wrongPassword = await runLoginAndCaptureSql({ email: activeEmail, password: 'Wrong#Password1!' })
    const unknownNoTenant = await runLoginAndCaptureSql({ email: 'nobody@example.test', password: 'Wrong#Password1!' })
    const unknownWithTenant = await runLoginAndCaptureSql({ email: 'nobody@example.test', password: 'Wrong#Password1!', tenantId: activeTenantId })
    const multiTenant = await runLoginAndCaptureSql({ email: multiTenantEmail, password })
    const deactivated = await runLoginAndCaptureSql({ email: deactivatedEmail, password })
    const inactiveTenant = await runLoginAndCaptureSql({ email: inactiveTenantEmail, password })

    for (const outcome of [wrongPassword, unknownNoTenant, unknownWithTenant, multiTenant, deactivated, inactiveTenant]) {
      expect(outcome.status).toBe(401)
      expect(outcome.body).toEqual(expectedBody)
      expect(outcome.sql).toEqual(expectedSql)
    }

    const valid = await runLoginAndCaptureSql({ email: activeEmail, password })
    expect(valid.status).toBe(200)
    expect(valid.body).toMatchObject({ ok: true })
  })

  it('executes the exact same SQL queries on unknown vs wrong-password autologin failures', async () => {
    const expectedSql: SqlOperation[] = [
      { kind: 'select', table: 'users' },
      { kind: 'select', table: 'tenants' },
    ]
    try {
      process.env.OM_AUTOLOGIN_EMAIL = activeEmail
      process.env.OM_AUTOLOGIN_PASSWORD = 'Wrong#Password1!'
      delete process.env.OM_AUTOLOGIN_TENANT
      recordedSql = []
      const wrongRes = await autologinGet(new Request('http://localhost/api/auth/autologin'))
      const wrongSql = [...recordedSql]

      process.env.OM_AUTOLOGIN_EMAIL = 'nobody@example.test'
      process.env.OM_AUTOLOGIN_PASSWORD = 'Wrong#Password1!'
      recordedSql = []
      const unknownRes = await autologinGet(new Request('http://localhost/api/auth/autologin'))
      const unknownSql = [...recordedSql]

      expect(wrongRes.headers.get('location')).toContain('/login')
      expect(unknownRes.headers.get('location')).toContain('/login')
      expect(wrongSql).toEqual(expectedSql)
      expect(unknownSql).toEqual(expectedSql)
    } finally {
      delete process.env.OM_AUTOLOGIN_EMAIL
      delete process.env.OM_AUTOLOGIN_PASSWORD
      delete process.env.OM_AUTOLOGIN_TENANT
    }
  })
})
