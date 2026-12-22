/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { MikroORM, PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'
import { decryptWithAesGcm, isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { encryptIndexDocForStorage } from '@open-mercato/shared/lib/encryption/indexDoc'
import { createKmsService } from '@open-mercato/shared/lib/encryption/kms'
import { registerTenantEncryptionSubscriber } from '@open-mercato/shared/lib/encryption/subscriber'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { CustomEntity, CustomFieldDef, CustomFieldValue, EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import * as customerEntities from '../../../data/entities'
import { defaultEncryptionMaps } from '../../../encryption'
import '../../../commands/people'
import { POST, PUT } from '../route'

type RequestContainer = { resolve: (name: string) => unknown }
type FakeVaultMode = 'up' | '5xx' | '403' | 'hang'

type FakeVault = {
  url: string
  token: string
  setMode: (mode: FakeVaultMode) => void
  keyFor: (tenantId: string) => string | undefined
  close: () => Promise<void>
}

async function startFakeVault(): Promise<FakeVault> {
  const token = 'test-vault-token'
  const keys = new Map<string, string>()
  let mode: FakeVaultMode = 'up'
  const hangingResponses = new Set<ServerResponse>()

  const readJson = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    if (!chunks.length) return {}
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
  }

  const server: Server = createServer(async (req, res) => {
    if (mode === 'hang') {
      hangingResponses.add(res)
      res.on('close', () => hangingResponses.delete(res))
      return
    }
    if (mode === '5xx') {
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ errors: ['vault sealed'] }))
      return
    }
    if (mode === '403') {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ errors: ['permission denied'] }))
      return
    }
    const urlPath = req.url ?? ''
    const match = urlPath.match(/tenant_key_([^/?]+)$/)
    const tenantId = match?.[1]
    if (!tenantId) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ errors: [] }))
      return
    }
    if (req.method === 'GET') {
      const existing = keys.get(tenantId)
      if (!existing) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ errors: [] }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: { data: { key: existing, version: 1 } } }))
      return
    }
    if (req.method === 'POST') {
      const body = await readJson(req)
      const dataField = body.data as Record<string, unknown> | undefined
      const optionsField = body.options as Record<string, unknown> | undefined
      const incomingKey = dataField?.key
      if (typeof incomingKey !== 'string' || !incomingKey.length) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ errors: ['missing key'] }))
        return
      }
      if (optionsField?.cas === 0 && keys.has(tenantId)) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ errors: ['check-and-set parameter did not match the current version'] }))
        return
      }
      keys.set(tenantId, incomingKey)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: { version: 1 } }))
      return
    }
    res.writeHead(405)
    res.end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as AddressInfo

  return {
    url: `http://127.0.0.1:${port}`,
    token,
    setMode(next) {
      mode = next
      if (next !== 'hang') {
        for (const res of hangingResponses) res.destroy()
        hangingResponses.clear()
      }
    },
    keyFor: (tenantId) => keys.get(tenantId),
    close: async () => {
      for (const res of hangingResponses) res.destroy()
      hangingResponses.clear()
      server.closeAllConnections?.()
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
    },
  }
}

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

