/** @jest-environment node */
import { MikroORM, type PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { decryptWithAesGcm, isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { createKmsService, resetKmsServiceForTests } from '@open-mercato/shared/lib/encryption/kms'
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
import { CustomerSessionService } from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import { CustomerUserService } from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { defaultEncryptionMaps } from '../../encryption'

type RequestContainer = { resolve: (name: string) => unknown; dispose?: () => Promise<void> }

let mockRequestContainer: (() => RequestContainer) | null = null
let mockTenantId = ''
let mockOrganizationId = ''
let mockCustomerAuth: {
  sub: string
  sid: string
  type: 'customer'
  tenantId: string
  orgId: string
  email: string
  displayName: string
  resolvedFeatures: string[]
} | null = null

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => {
    if (!mockRequestContainer) throw new Error('[internal] no test container')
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
jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  getCustomerAuthFromRequest: async () => mockCustomerAuth,
}))

const { POST: loginPost } = require('@open-mercato/core/modules/customer_accounts/api/login') as {
  POST: (req: Request) => Promise<Response>
}
const { GET: portalSessionsGet } = require('@open-mercato/core/modules/customer_accounts/api/portal/sessions') as {
  GET: (req: Request) => Promise<Response>
}

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const EMAIL = 'session-enc-14972@example.test'
const PASSWORD = 'SessionEnc#14972!'
const LOGIN_UA = 'OpenMercatoPortalBrowser/14972.1 (TestSuite)'
const DIRECT_UA = 'DirectSessionBrowser/14972.2'
const DIRECT_IP = '203.0.113.149'

