import fs from 'node:fs'
import path from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { authorizeApmPrincipal, buildApmAuthErrorResponse } from '../lib/authorization'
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
  })

  it('falls back cleanly to truncated UUIDs when main-DB tenant lookup times out via SET LOCAL statement_timeout', async () => {
    const executedSql: string[] = []
    const fakeEm = {
      transactional: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
        return fn({
          getConnection: () => ({
            execute: jest.fn(async (sql: string) => {
              executedSql.push(sql)
              if (sql.includes('SELECT')) {
                throw new Error('canceling statement due to statement timeout')
              }
              return []
            }),
          }),
        })
      }),
    } as unknown as EntityManager

    const result = await lookupTenantNamesBestEffort(
      fakeEm,
      ['11111111-1111-1111-1111-111111111111'],
      400,
    )
    expect(executedSql[0]).toContain("SET LOCAL statement_timeout = '400ms'")
    expect(result).toEqual({ activeTenantCount: null, namesById: null })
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
      getIsolationState: () => 'verified',
      hasSharedClusterWarning: () => false,
      verifyIsolation: async () => ({ ok: true, sharedClusterWarning: false }),
      migrate: async () => ({ appliedVersions: [] }),
      writeWindow: async () => ({ conflictDroppedRows: 0 }),
      upsertHeartbeat: async () => undefined,
      markInstanceStopped: async () => undefined,
      runMaintenance: async () => ({ lockAcquired: true, partitionsCreated: 0, partitionsDropped: 0 }),
      probe: async () => ({
        configured: true,
        ok: false,
        latencyMs: 4,
        isolationState: 'unverified_pending_probe',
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
    expect(cacheSetCalls).toHaveLength(1)
    expect(cacheSetCalls[0].key).toMatch(/^apm:v1:overview:/)
    expect(cacheSetCalls[0].ttl).toBeLessThanOrEqual(5_000)

    const probe = await runApmProbe({
      env: { OM_APM_DATABASE_URL: 'postgres://user:secret@localhost:5433/apm' },
      storage: fakeStorage,
    })
    expect(probe.ok).toBe(false)
    expect(probe.detail).not.toContain('secret')

    // Verify 'apm:*' is whitelisted in UNSEALED_GLOBAL_CACHE_KEY_PATTERNS in core bootstrap
    const coreBootstrapPath = path.resolve(__dirname, '../../../../../core/src/bootstrap.ts')
    const bootstrapSrc = fs.readFileSync(coreBootstrapPath, 'utf8')
    expect(bootstrapSrc).toContain("'apm:*'")
  })
})
