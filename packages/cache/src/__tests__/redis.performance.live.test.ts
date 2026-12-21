/** @jest-environment node */
import { createHash, randomUUID } from 'node:crypto'
import Redis from 'ioredis'
import { createCacheService } from '../service'
import { createRedisStrategy } from '../strategies/redis'
import { runWithCacheTenant } from '../tenantContext'
import { generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { createKmsService, resetKmsServiceForTests } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { createTenantCacheRecordSealer } from '@open-mercato/shared/lib/cache/tenant-record-sealer'

const redisUrl = process.env.CACHE_REDIS_URL
const describeWithRedis = redisUrl ? describe : describe.skip

describeWithRedis('redis invalidation batching contracts against a live Redis', () => {
  const value = {
    products: Array.from({ length: 80 }, (_, index) => ({
      sku: `AGRAM-FROZEN-${index}`,
      product: 'Frozen vegetables, fruit and ready meals',
      storage: 'Keep frozen at -18°C',
    })),
  }

  it.each([
    ['strategy', 'gzip'], ['service', 'gzip'],
    ['strategy', 'off'], ['service', 'off'],
  ] as const)(
    '%s invalidates %s values across multiple batches while preserving unrelated data',
    async (layer, compression) => {
      const runId = `invalidation-live-${randomUUID()}`
      const tenant = `${runId}-selected`
      const otherTenant = `${runId}-other`
      const tags = [`${runId}:products`, `${runId}:frozen`, `${runId}:inventory`]
      const oldTag = `${runId}:previous-category`
      const controlTags = layer === 'service' ? tags : [`${runId}:unrelated`]
      const cache = layer === 'strategy'
        ? createRedisStrategy(redisUrl, { compression })
        : createCacheService({ strategy: 'redis', redisUrl, compression, defaultTtl: 60_000 })
      // A separate client is used only for fixture expiry and physical-storage assertions.
      const admin = new Redis(redisUrl!, { protocol: 2 })
      const count = 513 // More than two 256-key batches; the service stores two physical entries per key.
      const keys = Array.from({ length: count }, (_, index) => `${runId}:product:${index}`)
      const orphan = `${runId}:expired-product`
      const control = `${runId}:control`
      const inTenant = <T>(target: string, action: () => Promise<T>): Promise<T> => (
        layer === 'service' ? runWithCacheTenant(target, action) : action()
      )
      const digest = (input: string) => createHash('sha256').update(input).digest('hex')
      const physicalKeys = (key: string) => layer === 'strategy'
        ? [`cache:${key}`]
        : [`cache:tenant:${tenant}:key:k:${digest(key)}`, `cache:tenant:${tenant}:key:meta:${digest(key)}`]
      const physicalTag = (tag: string) => layer === 'strategy'
        ? `tag:${tag}`
        : `tag:tenant:${tenant}:tag:t:${digest(tag)}`

      try {
        await cache.healthcheck?.() // A fallback backend must not make this live test pass.
        for (let offset = 0; offset < keys.length; offset += 16) {
          await Promise.all(keys.slice(offset, offset + 16).map((key) => inTenant(
            tenant,
            () => cache.set(key, value, { ttl: 60_000, tags: [oldTag] }),
          )))
        }
        for (let offset = 0; offset < keys.length; offset += 16) {
          await Promise.all(keys.slice(offset, offset + 16).map((key) => inTenant(
            tenant,
            () => cache.set(key, value, { ttl: 60_000, tags }),
          )))
        }
        await inTenant(tenant, () => cache.set(orphan, value, { ttl: 60_000, tags }))
        await inTenant(otherTenant, () => cache.set(control, value, { ttl: 60_000, tags: controlTags }))

        const stored = await admin.getBuffer(physicalKeys(keys[0])[0])
        if (compression === 'gzip') expect(stored?.subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b]))
        else expect(JSON.parse(stored!.toString('utf8')).value).toEqual(value)
        expect(await inTenant(tenant, () => cache.get(keys[count - 1]))).toEqual(value)
        // A stale index is a candidate list: reaping it must preserve all current
        // values, including service metadata, across more than two read batches.
        expect(await admin.scard(physicalTag(oldTag))).toBe(count * (layer === 'service' ? 2 : 1))
        expect(await inTenant(tenant, () => cache.deleteByTags([oldTag]))).toBe(0)
        expect(await admin.scard(physicalTag(oldTag))).toBe(0)
        expect((await admin.mget(...keys.flatMap(physicalKeys))).every((entry) => entry !== null)).toBe(true)
        // Redis expiry removes value keys, leaving the secondary tag memberships.
        await admin.del(...physicalKeys(orphan))
        expect(await admin.scard(physicalTag(tags[0]))).toBe((count + 1) * (layer === 'service' ? 2 : 1))

        // All three tags overlap completely. Returned counts must deduplicate
        // memberships, exclude already-expired values, and normalize metadata.
        expect(await inTenant(tenant, () => cache.deleteByTags(tags))).toBe(count)
        expect(await inTenant(tenant, () => cache.deleteByTags(tags))).toBe(0)
        expect(await inTenant(otherTenant, () => cache.get(control))).toEqual(value)
        for (const tag of tags) expect(await admin.scard(physicalTag(tag))).toBe(0)

        const remaining = await admin.mget(...keys.flatMap(physicalKeys))
        expect(remaining.every((entry) => entry === null)).toBe(true)
        expect(await inTenant(otherTenant, () => cache.deleteByTags(controlTags))).toBe(1)
      } finally {
        // Clean only this run's namespace, including residual indexes after a failure.
        // Collect before deleting so cleanup itself does not perturb the cursor walk.
        let cursor = '0'
        const ownKeys = new Set<string>()
        do {
          const [next, page] = await admin.scan(cursor, 'MATCH', `*${runId}*`, 'COUNT', 256)
          cursor = next
          for (const key of page) ownKeys.add(key)
        } while (cursor !== '0')
        const cleanupKeys = [...ownKeys]
        for (let offset = 0; offset < cleanupKeys.length; offset += 256) {
          await admin.del(...cleanupKeys.slice(offset, offset + 256))
        }
        await admin.quit()
        await cache.close?.()
      }
    },
    30_000,
  )
})

