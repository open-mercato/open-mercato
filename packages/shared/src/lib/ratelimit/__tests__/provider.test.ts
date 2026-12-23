import { registerTelemetryErrorReporter } from '../../telemetry/runtime'
import { z } from 'zod'
import {
  RATE_LIMIT_DIGEST_KEY_ENV,
  RATE_LIMIT_NAMESPACE_ENV,
  RATE_LIMIT_PROVIDER_ENV,
  RateLimitProviderError,
  assertRateLimitStoreContract,
  closePreparedRateLimitProvider,
  defineRateLimitProvider,
  defineRateLimitProviderRegistration,
  deriveOpaqueRateLimitBucketKey,
  getPreparedRateLimitProvider,
  prepareRateLimitProviderSelection,
  resetRateLimitProviderSelection,
  resolveRateLimitProvider,
  scrubRateLimitSecrets,
  setRateLimitProviderRegistrations,
  type NormalizedRateLimit,
  type RateLimitStore,
  type RateLimitStoreDecision,
} from '../provider'
import { runRateLimitStoreConformanceSuite } from '../conformance'
import { RateLimiterService } from '../service'
import { checkRateLimit } from '../helpers'

function createInMemoryReferenceStore(): RateLimitStore & {
  seenBucketKeys: string[]
  closed: boolean
  failNext: Error | null
} {
  type Entry = { consumed: number; expiresAt: number | null }
  const map = new Map<string, Entry>()
  const seenBucketKeys: string[] = []
  let closed = false
  let failNext: Error | null = null

  const checkFail = () => {
    if (failNext) {
      const err = failNext
      failNext = null
      throw err
    }
  }

  const readActive = (key: string, now: number): Entry | null => {
    const entry = map.get(key)
    if (!entry) return null
    if (entry.expiresAt !== null && entry.expiresAt <= now) {
      map.delete(key)
      return null
    }
    return entry
  }

  const msLeft = (entry: Entry, now: number): number =>
    entry.expiresAt === null ? -1 : Math.max(1, entry.expiresAt - now)

  return {
    seenBucketKeys,
    get closed() {
      return closed
    },
    get failNext() {
      return failNext
    },
    set failNext(err: Error | null) {
      failNext = err
    },
    async consume(bucketKey: string, limit: NormalizedRateLimit, weight = 1): Promise<RateLimitStoreDecision> {
      checkFail()
      seenBucketKeys.push(bucketKey)
      const now = Date.now()
      let entry = readActive(bucketKey, now)
      if (!entry) {
        entry = {
          consumed: 0,
          expiresAt: limit.durationSec > 0 ? now + limit.durationSec * 1000 : null,
        }
        map.set(bucketKey, entry)
      }
      entry.consumed += weight
      const allowed = entry.consumed <= limit.points
      const crossing = limit.blockDurationSec > 0 && entry.consumed > limit.points && entry.consumed <= limit.points + weight
      if (crossing) {
        entry.expiresAt = now + limit.blockDurationSec * 1000
      }
      return {
        allowed,
        consumedPoints: entry.consumed,
        remainingPoints: Math.max(0, limit.points - entry.consumed),
        msBeforeNext: msLeft(entry, now),
      }
    },
    async get(bucketKey: string, limit: NormalizedRateLimit): Promise<RateLimitStoreDecision | null> {
      checkFail()
      const now = Date.now()
      const entry = readActive(bucketKey, now)
      if (!entry) return null
      return {
        allowed: entry.consumed < limit.points,
        consumedPoints: entry.consumed,
        remainingPoints: Math.max(0, limit.points - entry.consumed),
        msBeforeNext: msLeft(entry, now),
      }
    },
    async delete(bucketKey: string): Promise<void> {
      checkFail()
      map.delete(bucketKey)
    },
    async penalty(bucketKey: string, points: number, limit: NormalizedRateLimit): Promise<RateLimitStoreDecision> {
      checkFail()
      const now = Date.now()
      let entry = readActive(bucketKey, now)
      if (!entry) {
        entry = {
          consumed: 0,
          expiresAt: limit.durationSec > 0 ? now + limit.durationSec * 1000 : null,
        }
        map.set(bucketKey, entry)
      }
      entry.consumed += points
      return {
        allowed: entry.consumed <= limit.points,
        consumedPoints: entry.consumed,
        remainingPoints: Math.max(0, limit.points - entry.consumed),
        msBeforeNext: msLeft(entry, now),
      }
    },
    async reward(bucketKey: string, points: number, limit: NormalizedRateLimit): Promise<RateLimitStoreDecision> {
      checkFail()
      const now = Date.now()
      let entry = readActive(bucketKey, now)
      if (!entry) {
        entry = {
          consumed: 0,
          expiresAt: limit.durationSec > 0 ? now + limit.durationSec * 1000 : null,
        }
        map.set(bucketKey, entry)
      }
      entry.consumed = Math.max(0, entry.consumed - points)
      return {
        allowed: entry.consumed <= limit.points,
        consumedPoints: entry.consumed,
        remainingPoints: Math.max(0, limit.points - entry.consumed),
        msBeforeNext: msLeft(entry, now),
      }
    },
    async block(bucketKey: string, durationSec: number, limit: NormalizedRateLimit): Promise<void> {
      checkFail()
      const now = Date.now()
      map.set(bucketKey, {
        consumed: limit.points + 1,
        expiresAt: durationSec > 0 ? now + durationSec * 1000 : null,
      })
    },
    async healthcheck() {
      checkFail()
      return { ok: true, latencyMs: 1 }
    },
    async close() {
      closed = true
      map.clear()
    },
  }
}

