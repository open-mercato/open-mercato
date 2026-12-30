/** @jest-environment node */
import { MikroORM, type PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import type { KmsService, TenantDek } from '@open-mercato/shared/lib/encryption/kms'
import { registerTenantEncryptionSubscriber } from '@open-mercato/shared/lib/encryption/subscriber'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import {
  CustomerRole,
  CustomerRoleAcl,
  CustomerUser,
  CustomerUserAcl,
  CustomerUserRole,
  CustomerUserEmailVerification,
} from '@open-mercato/core/modules/customer_accounts/data/entities'
import { CustomerTokenService } from '@open-mercato/core/modules/customer_accounts/services/customerTokenService'
import { CustomerUserService } from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { defaultEncryptionMaps } from '../../encryption'

type RequestContainer = { resolve: (name: string) => unknown; dispose?: () => Promise<void> }

let mockRequestContainer: (() => RequestContainer) | null = null
let mockTenantId = ''
let mockOrganizationId = ''
const mockSendEmail = jest.fn(async () => undefined)
const mockEnqueueCustomerSignupEmail = jest.fn(async () => 'job-1')

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => {
    if (!mockRequestContainer) throw new Error('[internal] no app process is running')
    return mockRequestContainer()
  },
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  detectLocale: async () => 'en',
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? '',
  }),
}))
jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: () => mockSendEmail(),
}))
jest.mock('@open-mercato/core/modules/customer_accounts/lib/signupEmailQueue', () => ({
  enqueueCustomerSignupEmail: (...args: unknown[]) => mockEnqueueCustomerSignupEmail(...args),
}))
jest.mock('@open-mercato/core/modules/customer_accounts/lib/rateLimiter', () => ({
  checkAuthRateLimit: jest.fn(async () => ({ error: null, compoundKey: null })),
  customerSignupRateLimitConfig: {},
  customerSignupIpRateLimitConfig: {},
}))
jest.mock('@open-mercato/core/modules/customer_accounts/lib/resolveTenantContext', () => {
  class TenantResolutionError extends Error {
    status = 400
  }
  return {
    TenantResolutionError,
    resolveTenantContext: async () => ({ tenantId: mockTenantId, organizationId: mockOrganizationId }),
  }
})
jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerUrl', () => ({
  urlForCustomerOrg: async () => {
    throw new Error('[internal] no custom domain in this test')
  },
}))
jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: jest.fn(async () => undefined),
}))

const { POST } = require('@open-mercato/core/modules/customer_accounts/api/signup') as { POST: (req: Request) => Promise<Response> }

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const EXISTING_EMAIL = 'existing.customer@example.test'
const NEW_EMAIL = 'new.customer@example.test'
const KEY = Buffer.alloc(32, 11).toString('base64')

