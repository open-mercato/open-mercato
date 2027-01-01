import fs from 'node:fs'
import path from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import * as apmAuthorization from '../lib/authorization'
import * as rateLimitService from '../lib/rateLimitService'
import { authorizeApmPrincipal, buildApmAuthErrorResponse } from '../lib/authorization'
import {
  GET as getRateLimitsRoute,
  metadata as rateLimitsMetadata,
  openApi as rateLimitsOpenApi,
  rateLimitsQuerySchema,
} from '../api/rate-limits/route'
import { computeKpiVariants } from '../components/apmFormatters'
import { loadApmConfig } from '../lib/config'
import { evaluateApmOverview } from '../lib/health'
import { createEmptyHistogram, observeHistogramMs } from '../lib/histogram'
import { createEmptyHll, Hll64 } from '../lib/hll'
import {
  getApmOverview,
  lookupTenantNamesBestEffort,
  runApmProbe,
} from '../lib/overviewService'
import { buildResolvedRateLimitHashKey } from '../lib/rateLimitHashKey'
import {
  enforceRateLimitsRuntimeConfig,
  evaluateApmRateLimits,
} from '../lib/rateLimitHealth'
import { getApmRateLimits } from '../lib/rateLimitService'
import type { ApmOverviewRawData, ApmRateLimitsRawData, ApmStorage } from '../lib/storage/types'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (key: string) => `localized:${key}` })),
}))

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
    expect(cacheSetCalls[0].key).toMatch(/^apm:v1:overview:[a-f0-9]+:24h:enabled:health:true:true$/)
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
    const enabledKeys = Array.from(cacheStore.keys()).filter((k) => k.endsWith(':24h:enabled:health:true:true'))
    const pausedKeys = Array.from(cacheStore.keys()).filter((k) => k.endsWith(':24h:paused:health:true:true'))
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

    const offKeys = Array.from(cacheStore.keys()).filter((k) => k.endsWith(':24h:enabled:off:true:true'))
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

  describe('Rate-Limit Overruns API, Attack Detection & 4-Toggle Cache-Flip Safety', () => {
    afterEach(() => {
      jest.restoreAllMocks()
    })

    function makeSampleRlRaw(overrides: Partial<ApmRateLimitsRawData> = {}): ApmRateLimitsRawData {
      const hll = new Hll64()
      const key = buildResolvedRateLimitHashKey('k'.repeat(32), 'env')
      for (let i = 0; i < 40; i += 1) hll.addKeyed(key.sipHashSubkey, `ip:198.51.100.${i}`)

      return {
        range: '24h',
        windowStartIso: '2026-12-23T12:00:00.000Z',
        windowEndIso: '2026-12-24T12:00:00.000Z',
        schemaReady: true,
        live5m: {
          limited429: 600,
          failClosed503: 0,
          failOpenDegraded: 0,
          authOverruns: 500,
          clientHll: hll.toBuffer(),
        },
        baseline24h: {
          totalOverruns: 1435,
          elapsedMinutes: 1435,
        },
        series: [
          {
            bucketTs: '2026-12-24T11:55:00.000Z',
            limited429: 600,
            failClosed503: 0,
            failOpenDegraded: 0,
            clientHll: hll.toBuffer(),
          },
        ],
        topRoutes: [
          {
            routeKey: 'POST /auth/login',
            moduleId: 'auth',
            policyKey: 'login_ip',
            source: 'store',
            limited429: 600,
            failClosed503: 0,
            clientHll: hll.toBuffer(),
          },
        ],
        topPolicies: [
          {
            policyKey: 'login_ip',
            source: 'store',
            limited429: 600,
            failClosed503: 0,
            affectedRoutes: 1,
          },
        ],
        topOffenders: [
          {
            clientHash: 'aabbccdd11223344',
            clientKind: 'ip',
            clientHint: '198.51.100.0/24',
            topRouteKey: 'POST /auth/login',
            topPolicyKey: 'login_ip',
            topSource: 'store',
            tenantId: '11111111-1111-4111-8111-111111111111',
            orgId: '22222222-2222-4222-8222-222222222222',
            limited429: 400,
            failClosed503: 0,
            estError: 4,
          },
        ],
        byTenant: [
          {
            tenantId: '11111111-1111-4111-8111-111111111111',
            orgId: '22222222-2222-4222-8222-222222222222',
            limited429: 500,
            failClosed503: 0,
            affectedRoutes: 1,
            clientHll: hll.toBuffer(),
          },
          {
            tenantId: '33333333-3333-4333-8333-333333333333',
            orgId: '__unscoped__',
            limited429: 100,
            failClosed503: 0,
            affectedRoutes: 1,
            clientHll: createEmptyHll(),
          },
        ],
        totalClientHll: hll.toBuffer(),
        totalAuthOverruns: 500,
        affectedRoutesCount: 1,
        affectedTenantsCount: 2,
        completeness: {
          rlOverflowHits: 0,
          rlShedRows: 0,
          breakerOpenSeconds: 0,
        },
        usedColdStartFallback: false,
        ...overrides,
      }
    }

    it('enforces authz (404/401/403), Zod 400 validation, private no-store, and OpenAPI metadata on GET /api/apm/rate-limits', async () => {
      expect(rateLimitsMetadata.GET.requireFeatures).toEqual(['apm.view'])
      expect(rateLimitsMetadata.GET.skipApmTracking).toBe(true)
      expect(rateLimitsOpenApi.methods.GET).toBeDefined()

      const authSpy = jest.spyOn(apmAuthorization, 'authorizeApmRequest')
      const mockContainer = { resolve: jest.fn(() => { throw new Error('unused') }) } as unknown as AppContainer

      authSpy.mockResolvedValueOnce({ ok: false, status: 404, reason: 'disabled' })
      expect((await getRateLimitsRoute(new Request('http://localhost/api/apm/rate-limits'))).status).toBe(404)

      authSpy.mockResolvedValueOnce({ ok: false, status: 401, reason: 'unauthenticated' })
      const res401 = await getRateLimitsRoute(new Request('http://localhost/api/apm/rate-limits'))
      expect(res401.status).toBe(401)
      expect(res401.headers.get('cache-control')).toBe('private, no-store')

      authSpy.mockResolvedValueOnce({ ok: false, status: 403, reason: 'forbidden' })
      expect((await getRateLimitsRoute(new Request('http://localhost/api/apm/rate-limits'))).status).toBe(403)

      authSpy.mockResolvedValue({ ok: true, container: mockContainer, auth: { sub: 'u1' } as never })
      const invalidResponse = await getRateLimitsRoute(new Request('http://localhost/api/apm/rate-limits?range=99d'))
      expect(invalidResponse.status).toBe(400)
      expect((await invalidResponse.json()).error).toBe('localized:apm.rateLimits.errors.invalidQuery')
      expect((await getRateLimitsRoute(new Request('http://localhost/api/apm/rate-limits?tenantId=not-a-uuid'))).status).toBe(400)
      expect((await getRateLimitsRoute(new Request('http://localhost/api/apm/rate-limits?source=unknown'))).status).toBe(400)
      expect(rateLimitsQuerySchema.parse({}).range).toBe('24h')

      const prevUrl = process.env.OM_APM_DATABASE_URL
      delete process.env.OM_APM_DATABASE_URL
      try {
        const res200 = await getRateLimitsRoute(new Request('http://localhost/api/apm/rate-limits?range=24h'))
        expect(res200.status).toBe(200)
        expect(res200.headers.get('cache-control')).toBe('private, no-store')
        const body = await res200.json()
        expect(body.configured).toBe(false)
        expect(body.schemaReady).toBe(false)
        expect(body.status.level).toBe('unconfigured')
      } finally {
        if (prevUrl !== undefined) process.env.OM_APM_DATABASE_URL = prevUrl
      }
    })

    it('localizes a sanitized rate-limit storage failure', async () => {
      jest.spyOn(apmAuthorization, 'authorizeApmRequest').mockResolvedValue({
        ok: true,
        container: {} as AppContainer,
        auth: { sub: 'u1' } as never,
        ownerTenantId: 'tenant-1',
      })
      const serviceSpy = jest.spyOn(rateLimitService, 'getApmRateLimits').mockRejectedValueOnce(new Error('storage offline'))
      try {
        const response = await getRateLimitsRoute(new Request('http://localhost/api/apm/rate-limits'))
        expect(response.status).toBe(503)
        expect(response.headers.get('cache-control')).toBe('private, no-store')
        expect((await response.json()).error).toBe('localized:apm.rateLimits.errors.unavailable')
      } finally {
        serviceSpy.mockRestore()
      }
    })

    it('classifies under_attack/elevated/normal/paused, elevates main health only on 503/degraded, and keeps 429 shedding green', () => {
      const config = loadApmConfig({
        OM_ENABLE_ENTERPRISE_MODULES: 'true',
        OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
        OM_APM_RL_CLIENT_HINT: 'off',
      })
      const nowMs = Date.parse('2026-12-20T12:00:00.000Z')
      const rawRl = makeSampleRlRaw()

      const evaluated = evaluateApmRateLimits({
        raw: rawRl,
        config,
        activeTenantCountFromMainDb: 2,
      })
      expect(evaluated.status.level).toBe('under_attack')
      expect(evaluated.status.patterns).toContain('single_source_burst')
      expect(evaluated.status.patterns).toContain('auth_targeting')
      expect(evaluated.status.patterns).toContain('tenant_concentrated')
      expect(evaluated.topOffenders[0]?.clientHint).toBeNull()

      const histFast = createEmptyHistogram()
      for (let i = 0; i < 40; i += 1) observeHistogramMs(histFast, 40)
      const overview429 = evaluateApmOverview({
        raw: makeSampleRaw({
          httpSeries: [
            {
              bucketTs: '2026-12-20T11:55:00.000Z',
              reqCount: 200,
              okCount: 200,
              err5xxCount: 0,
              conflict409Count: 0,
              sloMet: 200,
              sloTotal: 200,
              apdexS: 200,
              apdexT: 0,
              apdexF: 0,
              bucketsAll: histFast,
              bucketsOk: histFast,
            },
          ],
          rateLimits: {
            schemaReady: true,
            live5m: rawRl.live5m,
            baseline24h: rawRl.baseline24h,
            rangeTotal429: 600,
            rangeTotalFailClosed503: 0,
            rangeTotalFailOpenDegraded: 0,
            rangeAuthOverruns: 500,
            rangeClientHll: rawRl.totalClientHll,
            topOffenderOverruns: 400,
            tenantScopedOverruns: 600,
            topRealTenantOverruns: 500,
            distinctRealTenants: 2,
          },
        }),
        config,
        collectionEnabled: true,
        nowMs,
      })
      expect(overview429.health.status).toBe('healthy')
      expect(overview429.rateLimits?.level).toBe('under_attack')

      const overview503 = evaluateApmOverview({
        raw: makeSampleRaw({
          httpSeries: [
            {
              bucketTs: '2026-12-20T11:55:00.000Z',
              reqCount: 200,
              okCount: 200,
              err5xxCount: 0,
              conflict409Count: 0,
              sloMet: 200,
              sloTotal: 200,
              apdexS: 200,
              apdexT: 0,
              apdexF: 0,
              bucketsAll: histFast,
              bucketsOk: histFast,
            },
          ],
          rateLimits: {
            schemaReady: true,
            live5m: { ...rawRl.live5m, limited429: 0, failClosed503: 7, authOverruns: 0 },
            baseline24h: rawRl.baseline24h,
            rangeTotal429: 0,
            rangeTotalFailClosed503: 7,
            rangeTotalFailOpenDegraded: 0,
            rangeAuthOverruns: 0,
            rangeClientHll: createEmptyHll(),
            topOffenderOverruns: 0,
            tenantScopedOverruns: 0,
            topRealTenantOverruns: 0,
            distinctRealTenants: 0,
          },
        }),
        config,
        collectionEnabled: true,
        nowMs,
      })
      expect(overview503.health.status).toBe('critical')
      expect(overview503.health.reasons).toContain('rate_limit_store_fail_closed_503')
      expect(overview503.rateLimits?.patterns).toContain('store_degradation')
    })

    it('enforces 4-toggle cache partitioning, warm-cache config flips on both rate-limits and overview, schemaReady=false short TTL, and filter cache bypass', async () => {
      const cacheStore = new Map<string, { val: unknown; ttl?: number }>()
      const fakeCache = {
        get: jest.fn(async (key: string) => cacheStore.get(key)?.val ?? null),
        set: jest.fn(async (key: string, val: unknown, opts?: { ttl?: number }) => {
          cacheStore.set(key, { val, ttl: opts?.ttl })
        }),
      }
      const fakeContainer = {
        resolve: jest.fn((name: string) => {
          if (name === 'cache') return fakeCache
          return undefined
        }),
      } as unknown as AppContainer

      const rawRl = makeSampleRlRaw()
      let schemaReadyFlag = true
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
          latencyMs: 1,
          isolationState: 'ready',
          clusterIdentityVerified: true,
          partitionHorizonDays: 3,
        }),
        queryOverview: async () => makeSampleRaw({
          rateLimits: {
            schemaReady: true,
            live5m: rawRl.live5m,
            baseline24h: rawRl.baseline24h,
            rangeTotal429: 600,
            rangeTotalFailClosed503: 0,
            rangeTotalFailOpenDegraded: 0,
            rangeAuthOverruns: 500,
            rangeClientHll: rawRl.totalClientHll,
            topOffenderOverruns: 400,
            tenantScopedOverruns: 600,
            topRealTenantOverruns: 500,
            distinctRealTenants: 2,
          },
        }),
        queryRateLimits: jest.fn(async () => ({ ...rawRl, schemaReady: schemaReadyFlag })),
        close: async () => undefined,
      }

      const baseEnv: NodeJS.ProcessEnv = {
        OM_ENABLE_ENTERPRISE_MODULES: 'true',
        OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
        OM_APM_ENABLED: 'true',
        OM_APM_DATABASE_URL: 'postgres://localhost:5433/apm',
        OM_APM_TENANT_ATTRIBUTION: 'health',
        OM_APM_RL_OFFENDERS_ENABLED: 'true',
        OM_APM_RL_CLIENT_HINT: 'masked',
      }

      const res1 = await getApmRateLimits({
        range: '24h',
        container: fakeContainer,
        env: baseEnv,
        storage: fakeStorage,
      })
      expect(res1.schemaReady).toBe(true)
      expect(res1.topOffenders[0]?.clientHint).toBe('198.51.100.0/24')
      expect(Array.from(cacheStore.keys())[0]).toMatch(
        /^apm:v1:rate-limits:[a-f0-9]+:24h:enabled:health:true:masked$/,
      )

      // Drill-filtered request bypasses DI cache and sets primary_match_only
      const filtered = await getApmRateLimits({
        range: '24h',
        filters: { routeKey: 'POST /auth/login' },
        container: fakeContainer,
        env: baseEnv,
        storage: fakeStorage,
      })
      expect(filtered.offendersFilterScope).toBe('primary_match_only')
      expect(cacheStore.size).toBe(1)

      // Post-read defense-in-depth across all toggles on warm cache
      const flipped = enforceRateLimitsRuntimeConfig(res1, {
        collectionEnabled: false,
        rlEnabled: true,
        tenantAttribution: 'off',
        rlOffendersEnabled: false,
        rlClientHint: 'off',
      })
      expect(flipped.status.level).toBe('paused')
      expect(flipped.byTenant.hidden).toBe(true)
      expect(flipped.topOffenders).toEqual([])
      expect(flipped.status.patterns).not.toContain('tenant_concentrated')
      expect(flipped.status.patterns).not.toContain('single_source_burst')
      expect(flipped.status.patterns).not.toContain('distributed_attack')

      const rlDisabled = enforceRateLimitsRuntimeConfig(res1, {
        collectionEnabled: true,
        rlEnabled: false,
        tenantAttribution: 'health',
        rlOffendersEnabled: true,
        rlClientHint: 'masked',
      })
      expect(rlDisabled.collectionEnabled).toBe(false)
      expect(rlDisabled.status.level).toBe('paused')

      const hintOff = enforceRateLimitsRuntimeConfig(res1, {
        collectionEnabled: true,
        rlEnabled: true,
        tenantAttribution: 'health',
        rlOffendersEnabled: true,
        rlClientHint: 'off',
      })
      expect(hintOff.topOffenders[0]?.clientHint).toBeNull()

      // ?tenantId filter is stripped when OM_APM_TENANT_ATTRIBUTION=off so callers cannot probe per-tenant rows
      const querySpy = jest.fn(async (_range: unknown, filters?: unknown) => makeSampleRlRaw({ schemaReady: true }))
      const spyStorage = { ...fakeStorage, queryRateLimits: querySpy } as unknown as ApmStorage
      await getApmRateLimits({
        range: '24h',
        filters: { tenantId: '11111111-1111-4111-8111-111111111111', routeKey: 'POST /auth/login' },
        container: fakeContainer,
        env: { ...baseEnv, OM_APM_TENANT_ATTRIBUTION: 'off' },
        storage: spyStorage,
      })
      expect(querySpy).toHaveBeenCalledWith(
        '24h',
        { routeKey: 'POST /auth/login', policyKey: undefined, source: undefined },
        expect.any(Number),
      )

      // OM_APM_RL_OFFENDERS_ENABLED=false suppresses distributed_attack false positives even with >=25 HLL clients
      const offendersDisabledRes = await getApmRateLimits({
        range: '24h',
        container: fakeContainer,
        env: { ...baseEnv, OM_APM_RL_OFFENDERS_ENABLED: 'false' },
        storage: fakeStorage,
      })
      expect(offendersDisabledRes.status.patterns).not.toContain('distributed_attack')
      expect(offendersDisabledRes.status.patterns).not.toContain('single_source_burst')

      // Overview warm-cache config flips coerce rateLimits.level to paused & strip tenant_concentrated/offender patterns
      const ov1 = await getApmOverview({
        range: '24h',
        container: fakeContainer,
        env: baseEnv,
        storage: fakeStorage,
      })
      expect(ov1.rateLimits?.level).toBe('under_attack')
      expect(ov1.rateLimits?.patterns).toContain('tenant_concentrated')
      const ovKeyPausedOff = Array.from(cacheStore.keys()).find((k) => k.startsWith('apm:v1:overview:'))!
      cacheStore.set(ovKeyPausedOff.replace(':enabled:health:true:true', ':paused:off:true:false'), { val: ov1 })
      const ovFlipped = await getApmOverview({
        range: '24h',
        container: fakeContainer,
        env: { ...baseEnv, OM_APM_ENABLED: 'false', OM_APM_TENANT_ATTRIBUTION: 'off', OM_APM_RL_OFFENDERS_ENABLED: 'false' },
        storage: fakeStorage,
      })
      expect(ovFlipped.rateLimits?.level).toBe('paused')
      expect(ovFlipped.rateLimits?.patterns).not.toContain('tenant_concentrated')
      expect(ovFlipped.rateLimits?.patterns).not.toContain('single_source_burst')
      expect(ovFlipped.rateLimits?.patterns).not.toContain('distributed_attack')

      // schemaReady = false returns 200 migration-pending with <= 5s cache TTL
      schemaReadyFlag = false
      cacheStore.clear()
      const pending = await getApmRateLimits({
        range: '24h',
        container: fakeContainer,
        env: baseEnv,
        storage: fakeStorage,
      })
      expect(pending.configured).toBe(true)
      expect(pending.schemaReady).toBe(false)
      expect(Array.from(cacheStore.values())[0]?.ttl).toBeLessThanOrEqual(5_000)
    })
  })
})