describeWithPostgres('portal session ip_address and user_agent encryption at rest (#14972)', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver> | undefined
  let tenantDekKey = ''
  let userId = ''

  beforeAll(async () => {
    resetKmsServiceForTests()
    TenantDataEncryptionService.resetProcessKeyCachesForTests()
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TENANT_DATA_ENCRYPTION: 'yes',
      TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'portal-session-encryption-14972-test-key-material',
      JWT_SECRET: 'portal-session-encryption-14972-jwt-secret',
    }
    delete env.VAULT_ADDR
    delete env.VAULT_TOKEN
    delete env.OM_KMS_DRIVER
    delete env.OM_ENCRYPTION_UNAVAILABLE_POLICY
    jest.replaceProperty(process, 'env', env)

    registerEntityIds({
      customer_accounts: {
        customer_user: 'customer_accounts:customer_user',
        customer_user_session: 'customer_accounts:customer_user_session',
      },
    } as never)

    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({
        POSTGRES_DB: 'portal_session_enc_test',
        POSTGRES_USER: 'portal_enc',
        POSTGRES_PASSWORD: 'portal_enc',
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
        EncryptionMap,
      ],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'portal_session_enc_test',
      user: 'portal_enc',
      password: 'portal_enc',
    })
    await orm.schema.create()

    const kms = createKmsService()
    registerTenantEncryptionSubscriber(orm.em, new TenantDataEncryptionService(orm.em, { kms }))

    mockRequestContainer = () => {
      const em = orm!.em.fork()
      const encryption = new TenantDataEncryptionService(em, { kms })
      return {
        dispose: async () => undefined,
        resolve: (name: string) => {
          switch (name) {
            case 'em': return em
            case 'customerUserService': return new CustomerUserService(em)
            case 'customerSessionService': return new CustomerSessionService(em)
            case 'customerRbacService': return { getEffectiveFeatures: async () => ['portal.account.manage'] }
            case 'tenantEncryptionService': return encryption
            default: return undefined
          }
        },
      }
    }

    const em = orm.em.fork()
    const tenant = em.create(Tenant, { name: 'Session Encryption Tenant', isActive: true })
    await em.flush()
    mockTenantId = String(tenant.id)
    const org = em.create(Organization, { tenant, name: 'Session Encryption Org', isActive: true })
    for (const map of defaultEncryptionMaps.filter((entry) => entry.entityId !== 'customer_accounts:customer_user_invitation')) {
      em.create(EncryptionMap, {
        tenantId: mockTenantId,
        organizationId: null,
        entityId: map.entityId,
        fieldsJson: map.fields,
        isActive: true,
      })
    }
    await em.flush()
    mockOrganizationId = String(org.id)

    const dek = await kms.getTenantDek(mockTenantId)
    expect(dek).not.toBeNull()
    tenantDekKey = dek!.key

    const user = await new CustomerUserService(em).createUser(EMAIL, PASSWORD, 'Encrypted Portal User', {
      tenantId: mockTenantId,
      organizationId: mockOrganizationId,
    })
    user.emailVerifiedAt = new Date()
    await em.flush()
    userId = String(user.id)
  }, 120_000)

  afterAll(async () => {
    mockRequestContainer = null
    mockCustomerAuth = null
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
      jest.restoreAllMocks()
    }
  })

  it('stores user_agent encrypted on portal login and both ip_address and user_agent encrypted on session creation, then decrypts on read', async () => {
    const loginRes = await loginPost(new Request('http://localhost/api/customer_accounts/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': LOGIN_UA,
      },
      body: JSON.stringify({ email: EMAIL, password: PASSWORD, tenantId: mockTenantId }),
    }))
    expect(loginRes.status).toBe(200)

    const conn = orm!.em.getConnection()
    const loginRows = await conn.execute(
      'select id, tenant_id, organization_id, ip_address, user_agent from customer_user_sessions where user_id = ?',
      [userId],
    )
    expect(loginRows).toHaveLength(1)
    const loginRow = loginRows[0] as Record<string, string | null>
    expect(loginRow.tenant_id).toBe(mockTenantId)
    expect(loginRow.organization_id).toBe(mockOrganizationId)
    expect(loginRow.user_agent).toBeTruthy()
    expect(loginRow.user_agent).not.toBe(LOGIN_UA)
    expect(loginRow.user_agent).not.toContain('OpenMercatoPortalBrowser')
    expect(isEncryptedPayloadShape(loginRow.user_agent)).toBe(true)
    expect(decryptWithAesGcm(String(loginRow.user_agent), tenantDekKey)).toBe(LOGIN_UA)

    // Create a session with an explicit IP address (as when a trusted proxy is configured) and verify both fields encrypt.
    const serviceEm = orm!.em.fork()
    const loadedUser = await serviceEm.findOneOrFail(CustomerUser, { id: userId })
    const issued = await new CustomerSessionService(serviceEm).createSession(
      loadedUser,
      ['portal.account.manage'],
      DIRECT_IP,
      DIRECT_UA,
    )
    const directRows = await conn.execute(
      'select tenant_id, organization_id, ip_address, user_agent from customer_user_sessions where id = ?',
      [issued.session.id],
    )
    expect(directRows).toHaveLength(1)
    const directRow = directRows[0] as Record<string, string | null>
    expect(directRow.tenant_id).toBe(mockTenantId)
    expect(directRow.organization_id).toBe(mockOrganizationId)
    expect(directRow.ip_address).not.toBe(DIRECT_IP)
    expect(directRow.ip_address).not.toContain(DIRECT_IP)
    expect(isEncryptedPayloadShape(directRow.ip_address)).toBe(true)
    expect(decryptWithAesGcm(String(directRow.ip_address), tenantDekKey)).toBe(DIRECT_IP)
    expect(directRow.user_agent).not.toBe(DIRECT_UA)
    expect(directRow.user_agent).not.toContain('DirectSessionBrowser')
    expect(isEncryptedPayloadShape(directRow.user_agent)).toBe(true)
    expect(decryptWithAesGcm(String(directRow.user_agent), tenantDekKey)).toBe(DIRECT_UA)

    // Verify GET /api/customer_accounts/portal/sessions returns decrypted plaintext for both sessions.
    mockCustomerAuth = {
      sub: userId,
      sid: issued.session.id,
      type: 'customer',
      tenantId: mockTenantId,
      orgId: mockOrganizationId,
      email: EMAIL,
      displayName: 'Encrypted Portal User',
      resolvedFeatures: ['portal.account.manage'],
    }
    const listRes = await portalSessionsGet(new Request('http://localhost/api/customer_accounts/portal/sessions', {
      method: 'GET',
      headers: { cookie: `customer_session_token=${issued.rawToken}` },
    }))
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as {
      ok: boolean
      sessions: Array<{ id: string; ipAddress: string | null; userAgent: string | null; isCurrent: boolean }>
    }
    expect(listBody.ok).toBe(true)
    const directListed = listBody.sessions.find((s) => s.id === issued.session.id)
    expect(directListed).toMatchObject({
      ipAddress: DIRECT_IP,
      userAgent: DIRECT_UA,
      isCurrent: true,
    })
    const loginListed = listBody.sessions.find((s) => s.id === loginRow.id)
    expect(loginListed).toMatchObject({
      userAgent: LOGIN_UA,
      isCurrent: false,
    })
  })
})
