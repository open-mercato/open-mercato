import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import type { ApmConfig, ApmTenantAttributionMode } from './config'
import {
  computeHistogramPercentileMs,
  createEmptyHistogram,
  mergeHistograms,
} from './histogram'
import {
  evaluateOverviewRateLimitsSummary,
  type ApmOverviewRateLimitsSummary,
} from './rateLimitHealth'
import type {
  ApmInstanceRole,
  ApmNormalizedSignalSummaryRow,
  ApmOverviewRawData,
  ApmRange,
} from './storage/types'

export type ApmHealthStatus =
  | 'healthy'
  | 'degraded'
  | 'critical'
  | 'paused'
  | 'no_traffic'
  | 'unconfigured'

export type ApmWindowSliceStatus = 'healthy' | 'degraded' | 'critical' | 'paused' | 'idle'

export type ApmInstanceStatus = 'active' | 'missing' | 'stopped'

export type ApmReplicaKpi = {
  pool: string
  healthy: boolean
  lagMs: number | null
}

export type ApmLatencyPoint = {
  bucketTs: string
  p50Ms: number | null
  p95Ms: number | null
  okP95Ms: number | null
  sloTargetMs: number
}

export type ApmTrafficPoint = {
  bucketTs: string
  reqCount: number
  err5xxCount: number
  conflict409Count: number
}

export type ApmRuntimePoint = {
  bucketTs: string
  eventLoopExcessP99Ms: number | null
  heapUsedMb: number | null
  pgPoolUsed: number | null
  pgPoolPending: number | null
}

export type ApmEndpointItem = {
  routeKey: string
  moduleId: string
  reqCount: number
  p50Ms: number | null
  p95Ms: number | null
  lowConfidence: boolean
  err5xxRate: number
  conflict409Count: number
  sloCompliancePct: number | null
}

export type ApmTenantHealthItem = {
  tenantId: string
  tenantName: string | null
  reqCount: number
  p95Ms: number | null
  lowConfidence: boolean
  err5xxRate: number
  conflict409Count: number
  sloCompliancePct: number | null
  queueJobs: number
  queueFailed: number
}

export type ApmInstanceItem = {
  instanceId: string
  role: ApmInstanceRole
  hostname: string
  appVersion: string | null
  lastSeenAt: string
  status: ApmInstanceStatus
}

export type ApmOverviewResponse = {
  configured: boolean
  collectionEnabled: boolean
  health: {
    status: ApmHealthStatus
    reasons: string[]
    windowSlices: ApmWindowSliceStatus[]
    activeInstances: { server: number; worker: number; missing: number }
    activeTenants: number
    reqPerMin: number
  }
  kpis: {
    reqCount: number
    p50Ms: number | null
    p95Ms: number | null
    p99Ms: number | null
    sampleCount: number
    lowConfidence: boolean
    err5xxRate: number
    critical5xxPct: number
    conflict409Count: number
    sloCompliancePct: number | null
    sloTargetMs: number
    sloTargetPct: number
    apdex: number | null
    cacheHitRatio: number | null
    cacheFallbackActive: boolean
    pgPoolUsed: number | null
    pgPoolMax: number | null
    pgPoolPending: number | null
    replicas: ApmReplicaKpi[]
    eventLoopExcessP99Ms: number | null
    heapUsedMb: number | null
    cpuPct: number | null
    queueJobs: number
    queueFailedRate: number
    queueWaitP95Ms: number | null
    queueStatusHref: '/backend/config/queues-status' | null
  }
  latencySeries: ApmLatencyPoint[]
  trafficSeries: ApmTrafficPoint[]
  runtimeSeries: ApmRuntimePoint[]
  topEndpoints: ApmEndpointItem[]
  tenantHealth: {
    hidden: boolean
    items: ApmTenantHealthItem[]
  }
  instances: ApmInstanceItem[]
  completeness: {
    hasLoss: boolean
    droppedEvents: number
    flushFailures: number
    breakerOpenSeconds: number
    conflictDroppedRows: number
    routeOverflowHits: number
    tenantOverflowHits: number
  }
  warnings: {
    sharedClusterWarning: boolean
    isolationViolation: boolean
    clusterIdentityUnverified: boolean
  }
  rateLimits?: ApmOverviewRateLimitsSummary
}

const SLICE_COUNT = 24
function resolveQueueStatusHref(): '/backend/config/queues-status' | null {
  return !hasEnabledModulesRegistry() || isModuleEnabled('configs')
    ? '/backend/config/queues-status'
    : null
}

const HEARTBEAT_MISSING_MS = 3 * 60_000
const REPLICA_LAG_DEGRADED_MS = 5_000
const EVENT_LOOP_EXCESS_DEGRADED_MS = 50
const EVENT_LOOP_RESOLUTION_MS = 20

