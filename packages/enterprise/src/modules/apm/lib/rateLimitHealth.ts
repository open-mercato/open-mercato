import type { TelemetryRateLimitSource } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ApmConfig } from './config'
import { estimateHllCardinality } from './hll'
import { RL_TAIL_OFFENDER_SENTINEL, RL_UNSCOPED_SENTINEL } from './rateLimitCollector'
import type {
  ApmOverviewRlRawData,
  ApmRange,
  ApmRateLimitsFilters,
  ApmRateLimitsRawData,
  ApmRlClientKind,
} from './storage/types'

export type ApmRateLimitStatusLevel =
  | 'normal'
  | 'elevated'
  | 'under_attack'
  | 'paused'
  | 'unconfigured'

export type ApmRateLimitAttackPattern =
  | 'single_source_burst'
  | 'distributed_attack'
  | 'auth_targeting'
  | 'store_degradation'
  | 'tenant_concentrated'

export type ApmOverviewRateLimitsSummary = {
  level: ApmRateLimitStatusLevel
  total429: number
  totalFailClosed503: number
  recent5mRatePerMin: number
  spikeMultiplier: number | null
  patterns: ApmRateLimitAttackPattern[]
}

export type ApmRateLimitsResponse = {
  configured: boolean
  schemaReady: boolean
  collectionEnabled: boolean
  offendersFilterScope: 'all' | 'primary_match_only'
  status: {
    level: ApmRateLimitStatusLevel
    reasons: string[]
    patterns: ApmRateLimitAttackPattern[]
    recent5mRatePerMin: number
    baselineRatePerMin: number
    spikeMultiplier: number | null
  }
  kpis: {
    total429: number
    totalFailClosed503: number
    totalFailOpenDegraded: number
    overrunsPerMin: number
    estimatedDistinctClients: number
    affectedRoutesCount: number
    affectedTenantsCount: number
    peakBucketRatePerMin: number
  }
  series: Array<{
    bucketTs: string
    limited429: number
    failClosed503: number
    failOpenDegraded: number
    estimatedDistinctClients: number
  }>
  topRoutes: Array<{
    routeKey: string
    moduleId: string
    policyKey: string
    source: TelemetryRateLimitSource
    limited429: number
    failClosed503: number
    estimatedDistinctClients: number
    sharePct: number
  }>
  topPolicies: Array<{
    policyKey: string
    source: TelemetryRateLimitSource
    limited429: number
    failClosed503: number
    affectedRoutes: number
    sharePct: number
  }>
  topOffenders: Array<{
    clientHash: string
    clientKind: ApmRlClientKind
    clientHint: string | null
    topRouteKey: string
    topPolicyKey: string
    tenantId: string
    tenantName: string | null
    orgId: string
    limited429: number
    failClosed503: number
    sharePct: number
    estError: number
  }>
  byTenant: {
    hidden: boolean
    items: Array<{
      tenantId: string
      tenantName: string | null
      orgId: string
      limited429: number
      failClosed503: number
      affectedRoutes: number
      estimatedDistinctClients: number
    }>
  }
  completeness: {
    hasOverflowOrShedding: boolean
    rlOverflowHits: number
    rlShedRows: number
    breakerOpenSeconds: number
  }
}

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

function computePatterns(input: {
  totalOverruns: number
  totalFailClosed503: number
  totalFailOpenDegraded: number
  authOverruns: number
  estimatedDistinctClients: number
  topOffenderSharePct: number
  hideTenants: boolean
  tenantScopedOverruns: number
  topRealTenantOverruns: number
  rlOffendersEnabled: boolean
}): ApmRateLimitAttackPattern[] {
  const patterns: ApmRateLimitAttackPattern[] = []

  if (input.rlOffendersEnabled && input.topOffenderSharePct >= 50 && input.totalOverruns >= 20) {
    patterns.push('single_source_burst')
  }
  if (input.rlOffendersEnabled && input.estimatedDistinctClients >= 25 && input.topOffenderSharePct < 15) {
    patterns.push('distributed_attack')
  }
  if (
    input.totalOverruns > 0
    && input.authOverruns >= 15
    && input.authOverruns / input.totalOverruns >= 0.5
  ) {
    patterns.push('auth_targeting')
  }
  if (input.totalFailClosed503 > 0 || input.totalFailOpenDegraded > 0) {
    patterns.push('store_degradation')
  }
  if (
    !input.hideTenants
    && input.tenantScopedOverruns >= 20
    && input.topRealTenantOverruns / input.tenantScopedOverruns >= 0.7
  ) {
    patterns.push('tenant_concentrated')
  }

  return patterns
}

