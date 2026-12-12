import { randomUUID } from 'node:crypto'
import { EntitySchema, MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import { Client } from 'pg'
import { ApiKey } from '../data/entities'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { getSharedApiKeyAuthCache } from '@open-mercato/shared/lib/auth/apiKeyAuthCache'

let mockRequestManager: EntityManager
const mockFindApiKeyBySecret = jest.fn()

jest.mock('next/headers.js', () => ({ cookies: async () => ({ get: () => undefined }) }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: (name: string) => name === 'em' ? mockRequestManager : undefined }),
}))
jest.mock('../services/apiKeyService', () => ({
  findApiKeyBySecret: (...args: unknown[]) => mockFindApiKeyBySecret(...args),
}))

class PendingWrite {
  id!: string
  value!: string
}

const pendingWriteSchema = new EntitySchema({
  class: PendingWrite,
  tableName: 'api_key_auth_pending_writes',
  properties: { id: { type: 'uuid', primary: true }, value: { type: 'string' } },
})

const describePostgres = process.env.OM_API_KEY_AUTH_PG_INTEGRATION === '1' ? describe : describe.skip

describePostgres('API-key authentication last-used PostgreSQL writes', () => {
  const schema = `api_key_auth_${randomUUID().replaceAll('-', '')}`
  let orm: MikroORM<PostgreSqlDriver> | undefined
  let administrator: Client | undefined
  let schemaCreated = false

  const database = () => {
    if (!orm) throw new Error('[internal] PostgreSQL fixture is not initialized')
    return orm
  }

  beforeAll(async () => {
    const databaseUrl = process.env.DATABASE_URL
    if (!databaseUrl) throw new Error('[internal] Explicit disposable DATABASE_URL is required')
    administrator = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5_000 })
    await administrator.connect()
    await administrator.query(`create schema "${schema}"`)
    schemaCreated = true
    orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      entities: [ApiKey, Tenant, Organization, pendingWriteSchema],
      clientUrl: databaseUrl,
      schema,
      pool: { min: 0, max: 3 },
      driverOptions: { options: `-c search_path=${schema},public` },
    })
    await orm.schema.create()
  }, 30_000)

  beforeEach(() => {
    getSharedApiKeyAuthCache().clear()
    mockFindApiKeyBySecret.mockReset()
  })

  afterAll(async () => {
    try {
      await orm?.close(true)
      if (schemaCreated) await administrator?.query(`drop schema "${schema}" cascade`)
    } finally {
      await administrator?.end()
    }
  })

  async function fixture(organizationBound: boolean) {
    const manager = database().em.fork()
    const tenant = manager.create(Tenant, { id: randomUUID(), name: 'API-key auth test tenant', isActive: true, createdAt: new Date(), updatedAt: new Date() })
    const organization = manager.create(Organization, {
      id: randomUUID(), tenant, name: 'API-key auth test organization', isActive: true, createdAt: new Date(), updatedAt: new Date(),
    })
    const key = manager.create(ApiKey, {
      name: 'API-key auth timestamp fixture', tenantId: tenant.id, organizationId: organizationBound ? organization.id : null,
      keyHash: 'secret-verification-is-isolated', keyPrefix: randomUUID(), rolesJson: [], createdBy: null,
      lastUsedAt: null, deletedAt: null, createdAt: new Date(),
    })
    const pending = manager.create(PendingWrite, { id: randomUUID(), value: 'Committed value' })
    manager.persist([tenant, organization, key, pending])
    await manager.flush()
    mockRequestManager = database().em.fork()
    const dirty = await mockRequestManager.findOneOrFail(PendingWrite, { id: pending.id })
    dirty.value = 'Pending unrelated value'
    mockFindApiKeyBySecret.mockImplementation(async (requestManager: EntityManager) => requestManager.findOne(ApiKey, { id: key.id, deletedAt: null }))
    return { key, pending, tenant, organization }
  }

  const authenticate = () => getAuthFromRequest(new Request('http://localhost/api/auth-test', { headers: { 'x-api-key': randomUUID() } }))

  it.each([false, true])('persists lastUsedAt without committing unrelated pending writes (organizationBound=%s)', async (organizationBound) => {
    const { key, pending } = await fixture(organizationBound)
    const before = Date.now()

    await expect(authenticate()).resolves.toMatchObject({ keyId: key.id })

    const observer = database().em.fork()
    const persistedKey = await observer.findOneOrFail(ApiKey, { id: key.id })
    expect(persistedKey.lastUsedAt).toBeInstanceOf(Date)
    expect(persistedKey.lastUsedAt!.getTime()).toBeGreaterThanOrEqual(before)
    expect((await observer.findOneOrFail(PendingWrite, { id: pending.id })).value).toBe('Committed value')
    await mockRequestManager.flush()
    expect((await database().em.fork().findOneOrFail(PendingWrite, { id: pending.id })).value).toBe('Pending unrelated value')
  })

  it.each(['deletedAt', 'tenantId', 'organizationId'] as const)('does not stamp a row whose %s changes after lookup', async (field) => {
    const { key, pending } = await fixture(true)
    mockFindApiKeyBySecret.mockImplementation(async (requestManager: EntityManager) => {
      const record = await requestManager.findOneOrFail(ApiKey, { id: key.id, deletedAt: null })
      await database().em.fork().nativeUpdate(ApiKey, { id: key.id }, field === 'deletedAt'
        ? { deletedAt: new Date() }
        : { [field]: randomUUID() })
      return record
    })

    await authenticate()

    const observer = database().em.fork()
    expect((await observer.findOneOrFail(ApiKey, { id: key.id })).lastUsedAt).toBeNull()
    expect((await observer.findOneOrFail(PendingWrite, { id: pending.id })).value).toBe('Committed value')
  })
})
