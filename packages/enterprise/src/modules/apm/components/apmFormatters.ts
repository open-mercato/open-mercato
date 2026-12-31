import type { StatusBadgeVariant, StatusMap } from '@open-mercato/ui/primitives/status-badge'
import type {
  ApmEndpointItem,
  ApmHealthStatus,
  ApmInstanceStatus,
  ApmOverviewResponse,
  ApmWindowSliceStatus,
} from '../lib/health'
import type { ApmRange } from '../lib/storage/types'

export type EndpointSortKey = 'p95' | 'impact' | '5xx'

export const APM_RANGES: readonly ApmRange[] = ['1h', '6h', '24h', '7d', '30d']

export const HEALTH_STATUS_MAP: StatusMap<ApmHealthStatus> = {
  healthy: 'success',
  degraded: 'warning',
  critical: 'error',
  paused: 'info',
  no_traffic: 'neutral',
  unconfigured: 'neutral',
}

export const INSTANCE_STATUS_MAP: StatusMap<ApmInstanceStatus> = {
  active: 'success',
  missing: 'error',
  stopped: 'neutral',
}

export const BANNER_TONE_CLASSES: Record<ApmHealthStatus, string> = {
  healthy: 'border-status-success-border bg-status-success-bg text-foreground',
  degraded: 'border-status-warning-border bg-status-warning-bg text-foreground',
  critical: 'border-status-error-border bg-status-error-bg text-foreground',
  paused: 'border-status-info-border bg-status-info-bg text-foreground',
  no_traffic: 'border-status-neutral-border bg-status-neutral-bg text-foreground',
  unconfigured: 'border-status-neutral-border bg-status-neutral-bg text-foreground',
}

export const SLICE_CLASSES: Record<ApmWindowSliceStatus, string> = {
  healthy: 'bg-status-success-icon',
  degraded: 'bg-status-warning-icon',
  critical: 'bg-status-error-icon',
  paused: 'bg-status-info-border opacity-70',
  idle: 'bg-status-neutral-border opacity-60',
}

export const KPI_TOP_ACCENT: Record<StatusBadgeVariant, string> = {
  success: 'border-t-2 border-t-status-success-icon',
  warning: 'border-t-2 border-t-status-warning-icon',
  error: 'border-t-2 border-t-status-error-icon',
  info: 'border-t-2 border-t-status-info-icon',
  neutral: 'border-t-2 border-t-status-neutral-border',
}

export function formatMs(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '--'
  if (value >= 1_000) return `${(value / 1_000).toFixed(2)} s`
  return `${Math.round(value)} ms`
}

export function formatPct(value: number | null, digits = 2): string {
  if (value === null || !Number.isFinite(value)) return '--'
  return `${value.toFixed(digits)}%`
}

export function formatRatioPct(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return '--'
  return `${(ratio * 100).toFixed(1)}%`
}

export function formatCompactNumber(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '--'
  if (Math.abs(value) >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (Math.abs(value) >= 1_000) return `${(value / 1_000).toFixed(1)}K`
  return value.toLocaleString(undefined, { maximumFractionDigits: 1 })
}

export function formatMb(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '--'
  return `${Math.round(value)} MB`
}

export function formatBucketTime(iso: string, range: ApmRange): string {
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return iso
  if (range === '7d' || range === '30d') {
    return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  }
  return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
}

export function truncateTenantUuid(tenantId: string): string {
  if (tenantId.length <= 13) return tenantId
  return `${tenantId.slice(0, 8)}...${tenantId.slice(-4)}`
}

export function sortEndpoints(items: readonly ApmEndpointItem[], sortBy: EndpointSortKey): ApmEndpointItem[] {
  const copy = [...items]
  copy.sort((a, b) => {
    if (sortBy === '5xx') {
      return b.err5xxRate - a.err5xxRate || b.reqCount - a.reqCount
    }
    if (sortBy === 'impact') {
      const impactA = (a.p95Ms ?? a.p50Ms ?? 0) * a.reqCount
      const impactB = (b.p95Ms ?? b.p50Ms ?? 0) * b.reqCount
      return impactB - impactA || b.reqCount - a.reqCount
    }
    return (b.p95Ms ?? -1) - (a.p95Ms ?? -1) || b.reqCount - a.reqCount
  })
  return copy.slice(0, 10)
}

export function computeKpiVariants(overview: ApmOverviewResponse): {
  throughput: StatusBadgeVariant
  latency: StatusBadgeVariant
  errors: StatusBadgeVariant
  slo: StatusBadgeVariant
  pgPool: StatusBadgeVariant
  runtime: StatusBadgeVariant
  cache: StatusBadgeVariant
  queues: StatusBadgeVariant
} {
  const paused = overview.health.status === 'paused'
  if (paused) {
    return {
      throughput: 'neutral',
      latency: 'neutral',
      errors: 'neutral',
      slo: 'neutral',
      pgPool: 'neutral',
      runtime: 'neutral',
      cache: 'neutral',
      queues: 'neutral',
    }
  }

  const { kpis } = overview
  const poolUtil =
    kpis.pgPoolUsed !== null && kpis.pgPoolMax !== null && kpis.pgPoolMax > 0
      ? (kpis.pgPoolUsed / kpis.pgPoolMax) * 100
      : null
  const hasUnhealthyReplica = kpis.replicas.some((r) => !r.healthy)
  const hasReplicaLag = kpis.replicas.some((r) => r.lagMs !== null && r.lagMs > 5_000)

  return {
    throughput: kpis.reqCount > 0 ? 'success' : 'neutral',
    latency:
      kpis.p95Ms === null
        ? 'neutral'
        : kpis.p95Ms > 2 * kpis.sloTargetMs
          ? 'error'
          : kpis.p95Ms > kpis.sloTargetMs
            ? 'warning'
            : 'success',
    errors:
      kpis.reqCount === 0
        ? 'neutral'
        : kpis.err5xxRate >= kpis.critical5xxPct
          ? 'error'
          : kpis.err5xxRate > 0
            ? 'warning'
            : 'success',
    slo:
      kpis.sloCompliancePct === null
        ? 'neutral'
        : kpis.sloCompliancePct < kpis.sloTargetPct
          ? 'warning'
          : 'success',
    pgPool:
      hasUnhealthyReplica || (kpis.pgPoolPending !== null && kpis.pgPoolPending > 0)
        ? 'error'
        : (poolUtil !== null && poolUtil >= 80) || hasReplicaLag
          ? 'warning'
          : poolUtil !== null
            ? 'success'
            : 'neutral',
    runtime:
      kpis.eventLoopExcessP99Ms === null
        ? 'neutral'
        : kpis.eventLoopExcessP99Ms > 50
          ? 'warning'
          : 'success',
    cache:
      kpis.cacheFallbackActive
        ? 'warning'
        : kpis.cacheHitRatio === null
          ? 'neutral'
          : kpis.cacheHitRatio < 0.7
            ? 'warning'
            : 'success',
    queues:
      kpis.queueJobs === 0 && kpis.queueWaitP95Ms === null
        ? 'neutral'
        : kpis.queueFailedRate >= 5
          ? 'error'
          : kpis.queueFailedRate > 0
            ? 'warning'
            : 'success',
  }
}

export function computeAvgAndPeak(values: readonly number[]): { avg: number | null; peak: number | null } {
  if (values.length === 0) return { avg: null, peak: null }
  let sum = 0
  let peak = Number.NEGATIVE_INFINITY
  for (const val of values) {
    sum += val
    if (val > peak) peak = val
  }
  return {
    avg: sum / values.length,
    peak: Number.isFinite(peak) ? peak : null,
  }
}