function evaluateCoreStatus(input: {
  configured: boolean
  collectionEnabled: boolean
  config: ApmConfig
  live5mLimited429: number
  live5mFailClosed503: number
  live5mFailOpenDegraded: number
  live5mAuthOverruns: number
  baselineTotalOverruns: number
  baselineElapsedMinutes: number
}): {
  level: ApmRateLimitStatusLevel
  reasons: string[]
  recent5mRatePerMin: number
  baselineRatePerMin: number
  spikeMultiplier: number | null
  mainHealthCritical503: boolean
  mainHealthDegradedFailOpen: boolean
} {
  const recent5mTotal = input.live5mLimited429 + input.live5mFailClosed503
  const recent5mRatePerMin = round2(recent5mTotal / 5)
  const baselineMinutes = Math.max(5, input.baselineElapsedMinutes)
  const baselineRatePerMin = round2(input.baselineTotalOverruns / baselineMinutes)
  const spikeMultiplier =
    baselineRatePerMin > 0 ? round2(recent5mRatePerMin / baselineRatePerMin) : null

  const mainHealthCritical503 = input.live5mFailClosed503 >= input.config.rlCritical503Count
  const mainHealthDegradedFailOpen = input.live5mFailOpenDegraded > 0

  if (!input.configured) {
    return {
      level: 'unconfigured',
      reasons: ['unconfigured'],
      recent5mRatePerMin: 0,
      baselineRatePerMin: 0,
      spikeMultiplier: null,
      mainHealthCritical503: false,
      mainHealthDegradedFailOpen: false,
    }
  }

  if (!input.collectionEnabled) {
    return {
      level: 'paused',
      reasons: ['collection_paused'],
      recent5mRatePerMin,
      baselineRatePerMin,
      spikeMultiplier,
      mainHealthCritical503: false,
      mainHealthDegradedFailOpen: false,
    }
  }

  const underAttackReasons: string[] = []
  const elevatedReasons: string[] = []

  if (
    recent5mRatePerMin >= input.config.rlAttackPerMin
    && (
      (spikeMultiplier !== null && spikeMultiplier >= input.config.rlSpikeMultiplier)
      || baselineRatePerMin < 5
    )
  ) {
    underAttackReasons.push('high_overrun_velocity')
  }
  if (mainHealthCritical503) {
    underAttackReasons.push('rate_limit_store_fail_closed_503')
  }
  if (input.live5mAuthOverruns / 5 >= input.config.rlAuthAttackPerMin) {
    underAttackReasons.push('auth_endpoint_attack')
  }

  if (recent5mRatePerMin >= input.config.rlElevatedPerMin) {
    elevatedReasons.push('elevated_overrun_rate')
  }
  if (recent5mTotal >= 25 && spikeMultiplier !== null && spikeMultiplier >= 3) {
    elevatedReasons.push('overrun_spike')
  }
  if (mainHealthDegradedFailOpen) {
    elevatedReasons.push('rate_limit_store_degraded')
  }

  if (underAttackReasons.length > 0) {
    return {
      level: 'under_attack',
      reasons: [...underAttackReasons, ...elevatedReasons],
      recent5mRatePerMin,
      baselineRatePerMin,
      spikeMultiplier,
      mainHealthCritical503,
      mainHealthDegradedFailOpen,
    }
  }
  if (elevatedReasons.length > 0) {
    return {
      level: 'elevated',
      reasons: elevatedReasons,
      recent5mRatePerMin,
      baselineRatePerMin,
      spikeMultiplier,
      mainHealthCritical503,
      mainHealthDegradedFailOpen,
    }
  }

  return {
    level: 'normal',
    reasons: [],
    recent5mRatePerMin,
    baselineRatePerMin,
    spikeMultiplier,
    mainHealthCritical503,
    mainHealthDegradedFailOpen,
  }
}

export function buildUnconfiguredRateLimits(config: ApmConfig): ApmRateLimitsResponse {
  return {
    configured: false,
    schemaReady: false,
    collectionEnabled: config.collectionEnabled,
    offendersFilterScope: 'all',
    status: {
      level: 'unconfigured',
      reasons: ['unconfigured'],
      patterns: [],
      recent5mRatePerMin: 0,
      baselineRatePerMin: 0,
      spikeMultiplier: null,
    },
    kpis: {
      total429: 0,
      totalFailClosed503: 0,
      totalFailOpenDegraded: 0,
      overrunsPerMin: 0,
      estimatedDistinctClients: 0,
      affectedRoutesCount: 0,
      affectedTenantsCount: 0,
      peakBucketRatePerMin: 0,
    },
    series: [],
    topRoutes: [],
    topPolicies: [],
    topOffenders: [],
    byTenant: {
      hidden: true,
      items: [],
    },
    completeness: {
      hasOverflowOrShedding: false,
      rlOverflowHits: 0,
      rlShedRows: 0,
      breakerOpenSeconds: 0,
    },
  }
}