describeWithPostgres('people create/update and indexDoc fail closed during Vault outage on PostgreSQL (#2241)', () => {
  const scope = { tenantId: mockActor.tenantId, organizationId: mockActor.orgId }
  const processes: MikroORM<PostgreSqlDriver>[] = []
  let postgres: StartedTestContainer | undefined
  let externalAdminUrl: string | undefined
  let externalTempDb: string | undefined
  let vault: FakeVault | undefined
  let ormConfig: Parameters<typeof MikroORM.init<PostgreSqlDriver>>[0]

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
    delete env.ALLOW_DERIVED_KMS_FALLBACK
    jest.replaceProperty(process, 'env', env)

    registerEntityIds({
      customers: {
        customer_entity: 'customers:customer_entity',
        customer_person_profile: 'customers:customer_person_profile',
      },
    } as never)

    const pgTestUrl = process.env.OM_PG_TEST_URL
    if (pgTestUrl) {
      const parsed = new URL(pgTestUrl)
      const tempDb = `kms_outage_${randomUUID().replace(/-/g, '').slice(0, 12)}`
      const { Client } = await import('pg')
      const admin = new Client({ connectionString: pgTestUrl })
      await admin.connect()
      try {
        await admin.query(`CREATE DATABASE "${tempDb}"`)
      } finally {
        await admin.end()
      }
      externalAdminUrl = pgTestUrl
      externalTempDb = tempDb
      ormConfig = {
        driver: PostgreSqlDriver,
        entities: [...Object.values(customerEntities), CustomEntity, CustomFieldDef, CustomFieldValue, EncryptionMap],
        host: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 5432,
        dbName: tempDb,
        user: decodeURIComponent(parsed.username),
        password: decodeURIComponent(parsed.password),
      }
    } else {
      const { GenericContainer, Wait } = await import('testcontainers')
      postgres = await new GenericContainer('postgres:16-alpine')
        .withEnvironment({ POSTGRES_DB: 'kms_outage_test', POSTGRES_USER: 'kms_outage_test', POSTGRES_PASSWORD: 'kms_outage_test' })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
        .start()

      ormConfig = {
        driver: PostgreSqlDriver,
        entities: [...Object.values(customerEntities), CustomEntity, CustomFieldDef, CustomFieldValue, EncryptionMap],
        host: postgres.getHost(),
        port: postgres.getMappedPort(5432),
        dbName: 'kms_outage_test',
        user: 'kms_outage_test',
        password: 'kms_outage_test',
      }
    }

    const schemaOrm = await MikroORM.init<PostgreSqlDriver>(ormConfig)
    processes.push(schemaOrm)
    await schemaOrm.schema.create()
    const em = schemaOrm.em.fork()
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
      if (externalAdminUrl && externalTempDb) {
        const { Client } = await import('pg')
        const admin = new Client({ connectionString: externalAdminUrl })
        await admin.connect()
        try {
          await admin.query(`DROP DATABASE IF EXISTS "${externalTempDb}" WITH (FORCE)`)
        } finally {
          await admin.end()
        }
      }
      jest.restoreAllMocks()
    }
  })

  async function startAppProcess() {
    const orm = await MikroORM.init<PostgreSqlDriver>(ormConfig)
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
            case 'commandOptimisticLockGuardService': return null
            case 'actionLogService': return null
            default: throw new Error(`[internal] unexpected resolve(${name})`)
          }
        },
      }
      const dataEngine = new DefaultDataEngine(em, container as unknown as AwilixContainer)
      return container
    }
    return { orm, kms, encryption: processEncryption }
  }

  const createRequest = (body: Record<string, unknown>) => new Request('http://localhost/api/customers/people', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  })

  const updateRequest = (body: Record<string, unknown>) => new Request('http://localhost/api/customers/people', {
    method: 'PUT',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  })

  async function countRows(orm: MikroORM<PostgreSqlDriver>): Promise<{ entities: number; profiles: number }> {
    const [entityRow] = await orm.em.getConnection().execute(
      'select count(*)::int as count from customer_entities where tenant_id = ?',
      [scope.tenantId],
    )
    const [profileRow] = await orm.em.getConnection().execute(
      'select count(*)::int as count from customer_people where tenant_id = ?',
      [scope.tenantId],
    )
    return { entities: Number(entityRow.count), profiles: Number(profileRow.count) }
  }

  async function readRawPerson(orm: MikroORM<PostgreSqlDriver>, id: string): Promise<{
    display_name: string
    first_name: string
    last_name: string
  }> {
    const [row] = await orm.em.getConnection().execute(
      `select e.display_name, p.first_name, p.last_name
         from customer_entities e
         join customer_people p on p.entity_id = e.id
        where e.id = ?`,
      [id],
    )
    return row
  }

  it.each<FakeVaultMode>(['hang', '5xx', '403'])(
    'returns HTTP 503 ENCRYPTION_UNAVAILABLE and rolls back create/update while Vault is %s, then encrypts after recovery',
    async (mode) => {
      // 1. Baseline encrypted save while Vault is healthy.
      vault?.setMode('up')
      const baseline = await startAppProcess()
      const baselineRes = await POST(createRequest({
        firstName: 'Ada',
        lastName: 'Baseline',
        displayName: `Ada Baseline ${mode}`,
      }))
      expect(baselineRes.status).toBe(201)
      const { id: baselineId } = (await baselineRes.json()) as { id: string }
      const vaultKey = vault?.keyFor(scope.tenantId)
      expect(vaultKey).toBeTruthy()
      const baselineRaw = await readRawPerson(baseline.orm, baselineId)
      expect(isEncryptedPayloadShape(baselineRaw.display_name)).toBe(true)
      expect(isEncryptedPayloadShape(baselineRaw.first_name)).toBe(true)
      expect(decryptWithAesGcm(baselineRaw.display_name, vaultKey!)).toBe(`Ada Baseline ${mode}`)
      expect(decryptWithAesGcm(baselineRaw.first_name, vaultKey!)).toBe('Ada')

      // 2. Inject Vault outage on a fresh process (cold DEK cache).
      vault?.setMode(mode)
      const outage = await startAppProcess()
      const countsBefore = await countRows(outage.orm)

      // 2a. Protected create must fail closed with 503 and commit zero rows (no plaintext / no partial profile).
      const rejectedCreate = await POST(createRequest({
        firstName: 'Olga',
        lastName: 'Outage',
        displayName: `Olga Outage ${mode}`,
      }))
      expect(rejectedCreate.status).toBe(503)
      const rejectedCreateBody = await rejectedCreate.json()
      expect(rejectedCreateBody).toMatchObject({ code: 'ENCRYPTION_UNAVAILABLE' })
      expect(typeof rejectedCreateBody.error).toBe('string')
      expect(await countRows(outage.orm)).toEqual(countsBefore)

      // 2b. Protected update must fail closed with 503 and leave prior ciphertext byte-identical.
      const rejectedUpdate = await PUT(updateRequest({
        id: baselineId,
        firstName: 'Tampered',
        lastName: 'Plaintext',
        displayName: `Tampered Plaintext ${mode}`,
      }))
      expect(rejectedUpdate.status).toBe(503)
      const rejectedUpdateBody = await rejectedUpdate.json()
      expect(rejectedUpdateBody).toMatchObject({ code: 'ENCRYPTION_UNAVAILABLE' })
      expect(await readRawPerson(outage.orm, baselineId)).toEqual(baselineRaw)

      // 2c. Index-document persistence must also refuse unprotected plaintext during outage.
      await expect(
        encryptIndexDocForStorage(
          'customers:customer_person_profile',
          { display_name: `Indexed ${mode}`, first_name: 'Olga' },
          scope,
          outage.encryption,
        ),
      ).rejects.toBeInstanceOf(EncryptionUnavailableError)

      // 3. Restore Vault and confirm create, update, and index-doc encryption succeed with ciphertext.
      vault?.setMode('up')
      const recovered = await startAppProcess()

      const recoveredCreate = await POST(createRequest({
        firstName: 'Rita',
        lastName: 'Recovered',
        displayName: `Rita Recovered ${mode}`,
      }))
      expect(recoveredCreate.status).toBe(201)
      const { id: recoveredId } = (await recoveredCreate.json()) as { id: string }
      const recoveredRaw = await readRawPerson(recovered.orm, recoveredId)
      expect(recoveredRaw.display_name).not.toBe(`Rita Recovered ${mode}`)
      expect(isEncryptedPayloadShape(recoveredRaw.display_name)).toBe(true)
      expect(decryptWithAesGcm(recoveredRaw.display_name, vaultKey!)).toBe(`Rita Recovered ${mode}`)

      const recoveredUpdate = await PUT(updateRequest({
        id: baselineId,
        firstName: 'AdaUpdated',
        lastName: 'Recovered',
        displayName: `Ada Updated ${mode}`,
      }))
      expect(recoveredUpdate.status).toBe(200)
      const updatedRaw = await readRawPerson(recovered.orm, baselineId)
      expect(updatedRaw.display_name).not.toBe(`Ada Updated ${mode}`)
      expect(isEncryptedPayloadShape(updatedRaw.display_name)).toBe(true)
      expect(decryptWithAesGcm(updatedRaw.display_name, vaultKey!)).toBe(`Ada Updated ${mode}`)
      expect(decryptWithAesGcm(updatedRaw.first_name, vaultKey!)).toBe('AdaUpdated')

      const encryptedIndexDoc = await encryptIndexDocForStorage(
        'customers:customer_person_profile',
        { display_name: `Indexed ${mode}`, first_name: 'Rita' },
        scope,
        recovered.encryption,
      )
      expect(isEncryptedPayloadShape(encryptedIndexDoc.display_name as string)).toBe(true)
      expect(isEncryptedPayloadShape(encryptedIndexDoc.first_name as string)).toBe(true)
      expect(decryptWithAesGcm(encryptedIndexDoc.display_name as string, vaultKey!)).toBe(`Indexed ${mode}`)
    },
    60_000,
  )
})
