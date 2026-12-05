/** @jest-environment node */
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
import {
  CustomerRole,
  CustomerRoleAcl,
  CustomerUser,
  CustomerUserAcl,
  CustomerUserRole,
  CustomerUserSession,
} from '@open-mercato/core/modules/customer_accounts/data/entities'
import { CUSTOMER_JWT_AUDIENCE, CustomerSessionService } from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import { verifyAudienceJwt } from '@open-mercato/shared/lib/auth/jwt'
import { CustomerUserService } from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { defaultEncryptionMaps } from '../../encryption'
import { startFakeVault, type FakeVault } from '../../../../__tests__/support/fake-vault'

type RequestContainer = { resolve: (name: string) => unknown; dispose?: () => Promise<void> }

let mockRequestContainer: (() => RequestContainer) | null = null
let mockTenantId = ''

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

const { POST } = require('@open-mercato/core/modules/customer_accounts/api/login') as { POST: (req: Request) => Promise<Response> }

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

const EMAIL = 'outage.customer@example.test'
const PASSWORD = 'Outage#Portal1'

describeWithPostgres('portal login on a Vault-only instance during a Vault outage', () => {
  const processes: MikroORM<PostgreSqlDriver>[] = []
  let postgres: StartedTestContainer | undefined
  let vault: FakeVault | undefined
  let ormConfig: Parameters<typeof MikroORM.init>[0]
  let userId = ''

  async function startAppProcess() {
    const orm: MikroORM<PostgreSqlDriver> = await MikroORM.init(ormConfig)
    processes.push(orm)
    const kms = createKmsService()
    registerTenantEncryptionSubscriber(orm.em, new TenantDataEncryptionService(orm.em, { kms }))
    mockRequestContainer = () => {
      const em = orm.em.fork()
      const encryption = new TenantDataEncryptionService(em, { kms })
      const customerUserService = new CustomerUserService(em)
      const customerSessionService = new CustomerSessionService(em)
      return {
        dispose: async () => undefined,
        resolve: (name: string) => {
          switch (name) {
            case 'em': return em
            case 'customerUserService': return customerUserService
            case 'customerSessionService': return customerSessionService
            case 'customerRbacService': return { getEffectiveFeatures: async () => [] }
            case 'tenantEncryptionService': return encryption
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
      JWT_SECRET: 'portal-login-kms-outage-test-secret',
    }
    delete env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    delete env.TENANT_DATA_ENCRYPTION_KEY
    delete env.OM_ENCRYPTION_UNAVAILABLE_POLICY
    delete env.OM_KMS_DRIVER
    jest.replaceProperty(process, 'env', env)
    registerEntityIds({
      customer_accounts: {
        customer_user: 'customer_accounts:customer_user',
        customer_user_session: 'customer_accounts:customer_user_session',
      },
    } as never)
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: 'portal_outage_test', POSTGRES_USER: 'portal_outage_test', POSTGRES_PASSWORD: 'portal_outage_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    ormConfig = {
      entities: [
        CustomerUser,
        CustomerUserSession,
        CustomerRole,
        CustomerRoleAcl,
        CustomerUserRole,
        CustomerUserAcl,
        Tenant,
        Organization,
        EncryptionMap,
      ],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'portal_outage_test',
      user: 'portal_outage_test',
      password: 'portal_outage_test',
    }
    const healthy = await startAppProcess()
    await healthy.orm.schema.create()
    const em = healthy.orm.em.fork()
    const tenant = em.create(Tenant, { name: 'Portal Outage Tenant', isActive: true })
    await em.flush()
    mockTenantId = String(tenant.id)
    const organization = em.create(Organization, { tenant, name: 'Portal Outage Org', isActive: true })
    for (const map of defaultEncryptionMaps.filter((entry) => entry.entityId !== 'customer_accounts:customer_user_invitation')) {
      em.create(EncryptionMap, { tenantId: mockTenantId, organizationId: null, entityId: map.entityId, fieldsJson: map.fields, isActive: true })
    }
    await em.flush()
    expect(await healthy.kms.createTenantDek(mockTenantId)).toEqual(expect.objectContaining({ tenantId: mockTenantId }))
    const user = await new CustomerUserService(em).createUser(EMAIL, PASSWORD, 'Outage Customer', {
      tenantId: mockTenantId,
      organizationId: String(organization.id),
    })
    user.emailVerifiedAt = new Date()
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

  const loginRequest = (password: string, email = EMAIL) => new Request('http://localhost/api/customer_accounts/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, tenantId: mockTenantId }),
  })

  it('stores the e-mail encrypted while Vault is up', async () => {
    const [row] = await processes[0].em.getConnection().execute('select email from customer_users where id = ?', [userId])
    expect(row.email).not.toBe(EMAIL)
  })

  it.each(['hang', '5xx'] as const)('signs a customer in with a cold key cache while Vault is %s', async (mode) => {
    vault?.setMode(mode)
    clearSharedKeyCaches()
    const outage = await startAppProcess()
    const connection = outage.orm.em.getConnection()
    const [{ count: sessionsBefore }] = await connection.execute('select count(*)::int as count from customer_user_sessions where user_id = ?', [userId])

    const signedIn = await POST(loginRequest(PASSWORD))
    const wrongPassword = await POST(loginRequest('Wrong#Password1'))

    expect(signedIn.status).toBe(200)
    const body = await signedIn.json()
    expect(body).toMatchObject({ ok: true, user: { email: EMAIL, displayName: '' } })
    const [storedRow] = await connection.execute('select email, display_name from customer_users where id = ?', [userId])
    const sealedValues = [String(storedRow.email), String(storedRow.display_name)]
    const jwt = /customer_auth_token=([^;]+)/.exec(signedIn.headers.get('set-cookie') ?? '')?.[1] ?? ''
    const claims = verifyAudienceJwt(CUSTOMER_JWT_AUDIENCE, jwt)
    expect(claims).toMatchObject({ email: '', displayName: '' })
    for (const sealed of sealedValues) {
      expect(JSON.stringify(body)).not.toContain(sealed)
      expect(JSON.stringify(claims)).not.toContain(sealed)
    }
    expect(wrongPassword.status).toBe(401)
    const [{ count: sessionsAfter }] = await connection.execute('select count(*)::int as count from customer_user_sessions where user_id = ?', [userId])
    expect(Number(sessionsAfter) - Number(sessionsBefore)).toBe(1)
    const [row] = await connection.execute('select email, last_login_at from customer_users where id = ?', [userId])
    expect(row.email).not.toBe(EMAIL)
    expect(row.last_login_at).toBeTruthy()
    vault?.setMode('up')
  }, 60_000)

  it('answers the generic error for an existing account and 401 for an unknown one under a failing selected driver (D43, D45)', async () => {
    let driverDown = false
    await selectStubKmsDriver((id) => vault?.keyFor(id) ?? null, () => driverDown)
    try {
      await startAppProcess()
      const healthy = await POST(loginRequest(PASSWORD))
      expect(healthy.status).toBe(200)

      driverDown = true
      clearSharedKeyCaches()
      await startAppProcess()
      const existing = await POST(loginRequest(PASSWORD))
      const unknown = await POST(loginRequest(PASSWORD, 'nobody@example.test'))

      expect(existing.status).toBe(500)
      const body = await existing.json()
      expect(body).toEqual({ ok: false, error: 'An error occurred. Please try again.' })
      expect(body).not.toHaveProperty('code')
      expect(unknown.status).toBe(401)
    } finally {
      delete process.env.OM_KMS_DRIVER
      await resetKmsDriverStateForTests()
      clearSharedKeyCaches()
    }
  }, 60_000)
})
