/** @jest-environment node */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { EntitySchema } from '@mikro-orm/core'
import { MikroORM } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { createCacheService } from '@open-mercato/cache'
import { transactionCommitSubscriber } from '../../db/afterCommit'
import {
  buildEnricherPresenceCacheKey,
  evaluateEnricherPresence,
  resetEnricherPresenceStateForTests,
} from '../enricher-presence'
import {
  enricherPresenceSubscriber,
  resetEnricherPresenceSubscriberStateForTests,
  setEnricherPresenceDefaultCache,
} from '../enricher-presence-subscriber'
import { registerResponseEnrichers } from '../enricher-registry'

const execFileAsync = promisify(execFile)

class SyncMappingRow {
  id!: string
  organizationId!: string
  tenantId!: string
  deletedAt!: Date | null
}

const syncMappingSchema = new EntitySchema<SyncMappingRow>({
  class: SyncMappingRow,
  tableName: 'sync_external_id_mappings',
  properties: {
    id: { type: 'uuid', primary: true },
    organizationId: { type: 'uuid', fieldName: 'organization_id' },
    tenantId: { type: 'uuid', fieldName: 'tenant_id' },
    deletedAt: { type: 'datetime', fieldName: 'deleted_at', nullable: true },
  },
})

const describePostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describePostgres('cross-process worker/CLI to web Redis presence invalidation', () => {
  let postgres: StartedTestContainer | undefined
  let redis: StartedTestContainer | undefined
  let orm: Awaited<ReturnType<typeof MikroORM.init>> | undefined
  let readerCache: ReturnType<typeof createCacheService> | undefined
  let tmpDir: string | undefined
  let originalCacheRedisUrl: string | undefined

  const mappingsEnricher = {
    id: 'integrations.external-id-mapping',
    targetEntity: '*',
    presenceGuard: { tables: ['sync_external_id_mappings'], emptyValue: { _integrations: {} } },
    enrichOne: async (record: Record<string, unknown>) => record,
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const dbName = 'presence_cross_process_test'
    const dbPassword = randomUUID()

    ;[postgres, redis] = await Promise.all([
      new GenericContainer('postgres:16')
        .withEnvironment({ POSTGRES_DB: dbName, POSTGRES_PASSWORD: dbPassword })
        .withLabels({ 'open-mercato.test': 'enricher-presence-cross-process-pg' })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
        .start(),
      new GenericContainer('redis:7-alpine')
        .withLabels({ 'open-mercato.test': 'enricher-presence-cross-process-redis' })
        .withExposedPorts(6379)
        .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/))
        .start(),
    ])

    const pgHost = postgres.getHost()
    const pgPort = postgres.getMappedPort(5432)
    const redisUrl = `redis://${redis.getHost()}:${redis.getMappedPort(6379)}`
    originalCacheRedisUrl = process.env.CACHE_REDIS_URL
    process.env.CACHE_REDIS_URL = redisUrl

    orm = await MikroORM.init({
      host: pgHost,
      port: pgPort,
      dbName,
      user: 'postgres',
      password: dbPassword,
      entities: [syncMappingSchema],
      subscribers: [transactionCommitSubscriber, enricherPresenceSubscriber],
    })
    await orm.schema.create()

    readerCache = createCacheService({
      strategy: 'redis',
    })

    // Save connection metadata on global for the test case
    ;(globalThis as Record<string, unknown>).__crossProcessConn = {
      pgHost,
      pgPort,
      dbName,
      dbPassword,
      redisUrl,
    }
  }, 120_000)

  beforeEach(() => {
    resetEnricherPresenceStateForTests()
    resetEnricherPresenceSubscriberStateForTests()
    registerResponseEnrichers([{ moduleId: 'integrations', enrichers: [mappingsEnricher] }])
    if (readerCache) setEnricherPresenceDefaultCache(readerCache)
  })

  afterAll(async () => {
    registerResponseEnrichers([])
    resetEnricherPresenceSubscriberStateForTests()
    if (originalCacheRedisUrl === undefined) delete process.env.CACHE_REDIS_URL
    else process.env.CACHE_REDIS_URL = originalCacheRedisUrl
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true })
    try {
      await readerCache?.close?.()
    } finally {
      try {
        await orm?.close(true)
      } finally {
        await Promise.allSettled([postgres?.stop(), redis?.stop()])
      }
    }
  })

  it('invalidates cached false in the web reader process immediately when a separate worker process commits the first row', async () => {
    if (!orm || !readerCache) throw new Error('[internal] Test containers not initialized')
    const conn = (globalThis as Record<string, unknown>).__crossProcessConn as {
      pgHost: string
      pgPort: number
      dbName: string
      dbPassword: string
      redisUrl: string
    }

    const tenantId = randomUUID()
    const orgId = randomUUID()
    const ctx = {
      tenantId,
      organizationId: orgId,
      userId: randomUUID(),
      em: orm.em.fork(),
      container: { resolve: () => readerCache },
    }

    // 1. Reader process primes cached false in Redis (TTL 30s)
    expect(await evaluateEnricherPresence(mappingsEnricher, ctx, readerCache)).toEqual({
      shouldRun: false,
      reason: 'miss_empty',
    })
    expect(await evaluateEnricherPresence(mappingsEnricher, ctx, readerCache)).toEqual({
      shouldRun: false,
      reason: 'hit_empty',
    })

    // 2. Spawn a separate child process bootstrapped via non-web dynamicLoader/createBootstrap
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-presence-worker-'))
    const generatedDir = path.join(tmpDir, '.mercato', 'generated')
    fs.mkdirSync(generatedDir, { recursive: true })
    fs.writeFileSync(
      path.join(tmpDir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext' } }),
    )
    fs.writeFileSync(path.join(generatedDir, 'entities.ids.generated.ts'), 'export const E = {}\n')
    fs.writeFileSync(path.join(generatedDir, 'modules.cli.generated.ts'), 'export const modules = []\n')
    fs.writeFileSync(path.join(generatedDir, 'entities.generated.ts'), 'export const entities = []\n')
    fs.writeFileSync(path.join(generatedDir, 'di.generated.ts'), 'export const diRegistrars = []\n')
    fs.writeFileSync(
      path.join(generatedDir, 'enrichers.generated.ts'),
      `export const enricherEntries = [{
        moduleId: 'integrations',
        enrichers: [{
          id: 'integrations.external-id-mapping',
          targetEntity: '*',
          presenceGuard: { tables: ['sync_external_id_mappings'], emptyValue: { _integrations: {} } },
          enrichOne: async (r: any) => r,
        }],
      }]\n`,
    )

    const repoRoot = path.resolve(__dirname, '../../../../../..')
    const sharedDist = path.join(repoRoot, 'packages/shared/dist')
    const workerCode = `
import { randomUUID } from 'node:crypto'
import { EntitySchema } from '@mikro-orm/core'
import { MikroORM } from '@mikro-orm/postgresql'
import { createCacheService } from '@open-mercato/cache'
import { loadBootstrapData } from '${path.join(sharedDist, 'lib/bootstrap/dynamicLoader.js')}'
import { transactionCommitSubscriber } from '${path.join(sharedDist, 'lib/db/afterCommit.js')}'
import { enricherPresenceSubscriber, setEnricherPresenceDefaultCache } from '${path.join(sharedDist, 'lib/crud/enricher-presence-subscriber.js')}'
import { getEnricherWatchedTables, registerResponseEnrichers } from '${path.join(sharedDist, 'lib/crud/enricher-registry.js')}'

const data = await loadBootstrapData(process.env.WORKER_APP_ROOT)
registerResponseEnrichers(data.enricherEntries ?? [])

if (!getEnricherWatchedTables().has('sync_external_id_mappings')) {
  throw new Error('watchedTables missing sync_external_id_mappings after non-web bootstrap')
}

const cache = createCacheService({ strategy: 'redis' })
setEnricherPresenceDefaultCache(cache)

class SyncMappingRow {}
const schema = new EntitySchema({
  class: SyncMappingRow,
  tableName: 'sync_external_id_mappings',
  properties: {
    id: { type: 'uuid', primary: true },
    organizationId: { type: 'uuid', fieldName: 'organization_id' },
    tenantId: { type: 'uuid', fieldName: 'tenant_id' },
    deletedAt: { type: 'datetime', fieldName: 'deleted_at', nullable: true },
  },
})

const orm = await MikroORM.init({
  host: process.env.WORKER_PG_HOST,
  port: Number(process.env.WORKER_PG_PORT),
  dbName: process.env.WORKER_PG_DB,
  user: 'postgres',
  password: process.env.WORKER_PG_PASSWORD,
  entities: [schema],
  subscribers: [transactionCommitSubscriber, enricherPresenceSubscriber],
})

try {
  const em = orm.em.fork({ freshEventManager: true })
  await em.transactional(async (txEm) => {
    const row = txEm.create(SyncMappingRow, {
      id: randomUUID(),
      tenantId: process.env.WORKER_TENANT_ID,
      organizationId: process.env.WORKER_ORG_ID,
      deletedAt: null,
    })
    await txEm.persist(row).flush()
  })
} finally {
  await orm.close(true)
  await cache.close?.()
}
`

    await execFileAsync(process.execPath, ['--input-type=module', '-e', workerCode], {
      cwd: repoRoot,
      env: {
        ...process.env,
        CACHE_REDIS_URL: conn.redisUrl,
        WORKER_APP_ROOT: tmpDir,
        WORKER_REDIS_URL: conn.redisUrl,
        WORKER_PG_HOST: conn.pgHost,
        WORKER_PG_PORT: String(conn.pgPort),
        WORKER_PG_DB: conn.dbName,
        WORKER_PG_PASSWORD: conn.dbPassword,
        WORKER_TENANT_ID: tenantId,
        WORKER_ORG_ID: orgId,
      },
      timeout: 60_000,
    })

    // 3. Reader process immediately observes cache miss + populated DB without waiting 30 s
    const key = buildEnricherPresenceCacheKey('sync_external_id_mappings', tenantId, orgId)
    expect(await readerCache.get(key)).toBeNull()
    expect(await evaluateEnricherPresence(mappingsEnricher, ctx, readerCache)).toEqual({
      shouldRun: true,
      reason: 'miss_present',
    })
  }, 90_000)
})