const RANGE_MINUTES: Record<ApmRange, number> = {
  '1h': 60,
  '6h': 360,
  '24h': 1440,
  '7d': 10_080,
  '30d': 43_200,
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}

function pickSignalGaugeMean(
  signals: readonly ApmNormalizedSignalSummaryRow[],
  metricName: string,
  predicate?: (row: ApmNormalizedSignalSummaryRow) => boolean,
): number | null {
  let sum = 0
  let count = 0
  for (const row of signals) {
    if (row.metricName !== metricName) continue
    if (predicate && !predicate(row)) continue
    sum += row.valSum
    count += row.sampleCount
  }
  return count > 0 ? sum / count : null
}

function pickBusiestPool(signals: readonly ApmNormalizedSignalSummaryRow[]) {
  const capacityByPool = new Map<string, number>()
  for (const row of signals) {
    if (row.metricName === 'om.db.pool.max' && row.sampleCount > 0) {
      capacityByPool.set(row.targetKey, row.valSum / row.sampleCount)
    }
  }
  let busiest: { used: number; capacity: number; utilization: number } | null = null
  for (const row of signals) {
    if (row.metricName !== 'om.db.pool.connections' || row.variant !== 'used' || row.sampleCount <= 0) continue
    const capacity = capacityByPool.get(row.targetKey)
    if (!capacity || capacity <= 0) continue
    const used = row.valSum / row.sampleCount
    const utilization = used / capacity
    if (!busiest || utilization > busiest.utilization) busiest = { used, capacity, utilization }
  }
  return busiest
}

function pickSignalMax(
  signals: readonly ApmNormalizedSignalSummaryRow[],
  metricName: string,
  predicate?: (row: ApmNormalizedSignalSummaryRow) => boolean,
): number | null {
  let found = false
  let maxVal = Number.NEGATIVE_INFINITY
  for (const row of signals) {
    if (row.metricName !== metricName) continue
    if (predicate && !predicate(row)) continue
    found = true
    if (row.valMax > maxVal) maxVal = row.valMax
  }
  return found && Number.isFinite(maxVal) ? maxVal : null
}

function pickSignalSum(
  signals: readonly ApmNormalizedSignalSummaryRow[],
  metricName: string,
  predicate?: (row: ApmNormalizedSignalSummaryRow) => boolean,
): number {
  let sum = 0
  for (const row of signals) {
    if (row.metricName !== metricName) continue
    if (predicate && !predicate(row)) continue
    sum += row.valSum
  }
  return sum
}

export function buildUnconfiguredOverview(config: ApmConfig): ApmOverviewResponse {
  return {
    configured: false,
    collectionEnabled: config.collectionEnabled,
    health: {
      status: 'unconfigured',
      reasons: ['unconfigured'],
      windowSlices: new Array<ApmWindowSliceStatus>(SLICE_COUNT).fill('idle'),
      activeInstances: { server: 0, worker: 0, missing: 0 },
      activeTenants: 0,
      reqPerMin: 0,
    },
    kpis: {
      reqCount: 0,
      p50Ms: null,
      p95Ms: null,
      p99Ms: null,
      sampleCount: 0,
      lowConfidence: false,
      err5xxRate: 0,
      critical5xxPct: config.critical5xxPct,
      conflict409Count: 0,
      sloCompliancePct: null,
      sloTargetMs: config.sloLatencyMs,
      sloTargetPct: config.sloTargetPct,
      apdex: null,
      cacheHitRatio: null,
      cacheFallbackActive: false,
      pgPoolUsed: null,
      pgPoolMax: null,
      pgPoolPending: null,
      replicas: [],
      eventLoopExcessP99Ms: null,
      heapUsedMb: null,
      cpuPct: null,
      queueJobs: 0,
      queueFailedRate: 0,
      queueWaitP95Ms: null,
      queueStatusHref: resolveQueueStatusHref(),
    },
    latencySeries: [],
    trafficSeries: [],
    runtimeSeries: [],
    topEndpoints: [],
    tenantHealth: {
      hidden: true,
      items: [],
    },
    instances: [],
    completeness: {
      hasLoss: false,
      droppedEvents: 0,
      flushFailures: 0,
      breakerOpenSeconds: 0,
      conflictDroppedRows: 0,
      routeOverflowHits: 0,
      tenantOverflowHits: 0,
    },
    warnings: {
      sharedClusterWarning: false,
      isolationViolation: false,
      clusterIdentityUnverified: false,
    },
  }
}

export type EvaluateOverviewInput = {
  raw: ApmOverviewRawData
  config: ApmConfig
  collectionEnabled: boolean
  nowMs?: number
  breakerOpen?: boolean
  sharedClusterWarning?: boolean
  isolationViolation?: boolean
  clusterIdentityUnverified?: boolean
  tenantNamesById?: ReadonlyMap<string, string> | null
  activeTenantCountFromMainDb?: number | null
}

