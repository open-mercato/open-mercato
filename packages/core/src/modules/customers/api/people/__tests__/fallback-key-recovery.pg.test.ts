/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM, type PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'
import { decryptEntityFieldWithAesGcm, decryptWithAesGcm, isEncryptedPayloadShape, type AesGcmAadContext } from '@open-mercato/shared/lib/encryption/aes'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { createDerivedKeyKmsService, createKmsService, type KmsService, resetKmsServiceForTests } from '@open-mercato/shared/lib/encryption/kms'
import { registerTenantEncryptionSubscriber } from '@open-mercato/shared/lib/encryption/subscriber'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { CommunicationChannel } from '@open-mercato/core/modules/communication_channels/data/entities'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { CustomEntity, CustomFieldDef, CustomFieldValue, EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import * as customerEntities from '../../../data/entities'
import { defaultEncryptionMaps } from '../../../encryption'
import { PERSON_ENTITY_ID } from '../../../lib/customFieldRouting'
import '../../../commands/people'
import { GET } from '../[id]/route'
import { POST, PUT } from '../route'
import { startFakeVault, type FakeVault } from '../../../../../__tests__/support/fake-vault'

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

const FALLBACK_SECRET = 'fallback-key-recovery-pg-secret'
const VAULT_REQUEST_TIMEOUT_MS = 200
const VAULT_RECOVERY_COOLDOWN_MS = 2_000
const ENCRYPTED_ENTITY_IDS = ['customers:customer_entity', 'customers:customer_person_profile']

type SealedUnder = 'vault' | 'derived' | 'plaintext' | 'unknown'

describeWithPostgres('people writes during a Vault+fallback outage (Phase 3: no derived-key writes)', () => {
  const scope = { tenantId: mockActor.tenantId, organizationId: mockActor.orgId }
  const processes: MikroORM<PostgreSqlDriver>[] = []
  let postgres: StartedTestContainer | undefined
  let vault: FakeVault | undefined
  let ormConfig: Parameters<typeof MikroORM.init>[0]
  let derivedKey: string

  beforeAll(async () => {
    vault = await startFakeVault()
    jest.replaceProperty(process, 'env', {
      ...process.env,
      TENANT_DATA_ENCRYPTION: 'yes',
      VAULT_ADDR: vault.url,
      VAULT_TOKEN: vault.token,
      TENANT_DATA_ENCRYPTION_FALLBACK_KEY: FALLBACK_SECRET,
      VAULT_REQUEST_TIMEOUT_MS: String(VAULT_REQUEST_TIMEOUT_MS),
      VAULT_RECOVERY_COOLDOWN_MS: String(VAULT_RECOVERY_COOLDOWN_MS),
    })
    registerEntityIds({
      customers: {
        customer_entity: 'customers:customer_entity',
        customer_person_profile: 'customers:customer_person_profile',
      },
    } as never)
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: 'fallback_test', POSTGRES_USER: 'fallback_test', POSTGRES_PASSWORD: 'fallback_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    ormConfig = {
      entities: [...Object.values(customerEntities), CustomEntity, CustomFieldDef, CustomFieldValue, EncryptionMap, User, CommunicationChannel, Tenant, Organization],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'fallback_test',
      user: 'fallback_test',
      password: 'fallback_test',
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
    em.create(CustomFieldDef, { ...scope, entityId: PERSON_ENTITY_ID, key: 'protected', kind: 'text', configJson: { encrypted: true } })
    await em.flush()
    const derived = await createDerivedKeyKmsService(FALLBACK_SECRET).getTenantDek(scope.tenantId)
    if (!derived) throw new Error('[internal] derived key fixture missing')
    derivedKey = derived.key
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

  async function startAppProcess(options: { kms?: KmsService } = {}) {
    resetKmsServiceForTests()
    const orm: MikroORM<PostgreSqlDriver> = await MikroORM.init(ormConfig)
    processes.push(orm)
    const kms = options.kms ?? createKmsService()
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
            case 'rbacService': return {
              userHasAllFeatures: async () => true,
              getGrantedFeatures: async () => ['customers.people.view'],
            }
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

  type AppProcess = Awaited<ReturnType<typeof startAppProcess>>

  async function readPersonDetail(id: string) {
    const response = await GET(new Request(`http://localhost/api/customers/people/${id}`), { params: { id } })
    expect(response.status).toBe(200)
    const { person, profile, customFields } = await response.json() as {
      person: { displayName: string; primaryEmail: string }
      profile: { firstName: string }
      customFields: { protected?: string }
    }
    return {
      displayName: person.displayName,
      primaryEmail: person.primaryEmail,
      firstName: profile.firstName,
      protected: customFields.protected,
    }
  }

  function sealedUnder(value: unknown, aadContext?: AesGcmAadContext): SealedUnder {
    if (!isEncryptedPayloadShape(value)) return 'plaintext'
    const open = (key: string) => aadContext
      ? decryptEntityFieldWithAesGcm(value, key, aadContext)
      : decryptWithAesGcm(value, key)
    const vaultKey = vault?.keyFor(scope.tenantId)
    if (vaultKey && open(vaultKey) !== null) return 'vault'
    if (open(derivedKey) !== null) return 'derived'
    return 'unknown'
  }

  async function storedSealing({ orm }: AppProcess, id: string) {
    const connection = orm.em.getConnection()
    const [entity] = await connection.execute('select display_name, primary_email from customer_entities where id = ?', [id])
    const [profile] = await connection.execute('select id, first_name from customer_people where entity_id = ?', [id])
    const [field] = await connection.execute(
      'select value_text from custom_field_values where record_id = ? and field_key = ?',
      [profile.id, 'protected'],
    )
    return {
      displayName: sealedUnder(entity.display_name, { tenantId: scope.tenantId, entityId: 'customers:customer_entity', field: 'display_name', recordId: id }),
      primaryEmail: sealedUnder(entity.primary_email, { tenantId: scope.tenantId, entityId: 'customers:customer_entity', field: 'primary_email', recordId: id }),
      firstName: sealedUnder(profile.first_name, { tenantId: scope.tenantId, entityId: 'customers:customer_person_profile', field: 'first_name', recordId: String(profile.id) }),
      protected: sealedUnder(field?.value_text),
    }
  }

  const request = (method: 'POST' | 'PUT', body: Record<string, unknown>) => new Request('http://localhost/api/customers/people', {
    method,
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  })

  async function createPerson(body: Record<string, unknown>): Promise<string> {
    const response = await POST(request('POST', body))
    expect(response.status).toBe(201)
    const { id } = (await response.json()) as { id: string }
    return id
  }

  async function postStatus(body: Record<string, unknown>): Promise<number> {
    try {
      return (await POST(request('POST', body))).status
    } catch (err) {
      if (err instanceof EncryptionUnavailableError) return err.status
      throw err
    }
  }

  async function countPeople({ orm }: AppProcess): Promise<number> {
    const [row] = await orm.em.getConnection().execute('select count(*)::int as count from customer_entities')
    return Number(row.count)
  }

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  it('refuses a write with 503 during the outage, stores no derived-sealed row, and seals with the Vault key after recovery without a restart (#11704)', async () => {
    const beforeOutage = await startAppProcess()
    const controlId = await createPerson({
      firstName: 'Vera', lastName: 'Control', displayName: 'Vera Control', primaryEmail: 'vera@example.com', cf_protected: 'control secret',
    })
    expect(vault?.keyFor(scope.tenantId)).toEqual(expect.any(String))
    expect(await storedSealing(beforeOutage, controlId)).toEqual({
      displayName: 'vault', primaryEmail: 'vault', firstName: 'vault', protected: 'vault',
    })

    vault?.setMode('hang')
    const duringOutage = await startAppProcess()
    const rowsBefore = await countPeople(duringOutage)
    expect(await postStatus({
      firstName: 'Bravo', lastName: 'Outage', displayName: 'Bravo Outage', primaryEmail: 'bravo@example.com', cf_protected: 'outage secret',
    })).toBe(503)
    expect(await countPeople(duringOutage)).toBe(rowsBefore)

    vault?.setMode('up')
    await sleep(VAULT_RECOVERY_COOLDOWN_MS + 200)
    const recoveredId = await createPerson({
      firstName: 'Charlie', lastName: 'Recovered', displayName: 'Charlie Recovered', primaryEmail: 'charlie@example.com', cf_protected: 'recovered secret',
    })
    expect(await storedSealing(duringOutage, recoveredId)).toEqual({
      displayName: 'vault', primaryEmail: 'vault', firstName: 'vault', protected: 'vault',
    })
  }, 60_000)

  it('reads values a pre-Phase-3 process sealed with the derived key, without waiting on a hung Vault per read, and re-seals them with the Vault key on an unrelated edit', async () => {
    await startAppProcess({ kms: createDerivedKeyKmsService(FALLBACK_SECRET) })
    const legacyId = await createPerson({
      firstName: 'Delta', lastName: 'Legacy', displayName: 'Delta Legacy', primaryEmail: 'delta@example.com', cf_protected: 'legacy secret',
    })
    const controlId = await createPerson({
      firstName: 'Echo', lastName: 'Control', displayName: 'Echo Control', primaryEmail: 'echo@example.com', cf_protected: 'control secret',
    })
    await startAppProcess()
    expect(await readPersonDetail(controlId)).toMatchObject({ displayName: 'Echo Control' })
    await PUT(request('PUT', {
      id: controlId,
      displayName: 'Echo Control Vault',
      firstName: 'Echo Vault',
      cf_protected: 'control secret vault',
    }))

    vault?.setMode('hang')
    const duringOutage = await startAppProcess()
    expect(await storedSealing(duringOutage, legacyId)).toEqual({
      displayName: 'derived', primaryEmail: 'derived', firstName: 'derived', protected: 'derived',
    })
    const requestsBeforeReads = vault?.requestCount() ?? 0
    for (let read = 0; read < 6; read += 1) {
      expect(await readPersonDetail(legacyId)).toEqual({
        displayName: 'Delta Legacy', primaryEmail: 'delta@example.com', firstName: 'Delta', protected: 'legacy secret',
      })
      await expect(GET(new Request(`http://localhost/api/customers/people/${controlId}`), { params: { id: controlId } }))
        .rejects.toBeInstanceOf(EncryptionUnavailableError)
    }
    expect((vault?.requestCount() ?? 0) - requestsBeforeReads).toBeLessThanOrEqual(1)

    const rejected = await PUT(request('PUT', { id: controlId, primaryEmail: null, cf_protected: null }))
    expect(rejected.status).toBe(503)
    await expect(rejected.json()).resolves.toMatchObject({ code: 'ENCRYPTION_UNAVAILABLE' })
    expect(await storedSealing(duringOutage, controlId)).toEqual({
      displayName: 'vault', primaryEmail: 'vault', firstName: 'vault', protected: 'vault',
    })

    vault?.setMode('up')
    const afterRecovery = await startAppProcess()
    const updated = await PUT(request('PUT', { id: legacyId, source: 'referral' }))
    expect(updated.status).toBe(200)
    expect(await storedSealing(afterRecovery, legacyId)).toMatchObject({ displayName: 'vault', primaryEmail: 'vault' })
    expect(await readPersonDetail(legacyId)).toEqual({
      displayName: 'Delta Legacy', primaryEmail: 'delta@example.com', firstName: 'Delta', protected: 'legacy secret',
    })
  }, 60_000)
})
