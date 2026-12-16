import { encryptWithAesGcm, generateDek } from '../aes'
import { EncryptionUnavailableError } from '../encryptionUnavailableError'
import {
  createKmsService,
  deriveTenantDekWithSecret,
  notifyDekInvalidated,
  resetKmsServiceForTests,
  type KmsService,
  type TenantDek,
} from '../kms'
import { resetKmsDriverStateForTests } from '../kms-driver'
import {
  DEK_CACHE_FLUSH_THRESHOLD,
  DECRYPT_DURATION_SAMPLE_EVERY,
  ENCRYPTION_DEK_CACHE_METRIC,
  ENCRYPTION_DECRYPT_DURATION_METRIC,
  flushEncryptionMetrics,
  recordDekCacheMetric,
  recordDecryptDurationMetric,
  resetEncryptionMetricsFailureGuardForTests,
  resetEncryptionMetricsForTests,
} from '../metrics'
import { TenantDataEncryptionService } from '../tenantDataEncryptionService'
import {
  collectTelemetryMetrics,
  registerTelemetryRuntime,
  resetTelemetryMetricCollectors,
  resetTelemetryRuntime,
  type TelemetryMetricPoint,
  type TelemetryRuntime,
} from '../../telemetry/runtime'

const savedEnv = { ...process.env }
const originalFetch = globalThis.fetch

function createRecordingRuntime(overrides: Partial<TelemetryRuntime> = {}) {
  const points: TelemetryMetricPoint[] = []
  const reportError = jest.fn()
  const runtime: TelemetryRuntime = {
    canUseGlobalTracePropagation: () => false,
    captureTraceContext: () => ({}),
    continueTrace: (_carrier, _name, fn) => fn(),
    recordMetric: jest.fn((point: TelemetryMetricPoint) => {
      points.push(point)
    }),
    recordHttpDuration: jest.fn(),
    reportError,
    shutdown: async () => {},
    ...overrides,
  }
  const dispose = registerTelemetryRuntime(runtime)
  return { points, reportError, runtime, dispose }
}

function makePolicyEm(fields: Array<{ field: string }> = [{ field: 'secret' }], onExecute?: () => Promise<void> | void) {
  return {
    execute: jest.fn(async (_sql: string, params: readonly unknown[] = []) => {
      await onExecute?.()
      return [{
        entity_id: params[0],
        tenant_id: params[1] ?? null,
        organization_id: null,
        fields_json: fields,
      }]
    }),
  }
}

