/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { MikroORM, type PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'
import { decryptCustomFieldValue } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import {
  defineKmsDriver,
  defineKmsDriverRegistration,
  prepareKmsDriver,
  resetKmsDriverStateForTests,
  setKmsDriverRegistrations,
  type KmsDriverDefinition,
} from '@open-mercato/shared/lib/encryption/kms-driver'
import type { TenantDek } from '@open-mercato/shared/lib/encryption/kms'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { registerTenantEncryptionSubscriber } from '@open-mercato/shared/lib/encryption/subscriber'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { CustomEntity, CustomFieldDef, CustomFieldValue, EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import * as customerEntities from '../../../data/entities'
import { CUSTOMER_ENTITY_ID, PERSON_ENTITY_ID } from '../../../lib/customFieldRouting'
import '../../../commands/people'
import { BasicQueryEngine } from '@open-mercato/shared/lib/query/engine'
import { GET, POST, PUT } from '../route'
import { GET as GET_DETAIL } from '../[id]/route'

const mockResolve = jest.fn()
let mockServices: Record<string, unknown> = {}
const mockHasRegistration = (name: string) => Object.hasOwn(mockServices, name)
const mockActor = { sub: randomUUID(), tenantId: randomUUID(), orgId: randomUUID(), roles: ['admin'] }

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: mockResolve, hasRegistration: mockHasRegistration }),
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

