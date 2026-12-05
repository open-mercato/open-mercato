/** @jest-environment node */
import { hash as bcryptHash } from 'bcryptjs'
import { MikroORM, type PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { createKmsService, type TenantDek } from '@open-mercato/shared/lib/encryption/kms'
import {
  defineKmsDriver,
  defineKmsDriverRegistration,
  prepareKmsDriver,
  resetKmsDriverStateForTests,
  setKmsDriverRegistrations,
  type KmsDriverDefinition,
} from '@open-mercato/shared/lib/encryption/kms-driver'
import { z } from 'zod'
import { registerTenantEncryptionSubscriber } from '@open-mercato/shared/lib/encryption/subscriber'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { Role, Session, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { AuthService } from '@open-mercato/core/modules/auth/services/authService'
import { computeEmailHash } from '@open-mercato/core/modules/auth/lib/emailHash'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { defaultEncryptionMaps } from '../../encryption'
import { startFakeVault, type FakeVault } from '../../../../__tests__/support/fake-vault'
import { verifyJwt } from '@open-mercato/shared/lib/auth/jwt'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { resolveCanonicalStaffAuthContext } from '@open-mercato/core/modules/auth/lib/sessionIntegrity'

type RequestContainer = { resolve: (name: string) => unknown }

let mockRequestContainer: (() => RequestContainer) | null = null

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => {
    if (!mockRequestContainer) throw new Error('[internal] no app process is running')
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

const { POST } = require('@open-mercato/core/modules/auth/api/login') as { POST: (req: Request) => Promise<Response> }

async function selectStubKmsDriver(keyFor: (tenantId: string) => string | null, isDown: () => boolean): Promise<void> {
  const resolveKey = async (tenantId: string): Promise<TenantDek | null> => {
    if (isDown()) throw new Error('[internal] stub driver dependency is down')
    const key = keyFor(tenantId)
    return key ? { tenantId, key, fetchedAt: Date.now() } : null
  }
  const definition = defineKmsDriver({
    contractVersion: 1,
    id: 'test/stub',
    edition: 'oss',
    settingsSchema: z.object({}).strict(),
    create: async () => ({
      service: { isHealthy: () => true, getTenantDek: resolveKey, createTenantDek: resolveKey },
      probe: async () => undefined,
      close: async () => undefined,
    }),
  })
  setKmsDriverRegistrations([defineKmsDriverRegistration({
    packageMetadata: {
      name: '@open-mercato/test-kms-stub',
      version: '1.0.0',
      openMercato: { kmsDriver: { contractVersion: 1, id: 'test/stub', edition: 'oss' } },
    },
    load: async () => definition as unknown as KmsDriverDefinition,
    settings: () => ({}),
  })])
  process.env.OM_KMS_DRIVER = 'test/stub'
  await prepareKmsDriver()
}

function clearSharedKeyCaches(): void {
  const sharedKeyCaches = TenantDataEncryptionService as unknown as Record<string, Map<string, unknown>>
  for (const name of ['globalDekCache', 'globalInflightDeks', 'globalReadDekLists', 'globalInflightReadDekLists']) {
    sharedKeyCaches[name]?.clear()
  }
}

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const EMAIL = 'outage.staff@example.test'
const PASSWORD = 'Outage#Login1'

describeWithPostgres('staff login on a Vault-only instance during a Vault outage', () => {
  const processes: MikroORM<PostgreSqlDriver>[] = []
  let postgres: StartedTestContainer | undefined
  let vault: FakeVault | undefined
  let ormConfig: Parameters<typeof MikroORM.init>[0]
  let tenantId = ''
  let userId = ''

  async function startAppProcess() {
    const orm: MikroORM<PostgreSqlDriver> = await MikroORM.init(ormConfig)
    processes.push(orm)
    const kms = createKmsService()
    registerTenantEncryptionSubscriber(orm.em, new TenantDataEncryptionService(orm.em, { kms }))
    mockRequestContainer = () => {
      const em = orm.em.fork()
      const encryption = new TenantDataEncryptionService(em, { kms })
      const authService = new AuthService(em)
      return {
        resolve: (name: string) => {
          switch (name) {
            case 'em': return em
            case 'authService': return authService
            case 'tenantEncryptionService': return encryption
            case 'eventBus': return { emitEvent: async () => undefined }
            default: return undefined
          }
        },
      }
    }
    return { orm, kms }
  }

  beforeAll(async () => {
    vault = await startFakeVault()
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TENANT_DATA_ENCRYPTION: 'yes',
      VAULT_ADDR: vault.url,
      VAULT_TOKEN: vault.token,
      VAULT_REQUEST_TIMEOUT_MS: '200',
      JWT_SECRET: 'login-kms-outage-test-secret',
    }
    delete env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    delete env.TENANT_DATA_ENCRYPTION_KEY
    delete env.OM_ENCRYPTION_UNAVAILABLE_POLICY
    delete env.OM_KMS_DRIVER
    jest.replaceProperty(process, 'env', env)
    registerEntityIds({ auth: { user: 'auth:user' } } as never)
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: 'login_outage_test', POSTGRES_USER: 'login_outage_test', POSTGRES_PASSWORD: 'login_outage_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    ormConfig = {
      entities: [User, Role, UserRole, UserAcl, Session, Tenant, Organization, EncryptionMap],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'login_outage_test',
      user: 'login_outage_test',
      password: 'login_outage_test',
    }
    const healthy = await startAppProcess()
    await healthy.orm.schema.create()
    const em = healthy.orm.em.fork()
    const tenant = em.create(Tenant, { name: 'Outage Tenant', isActive: true })
    await em.flush()
    tenantId = String(tenant.id)
    const organization = em.create(Organization, { tenant, name: 'Outage Org', isActive: true })
    const userMap = defaultEncryptionMaps.find((entry) => entry.entityId === 'auth:user')
    em.create(EncryptionMap, { tenantId, organizationId: null, entityId: 'auth:user', fieldsJson: userMap?.fields ?? [], isActive: true })
    await em.flush()
    expect(await healthy.kms.createTenantDek(tenantId)).toEqual(expect.objectContaining({ tenantId }))
    const user = em.create(User, {
      email: EMAIL,
      emailHash: computeEmailHash(EMAIL),
      passwordHash: await bcryptHash(PASSWORD, 4),
      tenantId,
      organizationId: String(organization.id),
      isConfirmed: true,
    })
    await em.flush()
    userId = String(user.id)
  }, 120_000)

  afterAll(async () => {
    mockRequestContainer = null
    try {
      for (const orm of processes) await orm.close(true)
      await vault?.close()
    } finally {
      await postgres?.stop()
      jest.restoreAllMocks()
    }
  })

  const loginRequest = (fields: Record<string, string>) => new Request('http://localhost/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  })

  it('stores the e-mail encrypted while Vault is up', async () => {
    const [row] = await processes[0].em.getConnection().execute('select email, email_hash from users where id = ?', [userId])
    expect(row.email).not.toBe(EMAIL)
    expect(row.email_hash).toBeTruthy()
  })

  it.each(['hang', '5xx'] as const)('signs a user in with a cold key cache while Vault is %s', async (mode) => {
    vault?.setMode(mode)
    const outage = await startAppProcess()
    const connection = outage.orm.em.getConnection()
    const [{ count: sessionsBefore }] = await connection.execute('select count(*)::int as count from sessions where user_id = ?', [userId])

    const withTenant = await POST(loginRequest({ email: EMAIL, password: PASSWORD, tenantId }))
    const withoutTenant = await POST(loginRequest({ email: EMAIL, password: PASSWORD }))
    const wrongPassword = await POST(loginRequest({ email: EMAIL, password: 'Wrong#Password1', tenantId }))

    expect(withTenant.status).toBe(200)
    expect(await withTenant.json()).toMatchObject({ ok: true })
    expect(withoutTenant.status).toBe(200)
    expect(wrongPassword.status).toBe(401)
    const [{ count: sessionsAfter }] = await connection.execute('select count(*)::int as count from sessions where user_id = ?', [userId])
    expect(Number(sessionsAfter) - Number(sessionsBefore)).toBe(2)
    const [row] = await connection.execute('select email, last_login_at from users where id = ?', [userId])
    expect(row.email).not.toBe(EMAIL)
    expect(row.last_login_at).toBeTruthy()
    vault?.setMode('up')
  }, 60_000)

  it('keeps a session signed in during the outage valid after Vault recovers', async () => {
    const sharedKeyCaches = TenantDataEncryptionService as unknown as Record<string, Map<string, unknown>>
    for (const name of ['globalDekCache', 'globalInflightDeks', 'globalReadDekLists', 'globalInflightReadDekLists']) {
      sharedKeyCaches[name]?.clear()
    }
    vault?.setMode('hang')
    await startAppProcess()
    const response = await POST(loginRequest({ email: EMAIL, password: PASSWORD, tenantId }))
    expect(response.status).toBe(200)
    const cookie = response.headers.getSetCookie().find((entry) => entry.startsWith('auth_token='))
    const claims = verifyJwt(decodeURIComponent(cookie!.split(';')[0].slice('auth_token='.length))) as AuthContext
    expect(claims?.email).not.toBe(EMAIL)

    vault?.setMode('up')
    const recovered = await startAppProcess()
    const canonical = await resolveCanonicalStaffAuthContext(recovered.orm.em.fork(), claims)

    expect(canonical).toMatchObject({ sub: userId, tenantId, email: EMAIL })
  }, 60_000)

  it('answers the generic error for an existing account and 401 for an unknown one under a failing selected driver (D43, D45)', async () => {
    let driverDown = false
    await selectStubKmsDriver((id) => vault?.keyFor(id) ?? null, () => driverDown)
    try {
      await startAppProcess()
      const healthy = await POST(loginRequest({ email: EMAIL, password: PASSWORD, tenantId }))
      expect(healthy.status).toBe(200)

      driverDown = true
      clearSharedKeyCaches()
      await startAppProcess()
      const existing = await POST(loginRequest({ email: EMAIL, password: PASSWORD, tenantId }))
      const existingWithoutTenant = await POST(loginRequest({ email: EMAIL, password: PASSWORD }))
      const unknown = await POST(loginRequest({ email: 'nobody@example.test', password: PASSWORD, tenantId }))

      for (const response of [existing, existingWithoutTenant]) {
        expect(response.status).toBe(500)
        const body = await response.json()
        expect(body).toEqual({ ok: false, error: 'An error occurred. Please try again.' })
        expect(body).not.toHaveProperty('code')
      }
      expect(unknown.status).toBe(401)
    } finally {
      delete process.env.OM_KMS_DRIVER
      await resetKmsDriverStateForTests()
      clearSharedKeyCaches()
    }
  }, 60_000)
})
