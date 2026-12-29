import fs from 'node:fs'
import path from 'node:path'
import {
  getTelemetryRuntime,
  hasTelemetryHttpObserver,
  hasTelemetryJobObserver,
  hasTelemetryMetricObserver,
  recordTelemetryHttpDuration,
  recordTelemetryJobExecution,
  recordTelemetryMetric,
  registerTelemetryErrorReporter,
  registerTelemetryRuntime,
  resetDeferredShutdownForTests,
  resetTelemetryObserversForTests,
  resetTelemetryRuntime,
  startWorkerTelemetryObservers,
  withTelemetryTracingSuppressed,
} from './test-runtime-bridge'
import { startApmRuntime, stopApmRuntime, getActiveApmRuntime } from '../bootstrap'
import { registerApmWorkerTelemetry } from '../register-worker'
import {
  ApmCollector,
  isIgnoredOtelRuntimeMetric,
  normalizeApmTenantId,
} from '../lib/collector'
import { loadApmConfig } from '../lib/config'
import { ApmFlusher } from '../lib/flusher'
import { computeHistogramPercentileMs } from '../lib/histogram'
import { ApmRuntimeSampler } from '../lib/sampler'
import {
  ApmStartupFatalError,
  type ApmIsolationState,
  type ApmStorage,
  type ApmWindowPayload,
} from '../lib/storage/types'

function createMockStorage(overrides: Partial<ApmStorage> & { initialState?: ApmIsolationState } = {}): {
  storage: ApmStorage
  writtenPayloads: ApmWindowPayload[]
  stoppedInstances: { instanceId: string; stoppedAtIso: string }[]
  closed: boolean
  setIsolationState: (s: ApmIsolationState) => void
} {
  let isolationState: ApmIsolationState = overrides.initialState ?? 'ready'
  const writtenPayloads: ApmWindowPayload[] = []
  const stoppedInstances: { instanceId: string; stoppedAtIso: string }[] = []
  const tracker = { closed: false }

  const storage: ApmStorage = {
    getIsolationState: () => isolationState,
    hasSharedClusterWarning: () => false,
    isClusterIdentityVerified: () => true,
    verifyIsolation: async () => {
      isolationState = 'ready'
      return {
        ok: true,
        sharedClusterWarning: false,
        clusterIdentity: 'distinct',
        clusterIdentityVerified: true,
      }
    },
    migrate: async () => {
      isolationState = 'ready'
      return { appliedVersions: [], lockAcquired: true }
    },
    writeWindow: async (payload) => {
      writtenPayloads.push(payload)
      return { conflictDroppedRows: 0 }
    },
    upsertHeartbeat: async () => undefined,
    markInstanceStopped: async (instanceId, stoppedAtIso) => {
      stoppedInstances.push({ instanceId, stoppedAtIso })
    },
    runMaintenance: async () => ({ lockAcquired: true, partitionsCreated: 0, partitionsDropped: 0 }),
    probe: async () => ({
      configured: true,
      ok: isolationState === 'ready',
      latencyMs: 1,
      isolationState,
      clusterIdentityVerified: true,
      partitionHorizonDays: 3,
    }),
    queryOverview: async () => {
      throw new Error('Not used in Phase 2 tests')
    },
    close: async () => {
      tracker.closed = true
    },
    ...overrides,
  }

  return {
    storage,
    writtenPayloads,
    stoppedInstances,
    get closed() {
      return tracker.closed
    },
    setIsolationState: (s: ApmIsolationState) => {
      isolationState = s
    },
  }
}