describe('rate-limit provider contract v1', () => {
  afterEach(async () => {
    await closePreparedRateLimitProvider().catch(() => {})
    resetRateLimitProviderSelection()
  })

  it('scrubs credentials, URL userinfo, and bearer tokens from error messages', () => {
    const cleaned = scrubRateLimitSecrets(
      'Failed redis://user:topsecret@host:6379 Bearer eyJhbGciOi.abc.def password=my-pass token="tok123"',
    )
    expect(cleaned).not.toContain('topsecret')
    expect(cleaned).not.toContain('eyJhbGciOi')
    expect(cleaned).not.toContain('my-pass')
    expect(cleaned).not.toContain('tok123')
    expect(cleaned).toContain('[redacted]')
  })

  it('scrubs URL userinfo after a long non-URL token', () => {
    const prefix = 'a'.repeat(100_000)
    expect(scrubRateLimitSecrets(`${prefix} redis+tls://alice:private@cache:6379/path`))
      .toBe(`${prefix} redis+tls://[redacted]@cache:6379/path`)
  })

  it('derives deterministic, opaque, namespace-isolated bucket keys without raw PII', () => {
    const k1 = deriveOpaqueRateLimitBucketKey({
      namespace: 'prod-eu',
      digestKey: 'shared-hmac-secret',
      keyPrefix: 'rl:auth',
      key: 'alice@example.com:203.0.113.42',
    })
    const k2 = deriveOpaqueRateLimitBucketKey({
      namespace: 'prod-eu',
      digestKey: 'shared-hmac-secret',
      keyPrefix: 'rl:auth',
      key: 'alice@example.com:203.0.113.42',
    })
    const kOtherNs = deriveOpaqueRateLimitBucketKey({
      namespace: 'staging-eu',
      digestKey: 'shared-hmac-secret',
      keyPrefix: 'rl:auth',
      key: 'alice@example.com:203.0.113.42',
    })
    expect(k1).toBe(k2)
    expect(k1).not.toBe(kOtherNs)
    expect(k1).toMatch(/^[0-9a-f]{64}$/)
    expect(k1).not.toContain('alice')
    expect(k1).not.toContain('203.0.113.42')
  })

  it('rejects reserved, duplicate, unregistered, and missing-namespace selections', async () => {
    const store = createInMemoryReferenceStore()
    const def = defineRateLimitProvider({
      id: 'acme/fixture',
      settings: z.object({ endpoint: z.string().min(1) }).strict(),
      capability: () => ({ placement: 'shared' }),
      create: () => store,
    })
    const reg = defineRateLimitProviderRegistration({
      id: 'acme/fixture',
      load: async () => def,
      settings: () => ({ endpoint: 'https://rl.example.test' }),
    })

    await expect(resolveRateLimitProvider([reg], { env: { [RATE_LIMIT_PROVIDER_ENV]: 'redis' } }))
      .rejects.toMatchObject({ code: 'reserved_id' })

    await expect(resolveRateLimitProvider([reg, reg], { env: { [RATE_LIMIT_PROVIDER_ENV]: 'acme/fixture', [RATE_LIMIT_NAMESPACE_ENV]: 'prod' } }))
      .rejects.toMatchObject({ code: 'duplicate_id' })

    await expect(resolveRateLimitProvider([reg], { env: { [RATE_LIMIT_PROVIDER_ENV]: 'acme/missing', [RATE_LIMIT_NAMESPACE_ENV]: 'prod' } }))
      .rejects.toMatchObject({ code: 'not_registered' })

    await expect(resolveRateLimitProvider([reg], { env: { [RATE_LIMIT_PROVIDER_ENV]: 'acme/fixture' } }))
      .rejects.toMatchObject({ code: 'missing_namespace' })

    await expect(resolveRateLimitProvider([reg], { env: { [RATE_LIMIT_PROVIDER_ENV]: 'acme/fixture', [RATE_LIMIT_NAMESPACE_ENV]: 'bad ns!' } }))
      .rejects.toMatchObject({ code: 'invalid_namespace' })
  })

  it('skips provider loading when RATE_LIMIT_ENABLED=false and throws not_resolved when unprepared', async () => {
    const loadSpy = jest.fn()
    const settingsSpy = jest.fn()
    setRateLimitProviderRegistrations([
      defineRateLimitProviderRegistration({
        id: 'acme/disabled-check',
        load: loadSpy,
        settings: settingsSpy,
      }),
    ])

    const disabledEnv = {
      RATE_LIMIT_ENABLED: 'false',
      [RATE_LIMIT_PROVIDER_ENV]: 'acme/disabled-check',
      [RATE_LIMIT_NAMESPACE_ENV]: 'prod',
    }
    expect(await prepareRateLimitProviderSelection({ env: disabledEnv })).toBeNull()
    expect(getPreparedRateLimitProvider(disabledEnv)).toBeNull()
    expect(loadSpy).not.toHaveBeenCalled()
    expect(settingsSpy).not.toHaveBeenCalled()

    const enabledEnv = {
      RATE_LIMIT_ENABLED: 'true',
      [RATE_LIMIT_PROVIDER_ENV]: 'acme/disabled-check',
      [RATE_LIMIT_NAMESPACE_ENV]: 'prod',
    }
    expect(() => getPreparedRateLimitProvider(enabledEnv)).toThrow(RateLimitProviderError)
  })

  it('enforces one shared budget across two replicas, keeps requireShared fail-closed on outage, and uses local insurance otherwise', async () => {
    const sharedStore = createInMemoryReferenceStore()
    const baseCfg = {
      enabled: true,
      strategy: 'memory' as const,
      keyPrefix: 'rl',
      trustProxyDepth: 0,
      providerId: 'acme/fixture',
      namespace: 'prod-cluster',
    }
    const replicaA = new RateLimiterService(baseCfg, {
      store: sharedStore,
      providerId: 'acme/fixture',
      placement: 'shared',
      namespace: 'prod-cluster',
      digestKey: 'replica-shared-secret',
    })
    const replicaB = new RateLimiterService(baseCfg, {
      store: sharedStore,
      providerId: 'acme/fixture',
      placement: 'shared',
      namespace: 'prod-cluster',
      digestKey: 'replica-shared-secret',
    })

    expect(replicaA.sharedEnabled).toBe(true)
    expect(replicaB.sharedEnabled).toBe(true)

    const limit = { points: 2, duration: 60, keyPrefix: 'login' }
    expect((await replicaA.consume('user@example.com:10.0.0.1', limit)).allowed).toBe(true)
    expect((await replicaB.consume('user@example.com:10.0.0.1', limit)).allowed).toBe(true)
    const denied = await replicaA.consume('user@example.com:10.0.0.1', limit)
    expect(denied.allowed).toBe(false)
    expect(denied.remainingPoints).toBe(0)
    // Raw PII never reached the store
    expect(sharedStore.seenBucketKeys.every((k) => /^[0-9a-f]{64}$/.test(k))).toBe(true)

    // Delete on replica B resets for replica A
    await replicaB.delete('user@example.com:10.0.0.1', limit)
    expect((await replicaA.consume('user@example.com:10.0.0.1', limit)).allowed).toBe(true)

    // Store outage: requireShared + failClosed -> 503 without falling back to local memory
    sharedStore.failNext = new RateLimitProviderError('unavailable', 'backend timeout')
    const failClosedResp = await checkRateLimit(
      replicaA,
      { ...limit, requireShared: true },
      'cart-user',
      'Too many requests',
      { failClosed: true },
    )
    expect(failClosedResp?.status).toBe(503)

    // Store outage: non-requireShared -> bounded local insurance absorbs outage (non-degraded)
    sharedStore.failNext = new RateLimitProviderError('unavailable', 'backend timeout')
    const insured = await replicaA.consume('public-user', limit)
    expect(insured.allowed).toBe(true)
    expect(insured.degraded).toBeFalsy()

    // Deleting while the provider is still down clears the active local insurance counter
    sharedStore.failNext = new RateLimitProviderError('unavailable', 'backend timeout')
    expect((await replicaA.consume('public-user', limit)).allowed).toBe(true)
    sharedStore.failNext = new RateLimitProviderError('unavailable', 'backend timeout')
    expect((await replicaA.consume('public-user', limit)).allowed).toBe(false)

    sharedStore.failNext = new RateLimitProviderError('unavailable', 'backend timeout')
    await replicaA.delete('public-user', limit)

    sharedStore.failNext = new RateLimitProviderError('unavailable', 'backend timeout')
    const afterReset = await replicaA.consume('public-user', limit)
    expect(afterReset.allowed).toBe(true)
    expect(afterReset.consumedPoints).toBe(1)

    await replicaA.destroy()
    expect(sharedStore.closed).toBe(true)
  })

  it('passes the full v1 conformance suite against the reference store', async () => {
    const store = createInMemoryReferenceStore()
    const summary = await runRateLimitStoreConformanceSuite(store, { shortWindowSec: 1, expiryGraceMs: 120 })
    expect(summary.failed).toBe(0)
    expect(summary.passed).toBe(summary.cases.length)
    await store.close()
  })

  it('prepares and closes a registered provider through the runtime singleton', async () => {
    const store = createInMemoryReferenceStore()
    const def = defineRateLimitProvider({
      id: 'acme/runtime-test',
      settings: z.object({ url: z.string().url() }).strict(),
      capability: () => ({ placement: 'shared' }),
      create: () => store,
      redact: () => ({ url: '[redacted]' }),
    })
    setRateLimitProviderRegistrations([
      defineRateLimitProviderRegistration({
        id: 'acme/runtime-test',
        load: async () => def,
        settings: () => ({ url: 'https://rl.example.test' }),
      }),
    ])
    const env = {
      RATE_LIMIT_ENABLED: 'true',
      [RATE_LIMIT_PROVIDER_ENV]: 'acme/runtime-test',
      [RATE_LIMIT_NAMESPACE_ENV]: 'staging',
      [RATE_LIMIT_DIGEST_KEY_ENV]: 'test-digest-key',
    }
    const prepared = await prepareRateLimitProviderSelection({ env })
    expect(prepared?.id).toBe('acme/runtime-test')
    expect(prepared?.namespace).toBe('staging')
    expect(getPreparedRateLimitProvider(env)).toBe(prepared)

    await closePreparedRateLimitProvider()
    expect(store.closed).toBe(true)
  })

  it('rejects mismatched namespace in getPreparedRateLimitProvider, guards throwing healthcheck, and respects ownsStore: false', async () => {
    const store = createInMemoryReferenceStore()
    const def = defineRateLimitProvider({
      id: 'acme/lifecycle-test',
      settings: z.object({}).strict(),
      capability: () => ({ placement: 'shared' }),
      create: () => store,
    })
    setRateLimitProviderRegistrations([
      defineRateLimitProviderRegistration({
        id: 'acme/lifecycle-test',
        load: async () => def,
        settings: () => ({}),
      }),
    ])
    const env = {
      RATE_LIMIT_ENABLED: 'true',
      [RATE_LIMIT_PROVIDER_ENV]: 'acme/lifecycle-test',
      [RATE_LIMIT_NAMESPACE_ENV]: 'ns-a',
    }
    const prepared = await prepareRateLimitProviderSelection({ env })
    expect(prepared?.namespace).toBe('ns-a')

    // Namespace mismatch must not return the prepared store from another namespace
    expect(() =>
      getPreparedRateLimitProvider({
        ...env,
        [RATE_LIMIT_NAMESPACE_ENV]: 'ns-b',
      }),
    ).toThrow(RateLimitProviderError)

    const svc = new RateLimiterService(
      { enabled: true, strategy: 'memory', keyPrefix: 'rl', trustProxyDepth: 0 },
      { store: prepared!.store, providerId: prepared!.id, placement: 'shared', namespace: 'ns-a', ownsStore: false },
    )
    store.failNext = new Error('transient healthcheck boom')
    expect(await svc.healthcheck()).toEqual({ ok: false, detail: 'unavailable' })

    // ownsStore: false leaves store lifecycle to closePreparedRateLimitProvider()
    await svc.destroy()
    expect(store.closed).toBe(false)
    await closePreparedRateLimitProvider()
    expect(store.closed).toBe(true)
  })

  it('validates all 8 RateLimitStore methods via assertRateLimitStoreContract and during preparation', async () => {
    const requiredMethods = ['consume', 'get', 'delete', 'penalty', 'reward', 'block', 'healthcheck', 'close'] as const
    expect(() => assertRateLimitStoreContract(null, 'acme/null-store')).toThrow(RateLimitProviderError)

    for (const missingMethod of requiredMethods) {
      const partialStore: Record<string, unknown> = { ...createInMemoryReferenceStore() }
      delete partialStore[missingMethod]
      expect(() => assertRateLimitStoreContract(partialStore, 'acme/partial')).toThrow(RateLimitProviderError)
      try {
        assertRateLimitStoreContract(partialStore, 'acme/partial')
      } catch (err) {
        expect(err).toMatchObject({
          code: 'invalid_registration',
          providerId: 'acme/partial',
        })
      }
    }

    const closeSpy = jest.fn(async () => {})
    const brokenStore = { ...createInMemoryReferenceStore(), close: closeSpy } as Record<string, unknown>
    delete brokenStore.healthcheck
    const def = defineRateLimitProvider({
      id: 'acme/incomplete-store',
      settings: z.object({}).strict(),
      capability: () => ({ placement: 'shared' }),
      create: () => brokenStore as unknown as RateLimitStore,
    })
    const reg = defineRateLimitProviderRegistration({
      id: 'acme/incomplete-store',
      load: async () => def,
      settings: () => ({}),
    })
    const env = {
      RATE_LIMIT_ENABLED: 'true',
      [RATE_LIMIT_PROVIDER_ENV]: 'acme/incomplete-store',
      [RATE_LIMIT_NAMESPACE_ENV]: 'prod',
    }

    await expect(prepareRateLimitProviderSelection({ env, registrations: [reg] }))
      .rejects.toMatchObject({ code: 'invalid_registration', providerId: 'acme/incomplete-store' })
    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(() => getPreparedRateLimitProvider(env)).toThrow(RateLimitProviderError)
  })

  it('fails closed, closes the store, and scrubs secrets when startup healthcheck returns unhealthy or rejects', async () => {
    const baseStore = createInMemoryReferenceStore()
    const closeSpy = jest.fn(async () => { await baseStore.close() })
    const unhealthyStore: RateLimitStore = {
      ...baseStore,
      healthcheck: async () => ({ ok: false, detail: 'redis://admin:supersecret@10.0.0.9:6379 refused' }),
      close: closeSpy,
    }
    const unhealthyDef = defineRateLimitProvider({
      id: 'acme/unhealthy',
      settings: z.object({}).strict(),
      capability: () => ({ placement: 'shared' }),
      create: () => unhealthyStore,
    })
    const unhealthyReg = defineRateLimitProviderRegistration({
      id: 'acme/unhealthy',
      load: async () => unhealthyDef,
      settings: () => ({}),
    })
    const unhealthyEnv = {
      RATE_LIMIT_ENABLED: 'true',
      [RATE_LIMIT_PROVIDER_ENV]: 'acme/unhealthy',
      [RATE_LIMIT_NAMESPACE_ENV]: 'prod',
    }

    let caught: unknown
    try {
      await prepareRateLimitProviderSelection({ env: unhealthyEnv, registrations: [unhealthyReg] })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(RateLimitProviderError)
    expect(caught).toMatchObject({ code: 'unavailable', providerId: 'acme/unhealthy' })
    expect((caught as Error).message).not.toContain('supersecret')
    expect((caught as Error).message).toContain('[redacted]')
    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(() => getPreparedRateLimitProvider(unhealthyEnv)).toThrow(RateLimitProviderError)

    // Rejecting healthcheck with close() also rejecting still surfaces the scrubbed unavailable error
    const rejectingClose = jest.fn(async () => { throw new Error('close failed') })
    const rejectingCause = new Error('Bearer secret-jwt-token-123 connection reset')
    const rejectingStore: RateLimitStore = {
      ...createInMemoryReferenceStore(),
      healthcheck: async () => { throw rejectingCause },
      close: rejectingClose,
    }
    const rejectingDef = defineRateLimitProvider({
      id: 'acme/rejecting',
      settings: z.object({}).strict(),
      capability: () => ({ placement: 'shared' }),
      create: () => rejectingStore,
    })
    const rejectingReg = defineRateLimitProviderRegistration({
      id: 'acme/rejecting',
      load: async () => rejectingDef,
      settings: () => ({}),
    })
    const rejectingEnv = {
      RATE_LIMIT_ENABLED: 'true',
      [RATE_LIMIT_PROVIDER_ENV]: 'acme/rejecting',
      [RATE_LIMIT_NAMESPACE_ENV]: 'prod',
    }

    const report = jest.fn()
    const unregister = registerTelemetryErrorReporter(report)
    caught = undefined
    try {
      await prepareRateLimitProviderSelection({ env: rejectingEnv, registrations: [rejectingReg] })
    } catch (error) {
      caught = error
    } finally {
      unregister()
    }
    expect(report).toHaveBeenCalledWith(
      new Error('[internal] Rate-limit startup cleanup failed'),
      { module: 'ratelimit', code: 'ratelimit.startup_cleanup_failed' },
    )
    expect(caught).toBeInstanceOf(RateLimitProviderError)
    expect(caught).toMatchObject({ code: 'unavailable', providerId: 'acme/rejecting' })
    expect((caught as RateLimitProviderError).originalError).toBe(rejectingCause)
    expect((caught as Error).message).not.toContain('secret-jwt-token-123')
    expect((caught as Error).message).toContain('[redacted]')
    expect(rejectingClose).toHaveBeenCalledTimes(1)
  })

  it('fails closed at the startup deadline even when healthcheck and close both hang', async () => {
    const closeSpy = jest.fn(() => new Promise<void>(() => {}))
    const hangingStore: RateLimitStore = {
      ...createInMemoryReferenceStore(),
      healthcheck: () => new Promise(() => {}),
      close: closeSpy,
    }
    const def = defineRateLimitProvider({
      id: 'acme/slow-store',
      settings: z.object({}).strict(),
      capability: () => ({ placement: 'shared' }),
      create: () => hangingStore,
    })
    const reg = defineRateLimitProviderRegistration({
      id: 'acme/slow-store',
      load: async () => def,
      settings: () => ({}),
    })
    const env = {
      RATE_LIMIT_ENABLED: 'true',
      [RATE_LIMIT_PROVIDER_ENV]: 'acme/slow-store',
      [RATE_LIMIT_NAMESPACE_ENV]: 'prod',
    }

    await expect(
      prepareRateLimitProviderSelection({ env, registrations: [reg], startupTimeoutMs: 25 }),
    ).rejects.toMatchObject({
      code: 'timeout',
      providerId: 'acme/slow-store',
    })
    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(() => getPreparedRateLimitProvider(env)).toThrow(RateLimitProviderError)
  })

  it('skips the live startup healthcheck when skipStartupHealthcheck is true and caches the prepared provider', async () => {
    const healthcheckSpy = jest.fn(async () => ({ ok: false, detail: 'backend offline during db migrate' }))
    const store: RateLimitStore = {
      ...createInMemoryReferenceStore(),
      healthcheck: healthcheckSpy,
    }
    const def = defineRateLimitProvider({
      id: 'acme/offline-cli-store',
      settings: z.object({}).strict(),
      capability: () => ({ placement: 'shared' }),
      create: () => store,
    })
    const reg = defineRateLimitProviderRegistration({
      id: 'acme/offline-cli-store',
      load: async () => def,
      settings: () => ({}),
    })
    const env = {
      RATE_LIMIT_ENABLED: 'true',
      [RATE_LIMIT_PROVIDER_ENV]: 'acme/offline-cli-store',
      [RATE_LIMIT_NAMESPACE_ENV]: 'prod',
    }

    const prepared = await prepareRateLimitProviderSelection({
      env,
      registrations: [reg],
      skipStartupHealthcheck: true,
    })
    expect(prepared?.id).toBe('acme/offline-cli-store')
    expect(healthcheckSpy).not.toHaveBeenCalled()

    // Subsequent in-process preparation (e.g. createRequestContainer during db migrate / init) reuses the prepared store.
    const reused = await prepareRateLimitProviderSelection({ env, registrations: [reg] })
    expect(reused).toBe(prepared)
    expect(healthcheckSpy).not.toHaveBeenCalled()
  })
})
