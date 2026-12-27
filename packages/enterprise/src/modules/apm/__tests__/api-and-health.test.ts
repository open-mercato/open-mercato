import fs from 'node:fs'
import path from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { authorizeApmPrincipal, buildApmAuthErrorResponse } from '../lib/authorization'
import { computeKpiVariants } from '../components/apmFormatters'
import { loadApmConfig } from '../lib/config'
import { evaluateApmOverview } from '../lib/health'
import { createEmptyHistogram, observeHistogramMs } from '../lib/histogram'
import {
  getApmOverview,
  lookupTenantNamesBestEffort,
  runApmProbe,
} from '../lib/overviewService'
import type { ApmOverviewRawData, ApmStorage } from '../lib/storage/types'

jest.mock('@open-mercato/core/modules/auth/lib/installationSuperAdmin', () => ({
  isLiveInstallationSuperAdmin: jest.fn(),
  isNonInteractiveOrDelegatedPrincipal: jest.fn((auth: { isImpersonating?: boolean; type?: string }) =>
    Boolean(auth.isImpersonating || auth.type === 'portal'),
  ),
  resolveActorTenantId: jest.fn((auth: { tenantId?: string | null }) => auth.tenantId ?? null),
}))

import { isLiveInstallationSuperAdmin } from '@open-mercato/core/modules/auth/lib/installationSuperAdmin'

function makeSampleRaw(overrides: Partial<ApmOverviewRawData> = {}): ApmOverviewRawData {
  const histFast = createEmptyHistogram()
  for (let i = 0; i < 120; i += 1) observeHistogramMs(histFast, 85)
  const queueHist = createEmptyHistogram()
  for (let i = 0; i < 30; i += 1) observeHistogramMs(queueHist, 180)

  const nowIso = '2026-12-20T12:00:00.000Z'
  return {
    range: '24h',
    windowStartIso: '2026-12-19T12:00:00.000Z',
    windowEndIso: nowIso,
    httpSeries: [
      {
        bucketTs: '2026-12-20T11:55:00.000Z',
        reqCount: 120,
        okCount: 120,
        err5xxCount: 0,
        conflict409Count: 1,
        sloMet: 120,
        sloTotal: 120,
        apdexS: 118,
        apdexT: 2,
        apdexF: 0,
        bucketsAll: histFast,
        bucketsOk: histFast,
      },
    ],
    liveTailHttp: [],
    topEndpoints: [
      {
        routeKey: 'GET /api/catalog/products',
        moduleId: 'catalog',
        reqCount: 120,
        err5xxCount: 0,
        conflict409Count: 1,
        sloMet: 120,
        sloTotal: 120,
        bucketsAll: histFast,
      },
    ],
    liveSignals: [
      {
        signalType: 'runtime',
        metricName: 'apm.runtime.eventloop.delay.p99',
        targetKey: 'process',
        variant: '',
        sampleCount: 6,
        valSum: 150, // avg 25ms -> excess = 5ms
        valMin: 22,
        valMax: 28,
        hist: null,
      },
      {
        signalType: 'db_pool',
        metricName: 'om.db.pool.connections',
        targetKey: 'main',
        variant: 'used',
        sampleCount: 6,
        valSum: 30,
        valMin: 4,
        valMax: 6,
        hist: null,
      },
      {
        signalType: 'db_pool',
        metricName: 'om.db.pool.max',
        targetKey: 'main',
        variant: '',
        sampleCount: 6,
        valSum: 120,
        valMin: 20,
        valMax: 20,
        hist: null,
      },
    ],
    windowSignals: [
      {
        signalType: 'cache',
        metricName: 'om.cache.operations',
        targetKey: 'get',
        variant: 'hit',
        sampleCount: 90,
        valSum: 90,
        valMin: 1,
        valMax: 1,
        hist: null,
      },
      {
        signalType: 'cache',
        metricName: 'om.cache.operations',
        targetKey: 'get',
        variant: 'miss',
        sampleCount: 10,
        valSum: 10,
        valMin: 1,
        valMax: 1,
        hist: null,
      },
      {
        signalType: 'cache',
        metricName: 'om.cache.operations',
        targetKey: 'set',
        variant: 'ok',
        sampleCount: 50,
        valSum: 50,
        valMin: 1,
        valMax: 1,
        hist: null,
      },
      {
        signalType: 'queue',
        metricName: 'om.queue.wait_time',
        targetKey: 'orders',
        variant: '',
        sampleCount: 30,
        valSum: 5.4,
        valMin: 0.1,
        valMax: 0.2,
        hist: queueHist,
      },
    ],
    runtimeSeries: [],
    tenantHealth: [
      {
        tenantId: '11111111-1111-1111-1111-111111111111',
        reqCount: 70,
        err5xxCount: 0,
        conflict409Count: 0,
        sloMet: 70,
        sloTotal: 70,
        bucketsAll: histFast,
        queueJobs: 10,
        queueFailed: 0,
        queueMsSum: 500,
      },
      {
        tenantId: '22222222-2222-2222-2222-222222222222',
        reqCount: 50,
        err5xxCount: 0,
        conflict409Count: 0,
        sloMet: 50,
        sloTotal: 50,
        bucketsAll: histFast,
        queueJobs: 5,
        queueFailed: 0,
        queueMsSum: 250,
      },
    ],
    instances: [
      {
        instanceId: 'server:web-1:10:aaaa1111',
        role: 'server',
        hostname: 'web-1',
        pid: 10,
        appVersion: '0.12.0',
        startedAt: '2026-12-20T10:00:00.000Z',
        lastSeenAt: '2026-12-20T11:59:30.000Z',
        stoppedAt: null,
      },
    ],
    completeness: {
      droppedEvents: 0,
      flushFailures: 0,
      breakerOpenSeconds: 0,
      routeOverflowHits: 0,
      tenantOverflowHits: 0,
      conflictDroppedRows: 0,
    },
    usedColdStartFallback: false,
    ...overrides,
  }
}