export function evaluateApmOverview(input: EvaluateOverviewInput): ApmOverviewResponse {
  const {
    raw,
    config,
    collectionEnabled,
    nowMs = Date.now(),
    breakerOpen = false,
    sharedClusterWarning = false,
    isolationViolation = false,
    clusterIdentityUnverified = false,
    tenantNamesById = null,
    activeTenantCountFromMainDb = null,
  } = input

  // 1. Aggregate HTTP KPIs across the selected window
  let reqCount = 0
  let err5xxCount = 0
  let conflict409Count = 0
  let sloMet = 0
  let sloTotal = 0
  let apdexS = 0
  let apdexT = 0
  let apdexF = 0
  const mergedAll = createEmptyHistogram()

  for (const row of raw.httpSeries) {
    reqCount += row.reqCount
    err5xxCount += row.err5xxCount
    conflict409Count += row.conflict409Count
    sloMet += row.sloMet
    sloTotal += row.sloTotal
    apdexS += row.apdexS
    apdexT += row.apdexT
    apdexF += row.apdexF
    mergeHistograms(mergedAll, row.bucketsAll)
  }

  const p50Res = computeHistogramPercentileMs(mergedAll, 0.5, { minSamples: 1, lowConfidenceBelow: 0 })
  const p95Res = computeHistogramPercentileMs(mergedAll, 0.95)
  const p99Res = computeHistogramPercentileMs(mergedAll, 0.99)
  const err5xxRate = reqCount > 0 ? round2((err5xxCount / reqCount) * 100) : 0
  const sloCompliancePct = sloTotal > 0 ? round2((sloMet / sloTotal) * 100) : null
  const apdexTotal = apdexS + apdexT + apdexF
  const apdex = apdexTotal > 0 ? round3((apdexS + 0.5 * apdexT) / apdexTotal) : null
  const reqPerMin = round2(reqCount / RANGE_MINUTES[raw.range])

  // 2. Signals: prefer live trailing 5m tail for gauges, falling back to windowSignals when paused/historical
  const gaugeSignals = raw.liveSignals.length > 0 ? raw.liveSignals : raw.windowSignals
  const rawElDelayP99Ms = pickSignalGaugeMean(gaugeSignals, 'apm.runtime.eventloop.delay.p99')
  const eventLoopExcessP99Ms = rawElDelayP99Ms !== null
    ? round1(Math.max(0, rawElDelayP99Ms - EVENT_LOOP_RESOLUTION_MS))
    : null
  const heapUsedMbRaw = pickSignalGaugeMean(gaugeSignals, 'apm.runtime.heap.used_mb')
  const heapUsedMb = heapUsedMbRaw !== null ? round1(heapUsedMbRaw) : null
  const cpuPctRaw = pickSignalGaugeMean(gaugeSignals, 'apm.runtime.cpu.pct')
  const cpuPct = cpuPctRaw !== null ? round1(cpuPctRaw) : null

  const busiestPool = pickBusiestPool(gaugeSignals)
  const pgPoolUsed = busiestPool?.used ?? null
  const pgPoolMax = busiestPool?.capacity ?? null
  const pgPoolUtilizationPct = busiestPool ? busiestPool.utilization * 100 : null
  const pgPoolPendingRaw = pickSignalMax(gaugeSignals, 'om.db.pool.pending_requests')
  const pgPoolPending = pgPoolPendingRaw !== null ? Math.round(pgPoolPendingRaw) : null

  // Read-replicas: om.db.replica.healthy (0/1) & om.db.replica.lag_ms
  const replicaPools = new Set<string>()
  for (const s of gaugeSignals) {
    if (s.metricName === 'om.db.replica.healthy' || s.metricName === 'om.db.replica.lag_ms') {
      replicaPools.add(s.targetKey || 'replica')
    }
  }
  const replicas: ApmReplicaKpi[] = Array.from(replicaPools).sort((a, b) => a.localeCompare(b)).map((pool) => {
    const healthyMin = pickSignalMax(
      gaugeSignals,
      'om.db.replica.healthy',
      (r) => (r.targetKey || 'replica') === pool,
    )
    // If any sample reported 0, mark unhealthy (check valMin)
    let isHealthy = true
    for (const r of gaugeSignals) {
      if (r.metricName === 'om.db.replica.healthy' && (r.targetKey || 'replica') === pool && r.valMin <= 0) {
        isHealthy = false
      }
    }
    if (healthyMin === null) isHealthy = true
    const lagMax = pickSignalMax(
      gaugeSignals,
      'om.db.replica.lag_ms',
      (r) => (r.targetKey || 'replica') === pool,
    )
    return {
      pool,
      healthy: isHealthy,
      lagMs: lagMax !== null ? round1(lagMax) : null,
    }
  })

  // Cache hit ratio: filter om.cache.operations strictly to op === 'get' (targetKey === 'get')
  const cacheGetHits = pickSignalSum(
    raw.windowSignals,
    'om.cache.operations',
    (r) => r.targetKey === 'get' && r.variant === 'hit',
  )
  const cacheGetTotal = pickSignalSum(
    raw.windowSignals,
    'om.cache.operations',
    (r) => r.targetKey === 'get',
  )
  const cacheHitRatio = cacheGetTotal > 0 ? round3(cacheGetHits / cacheGetTotal) : null
  const cacheFallbackMax = pickSignalMax(gaugeSignals, 'om.cache.fallback_active')
  const cacheFallbackActive = cacheFallbackMax !== null && cacheFallbackMax > 0

  // Queue KPIs: om.queue.wait_time histogram (recorded in seconds -> ms) & apm.queue.jobs
  const mergedQueueWait = createEmptyHistogram()
  let hasQueueWaitHist = false
  for (const s of raw.windowSignals) {
    if (s.metricName === 'om.queue.wait_time' && s.hist) {
      mergeHistograms(mergedQueueWait, s.hist)
      hasQueueWaitHist = true
    }
  }
  const queueWaitP95Ms = hasQueueWaitHist
    ? computeHistogramPercentileMs(mergedQueueWait, 0.95, { minSamples: 1, lowConfidenceBelow: 20 }).valueMs
    : null
  const queueOkJobs = pickSignalSum(raw.windowSignals, 'apm.queue.jobs', (r) => r.variant === 'ok')
  const queueFailedJobs = pickSignalSum(raw.windowSignals, 'apm.queue.jobs', (r) => r.variant === 'failed')
  const queueJobsFromSignals = Math.round(queueOkJobs + queueFailedJobs)
  const queueJobsFromTenants = raw.tenantHealth.reduce((acc, t) => acc + t.queueJobs, 0)
  const queueFailedFromTenants = raw.tenantHealth.reduce((acc, t) => acc + t.queueFailed, 0)
  const queueJobs = Math.max(queueJobsFromSignals, queueJobsFromTenants)
  const queueFailed = Math.max(Math.round(queueFailedJobs), queueFailedFromTenants)
  const queueFailedRate = queueJobs > 0 ? round2((queueFailed / queueJobs) * 100) : 0

  // 3. Series for charts
  const latencySeries: ApmLatencyPoint[] = raw.httpSeries.map((row) => ({
    bucketTs: row.bucketTs,
    p50Ms: computeHistogramPercentileMs(row.bucketsAll, 0.5, { minSamples: 1, lowConfidenceBelow: 0 }).valueMs,
    p95Ms: computeHistogramPercentileMs(row.bucketsAll, 0.95, { minSamples: 1, lowConfidenceBelow: 20 }).valueMs,
    okP95Ms: computeHistogramPercentileMs(row.bucketsOk, 0.95, { minSamples: 1, lowConfidenceBelow: 20 }).valueMs,
    sloTargetMs: config.sloLatencyMs,
  }))

  const trafficSeries: ApmTrafficPoint[] = raw.httpSeries.map((row) => ({
    bucketTs: row.bucketTs,
    reqCount: row.reqCount,
    err5xxCount: row.err5xxCount,
    conflict409Count: row.conflict409Count,
  }))

  // Group runtimeSeries by bucketTs
  const runtimeByTs = new Map<
    string,
    {
      elSum: number
      elCount: number
      heapSum: number
      heapCount: number
      poolUsedSum: number
      poolUsedCount: number
      poolPendingMax: number | null
    }
  >()
  for (const pt of raw.runtimeSeries) {
    let bucket = runtimeByTs.get(pt.bucketTs)
    if (!bucket) {
      bucket = {
        elSum: 0,
        elCount: 0,
        heapSum: 0,
        heapCount: 0,
        poolUsedSum: 0,
        poolUsedCount: 0,
        poolPendingMax: null,
      }
      runtimeByTs.set(pt.bucketTs, bucket)
    }
    if (pt.metricName === 'apm.runtime.eventloop.delay.p99') {
      bucket.elSum += pt.valSum
      bucket.elCount += pt.sampleCount
    } else if (pt.metricName === 'apm.runtime.heap.used_mb') {
      bucket.heapSum += pt.valSum
      bucket.heapCount += pt.sampleCount
    } else if (pt.metricName === 'om.db.pool.connections' && pt.variant === 'used') {
      bucket.poolUsedSum += pt.valSum
      bucket.poolUsedCount += pt.sampleCount
    } else if (pt.metricName === 'om.db.pool.pending_requests') {
      bucket.poolPendingMax =
        bucket.poolPendingMax === null ? pt.valMax : Math.max(bucket.poolPendingMax, pt.valMax)
    }
  }
  const runtimeSeries: ApmRuntimePoint[] = Array.from(runtimeByTs.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([bucketTs, agg]) => ({
      bucketTs,
      eventLoopExcessP99Ms:
        agg.elCount > 0 ? round1(Math.max(0, agg.elSum / agg.elCount - EVENT_LOOP_RESOLUTION_MS)) : null,
      heapUsedMb: agg.heapCount > 0 ? round1(agg.heapSum / agg.heapCount) : null,
      pgPoolUsed: agg.poolUsedCount > 0 ? round1(agg.poolUsedSum / agg.poolUsedCount) : null,
      pgPoolPending: agg.poolPendingMax !== null ? Math.round(agg.poolPendingMax) : null,
    }))

  // 4. Top Endpoints
  const topEndpoints: ApmEndpointItem[] = raw.topEndpoints.map((ep) => {
    const epP50 = computeHistogramPercentileMs(ep.bucketsAll, 0.5, { minSamples: 1, lowConfidenceBelow: 0 })
    const epP95 = computeHistogramPercentileMs(ep.bucketsAll, 0.95)
    return {
      routeKey: ep.routeKey,
      moduleId: ep.moduleId,
      reqCount: ep.reqCount,
      p50Ms: epP50.valueMs,
      p95Ms: epP95.valueMs,
      lowConfidence: epP95.lowConfidence,
      err5xxRate: ep.reqCount > 0 ? round2((ep.err5xxCount / ep.reqCount) * 100) : 0,
      conflict409Count: ep.conflict409Count,
      sloCompliancePct: ep.sloTotal > 0 ? round2((ep.sloMet / ep.sloTotal) * 100) : null,
    }
  })

  // 5. Tenant Health & hiding rules
  const realObservedTenants = raw.tenantHealth.filter(
    (t) => t.tenantId !== '__unscoped__' && t.tenantId !== '__other__',
  )
  const observedTenantCount =
    raw.tenantHealthSummary !== undefined
      ? raw.tenantHealthSummary.observedTenantCount
      : realObservedTenants.length
  const effectiveActiveTenants =
    activeTenantCountFromMainDb !== null
      ? activeTenantCountFromMainDb
      : observedTenantCount
  const hideTenantHealth =
    config.tenantAttribution === 'off' || effectiveActiveTenants <= 1

  const allEvaluatedTenants: ApmTenantHealthItem[] = hideTenantHealth
    ? []
    : raw.tenantHealth.map((t) => {
        const tP95 = computeHistogramPercentileMs(t.bucketsAll, 0.95)
        const resolvedName =
          t.tenantId === '__unscoped__' || t.tenantId === '__other__'
            ? null
            : tenantNamesById?.get(t.tenantId) ?? null
        return {
          tenantId: t.tenantId,
          tenantName: resolvedName,
          reqCount: t.reqCount,
          p95Ms: tP95.valueMs,
          lowConfidence: tP95.lowConfidence,
          err5xxRate: t.reqCount > 0 ? round2((t.err5xxCount / t.reqCount) * 100) : 0,
          conflict409Count: t.conflict409Count,
          sloCompliancePct: t.sloTotal > 0 ? round2((t.sloMet / t.sloTotal) * 100) : null,
          queueJobs: t.queueJobs,
          queueFailed: t.queueFailed,
        }
      })
  const isBreachingTenantItem = (t: ApmTenantHealthItem): boolean =>
    t.tenantId !== '__unscoped__'
    && t.tenantId !== '__other__'
    && (
      (t.sloCompliancePct !== null && t.sloCompliancePct < config.sloTargetPct)
      || (t.reqCount > 0 && t.err5xxRate >= config.critical5xxPct)
    )

  const tenantItems: ApmTenantHealthItem[] = allEvaluatedTenants
    .map((item, idx) => ({ item, idx, breaching: isBreachingTenantItem(item) }))
    .sort((a, b) => Number(b.breaching) - Number(a.breaching) || a.idx - b.idx)
    .slice(0, 25)
    .map((entry) => entry.item)

  // 6. Instances & heartbeat status
  let activeServer = 0
  let activeWorker = 0
  let missingCount = 0
  const instances: ApmInstanceItem[] = raw.instances.map((inst) => {
    let status: ApmInstanceStatus = 'active'
    if (inst.stoppedAt !== null) {
      status = 'stopped'
    } else if (!collectionEnabled) {
      // While collection is paused, never false-alarm missing heartbeats
      status = 'stopped'
    } else {
      const lastSeenMs = Date.parse(inst.lastSeenAt)
      if (Number.isFinite(lastSeenMs) && nowMs - lastSeenMs > HEARTBEAT_MISSING_MS) {
        status = 'missing'
        missingCount += 1
      } else if (inst.role === 'worker') {
        activeWorker += 1
      } else {
        activeServer += 1
      }
    }
    return {
      instanceId: inst.instanceId,
      role: inst.role,
      hostname: inst.hostname,
      appVersion: inst.appVersion,
      lastSeenAt: inst.lastSeenAt,
      status,
    }
  })

  // 7. Completeness
  const comp = raw.completeness
  const hasLoss =
    comp.droppedEvents > 0
    || comp.flushFailures > 0
    || comp.breakerOpenSeconds > 0
    || comp.conflictDroppedRows > 0
    || comp.routeOverflowHits > 0
    || comp.tenantOverflowHits > 0

  // 8. Health evaluation with explicit precedence: paused > critical > degraded > no_traffic > healthy
  const criticalReasons: string[] = []
  const degradedReasons: string[] = []

  // Live tail 5xx & p95 check combined with window SLO
  let liveReq = 0
  let live5xx = 0
  const liveHist = createEmptyHistogram()
  for (const row of raw.liveTailHttp) {
    liveReq += row.reqCount
    live5xx += row.err5xxCount
    mergeHistograms(liveHist, row.bucketsAll)
  }
  const live5xxRate = liveReq > 0 ? (live5xx / liveReq) * 100 : err5xxRate
  const liveP95Ms = liveReq >= 20 ? computeHistogramPercentileMs(liveHist, 0.95).valueMs : p95Res.valueMs
  const effective5xxRate = Math.max(live5xxRate, err5xxRate)
  const effectiveP95Ms = liveP95Ms ?? p95Res.valueMs

  if (effective5xxRate >= config.critical5xxPct && (reqCount > 0 || liveReq > 0)) {
    criticalReasons.push('high_5xx_rate')
  }
  if (effectiveP95Ms !== null && effectiveP95Ms > 2 * config.sloLatencyMs) {
    criticalReasons.push('critical_latency')
  }
  if (collectionEnabled && missingCount > 0) {
    criticalReasons.push('instance_missing_heartbeat')
  }
  if (replicas.some((r) => !r.healthy)) {
    criticalReasons.push('replica_unhealthy')
  }
  if (pgPoolPending !== null && pgPoolPending > 0) {
    criticalReasons.push('pg_pool_pending')
  }
  if (breakerOpen || isolationViolation) {
    criticalReasons.push('storage_unavailable')
  }

  if (sloCompliancePct !== null && sloCompliancePct < config.sloTargetPct) {
    degradedReasons.push('slo_breach')
  }
  if (effectiveP95Ms !== null && effectiveP95Ms > config.sloLatencyMs && effectiveP95Ms <= 2 * config.sloLatencyMs) {
    degradedReasons.push('latency_slo_breach')
  }
  if (eventLoopExcessP99Ms !== null && eventLoopExcessP99Ms > EVENT_LOOP_EXCESS_DEGRADED_MS) {
    degradedReasons.push('event_loop_lag')
  }
  if (pgPoolUtilizationPct !== null && pgPoolUtilizationPct >= 80) {
    degradedReasons.push('pg_pool_saturation')
  }
  if (replicas.some((r) => r.lagMs !== null && r.lagMs > REPLICA_LAG_DEGRADED_MS)) {
    degradedReasons.push('replica_lag')
  }
  const hasTenantDegradation = !hideTenantHealth && (
    (raw.tenantHealthSummary?.degradedTenantCount ?? 0) > 0
    || allEvaluatedTenants.some(
      (t) =>
        t.tenantId !== '__unscoped__'
        && t.tenantId !== '__other__'
        && (
          (t.sloCompliancePct !== null && t.sloCompliancePct < config.sloTargetPct)
          || (t.reqCount > 0 && t.err5xxRate >= config.critical5xxPct)
        ),
    )
  )
  if (hasTenantDegradation) {
    degradedReasons.push('tenant_degraded')
  }
  if (hasLoss) {
    degradedReasons.push('telemetry_loss')
  }
  const activeReporterCount = activeServer + activeWorker
  if (collectionEnabled && activeReporterCount === 0 && missingCount === 0 && reqCount > 0) {
    degradedReasons.push('no_active_reporters')
  }

  // 8b. Additive rate-limit summary (only fail-closed 503 and fail-open store degradation affect main SRE health)
  let rateLimitsSummary: ApmOverviewRateLimitsSummary | undefined
  if (raw.rateLimits && raw.rateLimits.schemaReady) {
    const rlEval = evaluateOverviewRateLimitsSummary({
      raw: raw.rateLimits,
      config,
      collectionEnabled,
      hideTenants: hideTenantHealth,
    })
    rateLimitsSummary = rlEval.summary
    if (rlEval.mainHealthCritical503) {
      criticalReasons.push('rate_limit_store_fail_closed_503')
    }
    if (rlEval.mainHealthDegradedFailOpen) {
      degradedReasons.push('rate_limit_store_degraded')
    }
  }

  let status: ApmHealthStatus
  let reasons: string[]

  if (!collectionEnabled) {
    // Highest precedence when configured: non-green historical view
    status = 'paused'
    reasons = [
      'collection_paused',
      ...criticalReasons.filter((r) => r !== 'instance_missing_heartbeat'),
      ...degradedReasons.filter((r) => r !== 'no_active_reporters'),
    ]
  } else if (criticalReasons.length > 0) {
    status = 'critical'
    reasons = [...criticalReasons, ...degradedReasons]
  } else if (degradedReasons.length > 0) {
    status = 'degraded'
    reasons = degradedReasons
  } else if (reqCount === 0) {
    status = 'no_traffic'
    reasons = ['no_traffic']
  } else {
    status = 'healthy'
    reasons = []
  }

  // 9. 24-slice window health strip
  const windowSlices = buildWindowSlices(raw, config, collectionEnabled)

  return {
    configured: true,
    collectionEnabled,
    health: {
      status,
      reasons,
      windowSlices,
      activeInstances: {
        server: activeServer,
        worker: activeWorker,
        missing: missingCount,
      },
      activeTenants: effectiveActiveTenants,
      reqPerMin,
    },
    kpis: {
      reqCount,
      p50Ms: p50Res.valueMs,
      p95Ms: p95Res.valueMs,
      p99Ms: p99Res.valueMs,
      sampleCount: p95Res.sampleCount,
      lowConfidence: p95Res.lowConfidence,
      err5xxRate,
      critical5xxPct: config.critical5xxPct,
      conflict409Count,
      sloCompliancePct,
      sloTargetMs: config.sloLatencyMs,
      sloTargetPct: config.sloTargetPct,
      apdex,
      cacheHitRatio,
      cacheFallbackActive,
      pgPoolUsed,
      pgPoolMax,
      pgPoolPending,
      replicas,
      eventLoopExcessP99Ms,
      heapUsedMb,
      cpuPct,
      queueJobs,
      queueFailedRate,
      queueWaitP95Ms,
      queueStatusHref: resolveQueueStatusHref(),
    },
    latencySeries,
    trafficSeries,
    runtimeSeries,
    topEndpoints,
    tenantHealth: {
      hidden: hideTenantHealth,
      items: tenantItems,
    },
    instances,
    completeness: {
      hasLoss,
      droppedEvents: comp.droppedEvents,
      flushFailures: comp.flushFailures,
      breakerOpenSeconds: comp.breakerOpenSeconds,
      conflictDroppedRows: comp.conflictDroppedRows,
      routeOverflowHits: comp.routeOverflowHits,
      tenantOverflowHits: comp.tenantOverflowHits,
    },
    warnings: {
      sharedClusterWarning,
      isolationViolation,
      clusterIdentityUnverified,
    },
    ...(rateLimitsSummary ? { rateLimits: rateLimitsSummary } : {}),
  }
}