describe('Enterprise APM Phase 2: collector, sampler, flusher, and two-entrypoint startup', () => {
  afterEach(async () => {
    await stopApmRuntime()
    resetTelemetryObserversForTests()
    resetTelemetryRuntime()
    resetDeferredShutdownForTests()
  })

  it('fixes PoC-5: monotonic rotate() ignores duplicate/early boundary calls', () => {
    let nowMs = Date.parse('2026-12-20T12:00:10.000Z')
    const config = loadApmConfig({ OM_ENABLE_ENTERPRISE_MODULES: 'true', OM_ENABLE_ENTERPRISE_MODULES_APM: 'true' })
    const collector = new ApmCollector({ config, role: 'server', now: () => nowMs })

    collector.recordHttp({
      method: 'GET',
      route: '/api/catalog/products',
      moduleId: 'catalog',
      status: 200,
      durationMs: 45,
      wallStartEpochMs: nowMs,
      tenantId: '11111111-1111-1111-1111-111111111111',
    })

    const boundary0 = collector.getActiveBoundaryMs()
    nowMs = boundary0 + 60_000
    const first = collector.rotate(boundary0)
    expect(first).not.toBeNull()
    expect(first?.minuteWindow.http.get('GET /api/catalog/products')?.reqCount).toBe(1)

    // Duplicate call with the same boundary MUST be a no-op
    const duplicate = collector.rotate(boundary0)
    expect(duplicate).toBeNull()
  })

  it('ignores OTel runtime metrics in dual OTel+APM mode and maps OSS labels/units accurately', async () => {
    const nowMs = Date.parse('2026-12-20T12:00:00.000Z')
    const config = loadApmConfig({ OM_ENABLE_ENTERPRISE_MODULES: 'true', OM_ENABLE_ENTERPRISE_MODULES_APM: 'true' })
    const collector = new ApmCollector({ config, role: 'server', now: () => nowMs })

    // Ignored OTel runtime metrics (must not double-count with APM sampler)
    const otelRuntimeMetrics = [
      'nodejs.eventloop.utilization',
      'nodejs.eventloop.delay.p50',
      'nodejs.eventloop.delay.p90',
      'nodejs.eventloop.delay.p99',
      'process.memory.usage',
      'v8js.memory.heap.used',
    ]
    for (const name of otelRuntimeMetrics) {
      expect(isIgnoredOtelRuntimeMetric(name)).toBe(true)
      collector.recordMetric({ kind: 'gauge', name, value: 999 })
    }

    // Valid OSS metrics with exact labels and units
    collector.recordMetric({
      kind: 'gauge',
      name: 'om.db.pool.connections',
      value: 7,
      labels: { pool: 'main', state: 'used' },
    })
    collector.recordMetric({
      kind: 'gauge',
      name: 'om.db.pool.connections',
      value: 13,
      labels: { pool: 'main', state: 'idle' },
    })
    // Queue wait time recorded in seconds (0.25s = 250ms)
    for (let i = 0; i < 25; i += 1) {
      collector.recordMetric({
        kind: 'histogram',
        name: 'om.queue.wait_time',
        value: 0.25,
        unit: 's',
        labels: { 'queue.name': 'orders' },
      })
    }
    // Cache operations: only op === 'get' should be tracked with targetKey = 'get'
    collector.recordMetric({ kind: 'counter', name: 'om.cache.operations', value: 1, labels: { op: 'get', outcome: 'hit' } })
    collector.recordMetric({ kind: 'counter', name: 'om.cache.operations', value: 1, labels: { op: 'get', outcome: 'miss' } })
    collector.recordMetric({ kind: 'counter', name: 'om.cache.operations', value: 1, labels: { op: 'set', outcome: 'ok' } })

    const sealed = collector.rotate(nowMs, { force: true })!
    const payload = await collector.serializeSealedWindow(sealed)

    // Zero ignored OTel runtime metrics present
    expect(payload.signalBuckets.some((s) => otelRuntimeMetrics.includes(s.metricName))).toBe(false)

    const usedPool = payload.signalBuckets.find((s) => s.metricName === 'om.db.pool.connections' && s.variant === 'used')
    expect(usedPool?.valSum).toBe(7)
    const idlePool = payload.signalBuckets.find((s) => s.metricName === 'om.db.pool.connections' && s.variant === 'idle')
    expect(idlePool?.valSum).toBe(13)

    const queueWait = payload.signalBuckets.find((s) => s.metricName === 'om.queue.wait_time' && s.targetKey === 'orders')
    expect(queueWait?.hist).not.toBeNull()
    const p95 = computeHistogramPercentileMs(queueWait!.hist!, 0.95)
    expect(p95.valueMs).toBeGreaterThanOrEqual(200)
    expect(p95.valueMs).toBeLessThanOrEqual(250)
  })

  it('normalizes raw HTTP tenantId (trim/lowercase/UUID), aggregates HTTP + queue jobs, and emits 0 tenant labels to OTel', async () => {
    let nowMs = Date.parse('2026-12-20T12:00:00.000Z')
    const config = {
      ...loadApmConfig({
        OM_ENABLE_ENTERPRISE_MODULES: 'true',
        OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
      }),
      maxRoutes: 2,
      maxTenants: 2,
    }
    const collector = new ApmCollector({ config, role: 'server', now: () => nowMs })

    expect(normalizeApmTenantId('  AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE  ')).toBe('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
    expect(normalizeApmTenantId('not-a-uuid')).toBe('__unscoped__')
    expect(normalizeApmTenantId(null)).toBe('__unscoped__')

    // Track OTel calls to ensure zero tenantId ever enters OTel
    const otelCalls: unknown[] = []
    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_c, _n, fn) => fn(),
      recordHttpDuration: (m, r, s, t) => otelCalls.push({ m, r, s, t }),
      reportError: () => undefined,
      shutdown: async () => undefined,
    })

    collector.recordHttp({
      method: 'GET',
      route: '/api/a',
      status: 200,
      durationMs: 40,
      wallStartEpochMs: nowMs,
      tenantId: '  11111111-1111-1111-1111-111111111111 ',
    })
    collector.recordHttp({
      method: 'GET',
      route: '/api/b',
      status: 409,
      durationMs: 800,
      wallStartEpochMs: nowMs,
      tenantId: 'not-a-valid-uuid',
    })
    // Overflow 3rd route -> __other__
    collector.recordHttp({
      method: 'POST',
      route: '/api/c',
      status: 500,
      durationMs: 900,
      wallStartEpochMs: nowMs,
      tenantId: '22222222-2222-2222-2222-222222222222',
    })
    collector.recordJob({
      queueName: 'sync',
      attemptNumber: 1,
      durationMs: 150,
      outcome: 'ok',
      tenantId: '11111111-1111-1111-1111-111111111111',
    })
    collector.recordJob({
      queueName: 'sync',
      attemptNumber: 2,
      durationMs: 250,
      outcome: 'failed',
      tenantId: '33333333-3333-3333-3333-333333333333', // overflows maxTenants=2 -> __other__
    })

    nowMs += 300_000
    const sealed = collector.rotate(Date.parse('2026-12-20T12:00:00.000Z'), { force: true })!
    const payload = await collector.serializeSealedWindow(sealed)

    // Route overflow tracked cleanly (PoC-6)
    expect(payload.completeness?.routeOverflowHits).toBe(1)
    expect(payload.completeness?.tenantOverflowHits).toBe(1)
    expect(payload.httpBuckets.find((r) => r.routeKey === '__other__')?.reqCount).toBe(1)
    // 409 excluded from sloTotal and apdexF
    const routeB = payload.httpBuckets.find((r) => r.routeKey === 'GET /api/b')!
    expect(routeB.conflict409Count).toBe(1)
    expect(routeB.sloTotal).toBe(0)
    expect(routeB.apdexF).toBe(0)

    // Tenant 1 combined HTTP + job
    const t1 = payload.tenantHealthBuckets.find((t) => t.tenantId === '11111111-1111-1111-1111-111111111111')!
    expect(t1.reqCount).toBe(1)
    expect(t1.queueJobs).toBe(1)
    expect(t1.queueMsSum).toBe(150)

    // Invalid tenant folded into __unscoped__
    const unscoped = payload.tenantHealthBuckets.find((t) => t.tenantId === '__unscoped__')!
    expect(unscoped.reqCount).toBe(1)
    expect(otelCalls).toHaveLength(0)
  })

  it('sampler pulls collectTelemetryMetrics only when OTel runtime is unset', () => {
    const config = loadApmConfig({ OM_ENABLE_ENTERPRISE_MODULES: 'true', OM_ENABLE_ENTERPRISE_MODULES_APM: 'true' })
    const collector = new ApmCollector({ config, role: 'server' })
    let pullCount = 0

    const sampler = new ApmRuntimeSampler({
      collector,
      pullCollectors: () => {
        pullCount += 1
      },
    })

    // No OTel runtime -> pulls
    expect(getTelemetryRuntime()).toBeUndefined()
    sampler.sampleOnce()
    expect(pullCount).toBe(1)

    // OTel runtime active -> skips pull
    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_c, _n, fn) => fn(),
      recordHttpDuration: () => undefined,
      reportError: () => undefined,
      shutdown: async () => undefined,
    })
    sampler.sampleOnce()
    expect(pullCount).toBe(1)
    sampler.stop()
  })

  it('circuit breaker opens after 3 failures, bounds ring buffer, resets per-window flushFailures (PoC-3), and recovers via probe', async () => {
    let nowMs = Date.parse('2026-12-20T12:00:00.000Z')
    let shouldFail = true
    const config = loadApmConfig({ OM_ENABLE_ENTERPRISE_MODULES: 'true', OM_ENABLE_ENTERPRISE_MODULES_APM: 'true' })
    const collector = new ApmCollector({ config, role: 'server', now: () => nowMs })
    const mock = createMockStorage({
      writeWindow: async (payload) => {
        if (shouldFail) throw new Error('Connection refused postgres://u:s3cr3t@db:5433/apm')
        mock.writtenPayloads.push(payload)
        return { conflictDroppedRows: 0 }
      },
      probe: async () => ({
        configured: true,
        ok: !shouldFail,
        latencyMs: 2,
        isolationState: 'ready',
        clusterIdentityVerified: true,
        partitionHorizonDays: 3,
      }),
    })

    const flusher = new ApmFlusher({
      collector,
      storage: mock.storage,
      autoMigrate: false,
      failureThreshold: 3,
      maxRingWindows: 3,
      backoffScheduleMs: [30_000, 60_000, 120_000, 240_000, 300_000],
      now: () => nowMs,
      random: () => 0.5,
    })

    for (let i = 0; i < 4; i += 1) {
      collector.recordHttp({ method: 'GET', route: `/api/r${i}`, status: 200, durationMs: 20, wallStartEpochMs: nowMs })
      await flusher.rotateAndFlush(nowMs)
      nowMs += 60_000
    }

    expect(flusher.isBreakerOpen()).toBe(true)
    expect(flusher.getRingSize()).toBeLessThanOrEqual(3)

    // Recover DB and run independent probe
    shouldFail = false
    const recovered = await flusher.runIndependentProbe()
    expect(recovered).toBe(true)
    expect(flusher.isBreakerOpen()).toBe(false)
    expect(flusher.getRingSize()).toBe(0)
    expect(mock.writtenPayloads.length).toBeGreaterThan(0)

    // Verify flush_failures carried onto T+1 is NOT cumulative on the subsequent clean window
    collector.recordHttp({ method: 'GET', route: '/api/clean1', status: 200, durationMs: 10, wallStartEpochMs: nowMs })
    await flusher.rotateAndFlush(nowMs)
    nowMs += 60_000
    collector.recordHttp({ method: 'GET', route: '/api/clean2', status: 200, durationMs: 10, wallStartEpochMs: nowMs })
    await flusher.rotateAndFlush(nowMs)

    const lastPayload = mock.writtenPayloads[mock.writtenPayloads.length - 1]
    expect(lastPayload.completeness).toBeNull()
    await flusher.shutdown()
  })

  it('build-enabled / runtime-disabled stays a complete no-op across bootstrap.ts and register-worker.ts', async () => {
    const mock = createMockStorage()
    const verifySpy = jest.spyOn(mock.storage, 'verifyIsolation')

    const disabled1 = await startApmRuntime({
      role: 'server',
      env: {
        OM_ENABLE_ENTERPRISE_MODULES: 'false',
        OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
        OM_APM_ENABLED: 'true',
        OM_APM_DATABASE_URL: 'postgres://localhost:5433/apm',
      },
      storage: mock.storage,
    })
    expect(disabled1).toBeNull()

    const disabled2 = await startApmRuntime({
      role: 'server',
      env: {
        OM_ENABLE_ENTERPRISE_MODULES: 'true',
        OM_ENABLE_ENTERPRISE_MODULES_APM: 'false',
        OM_APM_ENABLED: 'true',
        OM_APM_DATABASE_URL: 'postgres://localhost:5433/apm',
      },
      storage: mock.storage,
    })
    expect(disabled2).toBeNull()

    const paused = await startApmRuntime({
      role: 'server',
      env: {
        OM_ENABLE_ENTERPRISE_MODULES: 'true',
        OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
        OM_APM_ENABLED: 'false',
        OM_APM_DATABASE_URL: 'postgres://localhost:5433/apm',
      },
      storage: mock.storage,
    })
    expect(paused).toBeNull()

    // Worker shim registered but runtime flags disabled -> no-op
    registerApmWorkerTelemetry(undefined, {
      OM_ENABLE_ENTERPRISE_MODULES: 'true',
      OM_ENABLE_ENTERPRISE_MODULES_APM: 'false',
      OM_APM_ENABLED: 'true',
    })
    await startWorkerTelemetryObservers()
    expect(getActiveApmRuntime()).toBeNull()
    expect(hasTelemetryHttpObserver()).toBe(false)
    expect(hasTelemetryMetricObserver()).toBe(false)
    expect(hasTelemetryJobObserver()).toBe(false)
    expect(verifySpy).not.toHaveBeenCalled()
  })

  it('handles startup DB outage fail-open, graceful shutdown stopped_at, and throwing-reporter cleanup isolation', async () => {
    // Register a throwing error reporter to verify shutdown cleanup never aborts or leaks
    const unregisterBadReporter = registerTelemetryErrorReporter(() => {
      throw new Error('Telemetry sink exploded')
    })

    const mock = createMockStorage({
      markInstanceStopped: async (instanceId, stoppedAtIso) => {
        mock.stoppedInstances.push({ instanceId, stoppedAtIso })
        throw new Error('transient stop mark error')
      },
    })

    const handle = await startApmRuntime({
      role: 'server',
      env: {
        OM_ENABLE_ENTERPRISE_MODULES: 'true',
        OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
        OM_APM_ENABLED: 'true',
        OM_APM_DATABASE_URL: 'postgres://localhost:5433/apm',
      },
      storage: mock.storage,
      samplerIntervalMs: 60_000,
    })
    expect(handle).not.toBeNull()
    expect(hasTelemetryHttpObserver()).toBe(true)
    expect(hasTelemetryMetricObserver()).toBe(true)
    expect(hasTelemetryJobObserver()).toBe(true)

    recordTelemetryHttpDuration({
      method: 'GET',
      route: '/api/ping',
      status: 200,
      durationMs: 12,
      wallStartEpochMs: Date.now(),
    })
    recordTelemetryJobExecution({
      queueName: 'default',
      attemptNumber: 1,
      durationMs: 30,
      outcome: 'ok',
    })
    recordTelemetryMetric({ kind: 'gauge', name: 'om.db.pool.max', value: 20, labels: { pool: 'main' } })

    // Shutdown must complete cleanly even though markInstanceStopped AND reportTelemetryError throw
    await expect(stopApmRuntime()).resolves.toBeUndefined()
    expect(mock.stoppedInstances).toHaveLength(1)
    expect(mock.writtenPayloads.length).toBeGreaterThanOrEqual(1)
    expect(mock.writtenPayloads[0].httpBuckets[0].partial).toBe(true)
    expect(mock.closed).toBe(true)
    expect(hasTelemetryHttpObserver()).toBe(false)
    expect(hasTelemetryMetricObserver()).toBe(false)
    expect(hasTelemetryJobObserver()).toBe(false)

    unregisterBadReporter()
  })

  it('rethrows ApmStartupFatalError on startup Guard L1/L2 violation and closes storage', async () => {
    const mock = createMockStorage({
      verifyIsolation: async () => {
        throw new ApmStartupFatalError('same_as_app_database', 'Guard L1 violation')
      },
    })

    await expect(
      startApmRuntime({
        role: 'server',
        env: {
          OM_ENABLE_ENTERPRISE_MODULES: 'true',
          OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
          OM_APM_ENABLED: 'true',
          OM_APM_DATABASE_URL: 'postgres://localhost:5433/app',
        },
        storage: mock.storage,
      }),
    ).rejects.toThrow(ApmStartupFatalError)
    expect(mock.closed).toBe(true)
  })

  it('bounds slow startup isolation check under OM_APM_STARTUP_TIMEOUT_MS, defers collection until retry succeeds, and activates cleanly', async () => {
    let verifyAttempt = 0
    const mock = createMockStorage({
      initialState: 'unverified_pending_probe',
      verifyIsolation: async () => {
        verifyAttempt += 1
        if (verifyAttempt === 1) {
          // Simulate slow DB exceeding startup deadline
          await new Promise((resolve) => setTimeout(resolve, 400))
        }
        mock.setIsolationState('migration_pending')
        return {
          ok: true,
          sharedClusterWarning: false,
          clusterIdentity: 'distinct',
          clusterIdentityVerified: true,
        }
      },
      migrate: async (opts) => {
        expect(opts?.mode).toBe('try')
        mock.setIsolationState('ready')
        return { appliedVersions: ['001_init'], lockAcquired: true }
      },
    })

    const startedAt = Date.now()
    const handle = await startApmRuntime({
      role: 'server',
      env: {
        OM_ENABLE_ENTERPRISE_MODULES: 'true',
        OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
        OM_APM_ENABLED: 'true',
        OM_APM_AUTO_MIGRATE: 'true',
        OM_APM_DATABASE_URL: 'postgres://localhost:5433/apm',
      },
      storage: mock.storage,
      startupTimeoutMs: 80,
      retryBackoffScheduleMs: [60_000],
      samplerIntervalMs: 60_000,
    })
    const elapsedMs = Date.now() - startedAt

    expect(handle).not.toBeNull()
    expect(elapsedMs).toBeLessThan(350)
    expect(handle!.isCollectionActive()).toBe(false)
    expect(handle!.getIsolationState()).toBe('unverified_pending_probe')
    expect(hasTelemetryHttpObserver()).toBe(false)
    expect(hasTelemetryMetricObserver()).toBe(false)
    expect(hasTelemetryJobObserver()).toBe(false)
    expect(mock.writtenPayloads).toHaveLength(0)

    // Deferred retry completes verification + non-blocking migration and activates collection
    const activated = await handle!.runDeferredStartupRetry()
    expect(activated).toBe(true)
    expect(handle!.isCollectionActive()).toBe(true)
    expect(handle!.getIsolationState()).toBe('ready')
    expect(hasTelemetryHttpObserver()).toBe(true)
    expect(hasTelemetryMetricObserver()).toBe(true)
    expect(hasTelemetryJobObserver()).toBe(true)
  })

  it('defers collection in migration_pending when another replica holds the advisory lock and activates once lock is released', async () => {
    let lockHeldByOtherReplica = true
    const migrateCalls: Array<string | undefined> = []
    const mock = createMockStorage({
      initialState: 'unverified_pending_probe',
      verifyIsolation: async () => {
        mock.setIsolationState('migration_pending')
        return {
          ok: true,
          sharedClusterWarning: false,
          clusterIdentity: 'distinct',
          clusterIdentityVerified: true,
        }
      },
      migrate: async (opts) => {
        migrateCalls.push(opts?.mode)
        if (lockHeldByOtherReplica) {
          mock.setIsolationState('migration_pending')
          return { appliedVersions: [], lockAcquired: false }
        }
        mock.setIsolationState('ready')
        return { appliedVersions: [], lockAcquired: true }
      },
    })

    const handle = await startApmRuntime({
      role: 'worker',
      env: {
        OM_ENABLE_ENTERPRISE_MODULES: 'true',
        OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
        OM_APM_ENABLED: 'true',
        OM_APM_AUTO_MIGRATE: 'true',
        OM_APM_DATABASE_URL: 'postgres://localhost:5433/apm',
      },
      storage: mock.storage,
      startupTimeoutMs: 200,
      retryBackoffScheduleMs: [60_000],
      samplerIntervalMs: 60_000,
    })

    expect(handle).not.toBeNull()
    expect(migrateCalls).toEqual(['try'])
    expect(handle!.getIsolationState()).toBe('migration_pending')
    expect(handle!.isCollectionActive()).toBe(false)
    expect(hasTelemetryHttpObserver()).toBe(false)
    expect(hasTelemetryJobObserver()).toBe(false)

    // Still contended on first retry -> stays deferred
    expect(await handle!.runDeferredStartupRetry()).toBe(false)
    expect(handle!.getIsolationState()).toBe('migration_pending')
    expect(handle!.isCollectionActive()).toBe(false)

    // Other replica releases lock -> retry succeeds and activates collection
    lockHeldByOtherReplica = false
    expect(await handle!.runDeferredStartupRetry()).toBe(true)
    expect(handle!.getIsolationState()).toBe('ready')
    expect(handle!.isCollectionActive()).toBe(true)
    expect(hasTelemetryHttpObserver()).toBe(true)
    expect(hasTelemetryJobObserver()).toBe(true)
  })

  it('permanently disables APM without crashing or attaching observers when deferred probe discovers Guard L1 violation', async () => {
    let attempt = 0
    const mock = createMockStorage({
      initialState: 'unverified_pending_probe',
      verifyIsolation: async (opts) => {
        attempt += 1
        if (attempt === 1) {
          throw new Error('ECONNREFUSED')
        }
        if (opts?.deferOnUnavailable) {
          mock.setIsolationState('permanently_disabled_isolation_violation')
          return null
        }
        throw new ApmStartupFatalError('same_as_app_database', 'Guard L1 violation')
      },
    })

    const handle = await startApmRuntime({
      role: 'server',
      env: {
        OM_ENABLE_ENTERPRISE_MODULES: 'true',
        OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
        OM_APM_ENABLED: 'true',
        OM_APM_DATABASE_URL: 'postgres://localhost:5433/app',
      },
      storage: mock.storage,
      startupTimeoutMs: 200,
      retryBackoffScheduleMs: [60_000],
      samplerIntervalMs: 60_000,
    })

    expect(handle).not.toBeNull()
    expect(handle!.getIsolationState()).toBe('unverified_pending_probe')
    expect(handle!.isCollectionActive()).toBe(false)

    expect(await handle!.runDeferredStartupRetry()).toBe(false)
    expect(handle!.getIsolationState()).toBe('permanently_disabled_isolation_violation')
    expect(handle!.isCollectionActive()).toBe(false)
    expect(hasTelemetryHttpObserver()).toBe(false)
  })

  it('register-worker.ts has zero eager pg or collector imports and delegates withTelemetryTracingSuppressed cleanly', () => {
    const shimSource = fs.readFileSync(path.join(__dirname, '..', 'register-worker.ts'), 'utf8')
    expect(shimSource).not.toMatch(/from\s+['"]pg['"]/)
    expect(shimSource).not.toMatch(/from\s+['"]\.\/bootstrap['"]/)
    expect(shimSource).not.toMatch(/from\s+['"]\.\/lib\//)
    expect(shimSource).toContain("import('./bootstrap')")

    let suppressedCalls = 0
    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_c, _n, fn) => fn(),
      withTracingSuppressed: (fn) => {
        suppressedCalls += 1
        return fn()
      },
      recordHttpDuration: () => undefined,
      reportError: () => undefined,
      shutdown: async () => undefined,
    })
    const result = withTelemetryTracingSuppressed(() => 'ok')
    expect(result).toBe('ok')
    expect(suppressedCalls).toBe(1)
  })

  it('advances idle 5-minute tenant window boundary when tenants.size === 0 so resumed traffic never flushes with a stale bucket_ts', async () => {
    let nowMs = Date.parse('2026-12-20T12:00:10.000Z')
    const config = loadApmConfig({
      OM_ENABLE_ENTERPRISE_MODULES: 'true',
      OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
      OM_APM_TENANT_ATTRIBUTION: 'health',
    })
    const collector = new ApmCollector({ config, role: 'worker', now: () => nowMs })

    // Advance across 30 minutes of complete idle (zero HTTP/job traffic)
    nowMs = Date.parse('2026-12-20T12:30:00.000Z')
    const idleSealed = collector.rotate(nowMs)
    expect(idleSealed).not.toBeNull()
    expect(idleSealed!.tenantWindow).toBeNull()

    // Traffic arrives at 12:31:00Z -> must land in the 12:30:00Z 5m window, NOT 12:00:00Z
    nowMs = Date.parse('2026-12-20T12:31:00.000Z')
    collector.recordHttp({
      method: 'GET',
      route: '/api/resumed',
      status: 200,
      durationMs: 25,
      wallStartEpochMs: nowMs,
      tenantId: '11111111-1111-1111-1111-111111111111',
    })

    // Cross into 12:35:00Z and seal
    nowMs = Date.parse('2026-12-20T12:35:00.000Z')
    const activeSealed = collector.rotate(nowMs)
    expect(activeSealed).not.toBeNull()
    expect(activeSealed!.tenantWindow).not.toBeNull()
    expect(new Date(activeSealed!.tenantWindow!.boundaryMs).toISOString()).toBe('2026-12-20T12:30:00.000Z')

    const payload = await collector.serializeSealedWindow(activeSealed!)
    expect(payload.tenantHealthBuckets).toHaveLength(1)
    expect(payload.tenantHealthBuckets[0].bucketTs).toBe('2026-12-20T12:30:00.000Z')
  })
})
