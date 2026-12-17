/** @jest-environment node */
import { MikroORM, type EntityManager, type PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { BOOTSTRAP_DEMO_OWNER } from '@open-mercato/shared/lib/auth/bootstrapDemoOwner'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { createDerivedKeyKmsService, createKmsService, resetKmsServiceForTests } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { decryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import type { Module } from '@open-mercato/shared/modules/registry'
import { Role, RoleAcl, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { setupInitialTenant } from '@open-mercato/core/modules/auth/lib/setup-app'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { defaultEncryptionMaps } from '../../encryption'
import { startFakeVault, type FakeVault } from '../../../../__tests__/support/fake-vault'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('setupInitialTenant provisions the key before its first transaction and pins it (D14)', () => {
  let postgres: StartedTestContainer | undefined
  let vault: FakeVault | undefined
  let orm: MikroORM<PostgreSqlDriver> | undefined
  let run = 0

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
    delete env.SELF_SERVICE_ONBOARDING_ENABLED
    jest.replaceProperty(process, 'env', env)
    registerEntityIds({ auth: { user: 'auth:user' } } as never)
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: 'setup_outage_test', POSTGRES_USER: 'setup_outage_test', POSTGRES_PASSWORD: 'setup_outage_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      entities: [User, Role, UserRole, UserAcl, RoleAcl, Tenant, Organization, EncryptionMap],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'setup_outage_test',
      user: 'setup_outage_test',
      password: 'setup_outage_test',
    })
    await orm.schema.create()
  }, 120_000)

  afterEach(() => {
    vault?.setMode('up')
    resetKmsServiceForTests()
    delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
    delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
  })

  afterAll(async () => {
    try {
      await orm?.close(true)
      await vault?.close()
    } finally {
      await postgres?.stop()
      jest.restoreAllMocks()
    }
  })

  const authModule = { id: 'auth', defaultEncryptionMaps } as unknown as Module

  function options(modules: Module[] = [authModule]) {
    run += 1
    return {
      orgName: `Setup outage ${run}`,
      primaryUser: { email: `owner-${run}@example.test`, password: 'Owner#Setup1' },
      includeDerivedUsers: false,
      modules,
    }
  }

  async function counts() {
    const connection = orm!.em.getConnection()
    const read = async (table: string) => Number((await connection.execute(`select count(*)::int as count from ${table}`))[0].count)
    return { tenants: await read('tenants'), organizations: await read('organizations'), roles: await read('roles'), users: await read('users') }
  }

  it('throws under reject while Vault is down and leaves no tenant, organization, role or user row', async () => {
    vault?.setMode('5xx')
    const before = await counts()

    await expect(setupInitialTenant(orm!.em.fork() as EntityManager, options())).rejects.toMatchObject({
      status: 503,
      body: { code: 'ENCRYPTION_UNAVAILABLE' },
    })

    expect(await counts()).toEqual(before)
  }, 60_000)

  it('creates the tenant under plaintext while Vault is down', async () => {
    vault?.setMode('5xx')
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    const setup = options()

    const result = await setupInitialTenant(orm!.em.fork() as EntityManager, setup)

    const [tenant] = await orm!.em.getConnection().execute('select id from tenants where id = ?', [result.tenantId])
    expect(tenant?.id).toBe(result.tenantId)
    expect(vault?.keyFor(result.tenantId)).toBeNull()
  }, 60_000)

  it('provisions the key under the generated tenant id and seals the owner e-mail with it', async () => {
    const setup = options()

    const result = await setupInitialTenant(orm!.em.fork() as EntityManager, setup)

    const key = vault?.keyFor(result.tenantId)
    expect(key).toEqual(expect.any(String))
    const [row] = await orm!.em.getConnection().execute('select email from users where tenant_id = ?', [result.tenantId])
    expect(row.email).not.toBe(setup.primaryUser.email)
  }, 60_000)

  it('deactivates encrypted demo users while keeping the setup owner active', async () => {
    const existingSetup = options()
    const adminEmail = `demo-admin-${run}@example.test`
    const employeeEmail = `demo-employee-${run}@example.test`
    const previousEnv = process.env
    process.env = {
      ...previousEnv,
      SELF_SERVICE_ONBOARDING_ENABLED: 'false',
      OM_INIT_FLOW: 'false',
      OM_INIT_ADMIN_EMAIL: adminEmail,
      OM_INIT_EMPLOYEE_EMAIL: employeeEmail,
      OM_INIT_ADMIN_PASSWORD: '',
      OM_INIT_EMPLOYEE_PASSWORD: '',
    }
    try {
      const demoOptions = { includeDerivedUsers: true, allowDemoDerivedPasswords: true }
      const existing = await setupInitialTenant(orm!.em.fork(), { ...existingSetup, ...demoOptions })
      process.env.SELF_SERVICE_ONBOARDING_ENABLED = 'true'
      const setup = options()
      const current = await setupInitialTenant(orm!.em.fork(), { ...setup, ...demoOptions })

      const readAccounts = async ({ tenantId, organizationId }: typeof current) => {
        const key = vault?.keyFor(tenantId)
        expect(key).toEqual(expect.any(String))
        const rows = await orm!.em.getConnection().execute(
          'select email, password_hash, is_confirmed from users where tenant_id = ? and organization_id = ?',
          [tenantId, organizationId],
        )
        return new Map(rows.map((row) => [decryptWithAesGcm(String(row.email), key!), row]))
      }

      const accounts = await readAccounts(current)
      expect(accounts.get(adminEmail)).toMatchObject({ password_hash: null, is_confirmed: false })
      expect(accounts.get(employeeEmail)).toMatchObject({ password_hash: null, is_confirmed: false })
      expect(accounts.get(setup.primaryUser.email)).toMatchObject({ password_hash: expect.any(String), is_confirmed: true })
      const otherAccounts = await readAccounts(existing)
      expect(otherAccounts.get(adminEmail)).toMatchObject({ password_hash: expect.any(String), is_confirmed: true })
      expect(otherAccounts.get(employeeEmail)).toMatchObject({ password_hash: expect.any(String), is_confirmed: true })
    } finally {
      process.env = previousEnv
    }
  }, 60_000)

  it.each([false, true])('commits disabled demo credentials before a post-commit failure (production=%s)', async (production) => {
    const setup = { ...options(), includeDerivedUsers: true, allowDemoDerivedPasswords: true }
    const adminEmail = `failure-admin-${run}@example.test`
    const employeeEmail = `failure-employee-${run}@example.test`
    const previousEnv = process.env
    process.env = {
      ...previousEnv,
      NODE_ENV: production ? 'production' : 'development',
      SELF_SERVICE_ONBOARDING_ENABLED: 'true', OM_INIT_FLOW: production ? 'true' : 'false', DEMO_MODE: 'true',
      OM_INIT_SUPERADMIN_EMAIL: '', OM_INIT_DEV_FALLBACK_EMAIL: 'ignored-development-owner@example.test',
      OM_INIT_ADMIN_EMAIL: adminEmail, OM_INIT_EMPLOYEE_EMAIL: employeeEmail,
      OM_INIT_ADMIN_PASSWORD: '', OM_INIT_EMPLOYEE_PASSWORD: '',
    }
    const manager = orm!.em.fork()
    const before = await manager.getConnection().execute<Array<{ id: string }>>('select id from users')
    const priorIds = new Set(before.map((row) => row.id))
    const transactional = manager.transactional.bind(manager)
    const failure = new Error('[internal] simulated post-commit setup failure')
    const intercept = jest.spyOn(manager, 'transactional').mockImplementation(async (callback, transactionOptions) => {
      const result = await transactional(callback, transactionOptions)
      const rows = await manager.getConnection().execute<Array<{ id: string }>>('select id from users')
      if (rows.some((row) => !priorIds.has(row.id))) {
        intercept.mockRestore()
        throw failure
      }
      return result
    })
    try {
      await expect(setupInitialTenant(manager as EntityManager, setup)).rejects.toBe(failure)
      const readNewAccounts = async () => {
        const rows = await orm!.em.getConnection().execute<Array<{ id: string; email: string; tenant_id: string; password_hash: string | null; is_confirmed: boolean }>>(
          'select id, email, tenant_id, password_hash, is_confirmed from users',
        )
        const created = rows.filter((row) => !priorIds.has(row.id))
        expect(created).toHaveLength(3)
        return new Map(created.map((row) => [decryptWithAesGcm(row.email, vault!.keyFor(row.tenant_id)!), row]))
      }
      const accounts = await readNewAccounts()
      expect(accounts.get(adminEmail)).toMatchObject({ password_hash: null, is_confirmed: false })
      expect(accounts.get(employeeEmail)).toMatchObject({ password_hash: null, is_confirmed: false })
      expect(accounts.get(setup.primaryUser.email)).toMatchObject({ password_hash: expect.any(String), is_confirmed: true })
      const retry = await setupInitialTenant(orm!.em.fork() as EntityManager, setup)
      expect(retry.reusedExistingUser).toBe(true)
      const retried = await readNewAccounts()
      expect(retried.get(adminEmail)).toMatchObject({ password_hash: null, is_confirmed: false })
      expect(retried.get(employeeEmail)).toMatchObject({ password_hash: null, is_confirmed: false })
    } finally {
      intercept.mockRestore()
      process.env = previousEnv
    }
  }, 60_000)

  it('keeps an encrypted owner active when the signup email matches a demo selector', async () => {
    const setup = options()
    const previousEnv = process.env
    process.env = {
      ...previousEnv,
      SELF_SERVICE_ONBOARDING_ENABLED: 'true',
      OM_INIT_FLOW: 'false',
      OM_INIT_ADMIN_EMAIL: setup.primaryUser.email,
    }
    try {
      const { tenantId, organizationId } = await setupInitialTenant(orm!.em.fork(), {
        ...setup,
        includeDerivedUsers: false,
        includeSuperadminRole: false,
        primaryUserRoles: ['admin'],
      })
      const [owner] = await orm!.em.getConnection().execute(
        'select email, password_hash, is_confirmed from users where tenant_id = ? and organization_id = ?',
        [tenantId, organizationId],
      )
      expect(owner.email).not.toBe(setup.primaryUser.email)
      expect(owner).toMatchObject({ password_hash: expect.any(String), is_confirmed: true })
    } finally {
      process.env = previousEnv
    }
  }, 60_000)

  it.each([
    { email: 'superadmin@acme.com', isDemo: false, encryption: 'true' },
    { email: 'demo-owner@example.test', isDemo: true, encryption: 'true' },
    { email: 'DemoOwner@Example.test', isDemo: true, encryption: 'false' },
  ])('deactivates only a marked init owner ($isDemo) with encryption $encryption', async ({ email, isDemo, encryption }) => {
    const previousEnv = process.env
    process.env = {
      ...previousEnv,
      SELF_SERVICE_ONBOARDING_ENABLED: 'true',
      OM_INIT_FLOW: 'true',
      OM_INIT_SUPERADMIN_EMAIL: '',
      OM_INIT_DEV_FALLBACK_EMAIL: isDemo ? email : '',
      DEMO_MODE: 'false',
      TENANT_DATA_ENCRYPTION: encryption,
    }
    try {
      const setup = options()
      const { tenantId, organizationId } = await setupInitialTenant(orm!.em.fork(), {
        ...setup,
        primaryUser: { ...setup.primaryUser, email },
        [BOOTSTRAP_DEMO_OWNER]: isDemo,
      })
      const [owner] = await orm!.em.getConnection().execute(
        'select email, password_hash, is_confirmed from users where tenant_id = ? and organization_id = ?',
        [tenantId, organizationId],
      )
      if (encryption === 'false') expect(owner.email).toBe(email)
      else expect(owner.email).not.toBe(email)
      expect(owner).toMatchObject({ password_hash: isDemo ? null : expect.any(String), is_confirmed: !isDemo })
    } finally {
      process.env = previousEnv
    }
  }, 60_000)

  it('with the env fallback key and Vault healthy, stores the key in Vault and seals the owner e-mail with it', async () => {
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'setup-fallback-secret'
    const setup = options()

    const result = await setupInitialTenant(orm!.em.fork() as EntityManager, setup)

    const key = vault?.keyFor(result.tenantId)
    expect(key).toEqual(expect.any(String))
    const derived = await createDerivedKeyKmsService('setup-fallback-secret').getTenantDek(result.tenantId)
    expect(key).not.toBe(derived?.key)
    const [row] = await orm!.em.getConnection().execute('select email from users where tenant_id = ?', [result.tenantId])
    expect(decryptWithAesGcm(String(row.email), key!)).toBe(setup.primaryUser.email)
  }, 60_000)

  it('with the env fallback key and Vault down, refuses under reject and writes no row and no derived key (Phase 3)', async () => {
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'setup-fallback-secret'
    vault?.setMode('5xx')
    const before = await counts()
    const keysBefore = (vault?.keyIds() ?? []).length

    await expect(setupInitialTenant(orm!.em.fork() as EntityManager, options())).rejects.toMatchObject({ status: 503 })

    expect(await counts()).toEqual(before)
    expect((vault?.keyIds() ?? []).length).toBe(keysBefore)
  }, 60_000)

  it('runs onTenantCreated inside the pin, so a hook still gets the key after Vault goes down', async () => {
    const seen: Array<string | null> = []
    const hookModule = {
      id: 'setup_outage_hooks',
      setup: {
        onTenantCreated: async ({ tenantId }: { tenantId: string }) => {
          vault?.setMode('5xx')
          resetKmsServiceForTests()
          const coldService = new TenantDataEncryptionService(orm!.em.fork(), { kms: createKmsService(), isolatedKeyCache: true })
          const dek = await coldService.requireWriteDek(tenantId)
          seen.push(dek?.key ?? null)
        },
      },
    } as unknown as Module

    const result = await setupInitialTenant(orm!.em.fork() as EntityManager, options([authModule, hookModule]))

    expect(seen).toEqual([vault?.keyFor(result.tenantId)])
    expect(seen[0]).toEqual(expect.any(String))
  }, 60_000)

  it('leaves no row and only an unused key when the first transaction fails after the key step', async () => {
    const em = orm!.em.fork() as EntityManager
    const transactional = em.transactional.bind(em)
    const spy = jest.spyOn(em, 'transactional')
    spy.mockImplementationOnce((callback) => transactional(callback))
    spy.mockImplementationOnce((callback) => transactional(async (tem) => {
      await callback(tem)
      throw new Error('[internal] simulated failure after the tenant insert')
    }))
    const before = await counts()
    const keysBefore = new Set(vault?.keyIds() ?? [])

    await expect(setupInitialTenant(em, options())).rejects.toThrow('simulated failure')
    spy.mockRestore()

    expect(await counts()).toEqual(before)
    const newKeys = (vault?.keyIds() ?? []).filter((id) => !keysBefore.has(id))
    expect(newKeys).toHaveLength(1)
    const [tenant] = await orm!.em.getConnection().execute('select id from tenants where id = ?', [newKeys[0]])
    expect(tenant).toBeUndefined()
  }, 60_000)
})