describe('Enterprise APM Phase 3: authorization, health, cache, and API contracts', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('enforces fail-closed 404 when disabled, 401 when unauthenticated, 403 for API keys/impersonation/non-superadmins, and private no-store headers', async () => {
    const mockContainer = {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return {}
        if (name === 'rbacService') return { userHasAllFeatures: jest.fn(async () => true) }
        throw new Error(`unexpected resolve ${name}`)
      }),
    } as unknown as AppContainer

    const disabledRes = await authorizeApmPrincipal({
      auth: { sub: 'u1', tenantId: 't1', orgId: null } as never,
      container: mockContainer,
      env: { OM_ENABLE_ENTERPRISE_MODULES: 'true', OM_ENABLE_ENTERPRISE_MODULES_APM: 'false' },
    })
    expect(disabledRes).toEqual({ ok: false, status: 404, reason: 'disabled' })
    const disabledHttp = buildApmAuthErrorResponse(disabledRes as Extract<typeof disabledRes, { ok: false }>)
    expect(disabledHttp.status).toBe(404)
    expect(disabledHttp.headers.get('cache-control')).toBe('private, no-store')

    const enabledEnv = { OM_ENABLE_ENTERPRISE_MODULES: 'true', OM_ENABLE_ENTERPRISE_MODULES_APM: 'true' }
    const unauth = await authorizeApmPrincipal({ auth: null, container: mockContainer, env: enabledEnv })
    expect(unauth).toEqual({ ok: false, status: 401, reason: 'unauthenticated' })

    const apiKeyRes = await authorizeApmPrincipal({
      auth: { sub: 'api_key:k1', isApiKey: true, tenantId: 't1' } as never,
      container: mockContainer,
      env: enabledEnv,
    })
    expect(apiKeyRes).toEqual({ ok: false, status: 403, reason: 'forbidden' })

    ;(isLiveInstallationSuperAdmin as jest.Mock).mockResolvedValue(false)
    const nonSuper = await authorizeApmPrincipal({
      auth: { sub: 'u1', tenantId: 't1', orgId: null } as never,
      container: mockContainer,
      env: enabledEnv,
    })
    expect(nonSuper).toEqual({ ok: false, status: 403, reason: 'forbidden' })

    ;(isLiveInstallationSuperAdmin as jest.Mock).mockResolvedValue(true)
    const okRes = await authorizeApmPrincipal({
      auth: { sub: 'u1', tenantId: 't1', orgId: null } as never,
      container: mockContainer,
      env: enabledEnv,
    })
    expect(okRes.ok).toBe(true)
  })

  it.each([
    { main: 18, replica: 9, expectedUsed: 18, expectedMax: 20, saturated: true },
    { main: 5, replica: 9, expectedUsed: 9, expectedMax: 10, saturated: true },
    { main: 5, replica: 7, expectedUsed: 7, expectedMax: 10, saturated: false },
    { main: 5, replica: 9, expectedUsed: null, expectedMax: null, saturated: false },
  ])('pairs usage with capacity in the same window and pool: %j', ({ main, replica, expectedUsed, expectedMax, saturated }) => {
    const [, used, capacity] = makeSampleRaw().liveSignals
    const overview = evaluateApmOverview({
      raw: makeSampleRaw({
        liveSignals: [
          { ...used, valSum: main * used.sampleCount },
          { ...used, targetKey: 'replica', sampleCount: 1, valSum: replica },
          { ...capacity, targetKey: 'idle-pool' },
          ...(expectedMax === null ? [] : [capacity, { ...capacity, targetKey: 'replica', sampleCount: 2, valSum: 20, valMax: 10 }]),
        ],
        windowSignals: [capacity],
      }),
      config: loadApmConfig({ OM_ENABLE_ENTERPRISE_MODULES: 'true', OM_ENABLE_ENTERPRISE_MODULES_APM: 'true' }),
      collectionEnabled: true,
      nowMs: Date.parse('2026-12-20T12:00:00.000Z'),
    })
    expect(overview.kpis).toMatchObject({ pgPoolUsed: expectedUsed, pgPoolMax: expectedMax })
    expect(overview.health.reasons.includes('pg_pool_saturation')).toBe(saturated)
  })

  it.each([
    { usedSum: 199, capacitySum: 250, saturated: false },
    { usedSum: 200, capacitySum: 250, saturated: true },
    { usedSum: 212, capacitySum: 265, saturated: true },
  ])('keeps the pool badge and health reason consistent before display rounding: %j', ({ usedSum, capacitySum, saturated }) => {
    const [, used, capacity] = makeSampleRaw().liveSignals
    const overview = evaluateApmOverview({
      raw: makeSampleRaw({
        liveSignals: [
          { ...used, sampleCount: 25, valSum: usedSum },
          { ...capacity, sampleCount: 25, valSum: capacitySum },
        ],
      }),
      config: loadApmConfig({ OM_ENABLE_ENTERPRISE_MODULES: 'true', OM_ENABLE_ENTERPRISE_MODULES_APM: 'true' }),
      collectionEnabled: true,
      nowMs: Date.parse('2026-12-20T12:00:00.000Z'),
    })
    expect(overview.kpis).toMatchObject({ pgPoolUsed: usedSum / 25, pgPoolMax: capacitySum / 25 })
    expect(overview.health.reasons.includes('pg_pool_saturation')).toBe(saturated)
    expect(computeKpiVariants(overview).pgPool).toBe(saturated ? 'warning' : 'success')
  })

  it('evaluates paused precedence, healthy/degraded/critical rules, cache get-only ratio, and excess event loop delay', () => {
    const config = loadApmConfig({
      OM_ENABLE_ENTERPRISE_MODULES: 'true',
      OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
    })
    const nowMs = Date.parse('2026-12-20T12:00:00.000Z')

    // Healthy state
    const healthy = evaluateApmOverview({
      raw: makeSampleRaw(),
      config,
      collectionEnabled: true,
      nowMs,
    })
    expect(healthy.health.status).toBe('healthy')
    expect(healthy.health.windowSlices).toHaveLength(24)
    expect(healthy.kpis.cacheHitRatio).toBe(0.9) // 90 hits / 100 gets (ignores 50 sets)
    expect(healthy.kpis.eventLoopExcessP99Ms).toBe(5) // 25ms - 20ms resolution
    expect(healthy.tenantHealth.hidden).toBe(false)

    // Paused precedence suppresses false-green AND false-red missing heartbeat
    const pausedRaw = makeSampleRaw({
      instances: [
        {
          instanceId: 'server:web-1:10:aaaa1111',
          role: 'server',
          hostname: 'web-1',
          pid: 10,
          appVersion: '0.12.0',
          startedAt: '2026-12-20T10:00:00.000Z',
          lastSeenAt: '2026-12-20T11:50:00.000Z', // 10 min old -> would be missing if live
          stoppedAt: null,
        },
      ],
    })
    const paused = evaluateApmOverview({
      raw: pausedRaw,
      config,
      collectionEnabled: false,
      nowMs,
    })
    expect(paused.health.status).toBe('paused')
    expect(paused.health.reasons).toContain('collection_paused')
    expect(paused.health.reasons).not.toContain('instance_missing_heartbeat')

    // Missing heartbeat triggers critical when live
    const critical = evaluateApmOverview({
      raw: pausedRaw,
      config,
      collectionEnabled: true,
      nowMs,
    })
    expect(critical.health.status).toBe('critical')
    expect(critical.health.reasons).toContain('instance_missing_heartbeat')

    // All reporters gracefully stopped with historical healthy HTTP traffic must NOT return healthy
    const stoppedRaw = makeSampleRaw({
      instances: [
        {
          instanceId: 'server:web-1:10:aaaa1111',
          role: 'server',
          hostname: 'web-1',
          pid: 10,
          appVersion: '0.12.0',
          startedAt: '2026-12-20T10:00:00.000Z',
          lastSeenAt: '2026-12-20T11:58:00.000Z',
          stoppedAt: '2026-12-20T11:58:00.000Z',
        },
      ],
    })
    const allStopped = evaluateApmOverview({
      raw: stoppedRaw,
      config,
      collectionEnabled: true,
      nowMs,
    })
    expect(allStopped.health.status).toBe('degraded')
    expect(allStopped.health.reasons).toContain('no_active_reporters')
    expect(allStopped.health.activeInstances).toEqual({ server: 0, worker: 0, missing: 0 })

    // All reporters aged out (>15m, empty instances list) with historical healthy traffic must NOT return healthy
    const agedOut = evaluateApmOverview({
      raw: makeSampleRaw({ instances: [] }),
      config,
      collectionEnabled: true,
      nowMs,
    })
    expect(agedOut.health.status).toBe('degraded')
    expect(agedOut.health.reasons).toContain('no_active_reporters')

    // Paused suppresses no_active_reporters as well
    const pausedNoReporters = evaluateApmOverview({
      raw: makeSampleRaw({ instances: [] }),
      config,
      collectionEnabled: false,
      nowMs,
    })
    expect(pausedNoReporters.health.status).toBe('paused')
    expect(pausedNoReporters.health.reasons).toContain('collection_paused')
    expect(pausedNoReporters.health.reasons).not.toContain('no_active_reporters')
  })

  it('detects tenant degradation beyond the 25 displayed rows and via installation-wide tenantHealthSummary', () => {
    const config = loadApmConfig({
      OM_ENABLE_ENTERPRISE_MODULES: 'true',
      OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
    })
    const nowMs = Date.parse('2026-12-20T12:00:00.000Z')
    const histFast = createEmptyHistogram()
    for (let i = 0; i < 40; i += 1) observeHistogramMs(histFast, 80)

    const healthyTenants = Array.from({ length: 25 }, (_, i) => ({
      tenantId: `${String(i + 1).padStart(8, '0')}-1111-1111-1111-111111111111`,
      reqCount: 100 - i,
      err5xxCount: 0,
      conflict409Count: 0,
      sloMet: 100 - i,
      sloTotal: 100 - i,
      bucketsAll: histFast,
      queueJobs: 0,
      queueFailed: 0,
      queueMsSum: 0,
    }))
    const degradedTenant26 = {
      tenantId: '00000026-1111-1111-1111-111111111111',
      reqCount: 10,
      err5xxCount: 5,
      conflict409Count: 0,
      sloMet: 5,
      sloTotal: 10,
      bucketsAll: histFast,
      queueJobs: 0,
      queueFailed: 0,
      queueMsSum: 0,
    }

    // Case A: breaching tenant is #26 in raw.tenantHealth (outside 25 displayed table rows)
    const fromRaw = evaluateApmOverview({
      raw: makeSampleRaw({ tenantHealth: [...healthyTenants, degradedTenant26] }),
      config,
      collectionEnabled: true,
      nowMs,
    })
    expect(fromRaw.tenantHealth.items).toHaveLength(25)
    expect(fromRaw.health.status).toBe('degraded')
    expect(fromRaw.health.reasons).toContain('tenant_degraded')

    // Case B: breaching tenant is outside the SQL top-N list, reported by installation-wide tenantHealthSummary
    const fromSummary = evaluateApmOverview({
      raw: makeSampleRaw({
        tenantHealth: healthyTenants,
        tenantHealthSummary: {
          observedTenantCount: 140,
          degradedTenantCount: 1,
        },
      }),
      config,
      collectionEnabled: true,
      nowMs,
    })
    expect(fromSummary.health.status).toBe('degraded')
    expect(fromSummary.health.reasons).toContain('tenant_degraded')
    expect(fromSummary.health.activeTenants).toBe(140)
  })

  it('executes SET LOCAL statement_timeout and tenant queries via txEm.execute, counts >200 active tenants independently, and looks up returned tenant IDs', async () => {
    const executedCalls: Array<{ sql: string; params?: unknown[] }> = []
    const targetId = 'ffffffff-1111-1111-1111-111111111111'
    const fakeEmSuccess = {
      transactional: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
        return fn({
          execute: jest.fn(async (sql: string, params?: unknown[]) => {
            executedCalls.push({ sql, params })
            if (sql.includes('COUNT(*)')) {
              return [{ active_count: '245' }]
            }
            if (sql.includes('id IN')) {
              return [{ id: targetId, name: 'Zeta Corp' }]
            }
            return []
          }),
        })
      }),
    } as unknown as EntityManager

    const okResult = await lookupTenantNamesBestEffort(
      fakeEmSuccess,
      ['__unscoped__', '__other__', targetId.toUpperCase(), targetId],
      400,
    )
    expect(executedCalls[0].sql).toContain("SET LOCAL statement_timeout = '400ms'")
    expect(executedCalls[1].sql).toContain('SELECT COUNT(*) AS active_count FROM tenants')
    expect(executedCalls[2].sql).toContain('AND id IN (?)')
    expect(executedCalls[2].params).toEqual([targetId])
    expect(okResult.activeTenantCount).toBe(245)
    expect(okResult.namesById?.get(targetId)).toBe('Zeta Corp')

    // Timeout fallback
    const timeoutSql: string[] = []
    const fakeEmTimeout = {
      transactional: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
        return fn({
          execute: jest.fn(async (sql: string) => {
            timeoutSql.push(sql)
            if (sql.includes('SELECT')) {
              throw new Error('canceling statement due to statement timeout')
            }
            return []
          }),
        })
      }),
    } as unknown as EntityManager

    const timeoutResult = await lookupTenantNamesBestEffort(
      fakeEmTimeout,
      ['11111111-1111-1111-1111-111111111111'],
      400,
    )
    expect(timeoutSql[0]).toContain("SET LOCAL statement_timeout = '400ms'")
    expect(timeoutResult).toEqual({ activeTenantCount: null, namesById: null })
  })

  it('uses short/bypassed cache TTL for cold-start no_traffic responses, whitelists apm:* in core bootstrap, and scrubs probe errors', async () => {
    const cacheSetCalls: Array<{ key: string; ttl: number }> = []
    const fakeContainer = {
      resolve: (name: string) => {
        if (name === 'cache') {
          return {
            get: async () => null,
            set: async (key: string, _val: unknown, opts: { ttl: number }) => {
              cacheSetCalls.push({ key, ttl: opts.ttl })
            },
          }
        }
        return undefined
      },
    } as unknown as AppContainer

    const emptyRaw = makeSampleRaw({ httpSeries: [], topEndpoints: [], tenantHealth: [] })
    const fakeStorage: ApmStorage = {
      getIsolationState: () => 'ready',
      hasSharedClusterWarning: () => false,
      isClusterIdentityVerified: () => false,
      verifyIsolation: async () => ({
        ok: true,
        sharedClusterWarning: false,
        clusterIdentity: 'unverifiable',
        clusterIdentityVerified: false,
      }),
      migrate: async () => ({ appliedVersions: [], lockAcquired: true }),
      writeWindow: async () => ({ conflictDroppedRows: 0 }),
      upsertHeartbeat: async () => undefined,
      markInstanceStopped: async () => undefined,
      runMaintenance: async () => ({ lockAcquired: true, partitionsCreated: 0, partitionsDropped: 0 }),
      probe: async () => ({
        configured: true,
        ok: false,
        latencyMs: 4,
        isolationState: 'unverified_pending_probe',
        clusterIdentityVerified: false,
        partitionHorizonDays: null,
        detail: 'Connection refused postgres://db:5433/apm',
      }),
      queryOverview: async () => emptyRaw,
      close: async () => undefined,
    }

    const overview = await getApmOverview({
      range: '24h',
      container: fakeContainer,
      nowMs: Date.parse('2026-12-20T12:00:00.000Z'),
      env: {
        OM_ENABLE_ENTERPRISE_MODULES: 'true',
        OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
        OM_APM_DATABASE_URL: 'postgres://user:secret@localhost:5433/apm',
      },
      storage: fakeStorage,
    })
    expect(overview.health.status).toBe('no_traffic')
    expect(overview.warnings.clusterIdentityUnverified).toBe(true)
    expect(cacheSetCalls).toHaveLength(1)
    expect(cacheSetCalls[0].key).toMatch(/^apm:v1:overview:[a-f0-9]+:24h:enabled:health$/)
    expect(cacheSetCalls[0].ttl).toBeLessThanOrEqual(5_000)

    const probe = await runApmProbe({
      env: { OM_APM_DATABASE_URL: 'postgres://user:secret@localhost:5433/apm' },
      storage: fakeStorage,
    })
    expect(probe.ok).toBe(false)
    expect(probe.clusterIdentityVerified).toBe(false)
    expect(probe.detail).not.toContain('secret')

    // Verify 'apm:*' is whitelisted in UNSEALED_GLOBAL_CACHE_KEY_PATTERNS in core bootstrap
    const coreBootstrapPath = path.resolve(__dirname, '../../../../../core/src/bootstrap.ts')
    const bootstrapSrc = fs.readFileSync(coreBootstrapPath, 'utf8')
    expect(bootstrapSrc).toContain("'apm:*'")
  })

  it('partitions overview cache by collection state and enforces runtime paused status on warm caches and mixed rolling-rollout pods', async () => {
    const cacheStore = new Map<string, unknown>()
    const fakeContainer = {
      resolve: (name: string) => {
        if (name === 'cache') {
          return {
            get: async (key: string) => cacheStore.get(key) ?? null,
            set: async (key: string, val: unknown) => {
              cacheStore.set(key, val)
            },
          }
        }
        return undefined
      },
    } as unknown as AppContainer

    const nowMs = Date.parse('2026-12-20T12:00:00.000Z')
    const liveRaw = makeSampleRaw()
    const fakeStorage: ApmStorage = {
      getIsolationState: () => 'ready',
      hasSharedClusterWarning: () => false,
      isClusterIdentityVerified: () => true,
      verifyIsolation: async () => ({
        ok: true,
        sharedClusterWarning: false,
        clusterIdentity: 'distinct',
        clusterIdentityVerified: true,
      }),
      migrate: async () => ({ appliedVersions: [], lockAcquired: true }),
      writeWindow: async () => ({ conflictDroppedRows: 0 }),
      upsertHeartbeat: async () => undefined,
      markInstanceStopped: async () => undefined,
      runMaintenance: async () => ({ lockAcquired: true, partitionsCreated: 0, partitionsDropped: 0 }),
      probe: async () => ({
        configured: true,
        ok: true,
        latencyMs: 2,
        isolationState: 'ready',
        clusterIdentityVerified: true,
        partitionHorizonDays: 3,
      }),
      queryOverview: async () => liveRaw,
      close: async () => undefined,
    }

    const enabledEnv: NodeJS.ProcessEnv = {
      OM_ENABLE_ENTERPRISE_MODULES: 'true',
      OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
      OM_APM_ENABLED: 'true',
      OM_APM_DATABASE_URL: 'postgres://user:secret@localhost:5433/apm',
    }
    const pausedEnv: NodeJS.ProcessEnv = {
      ...enabledEnv,
      OM_APM_ENABLED: 'false',
    }

    // 1. Warm the shared cache from an enabled pod
    const enabledRes = await getApmOverview({
      range: '24h',
      container: fakeContainer,
      nowMs,
      env: enabledEnv,
      storage: fakeStorage,
    })
    expect(enabledRes.collectionEnabled).toBe(true)
    expect(enabledRes.health.status).toBe('healthy')

    // 2. Immediately query a paused pod sharing the SAME warm cache -> MUST return paused, NOT stale green
    const pausedRes = await getApmOverview({
      range: '24h',
      container: fakeContainer,
      nowMs,
      env: pausedEnv,
      storage: fakeStorage,
    })
    expect(pausedRes.collectionEnabled).toBe(false)
    expect(pausedRes.health.status).toBe('paused')
    expect(pausedRes.health.reasons).toContain('collection_paused')
    expect(pausedRes.health.reasons).not.toContain('instance_missing_heartbeat')
    expect(pausedRes.health.windowSlices[pausedRes.health.windowSlices.length - 1]).toBe('paused')

    // 3. Enabled pod during mixed rolling rollout is NOT clobbered by the paused pod's cache entry
    const enabledKeys = Array.from(cacheStore.keys()).filter((k) => k.endsWith(':24h:enabled:health'))
    const pausedKeys = Array.from(cacheStore.keys()).filter((k) => k.endsWith(':24h:paused:health'))
    expect(enabledKeys).toHaveLength(1)
    expect(pausedKeys).toHaveLength(1)

    const enabledAgain = await getApmOverview({
      range: '24h',
      container: fakeContainer,
      nowMs,
      env: enabledEnv,
      storage: fakeStorage,
    })
    expect(enabledAgain.collectionEnabled).toBe(true)
    expect(enabledAgain.health.status).toBe('healthy')

    // 4. Defense-in-depth: even if the paused cache entry contains a stale green/missing-heartbeat payload,
    // post-read enforcement immediately coerces it to paused.
    cacheStore.set(pausedKeys[0], {
      ...enabledRes,
      collectionEnabled: true,
      health: {
        ...enabledRes.health,
        status: 'healthy',
        reasons: ['instance_missing_heartbeat'],
      },
    })
    const enforcedPaused = await getApmOverview({
      range: '24h',
      container: fakeContainer,
      nowMs,
      env: pausedEnv,
      storage: fakeStorage,
    })
    expect(enforcedPaused.collectionEnabled).toBe(false)
    expect(enforcedPaused.health.status).toBe('paused')
    expect(enforcedPaused.health.reasons).toContain('collection_paused')
    expect(enforcedPaused.health.reasons).not.toContain('instance_missing_heartbeat')
    expect(enforcedPaused.health.windowSlices[enforcedPaused.health.windowSlices.length - 1]).toBe('paused')
    expect(enforcedPaused.instances.every((i) => i.status === 'stopped')).toBe(true)
  })

  it('partitions overview cache by tenant attribution mode and enforces opt-out on cached responses', async () => {
    const cacheStore = new Map<string, unknown>()
    const fakeContainer = {
      resolve: (name: string) => {
        if (name === 'cache') {
          return {
            get: async (key: string) => cacheStore.get(key) ?? null,
            set: async (key: string, val: unknown) => {
              cacheStore.set(key, val)
            },
          }
        }
        return undefined
      },
    } as unknown as AppContainer

    const nowMs = Date.parse('2026-12-20T12:00:00.000Z')
    const rawWithDegradedTenant = makeSampleRaw({
      tenantHealth: [
        {
          tenantId: '11111111-1111-1111-1111-111111111111',
          reqCount: 70,
          err5xxCount: 0,
          conflict409Count: 0,
          sloMet: 70,
          sloTotal: 70,
          bucketsAll: createEmptyHistogram(),
          queueJobs: 0,
          queueFailed: 0,
          queueMsSum: 0,
        },
        {
          tenantId: '22222222-2222-2222-2222-222222222222',
          reqCount: 20,
          err5xxCount: 5,
          conflict409Count: 0,
          sloMet: 15,
          sloTotal: 20,
          bucketsAll: createEmptyHistogram(),
          queueJobs: 0,
          queueFailed: 0,
          queueMsSum: 0,
        },
      ],
    })
    const fakeStorage: ApmStorage = {
      getIsolationState: () => 'ready',
      hasSharedClusterWarning: () => false,
      isClusterIdentityVerified: () => true,
      verifyIsolation: async () => ({
        ok: true,
        sharedClusterWarning: false,
        clusterIdentity: 'distinct',
        clusterIdentityVerified: true,
      }),
      migrate: async () => ({ appliedVersions: [], lockAcquired: true }),
      writeWindow: async () => ({ conflictDroppedRows: 0 }),
      upsertHeartbeat: async () => undefined,
      markInstanceStopped: async () => undefined,
      runMaintenance: async () => ({ lockAcquired: true, partitionsCreated: 0, partitionsDropped: 0 }),
      probe: async () => ({
        configured: true,
        ok: true,
        latencyMs: 2,
        isolationState: 'ready',
        clusterIdentityVerified: true,
        partitionHorizonDays: 3,
      }),
      queryOverview: async () => rawWithDegradedTenant,
      close: async () => undefined,
    }

    const baseEnv: NodeJS.ProcessEnv = {
      OM_ENABLE_ENTERPRISE_MODULES: 'true',
      OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
      OM_APM_ENABLED: 'true',
      OM_APM_DATABASE_URL: 'postgres://user:secret@localhost:5433/apm',
    }

    // 1. Warm cache with attribution enabled
    const withAttr = await getApmOverview({
      range: '24h',
      container: fakeContainer,
      nowMs,
      env: { ...baseEnv, OM_APM_TENANT_ATTRIBUTION: 'health' },
      storage: fakeStorage,
    })
    expect(withAttr.tenantHealth.hidden).toBe(false)
    expect(withAttr.tenantHealth.items).toHaveLength(2)
    expect(withAttr.health.reasons).toContain('tenant_degraded')

    // 2. Rollout switches OM_APM_TENANT_ATTRIBUTION=off on shared cache -> separate key, hides tenant rows
    const withoutAttr = await getApmOverview({
      range: '24h',
      container: fakeContainer,
      nowMs,
      env: { ...baseEnv, OM_APM_TENANT_ATTRIBUTION: 'off' },
      storage: fakeStorage,
    })
    expect(withoutAttr.tenantHealth.hidden).toBe(true)
    expect(withoutAttr.tenantHealth.items).toEqual([])
    expect(withoutAttr.health.reasons).not.toContain('tenant_degraded')
    expect(withoutAttr.health.status).toBe('healthy')

    const offKeys = Array.from(cacheStore.keys()).filter((k) => k.endsWith(':24h:enabled:off'))
    expect(offKeys).toHaveLength(1)

    // 3. Defense-in-depth: even if the off key holds a stale attribution-enabled payload, post-read strips it
    cacheStore.set(offKeys[0], {
      ...withAttr,
      tenantHealth: {
        hidden: false,
        items: [{ ...withAttr.tenantHealth.items[0], tenantName: 'Acme Corp' }],
      },
    })
    const enforcedOff = await getApmOverview({
      range: '24h',
      container: fakeContainer,
      nowMs,
      env: { ...baseEnv, OM_APM_TENANT_ATTRIBUTION: 'off' },
      storage: fakeStorage,
    })
    expect(enforcedOff.tenantHealth.hidden).toBe(true)
    expect(enforcedOff.tenantHealth.items).toEqual([])
    expect(enforcedOff.health.reasons).not.toContain('tenant_degraded')
    expect(enforcedOff.health.status).toBe('healthy')
  })

  it('orders breaching tenants ahead of healthy higher-traffic tenants before slicing to 25 and exposes custom critical5xxPct to UI formatters', () => {
    const config = loadApmConfig({
      OM_ENABLE_ENTERPRISE_MODULES: 'true',
      OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
      OM_APM_CRITICAL_5XX_PCT: '5',
    })
    const nowMs = Date.parse('2026-12-20T12:00:00.000Z')
    const histFast = createEmptyHistogram()
    for (let i = 0; i < 40; i += 1) observeHistogramMs(histFast, 45)

    // 30 healthy higher-traffic tenants + 1 low-traffic breaching tenant at index 30
    const tenants = Array.from({ length: 31 }, (_, idx) => {
      const isBreaching = idx === 30
      return {
        tenantId: `${String(idx + 1).padStart(8, '0')}-9999-9999-9999-999999999999`,
        reqCount: isBreaching ? 20 : 500 - idx,
        err5xxCount: isBreaching ? 2 : 0, // 10% 5xx >= custom 5% threshold
        conflict409Count: 0,
        sloMet: isBreaching ? 18 : 500 - idx,
        sloTotal: isBreaching ? 20 : 500 - idx,
        bucketsAll: histFast,
        queueJobs: 0,
        queueFailed: 0,
        queueMsSum: 0,
      }
    })
    const breachingId = tenants[30].tenantId

    const overview = evaluateApmOverview({
      raw: makeSampleRaw({
        httpSeries: [
          {
            bucketTs: '2026-12-20T11:55:00.000Z',
            reqCount: 100,
            okCount: 98,
            err5xxCount: 2, // 2% 5xx: warning (< 5%), NOT error
            conflict409Count: 0,
            sloMet: 98,
            sloTotal: 100,
            apdexS: 98,
            apdexT: 0,
            apdexF: 2,
            bucketsAll: histFast,
            bucketsOk: histFast,
          },
        ],
        tenantHealth: tenants,
      }),
      config,
      collectionEnabled: true,
      nowMs,
    })

    // Breaching low-traffic tenant must appear first in the 25-row display slice
    expect(overview.tenantHealth.items).toHaveLength(25)
    expect(overview.tenantHealth.items[0].tenantId).toBe(breachingId)
    expect(overview.health.reasons).toContain('tenant_degraded')

    // Custom critical5xxPct (5%) is exposed and reflected in computeKpiVariants (2% -> warning, not error)
    expect(overview.kpis.critical5xxPct).toBe(5)
    const variantsBelowThreshold = computeKpiVariants(overview)
    expect(variantsBelowThreshold.errors).toBe('warning')

    const variantsAtThreshold = computeKpiVariants({
      ...overview,
      kpis: { ...overview.kpis, err5xxRate: 5 },
    })
    expect(variantsAtThreshold.errors).toBe('error')
  })
})