describeWithPostgres('customer signup during a tenant key outage (D34, D45)', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver>
  let keyAvailable = true

  const kms: KmsService = {
    isHealthy: () => keyAvailable,
    getTenantDek: async (tenantId: string): Promise<TenantDek | null> => {
      if (!keyAvailable) throw new Error('[internal] stub key service is down')
      return { tenantId, key: KEY, fetchedAt: Date.now() }
    },
    createTenantDek: async (tenantId: string): Promise<TenantDek | null> => {
      if (!keyAvailable) throw new Error('[internal] stub key service is down')
      return { tenantId, key: KEY, fetchedAt: Date.now() }
    },
  }

  beforeAll(async () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TENANT_DATA_ENCRYPTION: 'yes',
      APP_URL: 'https://portal.example.test',
    }
    delete env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    delete env.TENANT_DATA_ENCRYPTION_KEY
    delete env.OM_ENCRYPTION_UNAVAILABLE_POLICY
    delete env.OM_KMS_DRIVER
    delete env.VAULT_ADDR
    jest.replaceProperty(process, 'env', env)
    registerEntityIds({ customer_accounts: { customer_user: 'customer_accounts:customer_user' } } as never)
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: 'signup_outage_test', POSTGRES_USER: 'signup_outage_test', POSTGRES_PASSWORD: 'signup_outage_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      entities: [
        CustomerUser,
        CustomerUserEmailVerification,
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
      dbName: 'signup_outage_test',
      user: 'signup_outage_test',
      password: 'signup_outage_test',
    })
    await orm.schema.create()
    const appOrm = orm
    registerTenantEncryptionSubscriber(appOrm.em, new TenantDataEncryptionService(appOrm.em, { kms, isolatedKeyCache: true }))
    mockRequestContainer = () => {
      const em = appOrm.em.fork()
      const encryption = new TenantDataEncryptionService(em, { kms, isolatedKeyCache: true })
      const customerUserService = new CustomerUserService(em)
      const customerTokenService = new CustomerTokenService(em)
      return {
        dispose: async () => undefined,
        resolve: (name: string) => {
          switch (name) {
            case 'em': return em
            case 'customerUserService': return customerUserService
            case 'customerTokenService': return customerTokenService
            case 'tenantEncryptionService': return encryption
            default: return undefined
          }
        },
      }
    }
    const em = appOrm.em.fork()
    const tenant = em.create(Tenant, { name: 'Signup Outage Tenant', isActive: true })
    await em.flush()
    mockTenantId = String(tenant.id)
    const organization = em.create(Organization, { tenant, name: 'Signup Outage Org', isActive: true })
    const userMap = defaultEncryptionMaps.find((entry) => entry.entityId === 'customer_accounts:customer_user')
    em.create(EncryptionMap, { tenantId: mockTenantId, organizationId: null, entityId: 'customer_accounts:customer_user', fieldsJson: userMap?.fields ?? [], isActive: true })
    await em.flush()
    mockOrganizationId = String(organization.id)
    const otherOrganization = em.create(Organization, { tenant, name: 'Other Signup Organization', isActive: true })
    await em.flush()
    em.create(CustomerRole, {
      tenantId: mockTenantId,
      organizationId: otherOrganization.id,
      slug: 'buyer',
      name: 'Buyer',
      isDefault: true,
      isSystem: true,
    })
    await em.flush()
    const existing = await new CustomerUserService(em).createUser(EXISTING_EMAIL, 'Existing#Pass1', 'Existing Customer', {
      tenantId: mockTenantId,
      organizationId: mockOrganizationId,
    })
    existing.emailVerifiedAt = new Date()
    await em.flush()
  }, 120_000)

  afterAll(async () => {
    mockRequestContainer = null
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
      jest.restoreAllMocks()
    }
  })

  const signupRequest = (email: string) => new Request('https://portal.example.test/api/customer_accounts/signup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, displayName: 'Probe Customer', tenantId: mockTenantId, organizationId: mockOrganizationId }),
  })

  async function countUsers(): Promise<number> {
    const [row] = await orm.em.getConnection().execute('select count(*)::int as count from customer_users where tenant_id = ?', [mockTenantId])
    return Number(row.count)
  }

  it('stores the existing customer e-mail encrypted while the key is available', async () => {
    const [row] = await orm.em.getConnection().execute('select email from customer_users where tenant_id = ?', [mockTenantId])
    expect(row.email).not.toBe(EXISTING_EMAIL)
  })

  it('answers an existing and a new e-mail with the same generic error and writes no account while the key is unavailable', async () => {
    keyAvailable = false
    const before = await countUsers()

    const existing = await POST(signupRequest(EXISTING_EMAIL))
    const created = await POST(signupRequest(NEW_EMAIL))
    const existingResult = { status: existing.status, body: await existing.json() }
    const createdResult = { status: created.status, body: await created.json() }

    expect(existingResult).toEqual(createdResult)
    expect(existingResult.status).toBe(500)
    expect(existingResult.body).toEqual({ ok: false, error: 'An error occurred. Please try again.' })
    expect(existingResult.body).not.toHaveProperty('code')
    expect(await countUsers()).toBe(before)
    expect(mockEnqueueCustomerSignupEmail).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('accepts both e-mails and writes the new account once the key is back', async () => {
    keyAvailable = true
    mockEnqueueCustomerSignupEmail.mockClear()
    const before = await countUsers()

    const existing = await POST(signupRequest(EXISTING_EMAIL))
    const created = await POST(signupRequest(NEW_EMAIL))

    expect(existing.status).toBe(202)
    expect(created.status).toBe(202)
    expect(mockEnqueueCustomerSignupEmail).toHaveBeenCalledTimes(2)
    expect(mockEnqueueCustomerSignupEmail).toHaveBeenCalledWith(expect.objectContaining({ kind: 'existing-account', tenantId: mockTenantId }))
    expect(mockEnqueueCustomerSignupEmail).toHaveBeenCalledWith(expect.objectContaining({ kind: 'verification', tenantId: mockTenantId }))
    expect(await countUsers()).toBe(before + 1)
    const rows = await orm.em.getConnection().execute('select email from customer_users where tenant_id = ?', [mockTenantId])
    expect(rows.map((row) => String(row.email))).not.toContain(NEW_EMAIL)
    const em = orm.em.fork()
    const matching = await em.find(CustomerUserRole, {
      user: { tenantId: mockTenantId, organizationId: mockOrganizationId },
    }, { populate: ['role'] })
    expect(matching.map((link) => link.role)).toEqual([
      expect.objectContaining({ organizationId: mockOrganizationId, slug: `buyer:${mockOrganizationId}` }),
    ])
  })
})
