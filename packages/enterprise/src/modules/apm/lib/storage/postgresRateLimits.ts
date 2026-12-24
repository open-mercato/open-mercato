import type { TelemetryRateLimitSource } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ApmConfig } from '../config'
import { createEmptyHll, decodeHllBytea } from '../hll'
import { RL_TAIL_OFFENDER_SENTINEL, RL_UNSCOPED_SENTINEL } from '../rateLimitCollector'
import type {
  ApmNormalizedRlOffenderRow,
  ApmNormalizedRlPolicyRow,
  ApmNormalizedRlRouteRow,
  ApmNormalizedRlSeriesRow,
  ApmNormalizedRlTenantRow,
  ApmOverviewRlRawData,
  ApmRange,
  ApmRateLimitsFilters,
  ApmRateLimitsRawData,
  ApmRlClientKind,
  ApmRlLive5mSummary,
} from './types'

export type PgQueryResultLike = {
  rows: Record<string, unknown>[]
  rowCount?: number | null
}

export type PgQueryClientLike = {
  query(sql: string, params?: unknown[]): Promise<PgQueryResultLike>
}

const DAY_MS = 86_400_000
const FIVE_MIN_MS = 300_000
const ONE_HOUR_MS = 3_600_000

const RANGE_DURATION_MS: Record<ApmRange, number> = {
  '1h': 1 * ONE_HOUR_MS,
  '6h': 6 * ONE_HOUR_MS,
  '24h': 24 * ONE_HOUR_MS,
  '7d': 7 * DAY_MS,
  '30d': 30 * DAY_MS,
}

const AUTH_POLICY_SQL_PREDICATE =
  `(policy_key ~* '^(login|auth|reset|mfa|signup|magic|api_key_verification)' OR module_id IN ('auth', 'customer_accounts'))`

function toFiniteNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : fallback
  }
  return fallback
}

function toIsoTimestamp(value: unknown): string {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : new Date(0).toISOString()
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : value
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString()
  }
  return new Date(0).toISOString()
}

function toNullableEpochMs(value: unknown): number | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.getTime() : null
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  return null
}

function floorUtc5m(epochMs: number): number {
  return Math.floor(epochMs / FIVE_MIN_MS) * FIVE_MIN_MS
}

function floorUtc1h(epochMs: number): number {
  return Math.floor(epochMs / ONE_HOUR_MS) * ONE_HOUR_MS
}

export function ceilUtc1h(epochMs: number): number {
  return Math.ceil(epochMs / ONE_HOUR_MS) * ONE_HOUR_MS
}

function startOfUtcDayMs(epochMs: number): number {
  const date = new Date(epochMs)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
}

function normalizeSource(value: unknown): TelemetryRateLimitSource {
  const str = String(value ?? 'store')
  if (str === 'admission' || str === 'api_key_verify' || str === 'http_fallback') {
    return str
  }
  return 'store'
}

function normalizeClientKind(value: unknown): ApmRlClientKind {
  const str = String(value ?? 'other')
  if (str === 'ip' || str === 'user' || str === 'api_key' || str === 'tenant' || str === 'fallback') {
    return str
  }
  return 'other'
}

export function isPgUndefinedSchemaError(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const code = (current as { code?: unknown }).code
    if (code === '42P01' || code === '42703') {
      return true
    }
    current = (current as { cause?: unknown }).cause
  }
  return false
}

export type RlRollupState = {
  buckets5mThroughMs: number | null
  buckets1hThroughMs: number | null
  offenders1hThroughMs: number | null
  last1hRollupAtMs: number | null
}

export async function readRlRollupState(client: PgQueryClientLike): Promise<RlRollupState> {
  const res = await client.query(
    `SELECT buckets_5m_through, buckets_1h_through, offenders_1h_through, last_1h_rollup_at
     FROM apm_rl_rollup_state
     WHERE id = 1`,
  )
  const row = res.rows[0]
  return {
    buckets5mThroughMs: toNullableEpochMs(row?.buckets_5m_through),
    buckets1hThroughMs: toNullableEpochMs(row?.buckets_1h_through),
    offenders1hThroughMs: toNullableEpochMs(row?.offenders_1h_through),
    last1hRollupAtMs: toNullableEpochMs(row?.last_1h_rollup_at),
  }
}

export type RlRollupPlan = {
  buckets5mStartMs: number
  buckets5mChunkEndMs: number
  buckets5mPartialEndMs: number | null
  offenders5mStartMs: number
  offenders5mEndMs: number
  shouldRun1h: boolean
  buckets1hStartMs: number | null
  buckets1hChunkEndMs: number | null
  buckets1hPartialStartMs: number | null
  buckets1hPartialEndMs: number | null
  offenders1hStartMs: number | null
  offenders1hChunkEndMs: number | null
  nextBuckets5mThroughMs: number | null
  nextBuckets1hThroughMs: number | null
  nextOffenders1hThroughMs: number | null
  nextLast1hRollupAtMs: number | null
  requiredDayStartsMs: number[]
}

function addUtcDaysSpan(startMs: number, endMs: number, out: Set<number>): void {
  if (endMs <= startMs) return
  const firstDay = startOfUtcDayMs(startMs)
  const lastDay = startOfUtcDayMs(endMs - 1)
  for (let day = firstDay; day <= lastDay; day += DAY_MS) {
    out.add(day)
  }
}