const describeSealingBenchmark = redisUrl && process.env.OM_CACHE_SEALING_BENCHMARK === '1' ? describe : describe.skip

function percentile(samples: number[], fraction: number): number {
  const sorted = [...samples].sort((left, right) => left - right)
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))]
}

function summarize(samples: number[]) {
  return { p50: Number(percentile(samples, 0.5).toFixed(3)), p95: Number(percentile(samples, 0.95).toFixed(3)) }
}

async function timeEach(iterations: number, action: () => Promise<unknown>): Promise<number[]> {
  for (let warmup = 0; warmup < 20; warmup += 1) await action()
  const samples: number[] = []
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const startedAt = performance.now()
    await action()
    samples.push(performance.now() - startedAt)
  }
  return samples
}

function peopleListPage(rows: number) {
  return {
    items: Array.from({ length: rows }, (_, index) => ({
      id: randomUUID(),
      display_name: `Sample Person ${index}`,
      first_name: 'Sample',
      last_name: `Person ${index}`,
      primary_email: `sample.person.${index}@example.invalid`,
      primary_phone: `+48 600 000 ${String(index).padStart(3, '0')}`,
      job_title: 'Procurement specialist',
      status: index % 3 === 0 ? 'customer' : 'lead',
      lifecycle_stage: 'qualified',
      source: 'web',
      description: 'Prefers e-mail contact; follow up after the quarterly review.',
      organization_id: randomUUID(),
      tenant_id: randomUUID(),
      created_at: '2026-12-16T10:00:00.000Z',
      updated_at: '2026-12-16T12:00:00.000Z',
      cf_segment: 'enterprise',
      cf_priority: index % 5,
    })),
    total: rows * 20,
    page: 1,
    pageSize: rows,
    totalPages: 20,
  }
}

