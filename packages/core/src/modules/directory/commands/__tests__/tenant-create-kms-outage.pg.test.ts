/** @jest-environment node */
import { MikroORM, type PostgreSqlDriver } from '@mikro-orm/postgresql'
import { asValue, createContainer, InjectionMode } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { CommandBus } from '@open-mercato/shared/lib/commands'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'
import { createDerivedKeyKmsService, createKmsService } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import '@open-mercato/core/modules/directory/commands/tenants'
import { startFakeVault, type FakeVault, type FakeVaultMode } from '../../../../__tests__/support/fake-vault'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const CALLER_TENANT = '11111111-1111-4111-8111-111111111111'

describeWithPostgres('tenant creation on a Vault-only instance during a Vault outage (D10)', () => {
  let postgres: StartedTestContainer | undefined
  let vault: FakeVault | undefined
  let orm: MikroORM<PostgreSqlDriver> | undefined

  beforeAll(async () => {
    vault = await startFakeVault()
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TENANT_DATA_ENCRYPTION: 'yes',
      VAULT_ADDR: vault.url,
      VAULT_TOKEN: vault.token,
      VAULT_REQUEST_TIMEOUT_MS: '200',
      VAULT_RECOVERY_COOLDOWN_MS: '0',
    }
    delete env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    delete env.TENANT_DATA_ENCRYPTION_KEY
    delete env.OM_ENCRYPTION_UNAVAILABLE_POLICY
    delete env.OM_KMS_DRIVER
    jest.replaceProperty(process, 'env', env)
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: 'tenant_outage_test', POSTGRES_USER: 'tenant_outage_test', POSTGRES_PASSWORD: 'tenant_outage_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      entities: [Tenant, Organization, EncryptionMap],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'tenant_outage_test',
      user: 'tenant_outage_test',
      password: 'tenant_outage_test',
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
      await vault?.close()
    } finally {
      await postgres?.stop()
      jest.restoreAllMocks()
    }
  })

  async function createTenant(name: string) {
    const em = orm!.em.fork()
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    const kms = createKmsService()
    container.register({
      rbacService: asValue({ loadAcl: async () => ({ isSuperAdmin: true }) }),
      em: asValue(em),
      tenantEncryptionService: asValue(new TenantDataEncryptionService(em, { kms })),
      actionLogService: asValue({ log: jest.fn(async () => null) }),
    })
    container.register({ dataEngine: asValue(new DefaultDataEngine(em, container)) })
    return new CommandBus().execute('directory.tenants.create', {
      input: { name },
      ctx: {
        container,
        auth: { sub: 'superadmin', tenantId: CALLER_TENANT, orgId: null, isSuperAdmin: true } as never,
        organizationScope: null,
        selectedOrganizationId: null,
        organizationIds: null,
      },
    })
  }

  async function tenantNames(): Promise<string[]> {
    const rows = await orm!.em.getConnection().execute('select name from tenants order by name')
    return rows.map((row: { name: string }) => row.name)
  }

  it.each<FakeVaultMode>(['hang', '5xx', '403'])('refuses with 503 and writes no tenant row while Vault is %s', async (mode) => {
    vault?.setMode(mode)
    const before = await tenantNames()

    await expect(createTenant(`Outage tenant ${mode}`)).rejects.toMatchObject({ status: 503, body: { code: 'ENCRYPTION_UNAVAILABLE' } })

    expect(await tenantNames()).toEqual(before)
    vault?.setMode('up')
  }, 60_000)

  async function tenantIdNamed(name: string): Promise<string> {
    const [row] = await orm!.em.getConnection().execute('select id from tenants where name = ?', [name])
    return String(row.id)
  }

  it('with the env fallback key and Vault healthy, stores the new tenant key in Vault and later writes use it', async () => {
    vault?.setMode('up')
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'tenant-create-fallback-secret'
    try {
      await createTenant('Vault tenant with fallback')

      const tenantId = await tenantIdNamed('Vault tenant with fallback')
      const key = vault?.keyFor(tenantId)
      expect(key).toEqual(expect.any(String))
      const derived = await createDerivedKeyKmsService('tenant-create-fallback-secret').getTenantDek(tenantId)
      expect(key).not.toBe(derived?.key)
      const coldService = new TenantDataEncryptionService(orm!.em.fork(), { kms: createKmsService(), isolatedKeyCache: true })
      expect((await coldService.requireWriteDek(tenantId))?.key).toBe(key)
    } finally {
      delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    }
  }, 60_000)

  it('with the env fallback key and Vault down, refuses with 503 and writes no tenant row (Phase 3: no derived write key)', async () => {
    vault?.setMode('5xx')
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'tenant-create-fallback-secret'
    try {
      const before = await tenantNames()

      await expect(createTenant('Fallback tenant during outage')).rejects.toMatchObject({ status: 503, body: { code: 'ENCRYPTION_UNAVAILABLE' } })

      expect(await tenantNames()).toEqual(before)
    } finally {
      delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
      vault?.setMode('up')
    }
  }, 60_000)

  it('creates the tenant and its key in Vault after recovery', async () => {
    vault?.setMode('up')

    const result = (await createTenant('Recovered tenant')) as { result?: { id?: string }; id?: string }

    const [row] = await orm!.em.getConnection().execute('select id from tenants where name = ?', ['Recovered tenant'])
    expect(row?.id).toBeTruthy()
    expect(vault?.keyFor(String(row.id))).toEqual(expect.any(String))
    expect(result).toBeTruthy()
  }, 60_000)
})