export function planRlRollupWindows(
  state: RlRollupState,
  config: Pick<ApmConfig, 'retention5mDays'>,
  nowMs: number,
): RlRollupPlan {
  // 1. Buckets 1m -> 5m (every 60s, max 6h catch-up per tick)
  const targetEnd5m = floorUtc5m(nowMs - 2 * 60_000)
  const minAvailable5m = floorUtc5m(nowMs - 48 * ONE_HOUR_MS)
  const defaultStart5m = floorUtc5m(nowMs - 15 * 60_000)
  const buckets5mStartMs = state.buckets5mThroughMs !== null
    ? Math.max(minAvailable5m, Math.min(defaultStart5m, state.buckets5mThroughMs))
    : defaultStart5m
  const buckets5mChunkEndMs = Math.min(targetEnd5m, buckets5mStartMs + 6 * ONE_HOUR_MS)
  const raw5mToMs = nowMs - 2 * 60_000
  const buckets5mPartialEndMs =
    buckets5mChunkEndMs === targetEnd5m && raw5mToMs > targetEnd5m ? raw5mToMs : null

  const effectiveBuckets5mThroughMs =
    buckets5mChunkEndMs > buckets5mStartMs
      ? buckets5mChunkEndMs
      : (state.buckets5mThroughMs ?? buckets5mChunkEndMs)

  // 2. Offenders 1m -> 5m (every 60s, snapped 15m window)
  const offenders5mStartMs = defaultStart5m
  const offenders5mEndMs = Math.max(defaultStart5m, raw5mToMs)

  // 3. Cluster-wide 5-minute cadence for 1h rollups
  const shouldRun1h =
    state.last1hRollupAtMs === null || nowMs - state.last1hRollupAtMs >= FIVE_MIN_MS

  let buckets1hStartMs: number | null = null
  let buckets1hChunkEndMs: number | null = null
  let buckets1hPartialStartMs: number | null = null
  let buckets1hPartialEndMs: number | null = null
  let nextBuckets1hThroughMs = state.buckets1hThroughMs

  let offenders1hStartMs: number | null = null
  let offenders1hChunkEndMs: number | null = null
  let nextOffenders1hThroughMs = state.offenders1hThroughMs

  if (shouldRun1h) {
    // 3a. Buckets 5m -> 1h (gated on buckets_5m_through, max 12h catch-up per tick)
    const maxHourFromNow = floorUtc1h(nowMs - 5 * 60_000)
    const maxHourFrom5m = floorUtc1h(effectiveBuckets5mThroughMs)
    const targetEnd1h = Math.min(maxHourFromNow, maxHourFrom5m)
    const minAvailable1h = floorUtc1h(nowMs - config.retention5mDays * DAY_MS)
    const defaultStart1h = floorUtc1h(nowMs - 3 * ONE_HOUR_MS)
    const start1h = state.buckets1hThroughMs !== null
      ? Math.max(minAvailable1h, Math.min(defaultStart1h, state.buckets1hThroughMs))
      : defaultStart1h
    const chunkEnd1h = Math.min(targetEnd1h, start1h + 12 * ONE_HOUR_MS)
    if (chunkEnd1h > start1h) {
      buckets1hStartMs = start1h
      buckets1hChunkEndMs = chunkEnd1h
      nextBuckets1hThroughMs =
        state.buckets1hThroughMs !== null ? Math.max(state.buckets1hThroughMs, chunkEnd1h) : chunkEnd1h
    }
    const partialHourEnd = floorUtc5m(nowMs - 5 * 60_000)
    if (effectiveBuckets5mThroughMs >= maxHourFromNow && partialHourEnd > maxHourFromNow) {
      buckets1hPartialStartMs = maxHourFromNow
      buckets1hPartialEndMs = Math.min(partialHourEnd, effectiveBuckets5mThroughMs)
    }

    // 3b. Offenders 1m -> 1h directly (complete UTC hours only, max 4h catch-up per tick)
    const targetEndOff1h = floorUtc1h(nowMs - 5 * 60_000)
    const minAvailableOff1h = floorUtc1h(nowMs - 48 * ONE_HOUR_MS)
    const startOff1h = state.offenders1hThroughMs !== null
      ? Math.max(minAvailableOff1h, Math.min(defaultStart1h, state.offenders1hThroughMs))
      : defaultStart1h
    const chunkEndOff1h = Math.min(targetEndOff1h, startOff1h + 4 * ONE_HOUR_MS)
    if (chunkEndOff1h > startOff1h) {
      offenders1hStartMs = startOff1h
      offenders1hChunkEndMs = chunkEndOff1h
      nextOffenders1hThroughMs =
        state.offenders1hThroughMs !== null ? Math.max(state.offenders1hThroughMs, chunkEndOff1h) : chunkEndOff1h
    }
  }

  const daySet = new Set<number>()
  addUtcDaysSpan(buckets5mStartMs, buckets5mPartialEndMs ?? buckets5mChunkEndMs, daySet)
  addUtcDaysSpan(offenders5mStartMs, offenders5mEndMs, daySet)
  if (buckets1hStartMs !== null && buckets1hChunkEndMs !== null) {
    addUtcDaysSpan(buckets1hStartMs, buckets1hChunkEndMs, daySet)
  }
  if (buckets1hPartialStartMs !== null && buckets1hPartialEndMs !== null) {
    addUtcDaysSpan(buckets1hPartialStartMs, buckets1hPartialEndMs, daySet)
  }
  if (offenders1hStartMs !== null && offenders1hChunkEndMs !== null) {
    addUtcDaysSpan(offenders1hStartMs, offenders1hChunkEndMs, daySet)
  }

  return {
    buckets5mStartMs,
    buckets5mChunkEndMs,
    buckets5mPartialEndMs,
    offenders5mStartMs,
    offenders5mEndMs,
    shouldRun1h,
    buckets1hStartMs,
    buckets1hChunkEndMs,
    buckets1hPartialStartMs,
    buckets1hPartialEndMs,
    offenders1hStartMs,
    offenders1hChunkEndMs,
    nextBuckets5mThroughMs: effectiveBuckets5mThroughMs,
    nextBuckets1hThroughMs,
    nextOffenders1hThroughMs,
    nextLast1hRollupAtMs: shouldRun1h ? nowMs : state.last1hRollupAtMs,
    requiredDayStartsMs: Array.from(daySet).sort((a, b) => a - b),
  }
}

async function rollupOffendersWithTop100Cap(
  client: PgQueryClientLike,
  targetTable: 'apm_rl_offenders_5m' | 'apm_rl_offenders_1h',
  bucketExpr: string,
  fromIso: string,
  toIso: string,
): Promise<void> {
  const res = await client.query(
    `WITH non_tail_per_client AS (
       SELECT
         ${bucketExpr} AS bucket_target,
         client_hash,
         SUM(limited_429_count)::int8 AS limited_429_count,
         SUM(fail_closed_503_count)::int8 AS fail_closed_503_count,
         SUM(est_error)::int8 AS est_error,
         (ARRAY_AGG(client_kind ORDER BY (limited_429_count + fail_closed_503_count) DESC, bucket_ts DESC))[1] AS client_kind,
         (ARRAY_AGG(client_hint ORDER BY (limited_429_count + fail_closed_503_count) DESC, bucket_ts DESC))[1] AS client_hint,
         (ARRAY_AGG(top_route_key ORDER BY (limited_429_count + fail_closed_503_count) DESC, bucket_ts DESC))[1] AS top_route_key,
         (ARRAY_AGG(top_policy_key ORDER BY (limited_429_count + fail_closed_503_count) DESC, bucket_ts DESC))[1] AS top_policy_key,
         (ARRAY_AGG(top_source ORDER BY (limited_429_count + fail_closed_503_count) DESC, bucket_ts DESC))[1] AS top_source,
         (ARRAY_AGG(tenant_id ORDER BY (limited_429_count + fail_closed_503_count) DESC, bucket_ts DESC))[1] AS tenant_id,
         (ARRAY_AGG(org_id ORDER BY (limited_429_count + fail_closed_503_count) DESC, bucket_ts DESC))[1] AS org_id
       FROM apm_rl_offenders_1m
       WHERE bucket_ts >= $1::timestamptz AND bucket_ts < $2::timestamptz
         AND client_hash <> '${RL_TAIL_OFFENDER_SENTINEL}'
       GROUP BY 1, client_hash
     ),
     ranked AS (
       SELECT
         *,
         ROW_NUMBER() OVER (
           PARTITION BY bucket_target
           ORDER BY (limited_429_count + fail_closed_503_count) DESC, client_hash ASC
         ) AS rn
       FROM non_tail_per_client
     ),
     kept AS (
       SELECT
         bucket_target AS bucket_ts,
         client_hash,
         client_kind,
         client_hint,
         top_route_key,
         top_policy_key,
         top_source,
         tenant_id,
         org_id,
         limited_429_count,
         fail_closed_503_count,
         est_error
       FROM ranked
       WHERE rn <= 100
     ),
     tail_sources AS (
       SELECT
         bucket_target AS bucket_ts,
         SUM(limited_429_count)::int8 AS limited_429_count,
         SUM(fail_closed_503_count)::int8 AS fail_closed_503_count
       FROM ranked
       WHERE rn > 100
       GROUP BY 1
       UNION ALL
       SELECT
         ${bucketExpr} AS bucket_ts,
         SUM(limited_429_count)::int8 AS limited_429_count,
         SUM(fail_closed_503_count)::int8 AS fail_closed_503_count
       FROM apm_rl_offenders_1m
       WHERE bucket_ts >= $1::timestamptz AND bucket_ts < $2::timestamptz
         AND client_hash = '${RL_TAIL_OFFENDER_SENTINEL}'
       GROUP BY 1
     ),
     tail_agg AS (
       SELECT
         bucket_ts,
         '${RL_TAIL_OFFENDER_SENTINEL}'::varchar(16) AS client_hash,
         'other'::text AS client_kind,
         NULL::text AS client_hint,
         '${RL_TAIL_OFFENDER_SENTINEL}'::text AS top_route_key,
         '${RL_TAIL_OFFENDER_SENTINEL}'::text AS top_policy_key,
         'store'::text AS top_source,
         '${RL_UNSCOPED_SENTINEL}'::text AS tenant_id,
         '${RL_UNSCOPED_SENTINEL}'::text AS org_id,
         SUM(limited_429_count)::int8 AS limited_429_count,
         SUM(fail_closed_503_count)::int8 AS fail_closed_503_count,
         0::int8 AS est_error
       FROM tail_sources
       GROUP BY bucket_ts
       HAVING SUM(limited_429_count) > 0 OR SUM(fail_closed_503_count) > 0
     ),
     final_rows AS (
       SELECT * FROM kept
       UNION ALL
       SELECT * FROM tail_agg
     )
     INSERT INTO ${targetTable} (
       bucket_ts, client_hash, client_kind, client_hint,
       top_route_key, top_policy_key, top_source, tenant_id, org_id,
       limited_429_count, fail_closed_503_count, est_error
     )
     SELECT
       bucket_ts, client_hash, client_kind, client_hint,
       top_route_key, top_policy_key, top_source, tenant_id, org_id,
       limited_429_count, fail_closed_503_count, est_error
     FROM final_rows
     ON CONFLICT (bucket_ts, client_hash) DO UPDATE SET
       client_kind = EXCLUDED.client_kind,
       client_hint = EXCLUDED.client_hint,
       top_route_key = EXCLUDED.top_route_key,
       top_policy_key = EXCLUDED.top_policy_key,
       top_source = EXCLUDED.top_source,
       tenant_id = EXCLUDED.tenant_id,
       org_id = EXCLUDED.org_id,
       limited_429_count = EXCLUDED.limited_429_count,
       fail_closed_503_count = EXCLUDED.fail_closed_503_count,
       est_error = EXCLUDED.est_error
     RETURNING bucket_ts, client_hash`,
    [fromIso, toIso],
  )

  // Targeted stale-rank prune only for touched buckets (safe non-empty array per bucket)
  const keptByBucket = new Map<string, string[]>()
  for (const row of res.rows) {
    const tsIso = toIsoTimestamp(row.bucket_ts)
    const hash = String(row.client_hash ?? '')
    if (!hash) continue
    let list = keptByBucket.get(tsIso)
    if (!list) {
      list = []
      keptByBucket.set(tsIso, list)
    }
    list.push(hash)
  }

  for (const [bucketIso, hashes] of keptByBucket.entries()) {
    if (hashes.length === 0) continue
    await client.query(
      `DELETE FROM ${targetTable}
       WHERE bucket_ts = $1::timestamptz AND client_hash <> ALL($2::text[])`,
      [bucketIso, hashes],
    )
  }
}