describeWithPostgres('people CRUD with an unavailable custom-field encryption key', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver>

  beforeAll(async () => {
    jest.replaceProperty(process, 'env', { ...process.env, TENANT_DATA_ENCRYPTION: 'yes', VAULT_ADDR: 'http://vault.invalid:8200', TENANT_DATA_ENCRYPTION_FALLBACK_KEY: '' })
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: 'customer_test', POSTGRES_USER: 'customer_test', POSTGRES_PASSWORD: 'customer_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      entities: [...Object.values(customerEntities), Organization, Tenant, CustomEntity, CustomFieldDef, CustomFieldValue, EncryptionMap],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'customer_test',
      user: 'customer_test',
      password: 'customer_test',
    })
    await orm.schema.create()
    const em = orm.em.fork()
    const tenant = em.create(Tenant, { id: mockActor.tenantId, name: 'Encryption test tenant' })
    em.create(Organization, { id: mockActor.orgId, tenant, name: 'Encryption test organization' })
    await em.flush()
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
      jest.restoreAllMocks()
    }
  })

  it('rolls back rejected POST and PUT and commits each retry after key recovery', async () => {
    const scope = { tenantId: mockActor.tenantId, organizationId: mockActor.orgId }
    const em = orm.em.fork()
    em.create(CustomFieldDef, { ...scope, entityId: CUSTOMER_ENTITY_ID, key: 'reference', kind: 'text' })
    em.create(CustomFieldDef, { ...scope, entityId: PERSON_ENTITY_ID, key: 'protected', kind: 'text', configJson: { encrypted: true } })
    em.create(EncryptionMap, { ...scope, entityId: CUSTOMER_ENTITY_ID, fieldsJson: [{ field: 'display_name' }], isActive: true })
    await em.flush()
    const key = Buffer.alloc(32, 3).toString('base64')
    const getDek = jest.fn()
    const encryption = new TenantDataEncryptionService(em, {
      kms: { getTenantDek: getDek, createTenantDek: getDek, isHealthy: () => true },
    })
    const bus = { emitEvent: jest.fn(async () => undefined) }
    const commandBus = new CommandBus()
    const dataEngine = new DefaultDataEngine(em, { resolve: mockResolve, hasRegistration: mockHasRegistration } as unknown as AwilixContainer)
    const markChange = jest.spyOn(dataEngine, 'markOrmEntityChange')
    const queryEngine = new BasicQueryEngine(em, () => em.getKysely(), () => encryption)
    mockServices = {
      em: em,
      dataEngine: dataEngine,
      tenantEncryptionService: encryption,
      eventBus: bus,
      crudMutationGuardService: null,
      rbacService: { userHasAllFeatures: async () => true },
      commandBus: commandBus,
      queryEngine: queryEngine,
      accessScopeQueryHook: null,
      accessScopeFieldHook: null,
    }
    mockResolve.mockImplementation((name: string) => {
      if (!Object.hasOwn(mockServices, name)) throw new Error(`[internal] unexpected resolve(${name})`)
      return mockServices[name]
    })

    const getPeople = async () => (await orm.em.fork().find(customerEntities.CustomerEntity, scope))
      .map(({ id, displayName, updatedAt }) => ({ id, displayName, updatedAt }))
    const getProfiles = async () => (await orm.em.fork().find(customerEntities.CustomerPersonProfile, scope))
      .map(({ id, department, updatedAt }) => ({ id, department, updatedAt }))
    const getFields = () => orm.em.fork().find(CustomFieldValue, scope, { orderBy: { fieldKey: 'asc' } })
    const request = (method: 'POST' | 'PUT', body: Record<string, unknown>) => new Request('http://localhost/api/customers/people', {
      method,
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    })
    const rejectKey = () => {
      encryption.invalidateDek(scope.tenantId)
      getDek.mockRejectedValue(new Error('[internal] key service unavailable'))
    }
    const restoreKey = () => getDek.mockResolvedValue({ tenantId: scope.tenantId, key, fetchedAt: Date.now() })
    const create = { firstName: 'Ada', lastName: 'Example', cf_reference: 'original', cf_protected: 'initial' }

    rejectKey()
    process.env.VAULT_TOKEN = 'retry-after-token'
    const rejectedCreate = await POST(request('POST', create))
    delete process.env.VAULT_TOKEN
    expect(rejectedCreate.status).toBe(503)
    expect(rejectedCreate.headers.get('Retry-After')).toMatch(/^\d+$/)
    expect(await rejectedCreate.json()).toMatchObject({ code: 'ENCRYPTION_UNAVAILABLE' })
    expect(await getPeople()).toHaveLength(0)
    expect(await getProfiles()).toHaveLength(0)
    expect(await getFields()).toHaveLength(0)
    expect(markChange).not.toHaveBeenCalled()
    expect(bus.emitEvent).not.toHaveBeenCalled()

    restoreKey()
    const created = await POST(request('POST', create))
    expect(created.status).toBe(201)
    const { id, personId } = (await created.json()) as { id: string; personId: string }
    expect(bus.emitEvent).toHaveBeenCalledWith('customers.customer_person_profile.updated', { id: personId, ...scope }, expect.any(Object))
    expect(await getPeople()).toHaveLength(1)
    expect(await getProfiles()).toHaveLength(1)
    const beforePeople = await getPeople()
    const beforeProfiles = await getProfiles()
    const before = await getFields()
    expect(before).toHaveLength(2)
    expect(before[0]?.valueText).not.toBe('initial')
    expect(await decryptCustomFieldValue(before[0]?.valueText, scope.tenantId, encryption)).toBe('initial')
    expect(before[1]?.valueText).toBe('original')
    markChange.mockClear()
    bus.emitEvent.mockClear()

    const update = { id, displayName: 'Ada Updated', department: 'Engineering', cf_reference: 'updated', cf_protected: 'replacement' }
    rejectKey()
    const rejectedUpdate = await PUT(request('PUT', update))
    expect(rejectedUpdate.status).toBe(503)
    expect(await rejectedUpdate.json()).toMatchObject({ code: 'ENCRYPTION_UNAVAILABLE' })
    expect(await getPeople()).toEqual(beforePeople)
    expect(await getProfiles()).toEqual(beforeProfiles)
    expect(await getFields()).toEqual(before)
    expect(markChange).not.toHaveBeenCalled()
    expect(bus.emitEvent).not.toHaveBeenCalled()

    restoreKey()
    const updated = await PUT(request('PUT', update))
    expect(updated.status).toBe(200)
    expect(await getPeople()).toEqual([expect.objectContaining({ displayName: 'Ada Updated' })])
    expect(await getProfiles()).toEqual([expect.objectContaining({ department: 'Engineering' })])
    const after = await getFields()
    expect(after).toHaveLength(2)
    expect(after[0]?.valueText).not.toBe(before[0]?.valueText)
    expect(after[0]?.valueText).not.toBe('replacement')
    expect(await decryptCustomFieldValue(after[0]?.valueText, scope.tenantId, encryption)).toBe('replacement')
    expect(after[1]?.valueText).toBe('updated')

    rejectKey()
    const rejectedList = await GET(new Request('http://localhost/api/customers/people?page=1&pageSize=10'))
    expect(rejectedList.status).toBe(503)
    const rejectedListBody = await rejectedList.json()
    expect(rejectedListBody).toMatchObject({ code: 'ENCRYPTION_UNAVAILABLE' })
    expect(JSON.stringify(rejectedListBody)).not.toContain(':v1')

    restoreKey()
    const listed = await GET(new Request('http://localhost/api/customers/people?page=1&pageSize=10'))
    expect(listed.status).toBe(200)
    const { items } = (await listed.json()) as { items: Array<{ display_name?: string; displayName?: string }> }
    expect(items).toEqual([expect.objectContaining({ display_name: 'Ada Updated' })])
  })
  it('answers 503 ENCRYPTION_UNAVAILABLE with no ciphertext for detail and list reads of a cold tenant under a selected driver (D27, D32)', async () => {
    mockActor.tenantId = randomUUID()
    mockActor.orgId = randomUUID()
    const scope = { tenantId: mockActor.tenantId, organizationId: mockActor.orgId }
    const key = Buffer.alloc(32, 9).toString('base64')
    let driverDown = false
    const driverService = {
      isHealthy: () => true,
      getTenantDek: async (tenantId: string): Promise<TenantDek | null> => {
        if (driverDown) throw new Error('[internal] stub driver dependency is down')
        return { tenantId, key, fetchedAt: Date.now() }
      },
      createTenantDek: async (tenantId: string): Promise<TenantDek | null> => {
        if (driverDown) throw new Error('[internal] stub driver dependency is down')
        return { tenantId, key, fetchedAt: Date.now() }
      },
    }
    const definition = defineKmsDriver({
      contractVersion: 1,
      id: 'test/stub',
      edition: 'oss',
      settingsSchema: z.object({}).strict(),
      create: async () => ({ service: driverService, probe: async () => undefined, close: async () => undefined }),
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
    try {
      await prepareKmsDriver()
      registerEntityIds({ customers: { customer_entity: CUSTOMER_ENTITY_ID } } as never)
      registerTenantEncryptionSubscriber(orm.em, new TenantDataEncryptionService(orm.em))
      const em = orm.em.fork()
      const tenant = em.create(Tenant, { id: scope.tenantId, name: 'Driver test tenant' })
      em.create(Organization, { id: scope.organizationId, tenant, name: 'Driver test organization' })
      em.create(EncryptionMap, { ...scope, entityId: CUSTOMER_ENTITY_ID, fieldsJson: [{ field: 'display_name' }], isActive: true })
      await em.flush()
      const encryption = new TenantDataEncryptionService(em)
      const commandBus = new CommandBus()
      const dataEngine = new DefaultDataEngine(em, { resolve: mockResolve, hasRegistration: mockHasRegistration } as unknown as AwilixContainer)
      const queryEngine = new BasicQueryEngine(em, () => em.getKysely(), () => encryption)
      mockServices = {
        em: em,
        dataEngine: dataEngine,
        tenantEncryptionService: encryption,
        eventBus: { emitEvent: async () => undefined },
        crudMutationGuardService: null,
        rbacService: { userHasAllFeatures: async () => true },
        commandBus: commandBus,
        queryEngine: queryEngine,
        accessScopeQueryHook: null,
        accessScopeFieldHook: null,
      }
      mockResolve.mockImplementation((name: string) => {
        if (!Object.hasOwn(mockServices, name)) throw new Error(`[internal] unexpected resolve(${name})`)
        return mockServices[name]
      })

      const created = await POST(new Request('http://localhost/api/customers/people', {
        method: 'POST',
        body: JSON.stringify({ firstName: 'Grace', lastName: 'Driver' }),
        headers: { 'content-type': 'application/json' },
      }))
      expect(created.status).toBe(201)
      const { id } = (await created.json()) as { id: string }
      const [stored] = await orm.em.getConnection().execute('select display_name from customer_entities where id = ?', [id])
      expect(stored.display_name).not.toBe('Grace Driver')
      const ciphertext = String(stored.display_name)

      driverDown = true
      encryption.invalidateDek(scope.tenantId)
      em.clear()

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
    } finally {
      delete process.env.OM_KMS_DRIVER
      await resetKmsDriverStateForTests()
    }
  })
})