export function buildSchemaPendingRateLimits(config: ApmConfig): ApmRateLimitsResponse {
  const effectiveCollectionEnabled = config.collectionEnabled && config.rlEnabled
  return {
    ...buildUnconfiguredRateLimits(config),
    configured: true,
    schemaReady: false,
    collectionEnabled: effectiveCollectionEnabled,
    status: {
      level: effectiveCollectionEnabled ? 'normal' : 'paused',
      reasons: effectiveCollectionEnabled ? ['migration_pending'] : ['collection_paused', 'migration_pending'],
      patterns: [],
      recent5mRatePerMin: 0,
      baselineRatePerMin: 0,
      spikeMultiplier: null,
    },
  }
}

export function evaluateOverviewRateLimitsSummary(input: {
  raw: ApmOverviewRlRawData
  config: ApmConfig
  collectionEnabled: boolean
  hideTenants: boolean
}): {
  summary: ApmOverviewRateLimitsSummary
  mainHealthCritical503: boolean
  mainHealthDegradedFailOpen: boolean
} {
  const { raw, config, collectionEnabled, hideTenants } = input
  const effectiveCollectionEnabled = collectionEnabled && config.rlEnabled
  const core = evaluateCoreStatus({
    configured: true,
    collectionEnabled: effectiveCollectionEnabled,
    config,
    live5mLimited429: raw.live5m.limited429,
    live5mFailClosed503: raw.live5m.failClosed503,
    live5mFailOpenDegraded: raw.live5m.failOpenDegraded,
    live5mAuthOverruns: raw.live5m.authOverruns,
    baselineTotalOverruns: raw.baseline24h.totalOverruns,
    baselineElapsedMinutes: raw.baseline24h.elapsedMinutes,
  })

  const totalOverruns = raw.rangeTotal429 + raw.rangeTotalFailClosed503
  const topOffenderSharePct =
    totalOverruns > 0 ? round1((raw.topOffenderOverruns / totalOverruns) * 100) : 0
  const estimatedDistinctClients = estimateHllCardinality(raw.rangeClientHll)

  const patterns = computePatterns({
    totalOverruns,
    totalFailClosed503: raw.rangeTotalFailClosed503,
    totalFailOpenDegraded: raw.rangeTotalFailOpenDegraded,
    authOverruns: raw.rangeAuthOverruns,
    estimatedDistinctClients,
    topOffenderSharePct,
    hideTenants,
    tenantScopedOverruns: raw.tenantScopedOverruns,
    topRealTenantOverruns: raw.topRealTenantOverruns,
    rlOffendersEnabled: config.rlOffendersEnabled,
  })

  return {
    summary: {
      level: core.level,
      total429: raw.rangeTotal429,
      totalFailClosed503: raw.rangeTotalFailClosed503,
      recent5mRatePerMin: core.recent5mRatePerMin,
      spikeMultiplier: core.spikeMultiplier,
      patterns,
    },
    mainHealthCritical503: core.mainHealthCritical503,
    mainHealthDegradedFailOpen: core.mainHealthDegradedFailOpen,
  }
}

export type EvaluateApmRateLimitsInput = {
  raw: ApmRateLimitsRawData
  config: ApmConfig
  filters?: ApmRateLimitsFilters
  tenantNamesById?: ReadonlyMap<string, string> | null
  activeTenantCountFromMainDb?: number | null
}