describeSealingBenchmark('persistent cache sealing benchmark against a live Redis', () => {
  const priorMode = process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE
  const tenantId = randomUUID()
  const sizes = [['detail', peopleListPage(1)], ['list-50', peopleListPage(50)], ['list-100', peopleListPage(100)]] as const

  afterAll(() => {
    if (priorMode === undefined) delete process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE
    else process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = priorMode
  })

  function steadyStateSealer() {
    const dek = { tenantId, key: generateDek(), fetchedAt: Date.now() }
    return createTenantCacheRecordSealer(async () => ({
      requireWriteDek: async () => dek,
      getCurrentReadDek: async () => dek,
      getReadDeks: async () => [dek],
    }))
  }

  it('measures seal/open cost, hit latency and stored size with sealing off and on', async () => {
    const admin = new Redis(redisUrl!, { protocol: 2 })
    const report: Record<string, unknown>[] = []
    const sealer = steadyStateSealer()
    try {
      for (const [label, payload] of sizes) {
        const plaintext = JSON.stringify({ physicalKey: 'tenant:x:key:sealed:v1:k:x', value: payload })
        const ciphertext = (await sealer.seal(tenantId, plaintext))!
        const seal = summarize(await timeEach(300, () => sealer.seal(tenantId, plaintext)))
        const open = summarize(await timeEach(300, () => sealer.open(tenantId, ciphertext)))
        for (const compression of ['off', 'zstd'] as const) {
          for (const mode of ['off', 'write'] as const) {
            process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = mode
            const cache = createCacheService({ strategy: 'redis', redisUrl, compression, recordSealer: sealer })
            const key = `sealing-benchmark:${label}:${randomUUID()}`
            try {
              await runWithCacheTenant(tenantId, async () => {
                await cache.set(key, payload, { ttl: 60_000, tags: ['sealing-benchmark'] })
                expect(await cache.get(key)).toEqual(payload)
                const hit = summarize(await timeEach(300, () => cache.get(key)))
                const fill = summarize(await timeEach(100, () => cache.set(key, payload, { ttl: 60_000, tags: ['sealing-benchmark'] })))
                const physical = (await admin.keys(`cache:tenant:${tenantId}:key:*`))
                let storedBytes = 0
                for (const physicalKey of physical) storedBytes += await admin.strlen(physicalKey)
                report.push({ label, jsonBytes: Buffer.byteLength(JSON.stringify(payload)), compression, mode, storedBytes, hit, fill, seal, open })
                await cache.deleteByTags(['sealing-benchmark'])
              })
            } finally {
              await cache.close?.()
            }
          }
        }
      }
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    } finally {
      await admin.quit()
    }
  }, 300_000)

  it('measures cold key resolution through the tenant encryption service with the env-derived key', async () => {
    const priorEnv = { ...process.env }
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'sealing-benchmark-fallback-secret'
    delete process.env.VAULT_ADDR
    delete process.env.VAULT_TOKEN
    try {
      const samples: number[] = []
      for (let iteration = 0; iteration < 20; iteration += 1) {
        resetKmsServiceForTests()
        const coldTenant = randomUUID()
        const sealer = createTenantCacheRecordSealer(async () => new TenantDataEncryptionService(
          {} as ConstructorParameters<typeof TenantDataEncryptionService>[0],
          { kms: createKmsService(), defaultEncryptionMaps: [] },
        ))
        const startedAt = performance.now()
        expect(await sealer.seal(coldTenant, '{"value":1}')).toEqual(expect.any(String))
        samples.push(performance.now() - startedAt)
      }
      process.stdout.write(`${JSON.stringify({ coldKeyResolution: summarize(samples) })}\n`)
    } finally {
      process.env = priorEnv
    }
  }, 120_000)
})