describe('tenant data encryption telemetry metrics', () => {
  beforeEach(async () => {
    process.env = { ...savedEnv, TENANT_DATA_ENCRYPTION: 'yes' }
    delete process.env.VAULT_ADDR
    delete process.env.VAULT_TOKEN
    delete process.env.TENANT_DATA_ENCRYPTION_KEY
    delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    delete process.env.OM_KMS_DRIVER
    resetTelemetryRuntime()
    resetTelemetryMetricCollectors()
    resetEncryptionMetricsForTests()
    await resetKmsDriverStateForTests()
    resetKmsServiceForTests()
    TenantDataEncryptionService.resetProcessKeyCachesForTests()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    resetTelemetryRuntime()
    resetTelemetryMetricCollectors()
    resetEncryptionMetricsForTests()
    jest.restoreAllMocks()
  })

  afterAll(async () => {
    process.env = savedEnv
    resetTelemetryRuntime()
    await resetKmsDriverStateForTests()
    resetKmsServiceForTests()
  })

  it('records service DEK cache miss on first decrypt and hit on second decrypt (legacy KMS)', async () => {
    const { points } = createRecordingRuntime()
    const key = generateDek()
    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: jest.fn(async (tenantId: string): Promise<TenantDek> => ({
        tenantId,
        key,
        fetchedAt: Date.now(),
      })),
      createTenantDek: jest.fn(async () => null),
    }
    const service = new TenantDataEncryptionService(makePolicyEm() as never, { kms, isolatedKeyCache: true })
    const sealed = encryptWithAesGcm('hello-world', key).value

    const first = await service.decryptEntityPayload('customers:person', { secret: sealed }, 'tenant-metrics-1')
    const second = await service.decryptEntityPayload('customers:person', { secret: sealed }, 'tenant-metrics-1')

    expect(first.secret).toBe('hello-world')
    expect(second.secret).toBe('hello-world')

    // Below threshold, DEK cache increments stay coalesced until flushed.
    expect(points.filter((p) => p.name === ENCRYPTION_DEK_CACHE_METRIC)).toHaveLength(0)
    flushEncryptionMetrics()

    const cachePoints = points.filter((p) => p.name === ENCRYPTION_DEK_CACHE_METRIC)
    expect(cachePoints).toEqual(expect.arrayContaining([
      {
        kind: 'counter',
        name: ENCRYPTION_DEK_CACHE_METRIC,
        value: 1,
        unit: '{lookup}',
        labels: { cache: 'service', outcome: 'miss' },
      },
      {
        kind: 'counter',
        name: ENCRYPTION_DEK_CACHE_METRIC,
        value: 1,
        unit: '{lookup}',
        labels: { cache: 'service', outcome: 'hit' },
      },
    ]))
    expect(cachePoints).toHaveLength(2)
    // Ensure no tenant/entity/key identifiers leak into labels
    for (const point of points) {
      const serialized = JSON.stringify(point.labels ?? {})
      expect(serialized).not.toContain('tenant-metrics-1')
      expect(serialized).not.toContain('customers:person')
      expect(serialized).not.toContain(key)
    }
  })

  it('records one miss and one coalesced for two concurrent cold reads, then hit on subsequent read (strict/Vault KMS)', async () => {
    const { points } = createRecordingRuntime()
    const key = generateDek()
    let releaseFetch: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { releaseFetch = resolve })

    const cached = new Map<string, TenantDek>()
    const kms: KmsService = {
      isHealthy: () => true,
      getCachedTenantDek: (tenantId: string) => cached.get(tenantId) ?? null,
      getTenantDek: jest.fn(async () => null),
      createTenantDek: jest.fn(async () => null),
      resolveTenantWriteDek: jest.fn(async (tenantId: string): Promise<TenantDek> => {
        await gate
        const dek: TenantDek = { tenantId, key, fetchedAt: Date.now() }
        cached.set(tenantId, dek)
        return dek
      }),
    }
    const service = new TenantDataEncryptionService(makePolicyEm() as never, { kms, isolatedKeyCache: true })
    const sealed = encryptWithAesGcm('vault-secret', key).value

    const p1 = service.decryptEntityPayload('customers:person', { secret: sealed }, 'tenant-concurrent-1')
    const p2 = service.decryptEntityPayload('customers:person', { secret: sealed }, 'tenant-concurrent-1')
    await new Promise((resolve) => setImmediate(resolve))
    releaseFetch()

    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.secret).toBe('vault-secret')
    expect(r2.secret).toBe('vault-secret')

    const r3 = await service.decryptEntityPayload('customers:person', { secret: sealed }, 'tenant-concurrent-1')
    expect(r3.secret).toBe('vault-secret')

    flushEncryptionMetrics()
    const cachePoints = points.filter((p) => p.name === ENCRYPTION_DEK_CACHE_METRIC)
    expect(cachePoints).toEqual(expect.arrayContaining([
      expect.objectContaining({ value: 1, labels: { cache: 'service', outcome: 'miss' } }),
      expect.objectContaining({ value: 1, labels: { cache: 'service', outcome: 'coalesced' } }),
      expect.objectContaining({ value: 1, labels: { cache: 'service', outcome: 'hit' } }),
    ]))
    expect(cachePoints).toHaveLength(3)
  })

  it('records miss and coalesced for concurrent strict write lookups, then hit on warm lookup', async () => {
    const { points } = createRecordingRuntime()
    const key = generateDek()
    let releaseFetch: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { releaseFetch = resolve })

    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: jest.fn(async () => null),
      createTenantDek: jest.fn(async () => null),
      resolveTenantWriteDek: jest.fn(async (tenantId: string): Promise<TenantDek> => {
        await gate
        return { tenantId, key, fetchedAt: Date.now() }
      }),
    }
    const service = new TenantDataEncryptionService(makePolicyEm() as never, { kms, isolatedKeyCache: true })

    const p1 = service.getWriteDek('tenant-strict-write')
    const p2 = service.getWriteDek('tenant-strict-write')
    await new Promise((resolve) => setImmediate(resolve))
    releaseFetch()
    await Promise.all([p1, p2])
    await service.getWriteDek('tenant-strict-write')

    flushEncryptionMetrics()
    const cachePoints = points.filter((p) => p.name === ENCRYPTION_DEK_CACHE_METRIC)
    expect(cachePoints).toEqual(expect.arrayContaining([
      expect.objectContaining({ value: 1, labels: { cache: 'service', outcome: 'miss' } }),
      expect.objectContaining({ value: 1, labels: { cache: 'service', outcome: 'coalesced' } }),
      expect.objectContaining({ value: 1, labels: { cache: 'service', outcome: 'hit' } }),
    ]))
    expect(cachePoints).toHaveLength(3)
  })

  it('records cache miss on cold unhealthy strict-write read', async () => {
    const { points } = createRecordingRuntime()
    const key = generateDek()
    const kms: KmsService = {
      isHealthy: () => false,
      getCachedTenantDek: () => null,
      getTenantDek: jest.fn(async () => null),
      createTenantDek: jest.fn(async () => null),
      resolveTenantWriteDek: jest.fn(async () => null),
    }
    const service = new TenantDataEncryptionService(makePolicyEm() as never, { kms, isolatedKeyCache: true })
    const sealed = encryptWithAesGcm('unhealthy-secret', key).value

    await expect(
      service.decryptEntityPayload('customers:person', { secret: sealed }, 'tenant-unhealthy-strict'),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)

    flushEncryptionMetrics()
    const cachePoints = points.filter((p) => p.name === ENCRYPTION_DEK_CACHE_METRIC)
    expect(cachePoints.map((p) => p.labels)).toEqual([
      { cache: 'service', outcome: 'miss' },
    ])
    // decryptFields never ran, so no decrypt duration histogram should be emitted
    expect(points.filter((p) => p.name === ENCRYPTION_DECRYPT_DURATION_METRIC)).toHaveLength(0)
  })

  it('records derived DEK cache miss, coalesced, and hit for env-key derivation', async () => {
    const { points } = createRecordingRuntime()
    const secret = `env-secret-for-metrics-${Date.now()}`
    const tenantId = `tenant-derived-${Date.now()}`

    const [a, b] = await Promise.all([
      deriveTenantDekWithSecret(secret, tenantId),
      deriveTenantDekWithSecret(secret, tenantId),
    ])
    const c = await deriveTenantDekWithSecret(secret, tenantId)

    expect(a?.key).toBeTruthy()
    expect(b?.key).toBe(a?.key)
    expect(c?.key).toBe(a?.key)

    flushEncryptionMetrics()
    const derivedPoints = points.filter(
      (p) => p.name === ENCRYPTION_DEK_CACHE_METRIC && p.labels?.cache === 'derived',
    )
    expect(derivedPoints).toEqual(expect.arrayContaining([
      {
        kind: 'counter',
        name: ENCRYPTION_DEK_CACHE_METRIC,
        value: 1,
        unit: '{lookup}',
        labels: { cache: 'derived', outcome: 'miss' },
      },
      {
        kind: 'counter',
        name: ENCRYPTION_DEK_CACHE_METRIC,
        value: 1,
        unit: '{lookup}',
        labels: { cache: 'derived', outcome: 'coalesced' },
      },
      {
        kind: 'counter',
        name: ENCRYPTION_DEK_CACHE_METRIC,
        value: 1,
        unit: '{lookup}',
        labels: { cache: 'derived', outcome: 'hit' },
      },
    ]))
    expect(derivedPoints).toHaveLength(3)
  })

  it('drops pending derived cache fills on DEK invalidation', async () => {
    const { points } = createRecordingRuntime()
    const secret = 'env-secret-for-derived-invalidation'
    const tenantId = 'tenant-derived-invalidation'
    const pending = deriveTenantDekWithSecret(secret, tenantId)
    notifyDekInvalidated(tenantId)
    const previous = await pending

    await expect(deriveTenantDekWithSecret(secret, tenantId)).resolves.toMatchObject({ key: previous?.key })
    flushEncryptionMetrics()
    expect(points.filter((point) => point.labels?.cache === 'derived')).toEqual([
      {
        kind: 'counter',
        name: ENCRYPTION_DEK_CACHE_METRIC,
        value: 2,
        unit: '{lookup}',
        labels: { cache: 'derived', outcome: 'miss' },
      },
    ])
  })

  it('records both service and derived cache metrics through DerivedKmsService', async () => {
    process.env.TENANT_DATA_ENCRYPTION_KEY = `derived-kms-secret-${Date.now()}`
    const { points } = createRecordingRuntime()
    const kms = createKmsService()
    const service = new TenantDataEncryptionService(makePolicyEm() as never, { kms, isolatedKeyCache: true })
    const tenantId = `tenant-derived-kms-${Date.now()}`

    const dek = await service.getDek(tenantId)
    expect(dek).not.toBeNull()
    const sealed = encryptWithAesGcm('derived-payload', (dek as TenantDek).key).value
    const decrypted = await service.decryptEntityPayload('customers:person', { secret: sealed }, tenantId)
    expect(decrypted.secret).toBe('derived-payload')

    flushEncryptionMetrics()
    const cachePoints = points.filter((p) => p.name === ENCRYPTION_DEK_CACHE_METRIC)
    expect(cachePoints).toEqual(expect.arrayContaining([
      expect.objectContaining({ value: 1, labels: { cache: 'service', outcome: 'miss' } }),
      expect.objectContaining({ value: 1, labels: { cache: 'derived', outcome: 'miss' } }),
      expect.objectContaining({ value: 1, labels: { cache: 'service', outcome: 'hit' } }),
    ]))
    expect(cachePoints).toHaveLength(3)
  })

  it('records om.encryption.decrypt.duration once per decryptEntityPayload call excluding DB and KMS wait time', async () => {
    const { points } = createRecordingRuntime()
    let clockMs = 1_000
    jest.spyOn(performance, 'now').mockImplementation(() => clockMs)

    const primaryKey = generateDek()
    const fallbackKey = generateDek()

    const em = makePolicyEm(
      [{ field: 'primaryField' }, { field: 'fallbackField' }],
      async () => {
        // Simulate 500 ms DB policy query wait — must NOT appear in decrypt duration
        clockMs += 500
      },
    )
    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: jest.fn(async (tenantId: string): Promise<TenantDek> => {
        // Simulate 300 ms KMS fetch wait — must NOT appear in decrypt duration
        clockMs += 300
        return { tenantId, key: primaryKey, fetchedAt: Date.now() }
      }),
      getTenantReadDeks: jest.fn(async (tenantId: string): Promise<TenantDek[]> => {
        // Simulate 400 ms fallback KMS listing wait — must NOT appear in decrypt duration
        clockMs += 400
        return [
          { tenantId, key: primaryKey, fetchedAt: Date.now() },
          { tenantId, key: fallbackKey, fetchedAt: Date.now() },
        ]
      }),
      createTenantDek: jest.fn(async () => null),
    }

    const service = new TenantDataEncryptionService(em as never, { kms, isolatedKeyCache: true })
    const origDecryptFields = (service as unknown as {
      decryptFields: (obj: Record<string, unknown>, fields: unknown[], deks: readonly TenantDek[]) => Record<string, unknown>
    }).decryptFields.bind(service)
    const decryptFieldDurations = [1.5, 2.5]
    jest.spyOn(
      service as unknown as { decryptFields: (...args: unknown[]) => Record<string, unknown> },
      'decryptFields',
    ).mockImplementation((...args: unknown[]) => {
      const advance = decryptFieldDurations.shift() ?? 0
      clockMs += advance
      return origDecryptFields(
        args[0] as Record<string, unknown>,
        args[1] as unknown[],
        args[2] as readonly TenantDek[],
      )
    })

    const payload = {
      primaryField: encryptWithAesGcm('alpha', primaryKey).value,
      fallbackField: encryptWithAesGcm('beta', fallbackKey).value,
    }
    const decrypted = await service.decryptEntityPayload('customers:person', payload, 'tenant-clock')

    expect(decrypted).toEqual({ primaryField: 'alpha', fallbackField: 'beta' })
    const durationPoints = points.filter((p) => p.name === ENCRYPTION_DECRYPT_DURATION_METRIC)
    expect(durationPoints).toHaveLength(1)
    expect(durationPoints[0]).toEqual({
      kind: 'histogram',
      name: ENCRYPTION_DECRYPT_DURATION_METRIC,
      value: 0.004,
      unit: 's',
    })
    expect(durationPoints[0]?.labels).toBeUndefined()
  })

  it('skips performance.now() completely when no telemetry runtime is active', async () => {
    resetTelemetryRuntime()
    const perfSpy = jest.spyOn(performance, 'now')
    const key = generateDek()
    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: jest.fn(async (tenantId: string): Promise<TenantDek> => ({
        tenantId,
        key,
        fetchedAt: Date.now(),
      })),
      createTenantDek: jest.fn(async () => null),
    }
    const service = new TenantDataEncryptionService(makePolicyEm() as never, { kms, isolatedKeyCache: true })
    const sealed = encryptWithAesGcm('no-telemetry', key).value

    const result = await service.decryptEntityPayload('customers:person', { secret: sealed }, 'tenant-off')
    expect(result.secret).toBe('no-telemetry')
    expect(perfSpy).not.toHaveBeenCalled()
  })

  it('skips performance.now() when telemetry runtime has no recordMetric hook', async () => {
    createRecordingRuntime({ recordMetric: undefined })
    const perfSpy = jest.spyOn(performance, 'now')
    const key = generateDek()
    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: jest.fn(async (tenantId: string): Promise<TenantDek> => ({
        tenantId,
        key,
        fetchedAt: Date.now(),
      })),
      createTenantDek: jest.fn(async () => null),
    }
    const service = new TenantDataEncryptionService(makePolicyEm() as never, { kms, isolatedKeyCache: true })
    const sealed = encryptWithAesGcm('no-metric-hook', key).value

    const result = await service.decryptEntityPayload('customers:person', { secret: sealed }, 'tenant-no-hook')
    expect(result.secret).toBe('no-metric-hook')
    expect(perfSpy).not.toHaveBeenCalled()
  })

  it('succeeds when the metric sink throws and reports the failure once per metric without breaking decryption', async () => {
    const { reportError } = createRecordingRuntime({
      recordMetric: jest.fn(() => {
        throw new Error('metric sink boom')
      }),
    })
    const key = generateDek()
    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: jest.fn(async (tenantId: string): Promise<TenantDek> => ({
        tenantId,
        key,
        fetchedAt: Date.now(),
      })),
      createTenantDek: jest.fn(async () => null),
    }
    const service = new TenantDataEncryptionService(makePolicyEm() as never, { kms, isolatedKeyCache: true })
    const sealed = encryptWithAesGcm('resilient', key).value

    const first = await service.decryptEntityPayload('customers:person', { secret: sealed }, 'tenant-throw')
    const second = await service.decryptEntityPayload('customers:person', { secret: sealed }, 'tenant-throw')
    flushEncryptionMetrics()

    expect(first.secret).toBe('resilient')
    expect(second.secret).toBe('resilient')
    expect(reportError).toHaveBeenCalledTimes(2)
    expect(reportError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        module: 'telemetry',
        code: 'telemetry.encryption_metric_failed',
        attributes: { metric: ENCRYPTION_DEK_CACHE_METRIC },
      }),
    )
    expect(reportError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        module: 'telemetry',
        code: 'telemetry.encryption_metric_failed',
        attributes: { metric: ENCRYPTION_DECRYPT_DURATION_METRIC },
      }),
    )
  })

  it('succeeds even when both recordMetric and reportError throw', async () => {
    createRecordingRuntime({
      recordMetric: jest.fn(() => {
        throw new Error('metric sink boom')
      }),
      reportError: jest.fn(() => {
        throw new Error('error reporter boom')
      }),
    })
    const key = generateDek()
    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: jest.fn(async (tenantId: string): Promise<TenantDek> => ({
        tenantId,
        key,
        fetchedAt: Date.now(),
      })),
      createTenantDek: jest.fn(async () => null),
    }
    const service = new TenantDataEncryptionService(makePolicyEm() as never, { kms, isolatedKeyCache: true })
    const sealed = encryptWithAesGcm('still-works', key).value

    const result = await service.decryptEntityPayload('customers:person', { secret: sealed }, 'tenant-double-throw')
    expect(result.secret).toBe('still-works')
  })

  it('records miss again after legacy dekCache entry expires', async () => {
    const { points } = createRecordingRuntime()
    let now = 1_700_000_000_000
    jest.spyOn(Date, 'now').mockImplementation(() => now)
    const key = generateDek()
    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: jest.fn(async (tenantId: string): Promise<TenantDek> => ({
        tenantId,
        key,
        fetchedAt: now,
      })),
      createTenantDek: jest.fn(async () => null),
    }
    const service = new TenantDataEncryptionService(makePolicyEm() as never, { kms, isolatedKeyCache: true })
    const sealed = encryptWithAesGcm('ttl-secret', key).value

    await service.decryptEntityPayload('customers:person', { secret: sealed }, 'tenant-ttl')
    await service.decryptEntityPayload('customers:person', { secret: sealed }, 'tenant-ttl')
    now += 15 * 60 * 1000 + 1
    await service.decryptEntityPayload('customers:person', { secret: sealed }, 'tenant-ttl')

    flushEncryptionMetrics()
    const cachePoints = points.filter((p) => p.name === ENCRYPTION_DEK_CACHE_METRIC)
    expect(cachePoints).toEqual(expect.arrayContaining([
      expect.objectContaining({ value: 2, labels: { cache: 'service', outcome: 'miss' } }),
      expect.objectContaining({ value: 1, labels: { cache: 'service', outcome: 'hit' } }),
    ]))
    expect(cachePoints).toHaveLength(2)
  })

  it('does not double-count miss on unhealthy cold getReadDeks for non-strict KMS with getTenantReadDeks', async () => {
    const { points } = createRecordingRuntime()
    const kms: KmsService = {
      isHealthy: () => false,
      getCachedTenantDek: () => null,
      getTenantDek: jest.fn(async () => null),
      getTenantReadDeks: jest.fn(async () => []),
      createTenantDek: jest.fn(async () => null),
    }
    const service = new TenantDataEncryptionService(makePolicyEm() as never, { kms, isolatedKeyCache: true })

    expect(await service.getReadDeks('tenant-unhealthy-non-strict')).toEqual([])
    flushEncryptionMetrics()
    const cachePoints = points.filter((p) => p.name === ENCRYPTION_DEK_CACHE_METRIC)
    expect(cachePoints.map((p) => p.labels)).toEqual([
      { cache: 'service', outcome: 'miss' },
    ])
  })

  it('records hit for unhealthy legacy KMS when key is held in KMS cache', async () => {
    const { points } = createRecordingRuntime()
    const key = generateDek()
    const heldDek: TenantDek = { tenantId: 'tenant-unhealthy-hit', key, fetchedAt: Date.now() }
    const kms: KmsService = {
      isHealthy: () => false,
      getCachedTenantDek: () => heldDek,
      getTenantDek: jest.fn(async () => null),
      createTenantDek: jest.fn(async () => null),
    }
    const service = new TenantDataEncryptionService(makePolicyEm() as never, { kms, isolatedKeyCache: true })
    const sealed = encryptWithAesGcm('held-during-outage', key).value

    const result = await service.decryptEntityPayload('customers:person', { secret: sealed }, 'tenant-unhealthy-hit')
    expect(result.secret).toBe('held-during-outage')
    flushEncryptionMetrics()
    const cachePoints = points.filter((p) => p.name === ENCRYPTION_DEK_CACHE_METRIC)
    expect(cachePoints.map((p) => p.labels)).toEqual([
      { cache: 'service', outcome: 'hit' },
    ])
  })

  it('emits a single service hit on warm getReadDeks and getCurrentReadDek under Vault-only strict KMS', async () => {
    const { points } = createRecordingRuntime()
    const key = generateDek()
    const cached = new Map<string, TenantDek>()
    const kms: KmsService = {
      isHealthy: () => true,
      getCachedTenantDek: (tenantId: string) => cached.get(tenantId) ?? null,
      getTenantDek: jest.fn(async () => null),
      createTenantDek: jest.fn(async () => null),
      resolveTenantWriteDek: jest.fn(async (tenantId: string): Promise<TenantDek> => {
        const dek: TenantDek = { tenantId, key, fetchedAt: Date.now() }
        cached.set(tenantId, dek)
        return dek
      }),
    }
    const service = new TenantDataEncryptionService(makePolicyEm() as never, { kms, isolatedKeyCache: true })

    // Warm via write lookup first
    await service.getWriteDek('tenant-vault-warm')
    flushEncryptionMetrics()
    points.length = 0

    const readDeks = await service.getReadDeks('tenant-vault-warm')
    const currentDek = await service.getCurrentReadDek('tenant-vault-warm')

    expect(readDeks).toHaveLength(1)
    expect(currentDek?.key).toBe(key)
    flushEncryptionMetrics()
    const cachePoints = points.filter((p) => p.name === ENCRYPTION_DEK_CACHE_METRIC)
    expect(cachePoints).toEqual([
      expect.objectContaining({ value: 2, labels: { cache: 'service', outcome: 'hit' } }),
    ])
  })

  it('records hit for strict-write remembered absent entry and avoids extra unhealthy miss in getStrictReadDeks', async () => {
    const { points } = createRecordingRuntime()
    let healthy = true
    const kms: KmsService = {
      isHealthy: () => healthy,
      getTenantDek: jest.fn(async () => null),
      createTenantDek: jest.fn(async () => null),
      resolveTenantWriteDek: jest.fn(async () => null),
    }
    const service = new TenantDataEncryptionService(makePolicyEm() as never, { kms, isolatedKeyCache: true })

    expect(await service.getWriteDek('tenant-absent')).toBeNull()
    expect(await service.getWriteDek('tenant-absent')).toBeNull()
    healthy = false
    expect(await service.getStrictReadDeks('tenant-absent')).toEqual([])

    flushEncryptionMetrics()
    const cachePoints = points.filter((p) => p.name === ENCRYPTION_DEK_CACHE_METRIC)
    expect(cachePoints).toEqual(expect.arrayContaining([
      expect.objectContaining({ value: 1, labels: { cache: 'service', outcome: 'miss' } }),
      expect.objectContaining({ value: 2, labels: { cache: 'service', outcome: 'hit' } }),
    ]))
    expect(cachePoints).toHaveLength(2)
  })

  it('skips timing and metric emission on decryptEntityPayload early returns when telemetry is active', async () => {
    const { points } = createRecordingRuntime()
    const perfSpy = jest.spyOn(performance, 'now')
    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: jest.fn(async () => null),
      createTenantDek: jest.fn(async () => null),
    }

    // Empty encryption map
    const serviceEmptyMap = new TenantDataEncryptionService(makePolicyEm([]) as never, { kms, isolatedKeyCache: true })
    await serviceEmptyMap.decryptEntityPayload('customers:person', { secret: 'plain' }, 'tenant-empty')

    // Encryption disabled
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    const serviceDisabled = new TenantDataEncryptionService(makePolicyEm() as never, { kms, isolatedKeyCache: true })
    await serviceDisabled.decryptEntityPayload('customers:person', { secret: 'plain' }, 'tenant-disabled')

    expect(perfSpy).not.toHaveBeenCalled()
    expect(points).toEqual([])
  })

  it('still records pass-1 decrypt duration when finish() throws EncryptionUnavailableError', async () => {
    const { points } = createRecordingRuntime()
    let clockMs = 500
    jest.spyOn(performance, 'now').mockImplementation(() => clockMs)

    const wrongKey = generateDek()
    const otherKey = generateDek()
    const kms: KmsService = {
      isHealthy: () => false,
      getCachedTenantDek: (tenantId: string) => ({ tenantId, key: wrongKey, fetchedAt: Date.now() }),
      getTenantDek: jest.fn(async () => null),
      createTenantDek: jest.fn(async () => null),
    }
    const service = new TenantDataEncryptionService(makePolicyEm() as never, { kms, isolatedKeyCache: true })
    jest.spyOn(service, 'isReadKeyUnavailable').mockReturnValue(true)
    const origDecryptFields = (service as unknown as {
      decryptFields: (obj: Record<string, unknown>, fields: unknown[], deks: readonly TenantDek[]) => Record<string, unknown>
    }).decryptFields.bind(service)
    jest.spyOn(
      service as unknown as { decryptFields: (...args: unknown[]) => Record<string, unknown> },
      'decryptFields',
    ).mockImplementation((...args: unknown[]) => {
      clockMs += 3
      return origDecryptFields(
        args[0] as Record<string, unknown>,
        args[1] as unknown[],
        args[2] as readonly TenantDek[],
      )
    })

    const sealedWithOther = encryptWithAesGcm('unopenable', otherKey).value
    await expect(
      service.decryptEntityPayload('customers:person', { secret: sealedWithOther }, 'tenant-throw-finish'),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)

    const durationPoints = points.filter((p) => p.name === ENCRYPTION_DECRYPT_DURATION_METRIC)
    expect(durationPoints).toEqual([
      {
        kind: 'histogram',
        name: ENCRYPTION_DECRYPT_DURATION_METRIC,
        value: 0.003,
        unit: 's',
      },
    ])
  })

  it('shares reportedMetricFailures across isolated module loads via globalThis Symbol.for', () => {
    type MetricsModule = typeof import('../metrics')
    const loadIsolatedMetrics = (): MetricsModule => {
      let loaded: MetricsModule | null = null
      jest.isolateModules(() => {
        loaded = jest.requireActual('../metrics') as MetricsModule
      })
      if (!loaded) throw new Error('[internal] metrics module failed to load')
      return loaded
    }

    const { reportError } = createRecordingRuntime({
      recordMetric: jest.fn(() => {
        throw new Error('metric sink boom')
      }),
    })

    const copyA = loadIsolatedMetrics()
    const copyB = loadIsolatedMetrics()
    expect(copyA).not.toBe(copyB)

    copyA.recordDekCacheMetric('service', 'hit')
    copyA.flushEncryptionMetrics()
    expect(reportError).toHaveBeenCalledTimes(1)

    const guardSymbol = Symbol.for('@open-mercato/shared/encryption-metric-failure-guard')
    const guardSet = (globalThis as Record<symbol, unknown>)[guardSymbol]
    expect(guardSet).toBeInstanceOf(Set)
    expect((guardSet as Set<string>).has(ENCRYPTION_DEK_CACHE_METRIC)).toBe(true)

    // Second isolated module copy reads the same globalThis guard and suppresses duplicates
    copyB.recordDekCacheMetric('service', 'miss')
    copyB.flushEncryptionMetrics()
    expect(reportError).toHaveBeenCalledTimes(1)

    // Resetting through copyB clears the shared globalThis guard for copyA too
    copyB.resetEncryptionMetricsFailureGuardForTests()
    expect((guardSet as Set<string>).size).toBe(0)

    copyA.recordDekCacheMetric('service', 'hit')
    copyA.flushEncryptionMetrics()
    expect(reportError).toHaveBeenCalledTimes(2)
  })

  it('re-reports metric sink failures after a successful recovery emit', async () => {
    let shouldFail = true
    const points: TelemetryMetricPoint[] = []
    const { reportError } = createRecordingRuntime({
      recordMetric: jest.fn((point: TelemetryMetricPoint) => {
        if (shouldFail) throw new Error('transient sink failure')
        points.push(point)
      }),
    })
    const key = generateDek()
    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: jest.fn(async (tenantId: string): Promise<TenantDek> => ({
        tenantId,
        key,
        fetchedAt: Date.now(),
      })),
      createTenantDek: jest.fn(async () => null),
    }
    const service = new TenantDataEncryptionService(makePolicyEm() as never, { kms, isolatedKeyCache: true })
    const sealed = encryptWithAesGcm('recover-me', key).value

    // Initial failures: reported once per metric name (2 total)
    await service.decryptEntityPayload('customers:person', { secret: sealed }, 'tenant-recovery')
    flushEncryptionMetrics()
    await service.decryptEntityPayload('customers:person', { secret: sealed }, 'tenant-recovery')
    flushEncryptionMetrics()
    recordDecryptDurationMetric(0.001)
    expect(reportError).toHaveBeenCalledTimes(2)

    // Recovery: successful emit clears the failure guard for both metric names
    shouldFail = false
    const recovered = await service.decryptEntityPayload('customers:person', { secret: sealed }, 'tenant-recovery')
    expect(recovered.secret).toBe('recover-me')
    flushEncryptionMetrics()
    recordDecryptDurationMetric(0.001)
    expect(points.map((p) => p.name)).toEqual([
      ENCRYPTION_DEK_CACHE_METRIC,
      ENCRYPTION_DECRYPT_DURATION_METRIC,
    ])

    // Re-failure: reports again once per metric name (4 total) and suppresses further duplicates
    shouldFail = true
    await service.decryptEntityPayload('customers:person', { secret: sealed }, 'tenant-recovery')
    flushEncryptionMetrics()
    recordDecryptDurationMetric(0.001)
    await service.decryptEntityPayload('customers:person', { secret: sealed }, 'tenant-recovery')
    flushEncryptionMetrics()
    recordDecryptDurationMetric(0.001)
    expect(reportError).toHaveBeenCalledTimes(4)
  })

  it('swallows logger.warn throws inside the metric failure catch block without breaking decryption', async () => {
    const warnMock = jest.fn(() => {
      throw new Error('logger sink boom')
    })
    const { reportError } = createRecordingRuntime({
      recordMetric: jest.fn(() => {
        throw new Error('metric sink boom')
      }),
    })

    let IsolatedService: typeof TenantDataEncryptionService | null = null
    let isolatedFlush: (() => void) | null = null
    jest.isolateModules(() => {
      const mockLogger = {
        debug: jest.fn(),
        info: jest.fn(),
        warn: warnMock,
        error: jest.fn(),
        child: () => mockLogger,
      }
      jest.doMock('../../logger', () => ({
        createLogger: () => mockLogger,
      }))
      const mod = require('../tenantDataEncryptionService') as typeof import('../tenantDataEncryptionService')
      const metricsMod = require('../metrics') as typeof import('../metrics')
      IsolatedService = mod.TenantDataEncryptionService
      isolatedFlush = metricsMod.flushEncryptionMetrics
    })
    expect(IsolatedService).not.toBeNull()
    expect(isolatedFlush).not.toBeNull()

    const key = generateDek()
    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: jest.fn(async (tenantId: string): Promise<TenantDek> => ({
        tenantId,
        key,
        fetchedAt: Date.now(),
      })),
      createTenantDek: jest.fn(async () => null),
    }
    const service = new IsolatedService!(makePolicyEm() as never, { kms, isolatedKeyCache: true })
    const sealed = encryptWithAesGcm('still-decrypts', key).value

    const result = await service.decryptEntityPayload('customers:person', { secret: sealed }, 'tenant-logger-throw')
    isolatedFlush!()
    expect(result.secret).toBe('still-decrypts')
    expect(reportError).toHaveBeenCalledTimes(2)
    expect(warnMock).toHaveBeenCalledTimes(2)
  })

  it('still records pass-1 decrypt duration when getOtherReadDeks throws after pass-1 decryptFields', async () => {
    const { points } = createRecordingRuntime()
    let clockMs = 800
    jest.spyOn(performance, 'now').mockImplementation(() => clockMs)

    const primaryKey = generateDek()
    const otherKey = generateDek()
    const getTenantReadDeks = jest.fn(async () => {
      clockMs += 200
      throw new Error('fallback key listing failed')
    })
    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: jest.fn(async (tenantId: string): Promise<TenantDek> => ({
        tenantId,
        key: primaryKey,
        fetchedAt: Date.now(),
      })),
      getTenantReadDeks,
      createTenantDek: jest.fn(async () => null),
    }
    const service = new TenantDataEncryptionService(makePolicyEm() as never, { kms, isolatedKeyCache: true })
    const origDecryptFields = (service as unknown as {
      decryptFields: (obj: Record<string, unknown>, fields: unknown[], deks: readonly TenantDek[]) => Record<string, unknown>
    }).decryptFields.bind(service)
    jest.spyOn(
      service as unknown as { decryptFields: (...args: unknown[]) => Record<string, unknown> },
      'decryptFields',
    ).mockImplementation((...args: unknown[]) => {
      clockMs += 4.5
      return origDecryptFields(
        args[0] as Record<string, unknown>,
        args[1] as unknown[],
        args[2] as readonly TenantDek[],
      )
    })

    const sealedWithOther = encryptWithAesGcm('needs-other-key', otherKey).value
    await expect(
      service.decryptEntityPayload('customers:person', { secret: sealedWithOther }, 'tenant-throw-other-deks'),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)

    expect(getTenantReadDeks).toHaveBeenCalledWith('tenant-throw-other-deks')
    const durationPoints = points.filter((p) => p.name === ENCRYPTION_DECRYPT_DURATION_METRIC)
    expect(durationPoints).toEqual([
      {
        kind: 'histogram',
        name: ENCRYPTION_DECRYPT_DURATION_METRIC,
        value: 0.0045,
        unit: 's',
      },
    ])
  })

  it('coalesces DEK cache increments in memory, auto-flushes at threshold, and flushes via periodic collectors', () => {
    const { points } = createRecordingRuntime()

    // Increment just under the threshold — no immediate metric calls yet.
    for (let i = 0; i < DEK_CACHE_FLUSH_THRESHOLD - 1; i += 1) {
      recordDekCacheMetric('service', 'hit')
    }
    expect(points).toHaveLength(0)

    // One more lookup crosses the threshold and flushes the full coalesced batch.
    recordDekCacheMetric('service', 'hit')
    expect(points).toEqual([
      {
        kind: 'counter',
        name: ENCRYPTION_DEK_CACHE_METRIC,
        value: DEK_CACHE_FLUSH_THRESHOLD,
        unit: '{lookup}',
        labels: { cache: 'service', outcome: 'hit' },
      },
    ])

    // Subsequent sub-threshold counts flush through collectTelemetryMetrics() (the periodic sampler hook).
    recordDekCacheMetric('service', 'hit')
    recordDekCacheMetric('service', 'hit')
    recordDekCacheMetric('derived', 'miss')
    expect(points).toHaveLength(1)

    collectTelemetryMetrics()
    expect(points.slice(1)).toEqual([
      {
        kind: 'counter',
        name: ENCRYPTION_DEK_CACHE_METRIC,
        value: 2,
        unit: '{lookup}',
        labels: { cache: 'service', outcome: 'hit' },
      },
      {
        kind: 'counter',
        name: ENCRYPTION_DEK_CACHE_METRIC,
        value: 1,
        unit: '{lookup}',
        labels: { cache: 'derived', outcome: 'miss' },
      },
    ])

    // Flushing again with empty buckets emits nothing.
    flushEncryptionMetrics()
    expect(points).toHaveLength(3)
  })

  it('shares coalesced DEK cache buffers across isolated module loads via globalThis', () => {
    type MetricsModule = typeof import('../metrics')
    const loadIsolatedMetrics = (): MetricsModule => {
      let loaded: MetricsModule | null = null
      jest.isolateModules(() => {
        loaded = jest.requireActual('../metrics') as MetricsModule
      })
      if (!loaded) throw new Error('[internal] metrics module failed to load')
      return loaded
    }

    const { points } = createRecordingRuntime()
    const copyA = loadIsolatedMetrics()
    const copyB = loadIsolatedMetrics()
    expect(copyA).not.toBe(copyB)

    copyA.recordDekCacheMetric('service', 'hit')
    copyA.recordDekCacheMetric('service', 'hit')
    copyB.recordDekCacheMetric('service', 'hit')
    expect(points).toHaveLength(0)

    copyB.flushEncryptionMetrics()
    expect(points).toEqual([
      {
        kind: 'counter',
        name: ENCRYPTION_DEK_CACHE_METRIC,
        value: 3,
        unit: '{lookup}',
        labels: { cache: 'service', outcome: 'hit' },
      },
    ])
  })

  it('deterministically samples om.encryption.decrypt.duration at 1-in-N and skips performance.now() on unsampled rows', async () => {
    const { points } = createRecordingRuntime()
    const perfSpy = jest.spyOn(performance, 'now')
    const key = generateDek()
    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: jest.fn(async (tenantId: string): Promise<TenantDek> => ({
        tenantId,
        key,
        fetchedAt: Date.now(),
      })),
      createTenantDek: jest.fn(async () => null),
    }
    const service = new TenantDataEncryptionService(makePolicyEm() as never, { kms, isolatedKeyCache: true })
    const sealed = encryptWithAesGcm('sampled-row', key).value

    const totalRows = DECRYPT_DURATION_SAMPLE_EVERY + 1
    for (let i = 0; i < totalRows; i += 1) {
      const result = await service.decryptEntityPayload('customers:person', { secret: sealed }, 'tenant-sampled')
      expect(result.secret).toBe('sampled-row')
    }

    const durationPoints = points.filter((p) => p.name === ENCRYPTION_DECRYPT_DURATION_METRIC)
    expect(durationPoints).toHaveLength(2)
    // Only the 2 sampled rows (index 0 and index DECRYPT_DURATION_SAMPLE_EVERY) call performance.now() (2 calls each).
    expect(perfSpy).toHaveBeenCalledTimes(4)
  })
})
