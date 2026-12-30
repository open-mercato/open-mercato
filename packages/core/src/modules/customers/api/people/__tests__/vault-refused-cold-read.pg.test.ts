/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM, type PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'
import { decryptEntityFieldWithAesGcm, encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { createKmsService, resetKmsServiceForTests } from '@open-mercato/shared/lib/encryption/kms'
import { registerTenantEncryptionSubscriber } from '@open-mercato/shared/lib/encryption/subscriber'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { BasicQueryEngine } from '@open-mercato/shared/lib/query/engine'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { CommunicationChannel } from '@open-mercato/core/modules/communication_channels/data/entities'
import { CustomEntity, CustomFieldDef, CustomFieldValue, EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import * as customerEntities from '../../../data/entities'
import { defaultEncryptionMaps } from '../../../encryption'
import '../../../commands/people'
import { GET, POST } from '../route'
import { GET as GET_DETAIL } from '../[id]/route'
import { startFakeVault, type FakeVault, type FakeVaultMode } from '../../../../../__tests__/support/fake-vault'

type RequestContainer = { resolve: (name: string) => unknown; hasRegistration: (name: string) => boolean }

let mockRequestContainer: (() => RequestContainer) | null = null
const mockActor = { sub: randomUUID(), tenantId: randomUUID(), orgId: randomUUID(), roles: ['admin'] }

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => {
    if (!mockRequestContainer) throw new Error('[internal] no app process is running')
    return mockRequestContainer()
  },
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => mockActor,
  getAuthFromCookies: async () => mockActor,
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({
    selectedId: mockActor.orgId,
    filterIds: [mockActor.orgId],
    allowedIds: [mockActor.orgId],
    tenantId: mockActor.tenantId,
  }),
}))

async function answerLikeTheDispatcher(run: () => Promise<Response>): Promise<Response> {
  try {
    return await run()
  } catch (error) {
    if (isCrudHttpError(error)) return Response.json(error.body, { status: error.status, headers: error.headers })
    throw error
  }
}

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const ENCRYPTED_ENTITY_IDS = ['customers:customer_entity', 'customers:customer_person_profile']