/**
 * Defense-in-depth post-read enforcement for cached overview payloads:
 * ensures disabling tenant attribution (`OM_APM_TENANT_ATTRIBUTION=off`)
 * immediately strips tenant names/rows and suppresses `tenant_degraded`
 * even if a shared cache entry was populated by an enabled instance.
 */
export function enforceRuntimeTenantAttribution(
  overview: ApmOverviewResponse,
  tenantAttribution: ApmTenantAttributionMode,
): ApmOverviewResponse {
  if (!overview.configured || tenantAttribution !== 'off') {
    return overview
  }

  const filteredReasons = overview.health.reasons.filter((reason) => reason !== 'tenant_degraded')
  let nextStatus = overview.health.status
  let nextReasons = filteredReasons

  if (nextStatus === 'degraded' && nextReasons.length === 0) {
    const activeReporters =
      (overview.health.activeInstances?.server ?? 0) + (overview.health.activeInstances?.worker ?? 0)
    if (overview.kpis.reqCount === 0) {
      nextStatus = 'no_traffic'
      nextReasons = ['no_traffic']
    } else if (activeReporters === 0) {
      nextStatus = 'degraded'
      nextReasons = ['no_active_reporters']
    } else {
      nextStatus = 'healthy'
      nextReasons = []
    }
  }

  return {
    ...overview,
    health: {
      ...overview.health,
      status: nextStatus,
      reasons: nextReasons,
    },
    tenantHealth: {
      hidden: true,
      items: [],
    },
    ...(overview.rateLimits
      ? {
          rateLimits: {
            ...overview.rateLimits,
            patterns: overview.rateLimits.patterns.filter((p) => p !== 'tenant_concentrated'),
          },
        }
      : {}),
  }
}

