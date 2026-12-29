/** @jest-environment node */
// Opt-in benchmark for persistent cache sealing (#12848), recorded in
// .ai/specs/2026-12-16-persistent-cache-value-sealing.md. It drives the people list route
// against a real Postgres, Redis and HashiCorp Vault dev server (all started here) and prints
// latencies; it asserts correctness only, never a budget. Auth, organization scope and DI are
// mocked as in the other people `.pg` suites. Run:
//   OM_PG_INTEGRATION=1 OM_CACHE_SEALING_BENCHMARK=1 yarn workspace @open-mercato/core jest \
//     --config jest.config.cjs --runInBand src/modules/customers/api/people/__tests__/cache-sealing.benchmark.pg.test.ts
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import Redis from 'ioredis'
import type { StartedTestContainer } from 'testcontainers'
import { createCacheService, runWithCacheTenant, type CacheStrategy } from '@open-mercato/cache'
import { createTenantCacheRecordSealer } from '@open-mercato/shared/lib/cache/tenant-record-sealer'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'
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

type RequestContainer = { resolve: (name: string) => unknown }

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

const describeBenchmark = process.env.OM_PG_INTEGRATION === '1' && process.env.OM_CACHE_SEALING_BENCHMARK === '1'
  ? describe
  : describe.skip

const ENCRYPTED_ENTITY_IDS = ['customers:customer_entity', 'customers:customer_person_profile']
const VAULT_TOKEN = 'sealing-benchmark-root-token'
const DEK_CACHE_EXPIRY_MS = 15 * 60 * 1000
const ROWS = 50
const LIST_URL = `http://localhost/api/customers/people?page=1&pageSize=${ROWS}`

function percentile(samples: number[], fraction: number): number {
  const sorted = [...samples].sort((left, right) => left - right)
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))]
}

function summarize(samples: number[]) {
  return {
    n: samples.length,
    p50: Number(percentile(samples, 0.5).toFixed(2)),
    p95: Number(percentile(samples, 0.95).toFixed(2)),
  }
}

async function timed(action: () => Promise<unknown>): Promise<number> {
  const startedAt = performance.now()
  await action()
  return performance.now() - startedAt
}