describeWithPostgres('Vault-only cold reads while Vault refuses the tenant key read (Phase 3a, D21)', () => {
  const scope = { tenantId: mockActor.tenantId, organizationId: mockActor.orgId }
  const processes: MikroORM<PostgreSqlDriver>[] = []
  let postgres: StartedTestContainer | undefined
  let vault: FakeVault | undefined
  let ormConfig: Parameters<typeof MikroORM.init>[0]

  beforeAll(async () => {
    vault = await startFakeVault()
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TENANT_DATA_ENCRYPTION: 'yes',
      VAULT_ADDR: vault.url,
      VAULT_TOKEN: vault.token,
      VAULT_REQUEST_TIMEOUT_MS: '500',
      VAULT_RECOVERY_COOLDOWN_MS: '600000',
    }
    delete env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    delete env.TENANT_DATA_ENCRYPTION_KEY
    delete env.OM_ENCRYPTION_UNAVAILABLE_POLICY
    delete env.OM_KMS_DRIVER
    delete env.VAULT_KV_PATH
    jest.replaceProperty(process, 'env', env)
    registerEntityIds({
      customers: {
        customer_entity: 'customers:customer_entity',
        customer_person_profile: 'customers:customer_person_profile',
      },
    } as never)
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: 'vault_refused_test', POSTGRES_USER: 'vault_refused_test', POSTGRES_PASSWORD: 'vault_refused_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    ormConfig = {
      entities: [...Object.values(customerEntities), Organization, Tenant, CustomEntity, CustomFieldDef, CustomFieldValue, EncryptionMap, User, CommunicationChannel],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'vault_refused_test',
      user: 'vault_refused_test',
      password: 'vault_refused_test',
    }
    const schemaOrm: MikroORM<PostgreSqlDriver> = await MikroORM.init(ormConfig)
    processes.push(schemaOrm)
    await schemaOrm.schema.create()
    const em = schemaOrm.em.fork()
    const tenant = em.create(Tenant, { id: scope.tenantId, name: 'Encryption test tenant' })
    em.create(Organization, { id: scope.organizationId, tenant, name: 'Encryption test organization' })
    for (const map of defaultEncryptionMaps.filter((entry) => ENCRYPTED_ENTITY_IDS.includes(entry.entityId))) {
      em.create(EncryptionMap, { ...scope, entityId: map.entityId, fieldsJson: map.fields, isActive: true })
    }
    await em.flush()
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

  async function settleStrayRowDecrypts() {
    await new Promise((resolve) => setTimeout(resolve, 200))
  }

  async function startAppProcess() {
    resetKmsServiceForTests()
    const orm: MikroORM<PostgreSqlDriver> = await MikroORM.init(ormConfig)
    processes.push(orm)
    const kms = createKmsService()
    const processEncryption = new TenantDataEncryptionService(orm.em, { kms })
    processEncryption.invalidateDek(scope.tenantId)
    registerTenantEncryptionSubscriber(orm.em, processEncryption)
    const commandBus = new CommandBus()
    mockRequestContainer = () => {
      const em = orm.em.fork()
      const encryption = new TenantDataEncryptionService(em, { kms })
      const queryEngine = new BasicQueryEngine(em, () => em.getKysely(), () => encryption)
      const container: RequestContainer = {
        hasRegistration: (name: string) => ['em', 'dataEngine', 'tenantEncryptionService', 'eventBus', 'crudMutationGuardService', 'rbacService', 'featureTogglesService', 'cache', 'commandBus', 'queryEngine', 'accessScopeQueryHook', 'accessScopeFieldHook'].includes(name),
        resolve: (name: string) => {
          switch (name) {
            case 'em': return em
            case 'dataEngine': return dataEngine
            case 'tenantEncryptionService': return encryption
            case 'eventBus': return { emitEvent: async () => undefined }
            case 'crudMutationGuardService': return null
            case 'rbacService': return { userHasAllFeatures: async () => true, getGrantedFeatures: async () => ['customers.*'] }
            case 'featureTogglesService': return null
            case 'cache': return null
            case 'commandBus': return commandBus
            case 'queryEngine': return queryEngine
            case 'accessScopeQueryHook': return null
            case 'accessScopeFieldHook': return null
            default: throw new Error(`[internal] unexpected resolve(${name})`)
          }
        },
      }
      const dataEngine = new DefaultDataEngine(em, container as unknown as AwilixContainer)
      return container
    }
    return { orm, kms }
  }

  /**
   * The default runtime: `createKmsService()` and a new encryption service per request, with the
   * request's EntityManager forked with a fresh event manager and subscribed to that service, as
   * `createRequestContainer` does (`OM_PROCESS_CONTAINER_ROOT` off). Since #11821 (D75) every
   * request gets the process KMS, so its breaker and missing-key memory span requests (QA F1).
   */
  async function startPerRequestKmsProcess() {
    resetKmsServiceForTests()
    const orm: MikroORM<PostgreSqlDriver> = await MikroORM.init(ormConfig)
    processes.push(orm)
    registerTenantEncryptionSubscriber(orm.em, new TenantDataEncryptionService(orm.em, { kms: createKmsService() }))
    const commandBus = new CommandBus()
    mockRequestContainer = () => {
      const em = orm.em.fork({ clear: true, freshEventManager: true, useContext: true })
      const encryption = new TenantDataEncryptionService(em, { kms: createKmsService() })
      registerTenantEncryptionSubscriber(em, encryption)
      const queryEngine = new BasicQueryEngine(em, () => em.getKysely(), () => encryption)
      const container: RequestContainer = {
        hasRegistration: (name: string) => ['em', 'dataEngine', 'tenantEncryptionService', 'eventBus', 'crudMutationGuardService', 'rbacService', 'featureTogglesService', 'cache', 'commandBus', 'queryEngine', 'accessScopeQueryHook', 'accessScopeFieldHook'].includes(name),
        resolve: (name: string) => {
          switch (name) {
            case 'em': return em
            case 'dataEngine': return dataEngine
            case 'tenantEncryptionService': return encryption
            case 'eventBus': return { emitEvent: async () => undefined }
            case 'crudMutationGuardService': return null
            case 'rbacService': return { userHasAllFeatures: async () => true, getGrantedFeatures: async () => ['customers.*'] }
            case 'featureTogglesService': return null
            case 'cache': return null
            case 'commandBus': return commandBus
            case 'queryEngine': return queryEngine
            case 'accessScopeQueryHook': return null
            case 'accessScopeFieldHook': return null
            default: throw new Error(`[internal] unexpected resolve(${name})`)
          }
        },
      }
      const dataEngine = new DefaultDataEngine(em, container as unknown as AwilixContainer)
      return container
    }
    return { orm }
  }

  it.each<FakeVaultMode>(['hang', '5xx', '403-key-path', 'bad_route'])(
    'Vault %s, createKmsService() per request: every cold detail GET answers 503, never ciphertext, with one Vault read per cooldown (QA F1)',
    async (mode) => {
      TenantDataEncryptionService.resetProcessKeyCachesForTests()
      vault?.setMode('up')
      const seeded = await startAppProcess()
      await seeded.kms.createTenantDek(scope.tenantId)
      const displayName = `Cole Cold ${mode}`
      const created = await POST(new Request('http://localhost/api/customers/people', {
        method: 'POST',
        body: JSON.stringify({ firstName: 'Cole', lastName: 'Cold', displayName }),
        headers: { 'content-type': 'application/json' },
      }))
      expect(created.status).toBe(201)
      const { id } = (await created.json()) as { id: string }
      const [stored] = await seeded.orm.em.getConnection().execute('select display_name from customer_entities where id = ?', [id])
      const ciphertext = String(stored.display_name)

      TenantDataEncryptionService.resetProcessKeyCachesForTests()
      vault?.setMode(mode)
      await startPerRequestKmsProcess()
      const keyRequestsBefore = vault?.keyRequestCount() ?? 0
      for (let request = 0; request < 3; request += 1) {
        const detail = await answerLikeTheDispatcher(() => GET_DETAIL(
          new Request(`http://localhost/api/customers/people/${id}`),
          { params: { id } },
        ))
        const body = JSON.stringify(await detail.json())
        expect(detail.status).toBe(503)
        expect(detail.headers.get('Retry-After')).toBeTruthy()
        expect(body).toContain('ENCRYPTION_UNAVAILABLE')
        expect(body).not.toContain(ciphertext)
        expect(body).not.toContain(':v1')
      }
      expect((vault?.keyRequestCount() ?? 0) - keyRequestsBefore).toBe(1)
      vault?.setMode('up')
    },
    60_000,
  )

  it.each<FakeVaultMode>(['403-key-path', '401', 'bad_route', '429'])(
    'Vault answers %s on the key path: a cold detail and list GET answer 503 ENCRYPTION_UNAVAILABLE, never ciphertext',
    async (mode) => {
      vault?.setMode('up')
      const seeded = await startAppProcess()
      await seeded.kms.createTenantDek(scope.tenantId)
      const displayName = `Dora Denied ${mode}`
      const created = await POST(new Request('http://localhost/api/customers/people', {
        method: 'POST',
        body: JSON.stringify({ firstName: 'Dora', lastName: 'Denied', displayName }),
        headers: { 'content-type': 'application/json' },
      }))
      expect(created.status).toBe(201)
      const { id } = (await created.json()) as { id: string }
      const [stored] = await seeded.orm.em.getConnection().execute('select display_name from customer_entities where id = ?', [id])
      const ciphertext = String(stored.display_name)
      const vaultKey = vault?.keyFor(scope.tenantId)
      expect(ciphertext).not.toBe(displayName)
      expect(vaultKey && decryptEntityFieldWithAesGcm(ciphertext, vaultKey, {
        tenantId: scope.tenantId, entityId: 'customers:customer_entity', field: 'display_name', recordId: id,
      })).toBe(displayName)

      vault?.setMode(mode)
      const refused = await startAppProcess()
      const keyRequestsBefore = vault?.keyRequestCount() ?? 0

      const detail = await answerLikeTheDispatcher(() => GET_DETAIL(
        new Request(`http://localhost/api/customers/people/${id}`),
        { params: { id } },
      ))
      expect(detail.status).toBe(503)
      const detailBody = await detail.json()
      expect(detailBody).toMatchObject({ code: 'ENCRYPTION_UNAVAILABLE' })
      expect(JSON.stringify(detailBody)).not.toContain(ciphertext)
      expect(JSON.stringify(detailBody)).not.toContain(':v1')
      expect(refused.kms.isHealthy()).toBe(false)
      const keyRequestsAfterDetail = vault?.keyRequestCount() ?? 0
      expect(keyRequestsAfterDetail).toBeGreaterThan(keyRequestsBefore)

      const list = await answerLikeTheDispatcher(() => GET(new Request('http://localhost/api/customers/people?page=1&pageSize=10')))
      expect(list.status).toBe(503)
      const listBody = await list.json()
      expect(listBody).toMatchObject({ code: 'ENCRYPTION_UNAVAILABLE' })
      expect(JSON.stringify(listBody)).not.toContain(ciphertext)
      expect(JSON.stringify(listBody)).not.toContain(':v1')
      expect(vault?.keyRequestCount()).toBe(keyRequestsAfterDetail)
      expect(vault?.keyFor(scope.tenantId)).toBe(vaultKey)

      vault?.setMode('up')
    },
    60_000,
  )

  it('picks up a corrected token after the recovery cooldown without a restart', async () => {
    vault?.setMode('up')
    const seeded = await startAppProcess()
    await seeded.kms.createTenantDek(scope.tenantId)
    const created = await POST(new Request('http://localhost/api/customers/people', {
      method: 'POST',
      body: JSON.stringify({ firstName: 'Tom', lastName: 'Token', displayName: 'Tom Token' }),
      headers: { 'content-type': 'application/json' },
    }))
    expect(created.status).toBe(201)
    const { id } = (await created.json()) as { id: string }
    const [stored] = await seeded.orm.em.getConnection().execute('select display_name from customer_entities where id = ?', [id])
    const ciphertext = String(stored.display_name)

    vault?.setAcceptedToken('rotated-token')
    let now = Date.now()
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      await startAppProcess()
      const denied = await answerLikeTheDispatcher(() => GET_DETAIL(
        new Request(`http://localhost/api/customers/people/${id}`),
        { params: { id } },
      ))
      expect(denied.status).toBe(503)
      const deniedBody = JSON.stringify(await denied.json())
      expect(deniedBody).toContain('ENCRYPTION_UNAVAILABLE')
      expect(deniedBody).not.toContain(ciphertext)

      vault?.setAcceptedToken(vault.token)
      now += 600_000
      const keyRequestsBeforeRecovery = vault?.keyRequestCount() ?? 0
      const recovered = await answerLikeTheDispatcher(() => GET_DETAIL(
        new Request(`http://localhost/api/customers/people/${id}`),
        { params: { id } },
      ))
      expect(recovered.status).toBe(200)
      expect(JSON.stringify(await recovered.json())).toContain('Tom Token')
      expect(vault?.keyRequestCount()).toBe(keyRequestsBeforeRecovery + 1)
    } finally {
      clock.mockRestore()
      vault?.setAcceptedToken(vault.token)
    }
  }, 60_000)

  it('a value no key opens while the Vault key is in hand is returned as stored on a cold and a warm read (D32)', async () => {
    vault?.setMode('up')
    TenantDataEncryptionService.resetProcessKeyCachesForTests()
    const seeded = await startAppProcess()
    await seeded.kms.createTenantDek(scope.tenantId)
    const created = await POST(new Request('http://localhost/api/customers/people', {
      method: 'POST',
      body: JSON.stringify({ firstName: 'Fay', lastName: 'Foreign', displayName: 'Fay Foreign' }),
      headers: { 'content-type': 'application/json' },
    }))
    expect(created.status).toBe(201)
    const { id } = (await created.json()) as { id: string }
    const foreignKey = Buffer.alloc(32, 7).toString('base64')
    const foreign = String(encryptWithAesGcm('Fay Elsewhere', foreignKey).value)
    await seeded.orm.em.getConnection().execute('update customer_entities set display_name = ? where id = ?', [foreign, id])

    TenantDataEncryptionService.resetProcessKeyCachesForTests()
    await startAppProcess()
    for (const attempt of ['cold', 'warm']) {
      const detail = await answerLikeTheDispatcher(() => GET_DETAIL(
        new Request(`http://localhost/api/customers/people/${id}`),
        { params: { id } },
      ))
      expect({ attempt, status: detail.status }).toEqual({ attempt, status: 200 })
      expect(JSON.stringify(await detail.json())).toContain(foreign)
    }
  }, 60_000)

  it.each([false, true])('a deleted tenant key (destroyed: %s), Vault-only, cold: a detail and list GET answer 503 ENCRYPTION_UNAVAILABLE, never ciphertext, and reads come back after a restore', async (destroyed) => {
    vault?.setMode('up')
    TenantDataEncryptionService.resetProcessKeyCachesForTests()
    const seeded = await startAppProcess()
    await seeded.kms.createTenantDek(scope.tenantId)
    const displayName = `Kim Keyless ${destroyed}`
    const created = await POST(new Request('http://localhost/api/customers/people', {
      method: 'POST',
      body: JSON.stringify({ firstName: 'Kim', lastName: 'Keyless', displayName }),
      headers: { 'content-type': 'application/json' },
    }))
    expect(created.status).toBe(201)
    const { id } = (await created.json()) as { id: string }
    const [stored] = await seeded.orm.em.getConnection().execute('select display_name from customer_entities where id = ?', [id])
    const ciphertext = String(stored.display_name)
    expect(ciphertext).not.toBe(displayName)

    vault?.deleteKey(scope.tenantId, { destroyed })
    try {
      TenantDataEncryptionService.resetProcessKeyCachesForTests()
      const refused = await startAppProcess()
      const keyWritesBefore = vault?.keyWriteCount() ?? 0

      const detail = await answerLikeTheDispatcher(() => GET_DETAIL(
        new Request(`http://localhost/api/customers/people/${id}`),
        { params: { id } },
      ))
      expect(detail.status).toBe(503)
      const detailBody = await detail.json()
      expect(detailBody).toMatchObject({ code: 'ENCRYPTION_UNAVAILABLE' })
      expect(JSON.stringify(detailBody)).not.toContain(ciphertext)
      expect(JSON.stringify(detailBody)).not.toContain(':v1')

      const list = await answerLikeTheDispatcher(() => GET(new Request('http://localhost/api/customers/people?page=1&pageSize=10')))
      expect(list.status).toBe(503)
      const listBody = await list.json()
      expect(listBody).toMatchObject({ code: 'ENCRYPTION_UNAVAILABLE' })
      expect(JSON.stringify(listBody)).not.toContain(ciphertext)
      expect(JSON.stringify(listBody)).not.toContain(':v1')
      expect(refused.kms.isHealthy()).toBe(true)
      expect(vault?.keyWriteCount()).toBe(keyWritesBefore)
      expect(vault?.keyFor(scope.tenantId)).toBeNull()
    } finally {
      vault?.restoreKey(scope.tenantId)
    }

    await settleStrayRowDecrypts()
    TenantDataEncryptionService.resetProcessKeyCachesForTests()
    await startAppProcess()
    const restored = await answerLikeTheDispatcher(() => GET_DETAIL(
      new Request(`http://localhost/api/customers/people/${id}`),
      { params: { id } },
    ))
    expect(restored.status).toBe(200)
    expect(JSON.stringify(await restored.json())).toContain(displayName)
  }, 60_000)

  it.each([false, true])('a deleted tenant key (destroyed: %s) is key_deleted: a create answers 503, no key is created, the breaker stays closed, no write request and a fixed read cost per write', async (destroyed) => {
    vault?.setMode('up')
    const seeded = await startAppProcess()
    await seeded.kms.createTenantDek(scope.tenantId)
    const originalKey = vault?.keyFor(scope.tenantId)
    expect(originalKey).toBeTruthy()
    vault?.deleteKey(scope.tenantId, { destroyed })
    const refused = await startAppProcess()
    const keyWritesBefore = vault?.keyWriteCount() ?? 0
    const before = await refused.orm.em.getConnection().execute('select count(*)::int as count from customer_entities where tenant_id = ?', [scope.tenantId])

    for (const attempt of [1, 2]) {
      const keyRequestsBefore = vault?.keyRequestCount() ?? 0
      const rejected = await POST(new Request('http://localhost/api/customers/people', {
        method: 'POST',
        body: JSON.stringify({ firstName: 'Del', lastName: 'Eted', displayName: `Del Eted ${destroyed} ${attempt}` }),
        headers: { 'content-type': 'application/json' },
      }))
      expect(rejected.status).toBe(503)
      expect(await rejected.json()).toMatchObject({ code: 'ENCRYPTION_UNAVAILABLE' })
      expect(vault?.keyRequestCount()).toBe(keyRequestsBefore + 1)
      expect(refused.kms.isHealthy()).toBe(true)
    }
    expect(vault?.keyWriteCount()).toBe(keyWritesBefore)

    const after = await refused.orm.em.getConnection().execute('select count(*)::int as count from customer_entities where tenant_id = ?', [scope.tenantId])
    expect(Number(after[0].count)).toBe(Number(before[0].count))
    expect(vault?.keyFor(scope.tenantId)).toBeNull()
    vault?.restoreKey(scope.tenantId)
    expect(vault?.keyFor(scope.tenantId)).toBe(originalKey)
  }, 60_000)
})