/**
 * Defense-in-depth post-read enforcement for cached overview payloads:
 * ensures pausing collection (OM_APM_ENABLED=false) immediately returns `paused`
 * with trailing paused window slices and suppresses stale green / missing-heartbeat
 * statuses even when a warm cache entry is read across a config flip or rolling deploy.
 */
export function enforceRuntimeCollectionState(
  overview: ApmOverviewResponse,
  collectionEnabled: boolean,
): ApmOverviewResponse {
  if (!overview.configured) {
    return overview
  }
  if (collectionEnabled) {
    return overview
  }

  const slices = [...overview.health.windowSlices]
  let lastDataIdx = -1
  for (let i = slices.length - 1; i >= 0; i -= 1) {
    if (slices[i] !== 'idle' && slices[i] !== 'paused') {
      lastDataIdx = i
      break
    }
  }
  if (lastDataIdx === -1) {
    for (let i = 0; i < slices.length; i += 1) {
      slices[i] = 'paused'
    }
  } else {
    for (let i = lastDataIdx + 1; i < slices.length; i += 1) {
      slices[i] = 'paused'
    }
    if (slices.length > 0 && slices[slices.length - 1] !== 'paused') {
      slices[slices.length - 1] = 'paused'
    }
  }

  const filteredReasons = overview.health.reasons.filter(
    (reason) =>
      reason !== 'collection_paused'
      && reason !== 'instance_missing_heartbeat'
      && reason !== 'no_active_reporters'
      && reason !== 'no_traffic',
  )

  return {
    ...overview,
    collectionEnabled: false,
    health: {
      ...overview.health,
      status: 'paused',
      reasons: ['collection_paused', ...filteredReasons],
      windowSlices: slices,
      activeInstances: {
        server: 0,
        worker: 0,
        missing: 0,
      },
    },
    instances: overview.instances.map((inst) => ({
      ...inst,
      status: 'stopped',
    })),
    warnings: {
      sharedClusterWarning: Boolean(overview.warnings?.sharedClusterWarning),
      isolationViolation: Boolean(overview.warnings?.isolationViolation),
      clusterIdentityUnverified: Boolean(overview.warnings?.clusterIdentityUnverified),
    },
    ...(overview.rateLimits
      ? {
          rateLimits: {
            ...overview.rateLimits,
            level: 'paused',
          },
        }
      : {}),
  }
}

