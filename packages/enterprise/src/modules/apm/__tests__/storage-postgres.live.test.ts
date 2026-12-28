import { MikroORM, PostgreSqlDriver } from '@mikro-orm/postgresql'
import { Client } from 'pg'
import { runApmMigrateCommand } from '../cli'
import { sortEndpoints } from '../components/apmFormatters'
import { loadApmConfig } from '../lib/config'
import { evaluateApmOverview } from '../lib/health'
import { createEmptyHistogram, observeHistogramMs } from '../lib/histogram'
import { createEmptyHll, estimateHllCardinality, Hll64 } from '../lib/hll'
import { lookupTenantNamesBestEffort } from '../lib/overviewService'
import {
  computeRlBucketKey,
  RL_TAIL_OFFENDER_SENTINEL,
  RL_UNSCOPED_SENTINEL,
} from '../lib/rateLimitCollector'
import { buildResolvedRateLimitHashKey, resolveRateLimitHashKey } from '../lib/rateLimitHashKey'
import { createPostgresApmStorage } from '../lib/storage/postgres'
import { ApmStartupFatalError } from '../lib/storage/types'

const TEST_APM_URL = process.env.OM_APM_TEST_DATABASE_URL
const TEST_APP_URL = process.env.OM_APM_TEST_MAIN_DATABASE_URL

const describeLive = TEST_APM_URL && TEST_APP_URL ? describe : describe.skip