export function evaluateApmRateLimits(input: EvaluateApmRateLimitsInput): ApmRateLimitsResponse {
  const { raw, config, filters, tenantNamesById, activeTenantCountFromMainDb = null } = input

  if (!raw.schemaReady) {
    return buildSchemaPendingRateLimits(config)
  }

  const hasFilters = Boolean(
    filters?.routeKey || filters?.policyKey || filters?.tenantId || filters?.source,
  )

  const bucketMinutes =
    raw.range === '1h' || raw.usedColdStartFallback
      ? 1
      : raw.range === '6h' || raw.range === '24h'
        ? 5
        : 60

  let total429 = 0
  let totalFailClosed503 = 0
  let totalFailOpenDegraded = 0
  let peakBucketRatePerMin = 0

  const series = raw.series.map((row) => {
    total429 += row.limited429
    totalFailClosed503 += row.failClosed503
    totalFailOpenDegraded += row.failOpenDegraded
    const bucketRate = round2((row.limited429 + row.failClosed503) / bucketMinutes)
    if (bucketRate > peakBucketRatePerMin) {
      peakBucketRatePerMin = bucketRate
    }
    return {
      bucketTs: row.bucketTs,
      limited429: row.limited429,
      failClosed503: row.failClosed503,
      failOpenDegraded: row.failOpenDegraded,
      estimatedDistinctClients: estimateHllCardinality(row.clientHll),
    }
  })

  const totalOverruns = total429 + totalFailClosed503
  const overrunsPerMin = round2(totalOverruns / RANGE_MINUTES[raw.range])
  const estimatedDistinctClients = estimateHllCardinality(raw.totalClientHll)

  const distinctRealTenants = new Set(
    raw.byTenant
      .map((t) => t.tenantId)
      .filter((id) => id !== RL_UNSCOPED_SENTINEL && id !== '__other__'),
  ).size
  const effectiveActiveTenants =
    activeTenantCountFromMainDb !== null
      ? activeTenantCountFromMainDb
      : Math.max(distinctRealTenants, raw.affectedTenantsCount)
  const hideTenants = config.tenantAttribution === 'off' || effectiveActiveTenants <= 1

  const topRoutes = raw.topRoutes.map((row) => {
    const rowTotal = row.limited429 + row.failClosed503
    return {
      routeKey: row.routeKey,
      moduleId: row.moduleId,
      policyKey: row.policyKey,
      source: row.source,
      limited429: row.limited429,
      failClosed503: row.failClosed503,
      estimatedDistinctClients: estimateHllCardinality(row.clientHll),
      sharePct: totalOverruns > 0 ? round1((rowTotal / totalOverruns) * 100) : 0,
    }
  })

  const topPolicies = raw.topPolicies.map((row) => {
    const rowTotal = row.limited429 + row.failClosed503
    return {
      policyKey: row.policyKey,
      source: row.source,
      limited429: row.limited429,
      failClosed503: row.failClosed503,
      affectedRoutes: row.affectedRoutes,
      sharePct: totalOverruns > 0 ? round1((rowTotal / totalOverruns) * 100) : 0,
    }
  })

  const offenderDenominator =
    raw.topOffenders.reduce((sum, o) => sum + o.limited429 + o.failClosed503, 0) || totalOverruns

  const topOffenders = config.rlOffendersEnabled
    ? raw.topOffenders.map((row) => {
        const rowTotal = row.limited429 + row.failClosed503
        const stripTenant = config.tenantAttribution === 'off'
        const tenantId = stripTenant ? RL_UNSCOPED_SENTINEL : row.tenantId
        const orgId = stripTenant ? RL_UNSCOPED_SENTINEL : row.orgId
        const tenantName =
          stripTenant || tenantId === RL_UNSCOPED_SENTINEL || tenantId === '__other__'
            ? null
            : tenantNamesById?.get(tenantId) ?? null
        const clientHint = config.rlClientHint === 'off' ? null : row.clientHint
        return {
          clientHash: row.clientHash,
          clientKind: row.clientKind,
          clientHint,
          topRouteKey: row.topRouteKey,
          topPolicyKey: row.topPolicyKey,
          tenantId,
          tenantName,
          orgId,
          limited429: row.limited429,
          failClosed503: row.failClosed503,
          sharePct: offenderDenominator > 0 ? round1((rowTotal / offenderDenominator) * 100) : 0,
          estError: row.estError,
        }
      })
    : []

  const tenantTotalsByTenant = new Map<string, number>()
  let tenantScopedOverruns = 0
  let topRealTenantOverruns = 0
  const byTenantItems = hideTenants
    ? []
    : raw.byTenant.map((row) => {
        const rowOverruns = row.limited429 + row.failClosed503
        tenantScopedOverruns += rowOverruns
        const prev = tenantTotalsByTenant.get(row.tenantId) ?? 0
        const nextTotal = prev + rowOverruns
        tenantTotalsByTenant.set(row.tenantId, nextTotal)
        if (nextTotal > topRealTenantOverruns) topRealTenantOverruns = nextTotal
        return {
          tenantId: row.tenantId,
          tenantName: tenantNamesById?.get(row.tenantId) ?? null,
          orgId: row.orgId,
          limited429: row.limited429,
          failClosed503: row.failClosed503,
          affectedRoutes: row.affectedRoutes,
          estimatedDistinctClients: estimateHllCardinality(row.clientHll),
        }
      })

  const topNonTailOffender = topOffenders.find((o) => o.clientHash !== RL_TAIL_OFFENDER_SENTINEL)
  const topOffenderSharePct = topNonTailOffender?.sharePct ?? 0

  const effectiveCollectionEnabled = config.collectionEnabled && config.rlEnabled
  const core = evaluateCoreStatus({
    configured: true,
    collectionEnabled: effectiveCollectionEnabled,
    config,
    live5mLimited429: raw.live5m.limited429,
    live5mFailClosed503: raw.live5m.failClosed503,
    live5mFailOpenDegraded: raw.live5m.failOpenDegraded,
    live5mAuthOverruns: raw.live5m.authOverruns,
    baselineTotalOverruns: raw.baseline24h.totalOverruns,
    baselineElapsedMinutes: raw.baseline24h.elapsedMinutes,
  })

  const patterns = computePatterns({
    totalOverruns,
    totalFailClosed503,
    totalFailOpenDegraded,
    authOverruns: raw.totalAuthOverruns,
    estimatedDistinctClients,
    topOffenderSharePct,
    hideTenants,
    tenantScopedOverruns,
    topRealTenantOverruns,
    rlOffendersEnabled: config.rlOffendersEnabled,
  })

  const hasOverflowOrShedding =
    raw.completeness.rlOverflowHits > 0
    || raw.completeness.rlShedRows > 0
    || raw.completeness.breakerOpenSeconds > 0

  return {
    configured: true,
    schemaReady: true,
    collectionEnabled: effectiveCollectionEnabled,
    offendersFilterScope: hasFilters ? 'primary_match_only' : 'all',
    status: {
      level: core.level,
      reasons: core.reasons,
      patterns,
      recent5mRatePerMin: core.recent5mRatePerMin,
      baselineRatePerMin: core.baselineRatePerMin,
      spikeMultiplier: core.spikeMultiplier,
    },
    kpis: {
      total429,
      totalFailClosed503,
      totalFailOpenDegraded,
      overrunsPerMin,
      estimatedDistinctClients,
      affectedRoutesCount: raw.affectedRoutesCount,
      affectedTenantsCount: hideTenants ? 0 : raw.affectedTenantsCount,
      peakBucketRatePerMin,
    },
    series,
    topRoutes,
    topPolicies,
    topOffenders,
    byTenant: {
      hidden: hideTenants,
      items: byTenantItems,
    },
    completeness: {
      hasOverflowOrShedding,
      rlOverflowHits: raw.completeness.rlOverflowHits,
      rlShedRows: raw.completeness.rlShedRows,
      breakerOpenSeconds: raw.completeness.breakerOpenSeconds,
    },
  }
}