describeBenchmark('persistent cache sealing benchmark: people list route and Vault key resolution', () => {
  const scope = { tenantId: mockActor.tenantId, organizationId: mockActor.orgId }
  const containers: StartedTestContainer[] = []
  let schemaOrm: MikroORM | null = null
  let activeOrm: MikroORM | null = null
  let ormConfig: Parameters<typeof MikroORM.init>[0]
  let redisUrl: string
  let admin: Redis
  let activeCache: CacheStrategy | null = null

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const trackContainer = (started: Promise<StartedTestContainer>) => started.then((container) => {
      containers.push(container)
      return container
    })
    const [postgres, redis, vault] = await Promise.all([
      trackContainer(new GenericContainer('postgres:16-alpine')
        .withEnvironment({ POSTGRES_DB: 'sealing_bench', POSTGRES_USER: 'sealing_bench', POSTGRES_PASSWORD: 'sealing_bench' })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
        .start()),
      trackContainer(new GenericContainer('redis:7-alpine')
        .withExposedPorts(6379)
        .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
        .start()),
      trackContainer(new GenericContainer('hashicorp/vault:1.18')
        .withEnvironment({ VAULT_DEV_ROOT_TOKEN_ID: VAULT_TOKEN, VAULT_DEV_LISTEN_ADDRESS: '0.0.0.0:8200' })
        .withExposedPorts(8200)
        .withWaitStrategy(Wait.forLogMessage('Development mode should NOT be used'))
        .start()),
    ])
    redisUrl = `redis://${redis.getHost()}:${redis.getMappedPort(6379)}/0`
    admin = new Redis(redisUrl, { protocol: 2 })

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TENANT_DATA_ENCRYPTION: 'yes',
      VAULT_ADDR: `http://${vault.getHost()}:${vault.getMappedPort(8200)}`,
      VAULT_TOKEN,
      ENABLE_CRUD_API_CACHE: 'true',
    }
    for (const name of ['TENANT_DATA_ENCRYPTION_FALLBACK_KEY', 'TENANT_DATA_ENCRYPTION_KEY', 'OM_KMS_DRIVER', 'VAULT_KV_PATH', 'VAULT_TOKEN_FILE', 'VAULT_DEK_CACHE_TTL_MS', 'CACHE_COMPRESSION']) {
      delete env[name]
    }
    jest.replaceProperty(process, 'env', env)
    registerEntityIds({
      customers: {
        customer_entity: 'customers:customer_entity',
        customer_person_profile: 'customers:customer_person_profile',
      },
    } as never)

    ormConfig = {
      entities: [...Object.values(customerEntities), Organization, Tenant, CustomEntity, CustomFieldDef, CustomFieldValue, EncryptionMap, User, CommunicationChannel],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'sealing_bench',
      user: 'sealing_bench',
      password: 'sealing_bench',
    }
    schemaOrm = (await MikroORM.init(ormConfig)) as unknown as MikroORM
    await schemaOrm.schema.create()
    const em = schemaOrm.em.fork()
    const tenant = em.create(Tenant, { id: scope.tenantId, name: 'Sealing benchmark tenant' }, { partial: true })
    em.create(Organization, { id: scope.organizationId, tenant, name: 'Sealing benchmark organization' }, { partial: true })
    for (const map of defaultEncryptionMaps.filter((entry) => ENCRYPTED_ENTITY_IDS.includes(entry.entityId))) {
      em.create(EncryptionMap, { ...scope, entityId: map.entityId, fieldsJson: map.fields, isActive: true }, { partial: true })
    }
    await em.flush()

    const seeded = await startAppProcess()
    await seeded.kms.createTenantDek(scope.tenantId)
    for (let index = 0; index < ROWS; index += 1) {
      const created = await POST(new Request('http://localhost/api/customers/people', {
        method: 'POST',
        body: JSON.stringify({
          firstName: 'Sample',
          lastName: `Person ${index}`,
          displayName: `Sample Person ${index}`,
          primaryEmail: `sample.person.${index}@example.invalid`,
          primaryPhone: `+48 600 000 ${String(index).padStart(3, '0')}`,
          jobTitle: 'Procurement specialist',
          description: 'Prefers e-mail contact; follow up after the quarterly review.',
        }),
        headers: { 'content-type': 'application/json' },
      }))
      expect(created.status).toBe(201)
    }
  }, 180_000)

  afterAll(async () => {
    mockRequestContainer = null
    try {
      await Promise.allSettled([
        activeCache?.close?.(),
        admin?.quit(),
        activeOrm?.close(true),
        schemaOrm?.close(true),
      ])
    } finally {
      await Promise.allSettled(containers.map((container) => container.stop()))
      jest.restoreAllMocks()
    }
  })

  function newSealer(orm: MikroORM) {
    // Mirrors createTenantCacheRecordSealerForApp in packages/core/src/bootstrap.ts.
    return createTenantCacheRecordSealer(async () => new TenantDataEncryptionService(orm.em, { kms: createKmsService(), defaultEncryptionMaps: [] }))
  }

  function newCache(orm: MikroORM, mode: 'off' | 'write'): CacheStrategy {
    process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = mode
    return createCacheService({
      strategy: 'redis',
      redisUrl,
      compression: 'off',
      defaultTtl: 3_600_000,
      recordSealer: mode === 'write' ? newSealer(orm) : undefined,
    })
  }

  /** A fresh app process: new ORM, cold KMS and key caches, the request container shape of createRequestContainer. */
  async function startAppProcess() {
    if (activeOrm) {
      const previous = activeOrm
      activeOrm = null
      await previous.close(true)
    }
    TenantDataEncryptionService.resetProcessKeyCachesForTests()
    resetKmsServiceForTests()
    const orm = (await MikroORM.init(ormConfig)) as unknown as MikroORM
    activeOrm = orm
    const kms = createKmsService()
    registerTenantEncryptionSubscriber(orm.em, new TenantDataEncryptionService(orm.em, { kms }))
    const commandBus = new CommandBus()
    mockRequestContainer = () => {
      const em = orm.em.fork({ clear: true, freshEventManager: true, useContext: true })
      const encryption = new TenantDataEncryptionService(em, { kms })
      registerTenantEncryptionSubscriber(em, encryption)
      const queryEngine = new BasicQueryEngine(em, () => em.getKysely(), () => encryption)
      const container: RequestContainer = {
        resolve: (name: string) => {
          switch (name) {
            case 'em': return em
            case 'dataEngine': return dataEngine
            case 'tenantEncryptionService': return encryption
            case 'eventBus': return { emitEvent: async () => undefined }
            case 'crudMutationGuardService': return null
            case 'rbacService': return { userHasAllFeatures: async () => true, getGrantedFeatures: async () => ['customers.*'] }
            case 'featureTogglesService': return null
            case 'cache': return activeCache
            case 'commandBus': return commandBus
            case 'queryEngine': return queryEngine
            case 'accessScopeQueryHook': return null
            case 'accessScopeFieldHook': return null
            case 'accessLogService': return null
            default: throw new Error(`[internal] unexpected resolve(${name})`)
          }
        },
      }
      const dataEngine = new DefaultDataEngine(em, container as unknown as AwilixContainer)
      return container
    }
    return { orm, kms }
  }

  async function clearTenantCache() {
    const keys = new Set<string>()
    let cursor = '0'
    do {
      const [next, page] = await admin.scan(cursor, 'MATCH', `*tenant:${scope.tenantId}:*`, 'COUNT', 512)
      cursor = next
      for (const key of page) keys.add(key)
    } while (cursor !== '0')
    if (keys.size) await admin.del(...keys)
  }

  async function listPeople(expected: 'miss' | 'hit') {
    const response = await runWithCacheTenant(scope.tenantId, () => GET(new Request(LIST_URL)))
    expect(response.status).toBe(200)
    expect(response.headers.get('x-om-cache')).toBe(expected)
    const body = await response.json() as { items: Array<{ display_name?: string }> }
    expect(body.items).toHaveLength(ROWS)
    expect(body.items[0]?.display_name).toMatch(/^Sample Person \d+$/)
    return body
  }

  it('measures people list latency through the route on a cache miss and hit, CACHE_PERSISTENCE_ENCRYPTION_MODE off vs write', async () => {
    const { orm } = await startAppProcess()
    const report: Record<string, unknown>[] = []
    const rounds = 3
    const samples: Record<'off' | 'write', { miss: number[]; hit: number[]; storedBytes: number }> = {
      off: { miss: [], hit: [], storedBytes: 0 },
      write: { miss: [], hit: [], storedBytes: 0 },
    }
    // Interleave modes in rounds so drift (GC, container noise) hits both equally.
    for (let round = 0; round < rounds; round += 1) {
      for (const mode of ['off', 'write'] as const) {
        await activeCache?.close?.()
        activeCache = newCache(orm, mode)
        await clearTenantCache()
        // Warm up the route, the key caches and the connections.
        for (let warmup = 0; warmup < 10; warmup += 1) {
          await clearTenantCache()
          await listPeople('miss')
          await listPeople('hit')
        }
        for (let iteration = 0; iteration < 30; iteration += 1) {
          await clearTenantCache()
          samples[mode].miss.push(await timed(() => listPeople('miss')))
        }
        for (let iteration = 0; iteration < 100; iteration += 1) {
          samples[mode].hit.push(await timed(() => listPeople('hit')))
        }
        const physical = await admin.keys(`cache:tenant:${scope.tenantId}:key:*`)
        let storedBytes = 0
        for (const key of physical) storedBytes += await admin.strlen(key)
        samples[mode].storedBytes = storedBytes
        if (mode === 'write') expect(physical.some((key) => key.includes(':key:sealed:v1:'))).toBe(true)
        else expect(physical.some((key) => key.includes(':key:sealed:v1:'))).toBe(false)
      }
    }
    for (const mode of ['off', 'write'] as const) {
      report.push({ mode, rows: ROWS, storedBytes: samples[mode].storedBytes, miss: summarize(samples[mode].miss), hit: summarize(samples[mode].hit) })
    }
    process.stdout.write(`${JSON.stringify({ crudListThroughRoute: report }, null, 2)}\n`)
  }, 600_000)

  it('measures the first sealed cache operation after a cold start and after the 15-minute Vault DEK cache expiry', async () => {
    const iterations = 15
    const key = `sealing-benchmark:cold:${randomUUID()}`
    const payload = { items: Array.from({ length: ROWS }, (_, index) => ({ id: randomUUID(), display_name: `Sample Person ${index}` })) }
    const coldGet: number[] = []
    const coldSet: number[] = []
    const warmGet: number[] = []
    const afterExpiryGet: number[] = []
    const afterExpirySet: number[] = []
    try {
      // Seed one sealed entry the cold processes read back.
      const seeded = await startAppProcess()
      await activeCache?.close?.()
      activeCache = newCache(seeded.orm, 'write')
      await runWithCacheTenant(scope.tenantId, () => activeCache!.set(key, payload))

      for (let iteration = 0; iteration < iterations; iteration += 1) {
        for (const operation of ['get', 'set'] as const) {
          const { orm } = await startAppProcess()
          await activeCache?.close?.()
          activeCache = newCache(orm, 'write')
          const cache = activeCache
          await cache.healthcheck?.() // Connect Redis before timing so only key resolution and the operation count.
          if (operation === 'get') {
            let value: unknown
            coldGet.push(await timed(async () => { value = await runWithCacheTenant(scope.tenantId, () => cache.get(key)) }))
            expect(value).toEqual(payload)
            warmGet.push(await timed(() => runWithCacheTenant(scope.tenantId, () => cache.get(key))))
            // Same process, 15 minutes later: the Vault DEK cache entry has expired.
            const realNow = Date.now.bind(Date)
            const clock = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + DEK_CACHE_EXPIRY_MS + 1_000)
            try {
              afterExpiryGet.push(await timed(async () => { value = await runWithCacheTenant(scope.tenantId, () => cache.get(key)) }))
              expect(value).toEqual(payload)
            } finally {
              clock.mockRestore()
            }
          } else {
            const coldSetKey = `${key}:cold:${iteration}`
            const expirySetKey = `${key}:expiry:${iteration}`
            coldSet.push(await timed(() => runWithCacheTenant(scope.tenantId, () => cache.set(coldSetKey, payload))))
            expect(await runWithCacheTenant(scope.tenantId, () => cache.get(coldSetKey))).toEqual(payload)
            // Same process, 15 minutes later: the Vault DEK cache entry has expired.
            const realNow = Date.now.bind(Date)
            const clock = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + DEK_CACHE_EXPIRY_MS + 1_000)
            try {
              afterExpirySet.push(await timed(() => runWithCacheTenant(scope.tenantId, () => cache.set(expirySetKey, payload))))
              expect(await runWithCacheTenant(scope.tenantId, () => cache.get(expirySetKey))).toEqual(payload)
            } finally {
              clock.mockRestore()
            }
          }
        }
      }
    } finally {
      await clearTenantCache()
    }
    process.stdout.write(`${JSON.stringify({
      vaultKeyResolution: {
        coldStartFirstGet: summarize(coldGet),
        coldStartFirstSet: summarize(coldSet),
        warmGet: summarize(warmGet),
        afterDekCacheExpiryFirstGet: summarize(afterExpiryGet),
        afterDekCacheExpiryFirstSet: summarize(afterExpirySet),
      },
    }, null, 2)}\n`)
  }, 600_000)
})