export async function executeRlRollupsInTransaction(
  client: PgQueryClientLike,
  plan: RlRollupPlan,
): Promise<void> {
  // 1. Buckets 1m -> 5m (catch-up chunk + optional current partial 5m slice)
  const roll5mEndMs = plan.buckets5mPartialEndMs ?? plan.buckets5mChunkEndMs
  if (roll5mEndMs > plan.buckets5mStartMs) {
    await client.query(
      `INSERT INTO apm_rl_buckets_5m (
         bucket_ts, bucket_key, route_key, module_id, policy_key, source, tenant_id, org_id,
         limited_429_count, fail_closed_503_count, fail_open_degraded_count,
         max_retry_after_sec, client_hll
       )
       SELECT
         to_timestamp(floor(extract(epoch FROM bucket_ts) / 300) * 300) AS bucket_5m,
         bucket_key,
         MAX(route_key),
         MAX(module_id),
         MAX(policy_key),
         MAX(source),
         MAX(tenant_id),
         MAX(org_id),
         SUM(limited_429_count)::int8,
         SUM(fail_closed_503_count)::int8,
         SUM(fail_open_degraded_count)::int8,
         MAX(max_retry_after_sec)::int4,
         apm_merge_hll(client_hll)
       FROM apm_rl_buckets_1m
       WHERE bucket_ts >= $1::timestamptz AND bucket_ts < $2::timestamptz
       GROUP BY 1, bucket_key
       ON CONFLICT (bucket_ts, bucket_key) DO UPDATE SET
         route_key = EXCLUDED.route_key,
         module_id = EXCLUDED.module_id,
         policy_key = EXCLUDED.policy_key,
         source = EXCLUDED.source,
         tenant_id = EXCLUDED.tenant_id,
         org_id = EXCLUDED.org_id,
         limited_429_count = EXCLUDED.limited_429_count,
         fail_closed_503_count = EXCLUDED.fail_closed_503_count,
         fail_open_degraded_count = EXCLUDED.fail_open_degraded_count,
         max_retry_after_sec = EXCLUDED.max_retry_after_sec,
         client_hll = EXCLUDED.client_hll`,
      [new Date(plan.buckets5mStartMs).toISOString(), new Date(roll5mEndMs).toISOString()],
    )
  }

  // 2. Offenders 1m -> 5m (snapped 15m window, Top 100 + conserved __tail__)
  if (plan.offenders5mEndMs > plan.offenders5mStartMs) {
    await rollupOffendersWithTop100Cap(
      client,
      'apm_rl_offenders_5m',
      'to_timestamp(floor(extract(epoch FROM bucket_ts) / 300) * 300)',
      new Date(plan.offenders5mStartMs).toISOString(),
      new Date(plan.offenders5mEndMs).toISOString(),
    )
  }

  // 3. 1h rollups on cluster-wide 5-minute cadence
  if (plan.shouldRun1h) {
    const rollBuckets5mTo1h = async (fromMs: number, toMs: number) => {
      await client.query(
        `INSERT INTO apm_rl_buckets_1h (
           bucket_ts, bucket_key, route_key, module_id, policy_key, source, tenant_id, org_id,
           limited_429_count, fail_closed_503_count, fail_open_degraded_count,
           max_retry_after_sec, client_hll
         )
         SELECT
           date_trunc('hour', bucket_ts AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS bucket_1h,
           bucket_key,
           MAX(route_key),
           MAX(module_id),
           MAX(policy_key),
           MAX(source),
           MAX(tenant_id),
           MAX(org_id),
           SUM(limited_429_count)::int8,
           SUM(fail_closed_503_count)::int8,
           SUM(fail_open_degraded_count)::int8,
           MAX(max_retry_after_sec)::int4,
           apm_merge_hll(client_hll)
         FROM apm_rl_buckets_5m
         WHERE bucket_ts >= $1::timestamptz AND bucket_ts < $2::timestamptz
         GROUP BY 1, bucket_key
         ON CONFLICT (bucket_ts, bucket_key) DO UPDATE SET
           route_key = EXCLUDED.route_key,
           module_id = EXCLUDED.module_id,
           policy_key = EXCLUDED.policy_key,
           source = EXCLUDED.source,
           tenant_id = EXCLUDED.tenant_id,
           org_id = EXCLUDED.org_id,
           limited_429_count = EXCLUDED.limited_429_count,
           fail_closed_503_count = EXCLUDED.fail_closed_503_count,
           fail_open_degraded_count = EXCLUDED.fail_open_degraded_count,
           max_retry_after_sec = EXCLUDED.max_retry_after_sec,
           client_hll = EXCLUDED.client_hll`,
        [new Date(fromMs).toISOString(), new Date(toMs).toISOString()],
      )
    }

    if (plan.buckets1hStartMs !== null && plan.buckets1hChunkEndMs !== null) {
      await rollBuckets5mTo1h(plan.buckets1hStartMs, plan.buckets1hChunkEndMs)
    }
    if (
      plan.buckets1hPartialStartMs !== null
      && plan.buckets1hPartialEndMs !== null
      && plan.buckets1hPartialEndMs > plan.buckets1hPartialStartMs
    ) {
      await rollBuckets5mTo1h(plan.buckets1hPartialStartMs, plan.buckets1hPartialEndMs)
    }

    if (plan.offenders1hStartMs !== null && plan.offenders1hChunkEndMs !== null) {
      await rollupOffendersWithTop100Cap(
        client,
        'apm_rl_offenders_1h',
        `date_trunc('hour', bucket_ts AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
        new Date(plan.offenders1hStartMs).toISOString(),
        new Date(plan.offenders1hChunkEndMs).toISOString(),
      )
    }
  }

  // 4. Atomically persist watermarks in the same transaction
  await client.query(
    `INSERT INTO apm_rl_rollup_state (
       id, buckets_5m_through, buckets_1h_through, offenders_1h_through, last_1h_rollup_at
     ) VALUES (1, $1::timestamptz, $2::timestamptz, $3::timestamptz, $4::timestamptz)
     ON CONFLICT (id) DO UPDATE SET
       buckets_5m_through = EXCLUDED.buckets_5m_through,
       buckets_1h_through = EXCLUDED.buckets_1h_through,
       offenders_1h_through = EXCLUDED.offenders_1h_through,
       last_1h_rollup_at = EXCLUDED.last_1h_rollup_at`,
    [
      plan.nextBuckets5mThroughMs !== null ? new Date(plan.nextBuckets5mThroughMs).toISOString() : null,
      plan.nextBuckets1hThroughMs !== null ? new Date(plan.nextBuckets1hThroughMs).toISOString() : null,
      plan.nextOffenders1hThroughMs !== null ? new Date(plan.nextOffenders1hThroughMs).toISOString() : null,
      plan.nextLast1hRollupAtMs !== null ? new Date(plan.nextLast1hRollupAtMs).toISOString() : null,
    ],
  )
}

// ---------------------------------------------------------------------------
// Read Queries (Overview additive summary & GET /api/apm/rate-limits)
// ---------------------------------------------------------------------------

function buildBucketFilterClause(
  filters: ApmRateLimitsFilters | undefined,
  startIndex: number,
): { whereSql: string; params: unknown[] } {
  const clauses: string[] = []
  const params: unknown[] = []
  let idx = startIndex
  if (filters?.routeKey) {
    clauses.push(`route_key = $${idx}`)
    params.push(filters.routeKey)
    idx += 1
  }
  if (filters?.policyKey) {
    clauses.push(`policy_key = $${idx}`)
    params.push(filters.policyKey)
    idx += 1
  }
  if (filters?.tenantId) {
    clauses.push(`tenant_id = $${idx}`)
    params.push(filters.tenantId.toLowerCase())
    idx += 1
  }
  if (filters?.source) {
    clauses.push(`source = $${idx}`)
    params.push(filters.source)
    idx += 1
  }
  return {
    whereSql: clauses.length > 0 ? ` AND ${clauses.join(' AND ')}` : '',
    params,
  }
}

function buildOffenderFilterClause(
  filters: ApmRateLimitsFilters | undefined,
  startIndex: number,
): { whereSql: string; params: unknown[] } {
  const clauses: string[] = []
  const params: unknown[] = []
  let idx = startIndex
  if (filters?.routeKey) {
    clauses.push(`top_route_key = $${idx}`)
    params.push(filters.routeKey)
    idx += 1
  }
  if (filters?.policyKey) {
    clauses.push(`top_policy_key = $${idx}`)
    params.push(filters.policyKey)
    idx += 1
  }
  if (filters?.tenantId) {
    clauses.push(`tenant_id = $${idx}`)
    params.push(filters.tenantId.toLowerCase())
    idx += 1
  }
  if (filters?.source) {
    clauses.push(`top_source = $${idx}`)
    params.push(filters.source)
    idx += 1
  }
  return {
    whereSql: clauses.length > 0 ? ` AND ${clauses.join(' AND ')}` : '',
    params,
  }
}

export async function queryRlLive5m(
  client: PgQueryClientLike,
  nowMs: number,
): Promise<ApmRlLive5mSummary> {
  const fromIso = new Date(nowMs - FIVE_MIN_MS).toISOString()
  const toIso = new Date(nowMs).toISOString()
  const res = await client.query(
    `SELECT
       COALESCE(SUM(limited_429_count), 0) AS limited_429,
       COALESCE(SUM(fail_closed_503_count), 0) AS fail_closed_503,
       COALESCE(SUM(fail_open_degraded_count), 0) AS fail_open_degraded,
       COALESCE(SUM(CASE WHEN ${AUTH_POLICY_SQL_PREDICATE} THEN limited_429_count + fail_closed_503_count ELSE 0 END), 0) AS auth_overruns,
       apm_merge_hll(client_hll) AS client_hll
     FROM apm_rl_buckets_1m
     WHERE bucket_ts >= $1::timestamptz AND bucket_ts <= $2::timestamptz`,
    [fromIso, toIso],
  )
  const row = res.rows[0]
  return {
    limited429: toFiniteNumber(row?.limited_429),
    failClosed503: toFiniteNumber(row?.fail_closed_503),
    failOpenDegraded: toFiniteNumber(row?.fail_open_degraded),
    authOverruns: toFiniteNumber(row?.auth_overruns),
    clientHll: decodeHllBytea(row?.client_hll),
  }
}

/**
 * Bounded 2-query additive summary for `GET /api/apm/overview` when migration `002`
 * is present. Returns `undefined` safely on `42P01`/`42703` rolling upgrades.
 */
export async function queryOverviewRateLimits(
  client: PgQueryClientLike,
  range: ApmRange,
  nowMs: number,
): Promise<ApmOverviewRlRawData | undefined> {
  const durationMs = RANGE_DURATION_MS[range]
  const windowStartIso = new Date(nowMs - durationMs).toISOString()
  const windowEndIso = new Date(nowMs).toISOString()
  const baselineStartIso = new Date(nowMs - DAY_MS).toISOString()
  const baselineEndIso = new Date(nowMs - FIVE_MIN_MS).toISOString()
  const primaryBucketTable =
    range === '1h'
      ? 'apm_rl_buckets_1m'
      : range === '6h' || range === '24h'
        ? 'apm_rl_buckets_5m'
        : 'apm_rl_buckets_1h'
  const primaryOffenderTable =
    range === '1h'
      ? 'apm_rl_offenders_1m'
      : range === '6h' || range === '24h'
        ? 'apm_rl_offenders_5m'
        : 'apm_rl_offenders_1h'

  try {
    // Query 1: Trailing 5m live buckets from _1m
    const live5m = await queryRlLive5m(client, nowMs)

    // Query 2: Single batched CTE combining 24h baseline, range totals/HLL/tenants, and top-1 offender share
    const res = await client.query(
      `WITH base_5m AS (
         SELECT
           COALESCE(SUM(limited_429_count + fail_closed_503_count), 0)::int8 AS total_overruns,
           MIN(bucket_ts) AS min_ts,
           COUNT(*) AS row_count
         FROM apm_rl_buckets_5m
         WHERE bucket_ts >= $1::timestamptz AND bucket_ts < $2::timestamptz
       ),
       base_1m AS (
         SELECT
           COALESCE(SUM(limited_429_count + fail_closed_503_count), 0)::int8 AS total_overruns,
           MIN(bucket_ts) AS min_ts
         FROM apm_rl_buckets_1m
         WHERE (SELECT row_count FROM base_5m) = 0
           AND bucket_ts >= $1::timestamptz AND bucket_ts < $2::timestamptz
       ),
       range_primary AS (
         SELECT
           route_key, module_id, policy_key, tenant_id,
           limited_429_count, fail_closed_503_count, fail_open_degraded_count, client_hll
         FROM ${primaryBucketTable}
         WHERE bucket_ts >= $3::timestamptz AND bucket_ts <= $4::timestamptz
       ),
       range_src AS (
         SELECT * FROM range_primary
         UNION ALL
         SELECT
           route_key, module_id, policy_key, tenant_id,
           limited_429_count, fail_closed_503_count, fail_open_degraded_count, client_hll
         FROM apm_rl_buckets_1m
         WHERE $5::boolean = true
           AND NOT EXISTS (SELECT 1 FROM range_primary LIMIT 1)
           AND bucket_ts >= $3::timestamptz AND bucket_ts <= $4::timestamptz
       ),
       range_agg AS (
         SELECT
           COALESCE(SUM(limited_429_count), 0)::int8 AS total_429,
           COALESCE(SUM(fail_closed_503_count), 0)::int8 AS total_503,
           COALESCE(SUM(fail_open_degraded_count), 0)::int8 AS total_degraded,
           COALESCE(SUM(CASE WHEN ${AUTH_POLICY_SQL_PREDICATE} THEN limited_429_count + fail_closed_503_count ELSE 0 END), 0)::int8 AS auth_overruns,
           apm_merge_hll(client_hll) AS client_hll
         FROM range_src
       ),
       tenant_agg AS (
         SELECT
           tenant_id,
           SUM(limited_429_count + fail_closed_503_count)::int8 AS overruns
         FROM range_src
         WHERE tenant_id NOT IN ('${RL_UNSCOPED_SENTINEL}', '__other__')
         GROUP BY tenant_id
       ),
       tenant_summary AS (
         SELECT
           COALESCE(SUM(overruns), 0)::int8 AS tenant_scoped_overruns,
           COALESCE(MAX(overruns), 0)::int8 AS top_tenant_overruns,
           COUNT(*)::int4 AS distinct_real_tenants
         FROM tenant_agg
       ),
       off_primary AS (
         SELECT client_hash, limited_429_count, fail_closed_503_count
         FROM ${primaryOffenderTable}
         WHERE bucket_ts >= $3::timestamptz AND bucket_ts <= $4::timestamptz
           AND client_hash <> '${RL_TAIL_OFFENDER_SENTINEL}'
       ),
       off_src AS (
         SELECT * FROM off_primary
         UNION ALL
         SELECT client_hash, limited_429_count, fail_closed_503_count
         FROM apm_rl_offenders_1m
         WHERE $6::boolean = true
           AND (
             NOT EXISTS (SELECT 1 FROM off_primary LIMIT 1)
             OR (
               $7::boolean = true
               AND bucket_ts >= COALESCE((SELECT offenders_1h_through FROM apm_rl_rollup_state WHERE id = 1), $3::timestamptz)
             )
           )
           AND bucket_ts >= $3::timestamptz AND bucket_ts <= $4::timestamptz
           AND client_hash <> '${RL_TAIL_OFFENDER_SENTINEL}'
       ),
       top_off AS (
         SELECT COALESCE(MAX(overruns), 0)::int8 AS top_offender_overruns
         FROM (
           SELECT SUM(limited_429_count + fail_closed_503_count)::int8 AS overruns
           FROM off_src
           GROUP BY client_hash
         ) t
       )
       SELECT
         CASE WHEN b5.row_count > 0 THEN b5.total_overruns ELSE b1.total_overruns END AS baseline_total_overruns,
         CASE WHEN b5.row_count > 0 THEN b5.min_ts ELSE b1.min_ts END AS baseline_min_ts,
         ra.total_429,
         ra.total_503,
         ra.total_degraded,
         ra.auth_overruns,
         ra.client_hll,
         ts.tenant_scoped_overruns,
         ts.top_tenant_overruns,
         ts.distinct_real_tenants,
         toff.top_offender_overruns
       FROM base_5m b5
       CROSS JOIN base_1m b1
       CROSS JOIN range_agg ra
       CROSS JOIN tenant_summary ts
       CROSS JOIN top_off toff`,
      [
        baselineStartIso,
        baselineEndIso,
        windowStartIso,
        windowEndIso,
        primaryBucketTable !== 'apm_rl_buckets_1m',
        primaryOffenderTable !== 'apm_rl_offenders_1m',
        primaryOffenderTable === 'apm_rl_offenders_1h',
      ],
    )

    const row = res.rows[0]
    const baselineMinMs = toNullableEpochMs(row?.baseline_min_ts)
    const baselineWindowEndMs = nowMs - FIVE_MIN_MS
    const elapsedMinutes =
      baselineMinMs !== null
        ? Math.max(5, Math.min(24 * 60 - 5, Math.round((baselineWindowEndMs - baselineMinMs) / 60_000)))
        : 24 * 60 - 5

    return {
      schemaReady: true,
      live5m,
      baseline24h: {
        totalOverruns: toFiniteNumber(row?.baseline_total_overruns),
        elapsedMinutes,
      },
      rangeTotal429: toFiniteNumber(row?.total_429),
      rangeTotalFailClosed503: toFiniteNumber(row?.total_503),
      rangeTotalFailOpenDegraded: toFiniteNumber(row?.total_degraded),
      rangeAuthOverruns: toFiniteNumber(row?.auth_overruns),
      rangeClientHll: decodeHllBytea(row?.client_hll),
      topOffenderOverruns: toFiniteNumber(row?.top_offender_overruns),
      tenantScopedOverruns: toFiniteNumber(row?.tenant_scoped_overruns),
      topRealTenantOverruns: toFiniteNumber(row?.top_tenant_overruns),
      distinctRealTenants: toFiniteNumber(row?.distinct_real_tenants),
    }
  } catch (error) {
    if (isPgUndefinedSchemaError(error)) {
      return undefined
    }
    throw error
  }
}

export async function queryRateLimitsData(
  client: PgQueryClientLike,
  range: ApmRange,
  filters: ApmRateLimitsFilters | undefined,
  nowMs: number,
  rlSchemaReady: boolean,
): Promise<ApmRateLimitsRawData> {
  const durationMs = RANGE_DURATION_MS[range]
  const fromMs = nowMs - durationMs
  const windowStartIso = new Date(fromMs).toISOString()
  const windowEndIso = new Date(nowMs).toISOString()

  const emptyPending = (): ApmRateLimitsRawData => ({
    range,
    windowStartIso,
    windowEndIso,
    schemaReady: false,
    live5m: {
      limited429: 0,
      failClosed503: 0,
      failOpenDegraded: 0,
      authOverruns: 0,
      clientHll: createEmptyHll(),
    },
    baseline24h: { totalOverruns: 0, elapsedMinutes: 24 * 60 - 5 },
    series: [],
    topRoutes: [],
    topPolicies: [],
    topOffenders: [],
    byTenant: [],
    totalClientHll: createEmptyHll(),
    totalAuthOverruns: 0,
    affectedRoutesCount: 0,
    affectedTenantsCount: 0,
    completeness: {
      rlOverflowHits: 0,
      rlShedRows: 0,
      breakerOpenSeconds: 0,
    },
    usedColdStartFallback: false,
  })

  if (!rlSchemaReady) {
    return emptyPending()
  }

  try {
    const primaryBucketTable =
      range === '1h'
        ? 'apm_rl_buckets_1m'
        : range === '6h' || range === '24h'
          ? 'apm_rl_buckets_5m'
          : 'apm_rl_buckets_1h'

    const bucketFilter = buildBucketFilterClause(filters, 3)

    // 1. Series (with cold-start fallback to _1m when 5m/1h has zero rows)
    let bucketTable = primaryBucketTable
    let usedColdStartFallback = false
    const querySeriesFrom = async (table: string): Promise<ApmNormalizedRlSeriesRow[]> => {
      const res = await client.query(
        `SELECT
           bucket_ts,
           SUM(limited_429_count) AS limited_429,
           SUM(fail_closed_503_count) AS fail_closed_503,
           SUM(fail_open_degraded_count) AS fail_open_degraded,
           apm_merge_hll(client_hll) AS client_hll
         FROM ${table}
         WHERE bucket_ts >= $1::timestamptz AND bucket_ts <= $2::timestamptz${bucketFilter.whereSql}
         GROUP BY bucket_ts
         ORDER BY bucket_ts ASC`,
        [windowStartIso, windowEndIso, ...bucketFilter.params],
      )
      return res.rows.map((row) => ({
        bucketTs: toIsoTimestamp(row.bucket_ts),
        limited429: toFiniteNumber(row.limited_429),
        failClosed503: toFiniteNumber(row.fail_closed_503),
        failOpenDegraded: toFiniteNumber(row.fail_open_degraded),
        clientHll: decodeHllBytea(row.client_hll),
      }))
    }

    let series = await querySeriesFrom(bucketTable)
    if (series.length === 0 && primaryBucketTable !== 'apm_rl_buckets_1m') {
      const fallback = await querySeriesFrom('apm_rl_buckets_1m')
      if (fallback.length > 0) {
        bucketTable = 'apm_rl_buckets_1m'
        series = fallback
        usedColdStartFallback = true
      }
    }

    // 2. Top routes, top policies, overall HLL / auth totals / counts
    const routesRes = await client.query(
      `WITH filtered AS (
         SELECT
           route_key, module_id, policy_key, source, tenant_id,
           limited_429_count, fail_closed_503_count, client_hll
         FROM ${bucketTable}
         WHERE bucket_ts >= $1::timestamptz AND bucket_ts <= $2::timestamptz${bucketFilter.whereSql}
       ),
       by_route AS (
         SELECT
           route_key,
           MAX(module_id) AS module_id,
           policy_key,
           source,
           SUM(limited_429_count)::int8 AS limited_429,
           SUM(fail_closed_503_count)::int8 AS fail_closed_503,
           apm_merge_hll(client_hll) AS client_hll
         FROM filtered
         GROUP BY route_key, policy_key, source
         ORDER BY (SUM(limited_429_count) + SUM(fail_closed_503_count)) DESC, route_key ASC
         LIMIT 25
       ),
       by_policy AS (
         SELECT
           policy_key,
           source,
           SUM(limited_429_count)::int8 AS limited_429,
           SUM(fail_closed_503_count)::int8 AS fail_closed_503,
           COUNT(DISTINCT route_key)::int4 AS affected_routes
         FROM filtered
         GROUP BY policy_key, source
         ORDER BY (SUM(limited_429_count) + SUM(fail_closed_503_count)) DESC, policy_key ASC
         LIMIT 25
       ),
       totals AS (
         SELECT
           apm_merge_hll(client_hll) AS total_hll,
           COALESCE(SUM(CASE WHEN ${AUTH_POLICY_SQL_PREDICATE} THEN limited_429_count + fail_closed_503_count ELSE 0 END), 0)::int8 AS auth_overruns,
           COUNT(DISTINCT route_key) FILTER (WHERE route_key NOT IN ('__other__', '__shed__'))::int4 AS affected_routes_count,
           COUNT(DISTINCT tenant_id) FILTER (WHERE tenant_id NOT IN ('${RL_UNSCOPED_SENTINEL}', '__other__'))::int4 AS affected_tenants_count
         FROM filtered
       )
       SELECT
         'route' AS kind,
         r.route_key, r.module_id, r.policy_key, r.source,
         r.limited_429, r.fail_closed_503, 0::int4 AS affected_routes,
         r.client_hll, 0::int8 AS auth_overruns, 0::int4 AS affected_tenants_count
       FROM by_route r
       UNION ALL
       SELECT
         'policy' AS kind,
         '' AS route_key, '' AS module_id, p.policy_key, p.source,
         p.limited_429, p.fail_closed_503, p.affected_routes,
         NULL::bytea AS client_hll, 0::int8 AS auth_overruns, 0::int4 AS affected_tenants_count
       FROM by_policy p
       UNION ALL
       SELECT
         'total' AS kind,
         '' AS route_key, '' AS module_id, '' AS policy_key, 'store' AS source,
         0::int8 AS limited_429, 0::int8 AS fail_closed_503, t.affected_routes_count AS affected_routes,
         t.total_hll AS client_hll, t.auth_overruns, t.affected_tenants_count
       FROM totals t`,
      [windowStartIso, windowEndIso, ...bucketFilter.params],
    )

    const topRoutes: ApmNormalizedRlRouteRow[] = []
    const topPolicies: ApmNormalizedRlPolicyRow[] = []
    let totalClientHll = createEmptyHll()
    let totalAuthOverruns = 0
    let affectedRoutesCount = 0
    let affectedTenantsCount = 0

    for (const row of routesRes.rows) {
      const kind = String(row.kind ?? '')
      if (kind === 'route') {
        topRoutes.push({
          routeKey: String(row.route_key ?? ''),
          moduleId: String(row.module_id ?? ''),
          policyKey: String(row.policy_key ?? ''),
          source: normalizeSource(row.source),
          limited429: toFiniteNumber(row.limited_429),
          failClosed503: toFiniteNumber(row.fail_closed_503),
          clientHll: decodeHllBytea(row.client_hll),
        })
      } else if (kind === 'policy') {
        topPolicies.push({
          policyKey: String(row.policy_key ?? ''),
          source: normalizeSource(row.source),
          limited429: toFiniteNumber(row.limited_429),
          failClosed503: toFiniteNumber(row.fail_closed_503),
          affectedRoutes: toFiniteNumber(row.affected_routes),
        })
      } else if (kind === 'total') {
        totalClientHll = decodeHllBytea(row.client_hll)
        totalAuthOverruns = toFiniteNumber(row.auth_overruns)
        affectedRoutesCount = toFiniteNumber(row.affected_routes)
        affectedTenantsCount = toFiniteNumber(row.affected_tenants_count)
      }
    }

    // 3. Tenant breakdown
    const tenantsRes = await client.query(
      `SELECT
         tenant_id,
         org_id,
         SUM(limited_429_count)::int8 AS limited_429,
         SUM(fail_closed_503_count)::int8 AS fail_closed_503,
         COUNT(DISTINCT route_key)::int4 AS affected_routes,
         apm_merge_hll(client_hll) AS client_hll
       FROM ${bucketTable}
       WHERE bucket_ts >= $1::timestamptz AND bucket_ts <= $2::timestamptz${bucketFilter.whereSql}
         AND tenant_id NOT IN ('${RL_UNSCOPED_SENTINEL}', '__other__')
       GROUP BY tenant_id, org_id
       ORDER BY (SUM(limited_429_count) + SUM(fail_closed_503_count)) DESC, tenant_id ASC
       LIMIT 25`,
      [windowStartIso, windowEndIso, ...bucketFilter.params],
    )
    const byTenant: ApmNormalizedRlTenantRow[] = tenantsRes.rows.map((row) => ({
      tenantId: String(row.tenant_id ?? ''),
      orgId: String(row.org_id ?? RL_UNSCOPED_SENTINEL),
      limited429: toFiniteNumber(row.limited_429),
      failClosed503: toFiniteNumber(row.fail_closed_503),
      affectedRoutes: toFiniteNumber(row.affected_routes),
      clientHll: decodeHllBytea(row.client_hll),
    }))

    // 4. Disjoint watermark-bounded offender query
    const rollupState = await readRlRollupState(client)
    const splitHourMs =
      rollupState.offenders1hThroughMs === null
        ? null
        : Math.min(floorUtc1h(nowMs), rollupState.offenders1hThroughMs)

    const topOffenders = await queryDisjointOffenders(
      client,
      range,
      fromMs,
      nowMs,
      splitHourMs,
      filters,
    )

    // 5. Live 5m + 24h baseline + completeness
    const baselineStartIso = new Date(nowMs - DAY_MS).toISOString()
    const baselineEndIso = new Date(nowMs - FIVE_MIN_MS).toISOString()
    const completenessTable = range === '7d' || range === '30d' ? 'apm_completeness_1h' : 'apm_completeness_1m'

    const statusCompRes = await client.query(
      `WITH live_5m AS (
         SELECT
           COALESCE(SUM(limited_429_count), 0)::int8 AS limited_429,
           COALESCE(SUM(fail_closed_503_count), 0)::int8 AS fail_closed_503,
           COALESCE(SUM(fail_open_degraded_count), 0)::int8 AS fail_open_degraded,
           COALESCE(SUM(CASE WHEN ${AUTH_POLICY_SQL_PREDICATE} THEN limited_429_count + fail_closed_503_count ELSE 0 END), 0)::int8 AS auth_overruns,
           apm_merge_hll(client_hll) AS client_hll
         FROM apm_rl_buckets_1m
         WHERE bucket_ts >= $1::timestamptz AND bucket_ts <= $2::timestamptz
       ),
       base_5m AS (
         SELECT
           COALESCE(SUM(limited_429_count + fail_closed_503_count), 0)::int8 AS total_overruns,
           MIN(bucket_ts) AS min_ts,
           COUNT(*) AS row_count
         FROM apm_rl_buckets_5m
         WHERE bucket_ts >= $3::timestamptz AND bucket_ts < $1::timestamptz
       ),
       base_1m AS (
         SELECT
           COALESCE(SUM(limited_429_count + fail_closed_503_count), 0)::int8 AS total_overruns,
           MIN(bucket_ts) AS min_ts
         FROM apm_rl_buckets_1m
         WHERE (SELECT row_count FROM base_5m) = 0
           AND bucket_ts >= $3::timestamptz AND bucket_ts < $1::timestamptz
       ),
       comp_primary AS (
         SELECT
           COALESCE(SUM(rl_overflow_hits), 0)::int8 AS rl_overflow_hits,
           COALESCE(SUM(rl_shed_rows), 0)::int8 AS rl_shed_rows,
           COALESCE(SUM(breaker_open_seconds), 0)::int8 AS breaker_open_seconds
         FROM ${completenessTable}
         WHERE bucket_ts >= $4::timestamptz AND bucket_ts <= $2::timestamptz
       ),
       comp_1m AS (
         SELECT
           COALESCE(SUM(rl_overflow_hits), 0)::int8 AS rl_overflow_hits,
           COALESCE(SUM(rl_shed_rows), 0)::int8 AS rl_shed_rows,
           COALESCE(SUM(breaker_open_seconds), 0)::int8 AS breaker_open_seconds
         FROM apm_completeness_1m
         WHERE $5::boolean = true
           AND (SELECT rl_overflow_hits + rl_shed_rows + breaker_open_seconds FROM comp_primary) = 0
           AND bucket_ts >= $4::timestamptz AND bucket_ts <= $2::timestamptz
       )
       SELECT
         l.limited_429, l.fail_closed_503, l.fail_open_degraded, l.auth_overruns, l.client_hll,
         CASE WHEN b5.row_count > 0 THEN b5.total_overruns ELSE b1.total_overruns END AS baseline_total_overruns,
         CASE WHEN b5.row_count > 0 THEN b5.min_ts ELSE b1.min_ts END AS baseline_min_ts,
         CASE WHEN cp.rl_overflow_hits = 0 AND cp.rl_shed_rows = 0 AND cp.breaker_open_seconds = 0 AND $5::boolean = true
           THEN c1.rl_overflow_hits ELSE cp.rl_overflow_hits END AS rl_overflow_hits,
         CASE WHEN cp.rl_overflow_hits = 0 AND cp.rl_shed_rows = 0 AND cp.breaker_open_seconds = 0 AND $5::boolean = true
           THEN c1.rl_shed_rows ELSE cp.rl_shed_rows END AS rl_shed_rows,
         CASE WHEN cp.rl_overflow_hits = 0 AND cp.rl_shed_rows = 0 AND cp.breaker_open_seconds = 0 AND $5::boolean = true
           THEN c1.breaker_open_seconds ELSE cp.breaker_open_seconds END AS breaker_open_seconds
       FROM live_5m l
       CROSS JOIN base_5m b5
       CROSS JOIN base_1m b1
       CROSS JOIN comp_primary cp
       CROSS JOIN comp_1m c1`,
      [
        baselineEndIso,
        windowEndIso,
        baselineStartIso,
        windowStartIso,
        completenessTable === 'apm_completeness_1h',
      ],
    )

    const sc = statusCompRes.rows[0]
    const baselineMinMs = toNullableEpochMs(sc?.baseline_min_ts)
    const elapsedMinutes =
      baselineMinMs !== null
        ? Math.max(5, Math.min(24 * 60 - 5, Math.round((nowMs - FIVE_MIN_MS - baselineMinMs) / 60_000)))
        : 24 * 60 - 5

    return {
      range,
      windowStartIso,
      windowEndIso,
      schemaReady: true,
      live5m: {
        limited429: toFiniteNumber(sc?.limited_429),
        failClosed503: toFiniteNumber(sc?.fail_closed_503),
        failOpenDegraded: toFiniteNumber(sc?.fail_open_degraded),
        authOverruns: toFiniteNumber(sc?.auth_overruns),
        clientHll: decodeHllBytea(sc?.client_hll),
      },
      baseline24h: {
        totalOverruns: toFiniteNumber(sc?.baseline_total_overruns),
        elapsedMinutes,
      },
      series,
      topRoutes,
      topPolicies,
      topOffenders,
      byTenant,
      totalClientHll,
      totalAuthOverruns,
      affectedRoutesCount,
      affectedTenantsCount,
      completeness: {
        rlOverflowHits: toFiniteNumber(sc?.rl_overflow_hits),
        rlShedRows: toFiniteNumber(sc?.rl_shed_rows),
        breakerOpenSeconds: toFiniteNumber(sc?.breaker_open_seconds),
      },
      usedColdStartFallback,
    }
  } catch (error) {
    if (isPgUndefinedSchemaError(error)) {
      return emptyPending()
    }
    throw error
  }
}

async function queryDisjointOffenders(
  client: PgQueryClientLike,
  range: ApmRange,
  fromMs: number,
  toMs: number,
  splitHourMs: number | null,
  filters: ApmRateLimitsFilters | undefined,
): Promise<ApmNormalizedRlOffenderRow[]> {
  type Slice = { table: 'apm_rl_offenders_1m' | 'apm_rl_offenders_1h'; startMs: number; endMs: number }
  const slices: Slice[] = []

  if (range === '1h') {
    slices.push({ table: 'apm_rl_offenders_1m', startMs: fromMs, endMs: toMs })
  } else if (range === '6h' || range === '24h') {
    const ceilStart = ceilUtc1h(fromMs)
    if (splitHourMs === null || splitHourMs <= ceilStart) {
      slices.push({ table: 'apm_rl_offenders_1m', startMs: fromMs, endMs: toMs })
    } else {
      if (ceilStart > fromMs) {
        slices.push({ table: 'apm_rl_offenders_1m', startMs: fromMs, endMs: ceilStart })
      }
      slices.push({ table: 'apm_rl_offenders_1h', startMs: ceilStart, endMs: splitHourMs })
      if (toMs > splitHourMs) {
        slices.push({ table: 'apm_rl_offenders_1m', startMs: splitHourMs, endMs: toMs })
      }
    }
  } else {
    // 7d / 30d
    if (splitHourMs === null) {
      slices.push({ table: 'apm_rl_offenders_1m', startMs: fromMs, endMs: toMs })
    } else {
      const floorStart = floorUtc1h(fromMs)
      if (splitHourMs > floorStart) {
        slices.push({ table: 'apm_rl_offenders_1h', startMs: floorStart, endMs: splitHourMs })
      }
      const tailStart = Math.max(fromMs, splitHourMs)
      if (toMs > tailStart) {
        slices.push({ table: 'apm_rl_offenders_1m', startMs: tailStart, endMs: toMs })
      }
    }
  }

  if (slices.length === 0) return []

  const params: unknown[] = []
  const unionParts: string[] = []
  const hasFilters = Boolean(
    filters && (filters.routeKey || filters.policyKey || filters.source || filters.tenantId),
  )

  for (let i = 0; i < slices.length; i += 1) {
    const slice = slices[i]
    const startIdx = params.length + 1
    params.push(new Date(slice.startMs).toISOString(), new Date(slice.endMs).toISOString())
    const f = buildOffenderFilterClause(filters, params.length + 1)
    params.push(...f.params)
    const upperOp = i === slices.length - 1 && slice.endMs === toMs ? '<=' : '<'
    const tailExclusion = hasFilters ? ` AND client_hash <> '${RL_TAIL_OFFENDER_SENTINEL}'` : ''
    unionParts.push(
      `SELECT
         bucket_ts, client_hash, client_kind, client_hint,
         top_route_key, top_policy_key, top_source, tenant_id, org_id,
         limited_429_count, fail_closed_503_count, est_error
       FROM ${slice.table}
       WHERE bucket_ts >= $${startIdx}::timestamptz AND bucket_ts ${upperOp} $${startIdx + 1}::timestamptz${tailExclusion}${f.whereSql}`,
    )
  }

  const res = await client.query(
    `WITH combined AS (
       ${unionParts.join('\nUNION ALL\n')}
     ),
     per_client AS (
       SELECT
         client_hash,
         SUM(limited_429_count)::int8 AS limited_429,
         SUM(fail_closed_503_count)::int8 AS fail_closed_503,
         SUM(est_error)::int8 AS est_error,
         (ARRAY_AGG(client_kind ORDER BY (limited_429_count + fail_closed_503_count) DESC, bucket_ts DESC))[1] AS client_kind,
         (ARRAY_AGG(client_hint ORDER BY (limited_429_count + fail_closed_503_count) DESC, bucket_ts DESC))[1] AS client_hint,
         (ARRAY_AGG(top_route_key ORDER BY (limited_429_count + fail_closed_503_count) DESC, bucket_ts DESC))[1] AS top_route_key,
         (ARRAY_AGG(top_policy_key ORDER BY (limited_429_count + fail_closed_503_count) DESC, bucket_ts DESC))[1] AS top_policy_key,
         (ARRAY_AGG(top_source ORDER BY (limited_429_count + fail_closed_503_count) DESC, bucket_ts DESC))[1] AS top_source,
         (ARRAY_AGG(tenant_id ORDER BY (limited_429_count + fail_closed_503_count) DESC, bucket_ts DESC))[1] AS tenant_id,
         (ARRAY_AGG(org_id ORDER BY (limited_429_count + fail_closed_503_count) DESC, bucket_ts DESC))[1] AS org_id
       FROM combined
       GROUP BY client_hash
     ),
     ranked_non_tail AS (
       SELECT
         *,
         ROW_NUMBER() OVER (ORDER BY (limited_429 + fail_closed_503) DESC, client_hash ASC) AS rn
       FROM per_client
       WHERE client_hash <> '${RL_TAIL_OFFENDER_SENTINEL}'
     ),
     top_25 AS (
       SELECT
         client_hash, client_kind, client_hint, top_route_key, top_policy_key,
         top_source, tenant_id, org_id, limited_429, fail_closed_503, est_error,
         0 AS sort_group
       FROM ranked_non_tail
       WHERE rn <= 25
     ),
     tail_parts AS (
       SELECT limited_429, fail_closed_503 FROM ranked_non_tail WHERE rn > 25
       UNION ALL
       SELECT limited_429, fail_closed_503 FROM per_client WHERE client_hash = '${RL_TAIL_OFFENDER_SENTINEL}'
     ),
     tail_row AS (
       SELECT
         '${RL_TAIL_OFFENDER_SENTINEL}'::varchar(16) AS client_hash,
         'other'::text AS client_kind,
         NULL::text AS client_hint,
         '${RL_TAIL_OFFENDER_SENTINEL}'::text AS top_route_key,
         '${RL_TAIL_OFFENDER_SENTINEL}'::text AS top_policy_key,
         'store'::text AS top_source,
         '${RL_UNSCOPED_SENTINEL}'::text AS tenant_id,
         '${RL_UNSCOPED_SENTINEL}'::text AS org_id,
         SUM(limited_429)::int8 AS limited_429,
         SUM(fail_closed_503)::int8 AS fail_closed_503,
         0::int8 AS est_error,
         1 AS sort_group
       FROM tail_parts
       HAVING SUM(limited_429) > 0 OR SUM(fail_closed_503) > 0
     )
     SELECT * FROM (
       SELECT * FROM top_25
       UNION ALL
       SELECT * FROM tail_row
     ) AS ordered_rows
     ORDER BY sort_group ASC, (limited_429 + fail_closed_503) DESC, client_hash ASC`,
    params,
  )

  return res.rows.map((row) => ({
    clientHash: String(row.client_hash ?? ''),
    clientKind: normalizeClientKind(row.client_kind),
    clientHint: typeof row.client_hint === 'string' && row.client_hint.length > 0 ? row.client_hint : null,
    topRouteKey: String(row.top_route_key ?? ''),
    topPolicyKey: String(row.top_policy_key ?? ''),
    topSource: normalizeSource(row.top_source),
    tenantId: String(row.tenant_id ?? RL_UNSCOPED_SENTINEL),
    orgId: String(row.org_id ?? RL_UNSCOPED_SENTINEL),
    limited429: toFiniteNumber(row.limited_429),
    failClosed503: toFiniteNumber(row.fail_closed_503),
    estError: toFiniteNumber(row.est_error),
  }))
}
