import { loadApmConfig } from '../lib/config'
import { resolveRateLimitHashKey } from '../lib/rateLimitHashKey'
import { planRlRollupWindows } from '../lib/storage/postgresRateLimits'
import {
  APM_HISTOGRAM_BUCKET_COUNT,
  computeHistogramPercentileMs,
  createEmptyHistogram,
  observeHistogramMs,
} from '../lib/histogram'
import {
  getSanitizedApmErrorDetail,
  redactApmText,
  redactApmUrl,
  sanitizeApmError,
} from '../lib/redact'
import {
  determineClusterIdentity,
  evaluateIsolationFingerprints,
  isSameNormalizedConnectionTarget,
  normalizePgConnectionTarget,
  queryFingerprintWithClient,
  type PgIdentityFingerprint,
} from '../lib/storage/guard'
import {
  floorUtc1h,
  floorUtc5m,
  formatUtcDaySuffix,
  normalizeCompletenessRow,
  normalizeHttpSeriesRows,
  normalizeInstanceRows,
  normalizeSignalSummaryRows,
  normalizeTenantRows,
  startOfUtcDayMs,
} from '../lib/storage/postgres'
import { ApmStartupFatalError } from '../lib/storage/types'
import { runApmMigrateCommand } from '../cli'

function makeFingerprint(overrides: Partial<PgIdentityFingerprint> = {}): PgIdentityFingerprint {
  return {
    dbName: 'open-mercato-apm',
    dbOid: '20001',
    systemIdentifier: '7400000000000000001',
    postmasterStart: '2026-12-20 10:00:00+00',
    pgVersion: 'PostgreSQL 17.2',
    serverAddr: '127.0.0.1',
    serverPort: 5433,
    hasAppTables: false,
    ...overrides,
  }
}