/**
 * Defense-in-depth post-read enforcement on cached `GET /api/apm/rate-limits`
 * responses across all 4 runtime toggles (`collectionEnabled`,
 * `tenantAttribution`, `rlOffendersEnabled`, `rlClientHint`).
 */
export function enforceRateLimitsRuntimeConfig(
  response: ApmRateLimitsResponse,
  config: Pick<ApmConfig, 'collectionEnabled' | 'rlEnabled' | 'tenantAttribution' | 'rlOffendersEnabled' | 'rlClientHint'>,
): ApmRateLimitsResponse {
  if (!response.configured) return response

  let next = response

  if (!config.collectionEnabled || !config.rlEnabled) {
    const reasons = next.status.reasons.filter((r) => r !== 'collection_paused')
    next = {
      ...next,
      collectionEnabled: false,
      status: {
        ...next.status,
        level: 'paused',
        reasons: ['collection_paused', ...reasons],
      },
    }
  }

  if (config.tenantAttribution === 'off') {
    next = {
      ...next,
      status: {
        ...next.status,
        patterns: next.status.patterns.filter((p) => p !== 'tenant_concentrated'),
      },
      kpis: {
        ...next.kpis,
        affectedTenantsCount: 0,
      },
      byTenant: {
        hidden: true,
        items: [],
      },
      topOffenders: next.topOffenders.map((o) => ({
        ...o,
        tenantId: RL_UNSCOPED_SENTINEL,
        tenantName: null,
        orgId: RL_UNSCOPED_SENTINEL,
      })),
    }
  }

  if (!config.rlOffendersEnabled) {
    next = {
      ...next,
      status: {
        ...next.status,
        patterns: next.status.patterns.filter(
          (p) => p !== 'single_source_burst' && p !== 'distributed_attack',
        ),
      },
      topOffenders: [],
    }
  } else if (config.rlClientHint === 'off') {
    next = {
      ...next,
      topOffenders: next.topOffenders.map((o) => ({
        ...o,
        clientHint: null,
      })),
    }
  }

  return next
}