function buildWindowSlices(
  raw: ApmOverviewRawData,
  config: ApmConfig,
  collectionEnabled: boolean,
): ApmWindowSliceStatus[] {
  const startMs = Date.parse(raw.windowStartIso)
  const endMs = Date.parse(raw.windowEndIso)
  const spanMs = Math.max(1, endMs - startMs)
  const sliceMs = spanMs / SLICE_COUNT

  const sliceBuckets: Array<{
    reqCount: number
    err5xxCount: number
    sloMet: number
    sloTotal: number
    hist: number[]
  }> = Array.from({ length: SLICE_COUNT }, () => ({
    reqCount: 0,
    err5xxCount: 0,
    sloMet: 0,
    sloTotal: 0,
    hist: createEmptyHistogram(),
  }))

  let lastDataSliceIndex = -1
  for (const row of raw.httpSeries) {
    const ts = Date.parse(row.bucketTs)
    if (!Number.isFinite(ts) || ts < startMs || ts > endMs) continue
    const idx = Math.min(SLICE_COUNT - 1, Math.max(0, Math.floor((ts - startMs) / sliceMs)))
    const target = sliceBuckets[idx]
    target.reqCount += row.reqCount
    target.err5xxCount += row.err5xxCount
    target.sloMet += row.sloMet
    target.sloTotal += row.sloTotal
    mergeHistograms(target.hist, row.bucketsAll)
    if (row.reqCount > 0 && idx > lastDataSliceIndex) {
      lastDataSliceIndex = idx
    }
  }

  return sliceBuckets.map((slice, idx) => {
    if (!collectionEnabled && (idx > lastDataSliceIndex || idx === SLICE_COUNT - 1)) {
      return 'paused'
    }
    if (slice.reqCount === 0) {
      return !collectionEnabled && lastDataSliceIndex === -1 ? 'paused' : 'idle'
    }
    const errPct = (slice.err5xxCount / slice.reqCount) * 100
    const p95 = computeHistogramPercentileMs(slice.hist, 0.95, { minSamples: 1, lowConfidenceBelow: 20 }).valueMs
    const sloPct = slice.sloTotal > 0 ? (slice.sloMet / slice.sloTotal) * 100 : 100
    if (errPct >= config.critical5xxPct || (p95 !== null && p95 > 2 * config.sloLatencyMs)) {
      return 'critical'
    }
    if (sloPct < config.sloTargetPct || (p95 !== null && p95 > config.sloLatencyMs)) {
      return 'degraded'
    }
    return 'healthy'
  })
}