describeLive('Enterprise APM live PostgreSQL storage, guards, and rollups', () => {
  it('refuses main app DB via Guard L1 with zero apm_* tables created, and enforces Guard L2 in production', async () => {
    const stdout: string[] = []
    const stderr: string[] = []

    // Guard L1: pointing OM_APM_DATABASE_URL at the main app DB (which has public.tenants)
    await expect(
      runApmMigrateCommand({
        env: {
          NODE_ENV: 'development',
          OM_ENABLE_ENTERPRISE_MODULES: 'true',
          OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
          OM_APM_DATABASE_URL: TEST_APP_URL!,
          DATABASE_URL: TEST_APP_URL!,
          OM_APM_ALLOW_SHARED_PG_CLUSTER: 'true',
        },
        stdout: (t) => stdout.push(t),
        stderr: (t) => stderr.push(t),
      }),
    ).rejects.toThrow(/same_as_app_database/i)

    // Verify zero apm_* tables were created in main app DB
    const checkClient = new Client({ connectionString: TEST_APP_URL! })
    await checkClient.connect()
    try {
      const res = await checkClient.query<{ tablename: string }>(
        "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'apm_%'",
      )
      expect(res.rows).toEqual([])
    } finally {
      await checkClient.end()
    }

    // Guard L2 in production on shared cluster without opt-in
    const prodStorage = createPostgresApmStorage({
      config: loadApmConfig({
        NODE_ENV: 'production',
        OM_ENABLE_ENTERPRISE_MODULES: 'true',
        OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
        OM_APM_DATABASE_URL: TEST_APM_URL!,
        OM_APM_DATABASE_SSL: 'false',
        OM_APM_ALLOW_SHARED_PG_CLUSTER: 'false',
      }),
      env: {
        NODE_ENV: 'production',
        DATABASE_URL: TEST_APP_URL!,
        OM_APM_DATABASE_URL: TEST_APM_URL!,
        OM_APM_DATABASE_SSL: 'false',
        OM_APM_ALLOW_SHARED_PG_CLUSTER: 'false',
      },
    })
    try {
      await expect(prodStorage.verifyIsolation({ deferOnUnavailable: false })).rejects.toThrow(
        ApmStartupFatalError,
      )
      // Deferred mode disables permanently instead of crashing live traffic
      const deferred = await prodStorage.verifyIsolation({ deferOnUnavailable: true })
      expect(deferred).toBeNull()
      expect(prodStorage.getIsolationState()).toBe('permanently_disabled_isolation_violation')
    } finally {
      await prodStorage.close()
    }
  })

  it('migrates idempotently (including with OM_APM_ENABLED=false), runs mid-hour rollups without truncating leading buckets, and handles non-UTC session timezone', async () => {
    const nonUtcEnv: NodeJS.ProcessEnv = {
      NODE_ENV: 'development',
      OM_ENABLE_ENTERPRISE_MODULES: 'true',
      OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
      OM_APM_ENABLED: 'false',
      OM_APM_DATABASE_URL: TEST_APM_URL!,
      DATABASE_URL: TEST_APP_URL!,
      OM_APM_DATABASE_SSL: 'false',
      OM_APM_ALLOW_SHARED_PG_CLUSTER: 'true',
      OM_DB_DEFAULT_TIMEZONE: 'America/New_York',
    }

    const mig1 = await runApmMigrateCommand({ env: nonUtcEnv, stdout: () => undefined, stderr: () => undefined })
    expect(mig1.appliedVersions).toContain('001_init')
    const mig2 = await runApmMigrateCommand({ env: nonUtcEnv, stdout: () => undefined, stderr: () => undefined })
    expect(mig2.appliedVersions).toEqual([])

    const config = loadApmConfig(nonUtcEnv)
    const storage = createPostgresApmStorage({ config, env: nonUtcEnv })
    try {
      await storage.verifyIsolation({ deferOnUnavailable: false })

      // Simulate a mid-hour / mid-5m timestamp: 14:37:00Z
      // 1h window starts at floorUtc1h(now - 3h) = 11:00:00Z!
      // Leading 1h bucket is 11:00:00Z: write 1m rows at 11:05Z (early in hour) and 11:50Z (late in hour).
      // Leading 5m bucket for floorUtc5m(14:37 - 15m) = 14:20:00Z: write 1m rows at 14:20Z and 14:24Z.
      const nowMs = Date.parse('2026-12-20T14:37:00.000Z')
      const h1 = createEmptyHistogram()
      observeHistogramMs(h1, 50)
      const h2 = createEmptyHistogram()
      observeHistogramMs(h2, 120)

      const tenantA = '11111111-1111-1111-1111-111111111111'
      const writeSlice = async (bucketTs: string, instanceId: string, reqCount: number, val: number) => {
        return storage.writeWindow({
          httpBuckets: [
            {
              bucketTs,
              instanceId,
              routeKey: 'GET /api/catalog/products',
              moduleId: 'catalog',
              reqCount,
              okCount: reqCount,
              err5xxCount: 0,
              conflict409Count: 0,
              sloMet: reqCount,
              sloTotal: reqCount,
              apdexS: reqCount,
              apdexT: 0,
              apdexF: 0,
              bucketsAll: h1,
              bucketsOk: h1,
              partial: false,
            },
          ],
          signalBuckets: [
            {
              bucketTs,
              instanceId,
              seriesId: 'sig_cpu_main',
              signalType: 'runtime',
              metricName: 'apm.runtime.cpu.pct',
              targetKey: 'process',
              variant: '',
              sampleCount: 6,
              valSum: val * 6,
              valMin: val,
              valMax: val + 5,
              hist: null,
              partial: false,
            },
          ],
          tenantHealthBuckets: [
            {
              bucketTs: bucketTs.endsWith(':05:00.000Z')
                ? '2026-12-20T11:05:00.000Z'
                : bucketTs.endsWith(':50:00.000Z')
                  ? '2026-12-20T11:50:00.000Z'
                  : '2026-12-20T14:20:00.000Z',
              instanceId,
              tenantId: tenantA,
              reqCount,
              err5xxCount: 0,
              conflict409Count: 0,
              sloMet: reqCount,
              sloTotal: reqCount,
              bucketsAll: h2,
              queueJobs: 2,
              queueFailed: 0,
              queueMsSum: 200,
            },
          ],
          completeness: {
            bucketTs,
            instanceId,
            droppedEvents: 1,
            flushFailures: 0,
            breakerOpenSeconds: 0,
            routeOverflowHits: 0,
            tenantOverflowHits: 0,
            conflictDroppedRows: 0,
          },
          heartbeat: {
            instanceId,
            role: 'server',
            hostname: 'pod-test',
            pid: 101,
            appVersion: '0.12.0',
            startedAt: '2026-12-20T10:00:00.000Z',
            lastSeenAt: '2026-12-20T14:36:00.000Z',
            stoppedAt: null,
          },
        })
      }

      // Leading 1h bucket 11:00Z across 2 pods and early/late minutes
      await writeSlice('2026-12-20T11:05:00.000Z', 'server:pod-a:1:aaaa1111', 10, 20)
      await writeSlice('2026-12-20T11:50:00.000Z', 'server:pod-b:2:bbbb2222', 15, 40)

      // Leading 5m bucket 14:20Z across early/late minutes
      await writeSlice('2026-12-20T14:20:00.000Z', 'server:pod-a:1:aaaa1111', 7, 15)
      await writeSlice('2026-12-20T14:24:00.000Z', 'server:pod-b:2:bbbb2222', 8, 35)

      // Duplicate write triggers conflictDroppedRows without error
      const dup = await writeSlice('2026-12-20T14:24:00.000Z', 'server:pod-b:2:bbbb2222', 8, 35)
      expect(dup.conflictDroppedRows).toBeGreaterThan(0)

      // Run maintenance twice to verify idempotency and zero leading-bucket truncation
      const m1 = await storage.runMaintenance(nowMs)
      expect(m1.lockAcquired).toBe(true)
      const m2 = await storage.runMaintenance(nowMs)
      expect(m2.lockAcquired).toBe(true)

      const verifyClient = new Client({ connectionString: TEST_APM_URL! })
      await verifyClient.connect()
      try {
        // Leading 1h bucket (11:00Z) must retain BOTH 11:05Z (10) and 11:50Z (15) = 25
        const http1h = await verifyClient.query<{ req_count: number }>(
          `SELECT req_count FROM apm_http_buckets_1h WHERE bucket_ts = '2026-12-20T11:00:00.000Z'::timestamptz`,
        )
        expect(Number(http1h.rows[0]?.req_count)).toBe(25)

        // Signal 1h bucket must have exact pod_count = 2, val_min = 20, val_max = 45
        const sig1h = await verifyClient.query<{ pod_count: number; val_min: number; val_max: number }>(
          `SELECT pod_count, val_min, val_max FROM apm_signal_buckets_1h WHERE bucket_ts = '2026-12-20T11:00:00.000Z'::timestamptz`,
        )
        expect(Number(sig1h.rows[0]?.pod_count)).toBe(2)
        expect(Number(sig1h.rows[0]?.val_min)).toBe(20)
        expect(Number(sig1h.rows[0]?.val_max)).toBe(45)

        // Leading 5m bucket (14:20Z) must retain BOTH 14:20Z (7) and 14:24Z (8) = 15
        const http5m = await verifyClient.query<{ req_count: number }>(
          `SELECT req_count FROM apm_http_buckets_5m WHERE bucket_ts = '2026-12-20T14:20:00.000Z'::timestamptz`,
        )
        expect(Number(http5m.rows[0]?.req_count)).toBe(15)

        // Tenant Health 1h bucket (11:00Z) must retain BOTH 11:05Z (10) and 11:50Z (15) = 25
        const th1h = await verifyClient.query<{ req_count: number; queue_jobs: number }>(
          `SELECT req_count, queue_jobs FROM apm_tenant_health_1h WHERE bucket_ts = '2026-12-20T11:00:00.000Z'::timestamptz AND tenant_id = $1`,
          [tenantA],
        )
        expect(Number(th1h.rows[0]?.req_count)).toBe(25)
        expect(Number(th1h.rows[0]?.queue_jobs)).toBe(4)

        // Completeness 1h bucket (11:00Z) must retain BOTH 11:05Z (1) and 11:50Z (1) = 2
        const comp1h = await verifyClient.query<{ dropped_events: number }>(
          `SELECT dropped_events FROM apm_completeness_1h WHERE bucket_ts = '2026-12-20T11:00:00.000Z'::timestamptz`,
        )
        expect(Number(comp1h.rows[0]?.dropped_events)).toBe(2)

        // Probe reports healthy + partitionHorizonDays >= 3
        const probe = await storage.probe()
        expect(probe.ok).toBe(true)
        expect(probe.partitionHorizonDays).toBeGreaterThanOrEqual(3)

        // Query overview works and normalizes numbers/ISO timestamps
        const overview = await storage.queryOverview('6h', nowMs)
        expect(overview.httpSeries.length).toBeGreaterThan(0)
        expect(typeof overview.httpSeries[0].reqCount).toBe('number')

        // Transactional rollback on mid-batch failure: second HTTP row has invalid null routeKey
        // causing a NOT NULL violation; first HTTP row must NOT persist.
        await expect(
          storage.writeWindow({
            httpBuckets: [
              {
                bucketTs: '2026-12-20T14:30:00.000Z',
                instanceId: 'server:rollback:1:11112222',
                routeKey: 'GET /api/rollback-check',
                moduleId: 'test',
                reqCount: 5,
                okCount: 5,
                err5xxCount: 0,
                conflict409Count: 0,
                sloMet: 5,
                sloTotal: 5,
                apdexS: 5,
                apdexT: 0,
                apdexF: 0,
                bucketsAll: h1,
                bucketsOk: h1,
                partial: false,
              },
              {
                bucketTs: '2026-12-20T14:30:00.000Z',
                instanceId: 'server:rollback:1:11112222',
                routeKey: null as unknown as string,
                moduleId: 'test',
                reqCount: 1,
                okCount: 1,
                err5xxCount: 0,
                conflict409Count: 0,
                sloMet: 1,
                sloTotal: 1,
                apdexS: 1,
                apdexT: 0,
                apdexF: 0,
                bucketsAll: h1,
                bucketsOk: h1,
                partial: false,
              },
            ],
            signalBuckets: [],
            tenantHealthBuckets: [],
            completeness: null,
            heartbeat: {
              instanceId: 'server:rollback:1:11112222',
              role: 'server',
              hostname: 'pod-rollback',
              pid: 999,
              appVersion: '0.12.0',
              startedAt: '2026-12-20T14:00:00.000Z',
              lastSeenAt: '2026-12-20T14:30:00.000Z',
              stoppedAt: null,
            },
          }),
        ).rejects.toThrow()

        const rollbackCheck = await verifyClient.query<{ cnt: string }>(
          `SELECT COUNT(*) AS cnt FROM apm_http_buckets_1m WHERE route_key = 'GET /api/rollback-check'`,
        )
        expect(Number(rollbackCheck.rows[0]?.cnt)).toBe(0)

        // Partition pruning: create an expired 1m partition from 10 days earlier and confirm runMaintenance drops it
        await verifyClient.query(
          `CREATE TABLE IF NOT EXISTS apm_http_buckets_1m_p_20261201 PARTITION OF apm_http_buckets_1m FOR VALUES FROM ('2026-12-01T00:00:00.000Z') TO ('2026-12-02T00:00:00.000Z')`,
        )
        const pruned = await storage.runMaintenance(nowMs)
        expect(pruned.partitionsDropped).toBeGreaterThanOrEqual(1)
        const expiredPart = await verifyClient.query<{ reg: string | null }>(
          `SELECT to_regclass('public.apm_http_buckets_1m_p_20261201')::text AS reg`,
        )
        expect(expiredPart.rows[0]?.reg).toBeNull()
      } finally {
        await verifyClient.end()
      }
    } finally {
      await storage.close()
    }
  })

  it('preserves heartbeat stop markers and monotonic last_seen_at, evaluates full tenant breach population, and preserves p95/5xx endpoint leaders across >100 routes', async () => {
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: 'development',
      OM_ENABLE_ENTERPRISE_MODULES: 'true',
      OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
      OM_APM_DATABASE_URL: TEST_APM_URL!,
      DATABASE_URL: TEST_APP_URL!,
      OM_APM_DATABASE_SSL: 'false',
      OM_APM_ALLOW_SHARED_PG_CLUSTER: 'true',
    }
    const config = loadApmConfig(env)
    const storage = createPostgresApmStorage({ config, env })
    const nowMs = Date.parse('2026-12-20T16:00:00.000Z')
    const bucketIso = '2026-12-20T15:55:00.000Z'

    try {
      await storage.verifyIsolation({ deferOnUnavailable: false })
      await storage.migrate({ mode: 'blocking' })

      // 1. Heartbeat monotonicity & graceful-stop preservation against out-of-order regular flush
      const raceInstanceId = 'server:race-pod:77:cafe1234'
      await storage.upsertHeartbeat({
        instanceId: raceInstanceId,
        role: 'server',
        hostname: 'race-pod',
        pid: 77,
        appVersion: '0.12.0',
        startedAt: '2026-12-20T15:00:00.000Z',
        lastSeenAt: '2026-12-20T15:58:00.000Z',
        stoppedAt: null,
      })
      await storage.markInstanceStopped(raceInstanceId, '2026-12-20T15:59:30.000Z')
      // Simulate an in-flight regular flush from 15:58:30Z with stoppedAt = null committing after stop marker
      await storage.upsertHeartbeat({
        instanceId: raceInstanceId,
        role: 'server',
        hostname: 'race-pod',
        pid: 77,
        appVersion: '0.12.0',
        startedAt: '2026-12-20T15:00:00.000Z',
        lastSeenAt: '2026-12-20T15:58:30.000Z',
        stoppedAt: null,
      })

      const checkClient = new Client({ connectionString: TEST_APM_URL! })
      await checkClient.connect()
      try {
        const hbRes = await checkClient.query<{ last_seen_at: Date; stopped_at: Date | null }>(
          `SELECT last_seen_at, stopped_at FROM apm_instance_heartbeats WHERE instance_id = $1`,
          [raceInstanceId],
        )
        expect(hbRes.rows[0]?.stopped_at?.toISOString()).toBe('2026-12-20T15:59:30.000Z')
        expect(hbRes.rows[0]?.last_seen_at?.toISOString()).toBe('2026-12-20T15:59:30.000Z')
      } finally {
        await checkClient.end()
      }

      // 2. >100 routes (105 fast high-traffic + 1 low-traffic slow + 1 low-traffic 5xx) & >100 tenants (105 healthy + 1 low-traffic breaching)
      const fastHist = createEmptyHistogram()
      for (let i = 0; i < 40; i += 1) observeHistogramMs(fastHist, 40)
      const slowHist = createEmptyHistogram()
      for (let i = 0; i < 25; i += 1) observeHistogramMs(slowHist, 2_200)
      const errHist = createEmptyHistogram()
      for (let i = 0; i < 25; i += 1) observeHistogramMs(errHist, 90)

      const httpBuckets = Array.from({ length: 105 }, (_, i) => ({
        bucketTs: bucketIso,
        instanceId: 'server:live-pod:88:beef5678',
        routeKey: `GET /api/busy/route-${String(i).padStart(3, '0')}`,
        moduleId: 'catalog',
        reqCount: 500 - i,
        okCount: 500 - i,
        err5xxCount: 0,
        conflict409Count: 0,
        sloMet: 500 - i,
        sloTotal: 500 - i,
        apdexS: 500 - i,
        apdexT: 0,
        apdexF: 0,
        bucketsAll: fastHist,
        bucketsOk: fastHist,
        partial: false,
      }))
      httpBuckets.push(
        {
          bucketTs: bucketIso,
          instanceId: 'server:live-pod:88:beef5678',
          routeKey: 'POST /api/slow/report-export',
          moduleId: 'reports',
          reqCount: 25,
          okCount: 25,
          err5xxCount: 0,
          conflict409Count: 0,
          sloMet: 0,
          sloTotal: 25,
          apdexS: 0,
          apdexT: 0,
          apdexF: 25,
          bucketsAll: slowHist,
          bucketsOk: slowHist,
          partial: false,
        },
        {
          bucketTs: bucketIso,
          instanceId: 'server:live-pod:88:beef5678',
          routeKey: 'POST /api/failing/checkout',
          moduleId: 'sales',
          reqCount: 25,
          okCount: 5,
          err5xxCount: 20,
          conflict409Count: 0,
          sloMet: 5,
          sloTotal: 25,
          apdexS: 5,
          apdexT: 0,
          apdexF: 20,
          bucketsAll: errHist,
          bucketsOk: errHist,
          partial: false,
        },
      )

      const tenantHealthBuckets = Array.from({ length: 105 }, (_, i) => ({
        bucketTs: bucketIso,
        instanceId: 'server:live-pod:88:beef5678',
        tenantId: `${String(i + 1).padStart(8, '0')}-2222-2222-2222-222222222222`,
        reqCount: 400 - i,
        err5xxCount: 0,
        conflict409Count: 0,
        sloMet: 400 - i,
        sloTotal: 400 - i,
        bucketsAll: fastHist,
        queueJobs: 0,
        queueFailed: 0,
        queueMsSum: 0,
      }))
      tenantHealthBuckets.push({
        bucketTs: bucketIso,
        instanceId: 'server:live-pod:88:beef5678',
        tenantId: '00000106-2222-2222-2222-222222222222',
        reqCount: 10,
        err5xxCount: 4,
        conflict409Count: 0,
        sloMet: 6,
        sloTotal: 10,
        bucketsAll: errHist,
        queueJobs: 0,
        queueFailed: 0,
        queueMsSum: 0,
      })

      await storage.writeWindow({
        httpBuckets,
        signalBuckets: [],
        tenantHealthBuckets,
        completeness: null,
        heartbeat: {
          instanceId: 'server:live-pod:88:beef5678',
          role: 'server',
          hostname: 'live-pod',
          pid: 88,
          appVersion: '0.12.0',
          startedAt: '2026-12-20T15:00:00.000Z',
          lastSeenAt: '2026-12-20T15:59:45.000Z',
          stoppedAt: null,
        },
      })

      const raw = await storage.queryOverview('1h', nowMs)
      expect(raw.tenantHealthSummary).toBeDefined()
      expect(raw.tenantHealthSummary!.observedTenantCount).toBeGreaterThanOrEqual(106)
      expect(raw.tenantHealthSummary!.degradedTenantCount).toBeGreaterThanOrEqual(1)

      const evaluated = evaluateApmOverview({
        raw,
        config,
        collectionEnabled: true,
        nowMs,
      })
      expect(evaluated.health.status).toBe('degraded')
      expect(evaluated.health.reasons).toContain('tenant_degraded')
      expect(evaluated.tenantHealth.items).toHaveLength(25)

      const byP95 = sortEndpoints(evaluated.topEndpoints, 'p95')
      expect(byP95[0]?.routeKey).toBe('POST /api/slow/report-export')
      const by5xx = sortEndpoints(evaluated.topEndpoints, '5xx')
      expect(by5xx[0]?.routeKey).toBe('POST /api/failing/checkout')
    } finally {
      await storage.close()
    }
  })

  it('bounds main-DB tenant lookup inside a single MikroORM transaction connection with PostgreSQL SET LOCAL statement_timeout and counts >200 active tenants', async () => {
    const setupClient = new Client({ connectionString: TEST_APP_URL! })
    await setupClient.connect()
    const targetTenantId = 'ffffffff-3333-3333-3333-333333333333'
    try {
      await setupClient.query(`
        CREATE TABLE IF NOT EXISTS public.tenants (
          id uuid PRIMARY KEY,
          name text,
          deleted_at timestamptz
        )
      `)
      await setupClient.query('TRUNCATE public.tenants')
      // Insert 205 active tenants plus 1 soft-deleted tenant; target sorts after position 200
      for (let i = 1; i <= 204; i += 1) {
        const id = `${String(i).padStart(8, '0')}-3333-3333-3333-333333333333`
        await setupClient.query('INSERT INTO public.tenants (id, name, deleted_at) VALUES ($1, $2, NULL)', [
          id,
          `Tenant ${i}`,
        ])
      }
      await setupClient.query('INSERT INTO public.tenants (id, name, deleted_at) VALUES ($1, $2, NULL)', [
        targetTenantId,
        'Zeta Enterprise',
      ])
      await setupClient.query('INSERT INTO public.tenants (id, name, deleted_at) VALUES ($1, $2, now())', [
        'eeeeeeee-3333-3333-3333-333333333333',
        'Deleted Tenant',
      ])
    } finally {
      await setupClient.end()
    }

    // Pool max = 1 proves txEm.execute uses the transaction connection instead of deadlocking on a second connection
    const orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      clientUrl: TEST_APP_URL!,
      entities: [],
      discovery: { warnWhenNoEntities: false },
      pool: { min: 1, max: 1 },
    })

    const blockerClient = new Client({ connectionString: TEST_APP_URL! })
    await blockerClient.connect()
    try {
      const okLookup = await lookupTenantNamesBestEffort(orm.em.fork(), [targetTenantId], 400)
      expect(okLookup.activeTenantCount).toBe(205)
      expect(okLookup.namesById?.get(targetTenantId)).toBe('Zeta Enterprise')

      // Hold ACCESS EXCLUSIVE lock on tenants in another session and verify SET LOCAL statement_timeout aborts cleanly
      await blockerClient.query('BEGIN')
      await blockerClient.query('LOCK TABLE public.tenants IN ACCESS EXCLUSIVE MODE')
      const startedAt = Date.now()
      const timedOut = await lookupTenantNamesBestEffort(orm.em.fork(), [targetTenantId], 300)
      const elapsedMs = Date.now() - startedAt
      await blockerClient.query('ROLLBACK')

      expect(timedOut).toEqual({ activeTenantCount: null, namesById: null })
      expect(elapsedMs).toBeGreaterThanOrEqual(250)
      expect(elapsedMs).toBeLessThan(2_000)
    } finally {
      await blockerClient.query('ROLLBACK').catch(() => undefined)
      await blockerClient.end()
      await orm.close(true)
    }
  })

  it('batches multi-chunk writeWindow inserts with exact conflictDroppedRows, surfaces breaching tenants outside top 100, and lets blocking migrate/runMaintenance outlive pool query_timeout', async () => {
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: 'development',
      OM_ENABLE_ENTERPRISE_MODULES: 'true',
      OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
      OM_APM_ENABLED: 'true',
      OM_APM_DATABASE_URL: TEST_APM_URL!,
      DATABASE_URL: TEST_APP_URL!,
      OM_APM_DATABASE_SSL: 'false',
      OM_APM_ALLOW_SHARED_PG_CLUSTER: 'true',
    }
    const config = loadApmConfig(env)
    // Intentionally tiny pool queryTimeoutMs (500 ms) to verify blocking migrate & runMaintenance
    // use dedicated clients and are NOT aborted by the pool-wide query_timeout.
    const storage = createPostgresApmStorage({ config, env, queryTimeoutMs: 500 })
    const lockHolder = new Client({ connectionString: TEST_APM_URL! })
    await lockHolder.connect()
    try {
      await storage.verifyIsolation({ deferOnUnavailable: false })

      // 1. Hold migration advisory lock for 750 ms (> 500 ms pool query_timeout) while blocking migrate waits
      await lockHolder.query(`SELECT pg_advisory_lock(hashtext('om_apm_migrate'))`)
      const releaseTimer = setTimeout(() => {
        void lockHolder.query(`SELECT pg_advisory_unlock(hashtext('om_apm_migrate'))`).catch(() => undefined)
      }, 750)
      try {
        const migStarted = Date.now()
        const mig = await storage.migrate({ mode: 'blocking', lockTimeoutMs: 5_000 })
        const migElapsed = Date.now() - migStarted
        expect(mig.lockAcquired).toBe(true)
        expect(migElapsed).toBeGreaterThanOrEqual(650)
      } finally {
        clearTimeout(releaseTimer)
      }

      // 2. Multi-chunk batched writeWindow (300 HTTP rows > 250 chunk size + 105 tenants where #105 breaches SLO/5xx)
      const histFast = createEmptyHistogram()
      for (let i = 0; i < 30; i += 1) observeHistogramMs(histFast, 40)
      const batchTs = '2026-12-20T15:10:00.000Z'
      const batchNowMs = Date.parse('2026-12-20T15:15:00.000Z')
      const httpRows = Array.from({ length: 300 }, (_, i) => ({
        bucketTs: batchTs,
        instanceId: 'server:batch-pod:1:bbbb0001',
        routeKey: `GET /api/batch/r-${String(i).padStart(3, '0')}`,
        moduleId: 'catalog',
        reqCount: 30,
        okCount: 30,
        err5xxCount: 0,
        conflict409Count: 0,
        sloMet: 30,
        sloTotal: 30,
        apdexS: 30,
        apdexT: 0,
        apdexF: 0,
        bucketsAll: histFast,
        bucketsOk: histFast,
        partial: false,
      }))
      const breachingTenantId = '00000105-7777-7777-7777-777777777777'
      const tenantRows = Array.from({ length: 105 }, (_, i) => {
        const isBreaching = i === 104
        return {
          bucketTs: batchTs,
          instanceId: 'server:batch-pod:1:bbbb0001',
          tenantId: isBreaching
            ? breachingTenantId
            : `${String(i + 1).padStart(8, '0')}-7777-7777-7777-777777777777`,
          reqCount: isBreaching ? 20 : 400 - i,
          err5xxCount: isBreaching ? 5 : 0,
          conflict409Count: 0,
          sloMet: isBreaching ? 15 : 400 - i,
          sloTotal: isBreaching ? 20 : 400 - i,
          bucketsAll: histFast,
          queueJobs: 0,
          queueFailed: 0,
          queueMsSum: 0,
        }
      })

      const firstWrite = await storage.writeWindow({
        httpBuckets: httpRows,
        signalBuckets: [],
        tenantHealthBuckets: tenantRows,
        completeness: null,
        heartbeat: {
          instanceId: 'server:batch-pod:1:bbbb0001',
          role: 'server',
          hostname: 'batch-pod',
          pid: 1,
          appVersion: '0.12.0',
          startedAt: '2026-12-20T15:00:00.000Z',
          lastSeenAt: '2026-12-20T15:14:30.000Z',
          stoppedAt: null,
        },
      })
      expect(firstWrite.conflictDroppedRows).toBe(0)

      // Partial duplicate batch: 10 duplicate HTTP rows + 1 new HTTP row -> conflictDroppedRows === 10
      const partialDup = await storage.writeWindow({
        httpBuckets: [
          ...httpRows.slice(0, 10),
          {
            ...httpRows[0],
            routeKey: 'GET /api/batch/r-new',
          },
        ],
        signalBuckets: [],
        tenantHealthBuckets: [],
        completeness: null,
        heartbeat: {
          instanceId: 'server:batch-pod:1:bbbb0001',
          role: 'server',
          hostname: 'batch-pod',
          pid: 1,
          appVersion: '0.12.0',
          startedAt: '2026-12-20T15:00:00.000Z',
          lastSeenAt: '2026-12-20T15:14:40.000Z',
          stoppedAt: null,
        },
      })
      expect(partialDup.conflictDroppedRows).toBe(10)

      // 3. runMaintenance succeeds on dedicated client & rolls up all 105 tenants; queryOverview returns breaching tenant #105 first
      const maint = await storage.runMaintenance(batchNowMs)
      expect(maint.lockAcquired).toBe(true)

      const overview = await storage.queryOverview('1h', batchNowMs)
      expect(overview.tenantHealthSummary?.observedTenantCount).toBeGreaterThanOrEqual(105)
      expect(overview.tenantHealthSummary?.degradedTenantCount).toBeGreaterThanOrEqual(1)
      expect(overview.tenantHealth[0]?.tenantId).toBe(breachingTenantId)
    } finally {
      await lockHolder.query(`SELECT pg_advisory_unlock_all()`).catch(() => undefined)
      await lockHolder.end()
      await storage.close()
    }
  })

  it('migrates 002 idempotently, resolves main-DB module_configs key atomically, merges HLL across pods, catches up >6h across UTC midnight, and preserves persistent hourly heavy hitters & disjoint reads', async () => {
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: 'development',
      OM_ENABLE_ENTERPRISE_MODULES: 'true',
      OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
      OM_APM_DATABASE_URL: TEST_APM_URL!,
      DATABASE_URL: TEST_APP_URL!,
      OM_APM_DATABASE_SSL: 'false',
      OM_APM_ALLOW_SHARED_PG_CLUSTER: 'true',
    }
    const config = loadApmConfig(env)
    const storage = createPostgresApmStorage({ config, env })

    const mainSetupClient = new Client({ connectionString: TEST_APP_URL! })
    await mainSetupClient.connect()
    try {
      await mainSetupClient.query(`
        CREATE TABLE IF NOT EXISTS public.module_configs (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          module_id text NOT NULL,
          name text NOT NULL,
          value_json json NULL,
          organization_id uuid NULL,
          tenant_id uuid NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        )
      `)
      await mainSetupClient.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS module_configs_global_unique
        ON public.module_configs (module_id, name)
        WHERE tenant_id IS NULL
      `)
      await mainSetupClient.query(
        `DELETE FROM public.module_configs WHERE module_id = 'apm' AND name = 'rl_hash_key_v1' AND tenant_id IS NULL`,
      )
    } finally {
      await mainSetupClient.end()
    }

    try {
      await storage.verifyIsolation({ deferOnUnavailable: false })
      const mig = await storage.migrate({ mode: 'blocking' })
      expect(mig.lockAcquired).toBe(true)

      // Atomic main-DB module_configs hash key init & idempotent re-read (never v1: KMS ciphertext)
      const [keyA, keyB] = await Promise.all([
        resolveRateLimitHashKey({ config: loadApmConfig({}), env }),
        resolveRateLimitHashKey({ config: loadApmConfig({}), env }),
      ])
      expect(keyA?.source).toBe('main_db')
      expect(keyB?.source).toBe('main_db')
      expect(Buffer.from(keyA!.secret).toString('utf8')).toBe(Buffer.from(keyB!.secret).toString('utf8'))
      expect(Buffer.from(keyA!.secret).toString('utf8').startsWith('v1:')).toBe(false)

      // Seed >6h downtime crossing UTC midnight: 2026-12-23T21:00Z .. 2026-12-24T03:37Z
      const key = buildResolvedRateLimitHashKey('live-test-key-0123456789abcdef', 'env')
      const hllPod1 = new Hll64()
      const hllPod2 = new Hll64()
      for (let i = 0; i < 15; i += 1) hllPod1.addKeyed(key.sipHashSubkey, `ip:198.51.100.${i}`)
      for (let i = 10; i < 25; i += 1) hllPod2.addKeyed(key.sipHashSubkey, `ip:198.51.100.${i}`)

      const bucketKey = computeRlBucketKey('POST /auth/login', 'login_ip', 'store', RL_UNSCOPED_SENTINEL, RL_UNSCOPED_SENTINEL)

      // Hour 2026-12-23T22:00Z: persistent hourly heavy hitter sits at rank #101 in every 5m slice (101 noise offenders per slice)
      // yet accumulates 12 * 5 = 60 hits across the hour so it surfaces at rank #1 in apm_rl_offenders_1h!
      const persistentHash = 'aaaa1111bbbb2222'
      for (let slice = 0; slice < 12; slice += 1) {
        const tsIso = new Date(Date.UTC(2026, 11, 23, 22, slice * 5, 0)).toISOString()
        const offenders = [
          {
            bucketTs: tsIso,
            instanceId: 'server:rl-pod-1:1:1111',
            clientHash: persistentHash,
            clientKind: 'ip' as const,
            clientHint: null,
            topRouteKey: 'POST /auth/login',
            topPolicyKey: 'login_ip',
            topSource: 'store' as const,
            tenantId: RL_UNSCOPED_SENTINEL,
            orgId: RL_UNSCOPED_SENTINEL,
            limited429Count: 5,
            failClosed503Count: 0,
            estError: 0,
            partial: false,
          },
        ]
        // 101 unique short-lived offenders with count 6 in THIS 5m slice only -> persistentHash is rank #102 in _5m!
        for (let k = 0; k < 101; k += 1) {
          offenders.push({
            bucketTs: tsIso,
            instanceId: 'server:rl-pod-1:1:1111',
            clientHash: `${slice.toString(16).padStart(2, '0')}ff${k.toString(16).padStart(4, '0')}00000000`,
            clientKind: 'ip' as const,
            clientHint: null,
            topRouteKey: 'POST /auth/login',
            topPolicyKey: 'login_ip',
            topSource: 'store' as const,
            tenantId: RL_UNSCOPED_SENTINEL,
            orgId: RL_UNSCOPED_SENTINEL,
            limited429Count: 6,
            failClosed503Count: 0,
            estError: 0,
            partial: false,
          })
        }
        await storage.writeWindow({
          httpBuckets: [],
          signalBuckets: [],
          tenantHealthBuckets: [],
          rlBuckets: [
            {
              bucketTs: tsIso,
              instanceId: 'server:rl-pod-1:1:1111',
              bucketKey,
              routeKey: 'POST /auth/login',
              moduleId: 'auth',
              policyKey: 'login_ip',
              source: 'store',
              tenantId: RL_UNSCOPED_SENTINEL,
              orgId: RL_UNSCOPED_SENTINEL,
              limited429Count: 611,
              failClosed503Count: 0,
              failOpenDegradedCount: 0,
              maxRetryAfterSec: 60,
              clientHll: hllPod1.toBuffer(),
              partial: false,
            },
            {
              bucketTs: tsIso,
              instanceId: 'server:rl-pod-2:1:2222',
              bucketKey,
              routeKey: 'POST /auth/login',
              moduleId: 'auth',
              policyKey: 'login_ip',
              source: 'store',
              tenantId: RL_UNSCOPED_SENTINEL,
              orgId: RL_UNSCOPED_SENTINEL,
              limited429Count: 10,
              failClosed503Count: 0,
              failOpenDegradedCount: 0,
              maxRetryAfterSec: 60,
              clientHll: hllPod2.toBuffer(),
              partial: false,
            },
          ],
          rlOffenders: offenders,
          completeness: null,
          heartbeat: {
            instanceId: 'server:rl-pod-1:1:1111',
            role: 'server',
            hostname: 'rl-pod-1',
            pid: 1,
            appVersion: '0.12.0',
            startedAt: tsIso,
            lastSeenAt: tsIso,
            stoppedAt: null,
          },
        })
      }

      // Also write a bucket after UTC midnight (2026-12-24T02:10Z) and current mid-hour (04:20Z)
      for (const tsIso of ['2026-12-24T02:10:00.000Z', '2026-12-24T04:20:00.000Z']) {
        await storage.writeWindow({
          httpBuckets: [],
          signalBuckets: [],
          tenantHealthBuckets: [],
          rlBuckets: [
            {
              bucketTs: tsIso,
              instanceId: 'server:rl-pod-1:1:1111',
              bucketKey,
              routeKey: 'POST /auth/login',
              moduleId: 'auth',
              policyKey: 'login_ip',
              source: 'store',
              tenantId: RL_UNSCOPED_SENTINEL,
              orgId: RL_UNSCOPED_SENTINEL,
              limited429Count: 25,
              failClosed503Count: 2,
              failOpenDegradedCount: 0,
              maxRetryAfterSec: 60,
              clientHll: createEmptyHll(),
              partial: false,
            },
          ],
          rlOffenders: [
            {
              bucketTs: tsIso,
              instanceId: 'server:rl-pod-1:1:1111',
              clientHash: persistentHash,
              clientKind: 'ip',
              clientHint: null,
              topRouteKey: 'POST /auth/login',
              topPolicyKey: 'login_ip',
              topSource: 'store',
              tenantId: RL_UNSCOPED_SENTINEL,
              orgId: RL_UNSCOPED_SENTINEL,
              limited429Count: 25,
              failClosed503Count: 2,
              estError: 0,
              partial: false,
            },
          ],
          completeness: null,
          heartbeat: {
            instanceId: 'server:rl-pod-1:1:1111',
            role: 'server',
            hostname: 'rl-pod-1',
            pid: 1,
            appVersion: '0.12.0',
            startedAt: tsIso,
            lastSeenAt: tsIso,
            stoppedAt: null,
          },
        })
      }

      // Seed watermark at 2026-12-23T21:00Z (simulating >7h maintenance outage across UTC midnight)
      const adminClient = new Client({ connectionString: TEST_APM_URL! })
      await adminClient.connect()
      try {
        await adminClient.query(
          `INSERT INTO apm_rl_rollup_state (id, buckets_5m_through, buckets_1h_through, offenders_1h_through, last_1h_rollup_at)
           VALUES (1, '2026-12-23T21:00:00.000Z', '2026-12-23T21:00:00.000Z', '2026-12-23T21:00:00.000Z', '2026-12-23T21:00:00.000Z')
           ON CONFLICT (id) DO UPDATE SET
             buckets_5m_through = EXCLUDED.buckets_5m_through,
             buckets_1h_through = EXCLUDED.buckets_1h_through,
             offenders_1h_through = EXCLUDED.offenders_1h_through,
             last_1h_rollup_at = EXCLUDED.last_1h_rollup_at`,
        )

        // Two maintenance ticks catch up across UTC midnight with zero 23514 errors
        const now1 = Date.parse('2026-12-24T04:37:00.000Z')
        const m1 = await storage.runMaintenance(now1)
        expect(m1.lockAcquired).toBe(true)
        const now2 = now1 + 6 * 60_000
        const m2 = await storage.runMaintenance(now2)
        expect(m2.lockAcquired).toBe(true)

        // Persistent hourly heavy hitter is #1 in apm_rl_offenders_1h despite being #102 in every 5m slice!
        const off1h = await adminClient.query(
          `SELECT client_hash, limited_429_count FROM apm_rl_offenders_1h
           WHERE bucket_ts = '2026-12-23T22:00:00.000Z'
           ORDER BY CASE WHEN client_hash = '${RL_TAIL_OFFENDER_SENTINEL}' THEN 1 ELSE 0 END, limited_429_count DESC`,
        )
        expect(off1h.rows[0]?.client_hash).toBe(persistentHash)
        expect(Number(off1h.rows[0]?.limited_429_count)).toBe(60)
        // Exact count conservation in _1h (12 slices * (5 + 101*6) = 7332)
        const total1h = off1h.rows.reduce((sum, r) => sum + Number(r.limited_429_count), 0)
        expect(total1h).toBe(7_332)

        // Multi-pod HLL merge in apm_rl_buckets_1h reflects ~25 distinct clients
        const b1h = await adminClient.query(
          `SELECT client_hll, limited_429_count FROM apm_rl_buckets_1h WHERE bucket_ts = '2026-12-23T22:00:00.000Z'`,
        )
        expect(Number(b1h.rows[0]?.limited_429_count)).toBe(12 * 621)
        const estMerged = estimateHllCardinality(b1h.rows[0]?.client_hll)
        expect(estMerged).toBeGreaterThanOrEqual(18)
        expect(estMerged).toBeLessThanOrEqual(35)

        // Disjoint mid-hour (04:37Z) query via queryRateLimits has zero double-counting
        const rlData = await storage.queryRateLimits('24h', undefined, now2)
        expect(rlData.schemaReady).toBe(true)
        const topPersistent = rlData.topOffenders.find((o) => o.clientHash === persistentHash)
        expect(topPersistent?.limited429).toBe(60 + 25 + 25)
      } finally {
        await adminClient.end()
      }
    } finally {
      await storage.close()
      const mainCleanupClient = new Client({ connectionString: TEST_APP_URL! })
      await mainCleanupClient.connect().catch(() => undefined)
      await mainCleanupClient
        .query(`DELETE FROM public.module_configs WHERE module_id = 'apm' AND name = 'rl_hash_key_v1' AND tenant_id IS NULL`)
        .catch(() => undefined)
      await mainCleanupClient.end().catch(() => undefined)
    }
  })
})
