/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM, type PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'
import { decryptEntityFieldWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { createKmsService, resetKmsServiceForTests } from '@open-mercato/shared/lib/encryption/kms'
import { registerTenantEncryptionSubscriber } from '@open-mercato/shared/lib/encryption/subscriber'
import { TenantDataEncryptionService, runWithSealedReadsKept } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { CommunicationChannel } from '@open-mercato/core/modules/communication_channels/data/entities'
import { CustomEntity, CustomFieldDef, CustomFieldValue, EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import * as customerEntities from '../../../data/entities'
import { defaultEncryptionMaps } from '../../../encryption'
import '../../../commands/people'
import { POST } from '../route'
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

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const ENCRYPTED_ENTITY_IDS = ['customers:customer_entity', 'customers:customer_person_profile']

describeWithPostgres('people create on a Vault-only instance during a Vault outage', () => {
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
      VAULT_REQUEST_TIMEOUT_MS: '200',
      VAULT_RECOVERY_COOLDOWN_MS: '0',
    }
    delete env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    delete env.TENANT_DATA_ENCRYPTION_KEY
    delete env.OM_ENCRYPTION_UNAVAILABLE_POLICY
    delete env.OM_KMS_DRIVER
    jest.replaceProperty(process, 'env', env)
    registerEntityIds({
      customers: {
        customer_entity: 'customers:customer_entity',
        customer_person_profile: 'customers:customer_person_profile',
      },
    } as never)
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: 'kms_outage_test', POSTGRES_USER: 'kms_outage_test', POSTGRES_PASSWORD: 'kms_outage_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    ormConfig = {
      entities: [...Object.values(customerEntities), Organization, Tenant, CustomEntity, CustomFieldDef, CustomFieldValue, EncryptionMap, User, CommunicationChannel],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'kms_outage_test',
      user: 'kms_outage_test',
      password: 'kms_outage_test',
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
      const container: RequestContainer = {
        hasRegistration: (name: string) => ['em', 'dataEngine', 'tenantEncryptionService', 'eventBus', 'crudMutationGuardService', 'rbacService', 'featureTogglesService', 'cache', 'commandBus', 'accessScopeQueryHook', 'accessScopeFieldHook'].includes(name),
        resolve: (name: string) => {
          switch (name) {
            case 'em': return em
            case 'dataEngine': return dataEngine
            case 'tenantEncryptionService': return encryption
            case 'eventBus': return { emitEvent: async () => undefined }
            case 'crudMutationGuardService': return null
            case 'rbacService': return { userHasAllFeatures: async () => true }
            case 'featureTogglesService': return null
            case 'cache': return null
            case 'commandBus': return commandBus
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

  const createRequest = (body: Record<string, unknown>) => new Request('http://localhost/api/customers/people', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  })

  async function countPeople(orm: MikroORM<PostgreSqlDriver>): Promise<number> {
    const [row] = await orm.em.getConnection().execute('select count(*)::int as count from customer_entities where tenant_id = ?', [scope.tenantId])
    return Number(row.count)
  }

  it.each<FakeVaultMode>(['hang', '5xx', '403'])('answers 503 with Retry-After and writes no row while Vault is %s, then creates ciphertext after recovery', async (mode) => {
    vault?.setMode(mode)
    const outage = await startAppProcess()
    const before = await countPeople(outage.orm)

    const rejected = await POST(createRequest({ firstName: 'Olga', lastName: 'Outage', displayName: `Olga Outage ${mode}` }))

    expect(rejected.status).toBe(503)
    expect(rejected.headers.get('Retry-After')).toMatch(/^\d+$/)
    expect(await rejected.json()).toMatchObject({ code: 'ENCRYPTION_UNAVAILABLE' })
    expect(await countPeople(outage.orm)).toBe(before)

    vault?.setMode('up')
    const recovered = await startAppProcess()
    await recovered.kms.createTenantDek(scope.tenantId)
    const created = await POST(createRequest({ firstName: 'Rita', lastName: 'Recovered', displayName: `Rita Recovered ${mode}` }))
    expect(created.status).toBe(201)
    const { id } = (await created.json()) as { id: string }
    const [row] = await recovered.orm.em.getConnection().execute('select display_name from customer_entities where id = ?', [id])
    const vaultKey = vault?.keyFor(scope.tenantId)
    expect(row.display_name).not.toBe(`Rita Recovered ${mode}`)
    expect(vaultKey && decryptEntityFieldWithAesGcm(row.display_name, vaultKey, {
      tenantId: scope.tenantId, entityId: 'customers:customer_entity', field: 'display_name', recordId: id,
    })).toBe(`Rita Recovered ${mode}`)
  }, 60_000)

  it.each<FakeVaultMode>(['hang', '5xx'])('fails a cold detail read with EncryptionUnavailableError while Vault is %s, never returning ciphertext (F1)', async (mode) => {
    vault?.setMode('up')
    const seeded = await startAppProcess()
    await seeded.kms.createTenantDek(scope.tenantId)
    const created = await POST(createRequest({ firstName: 'Cora', lastName: 'Cold', displayName: `Cora Cold ${mode}` }))
    expect(created.status).toBe(201)
    const { id } = (await created.json()) as { id: string }

    vault?.setMode(mode)
    const outage = await startAppProcess()
    const readDuringOutage = () => findOneWithDecryption(
      outage.orm.em.fork(),
      customerEntities.CustomerEntity,
      { id },
      undefined,
      scope,
    )

    await expect(readDuringOutage()).rejects.toBeInstanceOf(EncryptionUnavailableError)
    const kept = await runWithSealedReadsKept(readDuringOutage)
    expect(isEncryptedPayloadShape(kept?.displayName)).toBe(true)

    vault?.setMode('up')
    const recovered = await startAppProcess()
    const read = await findOneWithDecryption(recovered.orm.em.fork(), customerEntities.CustomerEntity, { id }, undefined, scope)
    expect(read?.displayName).toBe(`Cora Cold ${mode}`)
  }, 60_000)
})