describe('Enterprise APM Phase 1 unit tests', () => {
  describe('Isolation Guards L1 and L2', () => {
    it('Guard L1 hard-blocks when APM DB contains Open Mercato app tables even with allowSharedPgCluster=true', () => {
      const apm = makeFingerprint({ hasAppTables: true })
      const config = loadApmConfig({
        NODE_ENV: 'development',
        OM_APM_ALLOW_SHARED_PG_CLUSTER: 'true',
      })

      expect(() =>
        evaluateIsolationFingerprints({ apm, main: null, config }),
      ).toThrow(ApmStartupFatalError)

      try {
        evaluateIsolationFingerprints({ apm, main: null, config })
      } catch (err) {
        expect(err).toBeInstanceOf(ApmStartupFatalError)
        expect((err as ApmStartupFatalError).code).toBe('same_as_app_database')
      }
    })

    it('Guard L1 hard-blocks when APM DB matches main DB oid and name on same cluster', () => {
      const main = makeFingerprint({ dbName: 'open-mercato', dbOid: '16384', serverPort: 5432 })
      const apm = makeFingerprint({ dbName: 'open-mercato', dbOid: '16384', serverPort: 5432 })
      const config = loadApmConfig({
        NODE_ENV: 'development',
        OM_APM_ALLOW_SHARED_PG_CLUSTER: 'true',
      })

      try {
        evaluateIsolationFingerprints({ apm, main, config })
        throw new Error('Expected same_as_app_database error')
      } catch (err) {
        expect(err).toBeInstanceOf(ApmStartupFatalError)
        expect((err as ApmStartupFatalError).code).toBe('same_as_app_database')
      }
    })

    it('Guard L2 blocks in production when sharing the same PG cluster without opt-in', () => {
      const main = makeFingerprint({ dbName: 'open-mercato', dbOid: '16384', serverPort: 5432 })
      const apm = makeFingerprint({ dbName: 'open-mercato-apm', dbOid: '20001', serverPort: 5432 })
      const config = loadApmConfig({
        NODE_ENV: 'production',
        OM_APM_ALLOW_SHARED_PG_CLUSTER: 'false',
      })

      try {
        evaluateIsolationFingerprints({ apm, main, config })
        throw new Error('Expected same_pg_cluster error')
      } catch (err) {
        expect(err).toBeInstanceOf(ApmStartupFatalError)
        expect((err as ApmStartupFatalError).code).toBe('same_pg_cluster')
        expect((err as Error).message).toContain('OM_APM_ALLOW_SHARED_PG_CLUSTER=true')
      }
    })

    it('Guard L2 warns outside production and allows explicit production opt-in', () => {
      const main = makeFingerprint({ dbName: 'open-mercato', dbOid: '16384', serverPort: 5432 })
      const apm = makeFingerprint({ dbName: 'open-mercato-apm', dbOid: '20001', serverPort: 5432 })

      const devResult = evaluateIsolationFingerprints({
        apm,
        main,
        config: loadApmConfig({ NODE_ENV: 'development' }),
      })
      expect(devResult).toEqual({
        ok: true,
        sharedClusterWarning: true,
        clusterIdentity: 'same',
        clusterIdentityVerified: true,
      })

      const prodOptIn = evaluateIsolationFingerprints({
        apm,
        main,
        config: loadApmConfig({
          NODE_ENV: 'production',
          OM_APM_ALLOW_SHARED_PG_CLUSTER: 'true',
        }),
      })
      expect(prodOptIn).toEqual({
        ok: true,
        sharedClusterWarning: false,
        clusterIdentity: 'same',
        clusterIdentityVerified: true,
      })
    })

    it('passes cleanly with zero warning on distinct clusters even when database name and OID match', () => {
      const main = makeFingerprint({
        dbName: 'postgres',
        dbOid: '5',
        systemIdentifier: '7400000000000000001',
        serverPort: 5432,
      })
      const apm = makeFingerprint({
        dbName: 'postgres',
        dbOid: '5',
        systemIdentifier: '7400000000000000002',
        serverPort: 5433,
      })

      const result = evaluateIsolationFingerprints({
        apm,
        main,
        config: loadApmConfig({ NODE_ENV: 'production' }),
      })
      expect(result).toEqual({
        ok: true,
        sharedClusterWarning: false,
        clusterIdentity: 'distinct',
        clusterIdentityVerified: true,
      })
    })

    it('falls back to secondary cluster tuple when pg_control_system() is denied and supports unverifiable role without false-positive name/OID refusal', async () => {
      // Secondary fallback with denied pg_control_system(): matching start time + version + null addr/port (Unix socket) -> same cluster
      const fpA = await queryFingerprintWithClient(async (sql) => {
        if (sql.includes('pg_control_system')) {
          throw new Error('permission denied for function pg_control_system (42501)')
        }
        if (sql.includes('pg_postmaster_start_time')) {
          return {
            rows: [{
              postmaster_start: '2026-12-20 10:00:00+00',
              pg_version: 'PostgreSQL 17.2',
              server_addr: null,
              server_port: null,
            }],
          }
        }
        return { rows: [{ db_name: 'app', db_oid: '16384', has_app_tables: false }] }
      })
      expect(fpA.systemIdentifier).toBeNull()
      expect(fpA.postmasterStart).toBe('2026-12-20 10:00:00+00')
      expect(determineClusterIdentity(fpA, { ...fpA })).toBe('same')
      expect(determineClusterIdentity(fpA, { ...fpA, postmasterStart: '2026-12-20 11:00:00+00' })).toBe('distinct')

      // Hardened role where both pg_control_system() and secondary probes fail -> unverifiable
      const unverifiableApm = await queryFingerprintWithClient(async (sql) => {
        if (sql.includes('pg_control_system') || sql.includes('pg_postmaster_start_time')) {
          throw new Error('permission denied (42501)')
        }
        return { rows: [{ db_name: 'open-mercato', db_oid: '16384', has_app_tables: false }] }
      })
      const unverifiableMain = makeFingerprint({
        dbName: 'open-mercato',
        dbOid: '16384',
        systemIdentifier: null,
        postmasterStart: null,
        pgVersion: null,
        serverAddr: null,
        serverPort: null,
      })

      // Distinct URLs + no app tables + unverifiable cluster identity MUST NOT false-positive on matching (name, oid)
      const unverifiableRes = evaluateIsolationFingerprints({
        apm: unverifiableApm,
        main: unverifiableMain,
        config: loadApmConfig({ NODE_ENV: 'production' }),
        apmUrl: 'postgres://apm:secret@apm-host:5433/open-mercato',
        mainUrl: 'postgres://app:secret@app-host:5432/open-mercato',
      })
      expect(unverifiableRes).toEqual({
        ok: true,
        sharedClusterWarning: false,
        clusterIdentity: 'unverifiable',
        clusterIdentityVerified: false,
      })

      // Normalized connection-target equality STILL hard-blocks even when cluster identity is unverifiable
      expect(normalizePgConnectionTarget('postgresql://u2:p2@DB.INTERNAL/app?sslmode=require')).toEqual({
        host: 'db.internal',
        port: 5432,
        database: 'app',
      })
      expect(
        isSameNormalizedConnectionTarget(
          'postgres://u1:p1@db.internal:5432/app',
          'postgresql://u2:p2@DB.INTERNAL/app?sslmode=require',
        ),
      ).toBe(true)
      expect(() =>
        evaluateIsolationFingerprints({
          apm: unverifiableApm,
          main: unverifiableMain,
          config: loadApmConfig({ NODE_ENV: 'development', OM_APM_ALLOW_SHARED_PG_CLUSTER: 'true' }),
          apmUrl: 'postgresql://apm_ro:pw@DB.INTERNAL/open-mercato?sslmode=require',
          mainUrl: 'postgres://app:pw@db.internal:5432/open-mercato',
        }),
      ).toThrow(ApmStartupFatalError)

      // Main-app tables STILL hard-block even when cluster identity is unverifiable
      expect(() =>
        evaluateIsolationFingerprints({
          apm: { ...unverifiableApm, hasAppTables: true },
          main: unverifiableMain,
          config: loadApmConfig({ NODE_ENV: 'development', OM_APM_ALLOW_SHARED_PG_CLUSTER: 'true' }),
        }),
      ).toThrow(ApmStartupFatalError)
    })

    it('parses and clamps OM_APM_STARTUP_TIMEOUT_MS to 500..15000 ms with 3000 ms default', () => {
      expect(loadApmConfig({}).startupTimeoutMs).toBe(3_000)
      expect(loadApmConfig({ OM_APM_STARTUP_TIMEOUT_MS: '100' }).startupTimeoutMs).toBe(500)
      expect(loadApmConfig({ OM_APM_STARTUP_TIMEOUT_MS: '45000' }).startupTimeoutMs).toBe(15_000)
      expect(loadApmConfig({ OM_APM_STARTUP_TIMEOUT_MS: '4500' }).startupTimeoutMs).toBe(4_500)
    })
  })

  describe('URL authority and credential redaction', () => {
    it('strips user-info through final @ across multiple @, percent-encoding, username-only, scheme-relative, and IPv6 hosts', () => {
      expect(redactApmUrl('postgres://admin:p@ss@w0rd@db.internal:5433/open-mercato-apm')).toBe(
        'postgres://db.internal:5433/open-mercato-apm',
      )
      expect(redactApmUrl('postgresql://user%40corp:s3cr%3At@10.0.0.5:5433/apm?sslmode=require&password=topsecret#token=abc123')).toBe(
        'postgresql://10.0.0.5:5433/apm?sslmode=require&password=[redacted]#token=[redacted]',
      )
      expect(redactApmUrl('postgres://readonly_user@db.example.com:5433/apm')).toBe(
        'postgres://db.example.com:5433/apm',
      )
      expect(redactApmUrl('//user:secret@apm-pg.local:5433/apm')).toBe(
        '//apm-pg.local:5433/apm',
      )
      expect(redactApmUrl('postgres://user:p@ss@[::1]:5433/open-mercato-apm?secret=xyz')).toBe(
        'postgres://[::1]:5433/open-mercato-apm?secret=[redacted]',
      )
    })

    it('scrubs embedded URLs, Bearer tokens, and query secrets from error messages and probe details', () => {
      const rawErr = new Error(
        'Connection refused for postgres://apm_user:s@cr%23t@[::1]:5433/apm?password=my-pw#token=fragtok with Bearer eyJsecretToken and //svc:pw@host:5433/db',
      )
      const scrubbed = sanitizeApmError(rawErr)
      expect(scrubbed.message).not.toContain('apm_user')
      expect(scrubbed.message).not.toContain('s@cr%23t')
      expect(scrubbed.message).not.toContain('my-pw')
      expect(scrubbed.message).not.toContain('fragtok')
      expect(scrubbed.message).not.toContain('eyJsecretToken')
      expect(scrubbed.message).not.toContain('svc:pw')
      expect(scrubbed.message).toContain('postgres://[::1]:5433/apm?password=[redacted]#token=[redacted]')
      expect(scrubbed.message).toContain('Bearer [redacted]')
      expect(scrubbed.message).toContain('//host:5433/db')

      const detail = getSanitizedApmErrorDetail(rawErr)
      expect(detail).not.toContain('s@cr%23t')
      expect(detail).not.toContain('eyJsecretToken')
      expect(redactApmText('api_key=supersecret')).toBe('api_key=[redacted]')
    })
  })

  describe('Raw pg result normalization (string/bigint int8 and Date/string timestamps)', () => {
    it('normalizes driver-like string and bigint counters and string timestamps cleanly', () => {
      const buckets = createEmptyHistogram()
      buckets[0] = 5
      const httpRows = normalizeHttpSeriesRows([
        {
          bucket_ts: '2026-12-20T12:00:00.000Z',
          req_count: '42',
          ok_count: BigInt(40),
          err_5xx_count: '2',
          conflict_409_count: '1',
          slo_met: '39',
          slo_total: '41',
          apdex_s: '35',
          apdex_t: '4',
          apdex_f: '2',
          buckets_all: buckets.map(String),
          buckets_ok: buckets.map(String),
        },
      ])
      expect(httpRows[0]).toMatchObject({
        bucketTs: '2026-12-20T12:00:00.000Z',
        reqCount: 42,
        okCount: 40,
        err5xxCount: 2,
        conflict409Count: 1,
        sloMet: 39,
        sloTotal: 41,
      })
      expect(httpRows[0].bucketsAll).toHaveLength(APM_HISTOGRAM_BUCKET_COUNT)
      expect(httpRows[0].bucketsAll[0]).toBe(5)

      const signals = normalizeSignalSummaryRows([
        {
          signal_type: 'db_pool',
          metric_name: 'om.db.pool.connections',
          target_key: 'main',
          variant: 'used',
          sample_count: '12',
          val_sum: '60.5',
          val_min: '2',
          val_max: '9',
          hist: null,
        },
      ])
      expect(signals[0]).toMatchObject({
        sampleCount: 12,
        valSum: 60.5,
        valMin: 2,
        valMax: 9,
        hist: null,
      })

      const tenants = normalizeTenantRows([
        {
          tenant_id: '11111111-1111-1111-1111-111111111111',
          req_count: '100',
          err_5xx_count: '3',
          conflict_409_count: '0',
          slo_met: '95',
          slo_total: '100',
          buckets_all: buckets,
          queue_jobs: BigInt(15),
          queue_failed: '1',
          queue_ms_sum: '4500.5',
        },
      ])
      expect(tenants[0]).toMatchObject({
        reqCount: 100,
        queueJobs: 15,
        queueFailed: 1,
        queueMsSum: 4500.5,
      })

      const instances = normalizeInstanceRows([
        {
          instance_id: 'server:pod-1:123:abcd1234',
          role: 'server',
          hostname: 'pod-1',
          pid: '123',
          app_version: '0.12.0',
          started_at: '2026-12-20 11:00:00+00',
          last_seen_at: new Date('2026-12-20T12:00:00.000Z'),
          stopped_at: null,
        },
      ])
      expect(instances[0]).toMatchObject({
        pid: 123,
        startedAt: '2026-12-20T11:00:00.000Z',
        lastSeenAt: '2026-12-20T12:00:00.000Z',
        stoppedAt: null,
      })

      const comp = normalizeCompletenessRow({
        dropped_events: '7',
        flush_failures: BigInt(2),
        breaker_open_seconds: '30',
        route_overflow_hits: '1',
        tenant_overflow_hits: '0',
        conflict_dropped_rows: '4',
      })
      expect(comp).toEqual({
        droppedEvents: 7,
        flushFailures: 2,
        breakerOpenSeconds: 30,
        routeOverflowHits: 1,
        tenantOverflowHits: 0,
        conflictDroppedRows: 4,
      })
    })
  })

  describe('Histogram confidence gating and UTC boundary helpers', () => {
    it('enforces sample-count confidence gating for p95 and p99', () => {
      const small = createEmptyHistogram()
      for (let i = 0; i < 19; i += 1) observeHistogramMs(small, 45)
      expect(computeHistogramPercentileMs(small, 0.95).valueMs).toBeNull()
      expect(computeHistogramPercentileMs(small, 0.95).lowConfidence).toBe(true)

      observeHistogramMs(small, 45)
      const p95Low = computeHistogramPercentileMs(small, 0.95)
      expect(p95Low.valueMs).not.toBeNull()
      expect(p95Low.lowConfidence).toBe(true)
      expect(computeHistogramPercentileMs(small, 0.99).valueMs).toBeNull()

      const large = createEmptyHistogram()
      for (let i = 0; i < 120; i += 1) observeHistogramMs(large, 80)
      const p95High = computeHistogramPercentileMs(large, 0.95)
      expect(p95High.lowConfidence).toBe(false)
      const p99Low = computeHistogramPercentileMs(large, 0.99)
      expect(p99Low.valueMs).not.toBeNull()
      expect(p99Low.lowConfidence).toBe(true)
    })

    it('computes exact UTC bucket boundaries', () => {
      const mid = Date.parse('2026-12-20T14:37:22.456Z')
      expect(new Date(floorUtc5m(mid)).toISOString()).toBe('2026-12-20T14:35:00.000Z')
      expect(new Date(floorUtc1h(mid)).toISOString()).toBe('2026-12-20T14:00:00.000Z')
      expect(new Date(startOfUtcDayMs(mid)).toISOString()).toBe('2026-12-20T00:00:00.000Z')
      expect(formatUtcDaySuffix(startOfUtcDayMs(mid))).toBe('20261220')
    })
  })

  describe('CLI migrate runtime flag enforcement', () => {
    it('refuses to run when OM_ENABLE_ENTERPRISE_MODULES or OM_ENABLE_ENTERPRISE_MODULES_APM is disabled', async () => {
      const stderrLines: string[] = []
      await expect(
        runApmMigrateCommand({
          env: {
            OM_ENABLE_ENTERPRISE_MODULES: 'true',
            OM_ENABLE_ENTERPRISE_MODULES_APM: 'false',
            OM_APM_DATABASE_URL: 'postgres://localhost:5433/apm',
          },
          stderr: (t) => stderrLines.push(t),
        }),
      ).rejects.toThrow(/disabled/i)
      expect(stderrLines.join('')).toContain('OM_ENABLE_ENTERPRISE_MODULES_APM=true')

      await expect(
        runApmMigrateCommand({
          env: {
            OM_ENABLE_ENTERPRISE_MODULES: 'false',
            OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
            OM_APM_DATABASE_URL: 'postgres://localhost:5433/apm',
          },
          stderr: () => undefined,
        }),
      ).rejects.toThrow(/disabled/i)
    })

    it('refuses to run when OM_APM_DATABASE_URL is missing', async () => {
      await expect(
        runApmMigrateCommand({
          env: {
            OM_ENABLE_ENTERPRISE_MODULES: 'true',
            OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
          },
          stderr: () => undefined,
        }),
      ).rejects.toThrow(/OM_APM_DATABASE_URL/i)
    })
  })

  describe('Rate-limit config clamping, hash key env precedence & rollup catch-up planning', () => {
    it('parses and clamps all OM_APM_RL_* environment variables', () => {
      const defaults = loadApmConfig({})
      expect(defaults.rlEnabled).toBe(true)
      expect(defaults.rlOffendersEnabled).toBe(true)
      expect(defaults.rlClientHint).toBe('off')
      expect(defaults.rlMaxBuckets).toBe(128)
      expect(defaults.rlTopOffenders).toBe(32)
      expect(defaults.rlMaxRowsPerFlush).toBe(200)
      expect(defaults.rlOffenderRetentionDays).toBe(7)
      expect(defaults.rlElevatedPerMin).toBe(20)
      expect(defaults.rlAttackPerMin).toBe(100)
      expect(defaults.rlAuthAttackPerMin).toBe(30)
      expect(defaults.rlSpikeMultiplier).toBe(5)
      expect(defaults.rlCritical503Count).toBe(5)

      const clampedLow = loadApmConfig({
        OM_APM_RL_ENABLED: 'false',
        OM_APM_RL_OFFENDERS_ENABLED: 'false',
        OM_APM_RL_CLIENT_HINT: 'masked',
        OM_APM_RL_MAX_BUCKETS: '2',
        OM_APM_RL_TOP_OFFENDERS: '1',
        OM_APM_RL_MAX_ROWS_PER_FLUSH: '5',
        OM_APM_RL_OFFENDER_RETENTION_DAYS: '0',
        OM_APM_RL_ELEVATED_PER_MIN: '0',
        OM_APM_RL_ATTACK_PER_MIN: '1',
        OM_APM_RL_AUTH_ATTACK_PER_MIN: '1',
        OM_APM_RL_SPIKE_MULTIPLIER: '0.5',
        OM_APM_RL_CRITICAL_503_COUNT: '0',
      })
      expect(clampedLow.rlEnabled).toBe(false)
      expect(clampedLow.rlOffendersEnabled).toBe(false)
      expect(clampedLow.rlClientHint).toBe('masked')
      expect(clampedLow.rlMaxBuckets).toBe(16)
      expect(clampedLow.rlTopOffenders).toBe(10)
      expect(clampedLow.rlMaxRowsPerFlush).toBe(32)
      expect(clampedLow.rlOffenderRetentionDays).toBe(1)
      expect(clampedLow.rlElevatedPerMin).toBe(1)
      expect(clampedLow.rlAttackPerMin).toBe(5)
      expect(clampedLow.rlAuthAttackPerMin).toBe(5)
      expect(clampedLow.rlSpikeMultiplier).toBe(1.5)
      expect(clampedLow.rlCritical503Count).toBe(1)
    })

    it('resolves explicit OM_APM_RL_HASH_KEY without touching DATABASE_URL and rejects <16-char keys', async () => {
      const ok = await resolveRateLimitHashKey({
        config: loadApmConfig({ OM_APM_RL_HASH_KEY: 'a'.repeat(32) }),
        env: {},
      })
      expect(ok?.source).toBe('env')
      expect(ok?.sipHashSubkey).toHaveLength(16)

      const tooShort = await resolveRateLimitHashKey({
        config: loadApmConfig({ OM_APM_RL_HASH_KEY: 'short-key' }),
        env: {},
      })
      expect(tooShort).toBeNull()
    })

    it('plans bounded catch-up across UTC midnight and gates 1h buckets on buckets_5m_through', () => {
      const nowMs = Date.parse('2026-12-24T04:20:00.000Z')
      const state = {
        buckets5mThroughMs: Date.parse('2026-12-23T20:00:00.000Z'), // 8h behind crossing UTC midnight!
        buckets1hThroughMs: Date.parse('2026-12-23T20:00:00.000Z'),
        offenders1hThroughMs: Date.parse('2026-12-23T20:00:00.000Z'),
        last1hRollupAtMs: Date.parse('2026-12-23T20:00:00.000Z'),
      }
      const plan = planRlRollupWindows(state, { retention5mDays: 14 }, nowMs)
      // 5m catch-up capped at 6h: 20:00 -> 02:00 UTC next day
      expect(new Date(plan.buckets5mStartMs).toISOString()).toBe('2026-12-23T20:00:00.000Z')
      expect(new Date(plan.buckets5mChunkEndMs).toISOString()).toBe('2026-12-24T02:00:00.000Z')
      // 1h bucket catch-up is strictly gated on floorUtc1h(buckets5mChunkEndMs) = 02:00 UTC (never past unrolled 5m!)
      expect(new Date(plan.buckets1hChunkEndMs!).toISOString()).toBe('2026-12-24T02:00:00.000Z')
      // 1h offender catch-up capped at 4h: 20:00 -> 00:00 UTC
      expect(new Date(plan.offenders1hChunkEndMs!).toISOString()).toBe('2026-12-24T00:00:00.000Z')
      // Required UTC days include BOTH Dec 23 and Dec 24 (preventing 23514 across UTC midnight)
      expect(plan.requiredDayStartsMs).toEqual([
        Date.UTC(2026, 11, 23),
        Date.UTC(2026, 11, 24),
      ])

      // Cluster-wide 5m cadence: running again 2 minutes later skips 1h rollups
      const plan2 = planRlRollupWindows(
        {
          buckets5mThroughMs: plan.nextBuckets5mThroughMs,
          buckets1hThroughMs: plan.nextBuckets1hThroughMs,
          offenders1hThroughMs: plan.nextOffenders1hThroughMs,
          last1hRollupAtMs: nowMs,
        },
        { retention5mDays: 14 },
        nowMs + 2 * 60_000,
      )
      expect(plan2.shouldRun1h).toBe(false)
      expect(plan2.buckets1hStartMs).toBeNull()
      expect(plan2.offenders1hStartMs).toBeNull()
    })
  })
})
