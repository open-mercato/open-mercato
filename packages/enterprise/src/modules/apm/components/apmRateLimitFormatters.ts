import type { TelemetryRateLimitSource } from '@open-mercato/shared/lib/telemetry/runtime'
import type { StatusBadgeVariant, StatusMap } from '@open-mercato/ui/primitives/status-badge'
import type {
  ApmRateLimitAttackPattern,
  ApmRateLimitsResponse,
  ApmRateLimitStatusLevel,
} from '../lib/rateLimitHealth'
import type { ApmRange, ApmRateLimitsFilters } from '../lib/storage/types'

export type RlRouteSortKey = 'total' | '503' | 'clients'

export const RL_STATUS_MAP: StatusMap<ApmRateLimitStatusLevel> = {
  normal: 'success',
  elevated: 'warning',
  under_attack: 'error',
  paused: 'info',
  unconfigured: 'neutral',
}

export const RL_BANNER_TONE_CLASSES: Record<ApmRateLimitStatusLevel, string> = {
  normal: 'border-status-success-border bg-status-success-bg text-foreground',
  elevated: 'border-status-warning-border bg-status-warning-bg text-foreground',
  under_attack: 'border-status-error-border bg-status-error-bg text-foreground',
  paused: 'border-status-info-border bg-status-info-bg text-foreground',
  unconfigured: 'border-status-neutral-border bg-status-neutral-bg text-foreground',
}

export const RL_PATTERN_VARIANT_MAP: Record<ApmRateLimitAttackPattern, StatusBadgeVariant> = {
  single_source_burst: 'warning',
  distributed_attack: 'error',
  auth_targeting: 'error',
  store_degradation: 'error',
  tenant_concentrated: 'warning',
}

export function buildRateLimitsApiUrl(range: ApmRange, filters: ApmRateLimitsFilters): string {
  const params = new URLSearchParams()
  params.set('range', range)
  if (filters.routeKey) params.set('routeKey', filters.routeKey)
  if (filters.policyKey) params.set('policyKey', filters.policyKey)
  if (filters.tenantId) params.set('tenantId', filters.tenantId)
  if (filters.source) params.set('source', filters.source)
  return `/api/apm/rate-limits?${params.toString()}`
}

export function hasActiveRateLimitFilters(filters: ApmRateLimitsFilters): boolean {
  return Boolean(filters.routeKey || filters.policyKey || filters.tenantId || filters.source)
}

export function sortRateLimitRoutes(
  routes: readonly ApmRateLimitsResponse['topRoutes'][number][],
  sortBy: RlRouteSortKey,
): ApmRateLimitsResponse['topRoutes'] {
  const copy = [...routes]
  copy.sort((a, b) => {
    if (sortBy === '503') {
      return b.failClosed503 - a.failClosed503 || b.limited429 - a.limited429
    }
    if (sortBy === 'clients') {
      return b.estimatedDistinctClients - a.estimatedDistinctClients || b.limited429 - a.limited429
    }
    return (b.limited429 + b.failClosed503) - (a.limited429 + a.failClosed503)
  })
  return copy
}

export function formatSpikeMultiplier(multiplier: number | null): string {
  if (multiplier === null || !Number.isFinite(multiplier)) return '--'
  return `${multiplier.toFixed(1)}x`
}

export function computeRateLimitKpiVariants(data: ApmRateLimitsResponse): {
  blocked429: StatusBadgeVariant
  failClosed503: StatusBadgeVariant
  currentRate: StatusBadgeVariant
  distinctClients: StatusBadgeVariant
  affectedRoutes: StatusBadgeVariant
  sixthCard: StatusBadgeVariant
} {
  if (data.status.level === 'paused') {
    return {
      blocked429: 'neutral',
      failClosed503: 'neutral',
      currentRate: 'neutral',
      distinctClients: 'neutral',
      affectedRoutes: 'neutral',
      sixthCard: 'neutral',
    }
  }

  const { kpis, status } = data
  const levelVariant = RL_STATUS_MAP[status.level]

  return {
    blocked429:
      kpis.total429 === 0
        ? 'neutral'
        : status.level === 'under_attack'
          ? 'error'
          : status.level === 'elevated'
            ? 'warning'
            : 'success',
    failClosed503: kpis.totalFailClosed503 > 0 ? 'error' : 'success',
    currentRate:
      status.recent5mRatePerMin === 0 ? 'neutral' : levelVariant,
    distinctClients:
      kpis.estimatedDistinctClients >= 25
        ? 'warning'
        : kpis.estimatedDistinctClients > 0
          ? 'info'
          : 'neutral',
    affectedRoutes: kpis.affectedRoutesCount > 0 ? 'info' : 'neutral',
    sixthCard:
      kpis.totalFailOpenDegraded > 0
        ? 'warning'
        : kpis.affectedTenantsCount > 0
          ? 'info'
          : 'neutral',
  }
}

export function isRateLimitSource(value: string): value is TelemetryRateLimitSource {
  return value === 'store' || value === 'admission' || value === 'api_key_verify' || value === 'http_fallback'
}
