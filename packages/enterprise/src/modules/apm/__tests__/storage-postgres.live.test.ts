import { Client } from 'pg'
import { runApmMigrateCommand } from '../cli'
import { loadApmConfig } from '../lib/config'
import { createEmptyHistogram, observeHistogramMs } from '../lib/histogram'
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
})
