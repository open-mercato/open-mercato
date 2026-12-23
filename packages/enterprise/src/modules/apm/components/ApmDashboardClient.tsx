"use client"

import * as React from 'react'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { Activity, AlertTriangle, CheckCircle2, PauseCircle, RefreshCw } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { PageHeader } from '@open-mercato/ui/backend/Page'
import { KpiCard } from '@open-mercato/ui/backend/charts'
import { LoadingMessage } from '@open-mercato/ui/backend/detail'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import type { ApmOverviewResponse } from '../lib/health'
import type { ApmRange } from '../lib/storage/types'
import { ApmSetupState } from './ApmSetupState'
import { ApmTablesSection } from './ApmTablesSection'
import {
  APM_RANGES,
  BANNER_TONE_CLASSES,
  computeKpiVariants,
  formatCompactNumber,
  formatMb,
  formatMs,
  formatPct,
  formatRatioPct,
  HEALTH_STATUS_MAP,
  KPI_TOP_ACCENT,
  SLICE_CLASSES,
} from './apmFormatters'

function ApmChartsLoading() {
  const t = useT()
  return <LoadingMessage label={t('apm.charts.loading', 'Loading charts...')} />
}

const ApmChartsSection = dynamic(() => import('./ApmChartsSection'), {
  ssr: false,
  loading: () => <ApmChartsLoading />,
})

export function ApmDashboardClient() {
  const t = useT()
  const [range, setRange] = React.useState<ApmRange>('24h')
  const [overview, setOverview] = React.useState<ApmOverviewResponse | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [errorDetail, setErrorDetail] = React.useState<string | null>(null)
  const abortRef = React.useRef<AbortController | null>(null)

  const loadOverview = React.useCallback(async (selectedRange: ApmRange) => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    setLoading(true)
    setErrorDetail(null)
    try {
      const res = await apiCall<ApmOverviewResponse & { error?: string; detail?: string }>(
        `/api/apm/overview?range=${encodeURIComponent(selectedRange)}`,
        { signal: controller.signal },
      )
      if (controller.signal.aborted) return
      if (!res.ok || !res.result) {
        setOverview(null)
        setErrorDetail(res.result?.detail ?? res.result?.error ?? t('apm.errors.loadFailed', 'Failed to load performance monitoring overview.'))
        return
      }
      setOverview(res.result)
    } catch {
      if (!controller.signal.aborted) {
        setOverview(null)
        setErrorDetail(t('apm.errors.unavailable', 'Performance monitoring storage is temporarily unreachable.'))
      }
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false)
      }
    }
  }, [t])

  React.useEffect(() => {
    void loadOverview(range)
    return () => {
      abortRef.current?.abort()
    }
  }, [loadOverview, range])

  const header = (
    <PageHeader
      title={t('apm.page.title', 'Performance Monitoring')}
      description={t('apm.page.description', 'Real-time application health, latency SLOs, runtime capacity, and multi-tenant reliability.')}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl
            size="sm"
            value={range}
            onValueChange={(next) => setRange(next as ApmRange)}
            aria-label={t('apm.range.label', 'Time range')}
          >
            {APM_RANGES.map((item) => (
              <SegmentedControlItem key={item} value={item}>
                {t(`apm.range.${item}`, item)}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
          <Button type="button" variant="outline" size="sm" onClick={() => void loadOverview(range)} disabled={loading}>
            <RefreshCw className={cn('mr-1.5 h-3.5 w-3.5', loading && 'animate-spin')} aria-hidden="true" />
            {t('apm.actions.refresh', 'Refresh')}
          </Button>
        </div>
      }
    />
  )

  if (loading && !overview) {
    return (
      <div className="space-y-4">
        {header}
        <LoadingMessage label={t('apm.loading', 'Loading performance metrics...')} />
      </div>
    )
  }

  if (errorDetail || !overview) {
    return (
      <div className="space-y-4">
        {header}
        <ApmSetupState mode="degraded" errorDetail={errorDetail} onRetry={() => void loadOverview(range)} />
      </div>
    )
  }

  if (!overview.configured) {
    return (
      <div className="space-y-4">
        {header}
        <ApmSetupState mode="unconfigured" onRetry={() => void loadOverview(range)} />
      </div>
    )
  }

  const { health, kpis, completeness, warnings } = overview
  const paused = health.status === 'paused'
  const variants = computeKpiVariants(overview)
  const poolUtilPct =
    kpis.pgPoolUsed !== null && kpis.pgPoolMax !== null && kpis.pgPoolMax > 0
      ? Math.round((kpis.pgPoolUsed / kpis.pgPoolMax) * 100)
      : null
  const healthyReplicas = kpis.replicas.filter((r) => r.healthy).length
  const statusIcon =
    health.status === 'healthy' ? (
      <CheckCircle2 className="h-5 w-5 text-status-success-icon" aria-hidden="true" />
    ) : health.status === 'paused' ? (
      <PauseCircle className="h-5 w-5 text-status-info-icon" aria-hidden="true" />
    ) : health.status === 'critical' || health.status === 'degraded' ? (
      <AlertTriangle className={cn('h-5 w-5', health.status === 'critical' ? 'text-status-error-icon' : 'text-status-warning-icon')} aria-hidden="true" />
    ) : (
      <Activity className="h-5 w-5 text-status-neutral-icon" aria-hidden="true" />
    )

  const badgeLabel = (variant: keyof typeof KPI_TOP_ACCENT) =>
    paused
      ? t('apm.statusBadge.historical', 'Historical')
      : variant === 'error'
        ? t('apm.statusBadge.critical', 'Critical')
        : variant === 'warning'
          ? t('apm.statusBadge.degraded', 'Degraded')
          : variant === 'success'
            ? t('apm.statusBadge.healthy', 'Healthy')
            : t('apm.statusBadge.no_traffic', 'No traffic')

  return (
    <div className="space-y-4">
      {header}

      <section className={cn('rounded-lg border p-4 space-y-3', BANNER_TONE_CLASSES[health.status])}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            {statusIcon}
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-semibold">
                  {t(`apm.status.${health.status}`, health.status)}
                </h2>
                <StatusBadge variant={HEALTH_STATUS_MAP[health.status]} dot>
                  {t(`apm.statusBadge.${health.status}`, health.status)}
                </StatusBadge>
              </div>
              <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                {t('apm.banner.reqPerMin', '{{count}} req/min', { count: formatCompactNumber(health.reqPerMin) })}
                {' · '}
                {t('apm.banner.instances', '{{servers}} web / {{workers}} workers', {
                  servers: String(health.activeInstances.server),
                  workers: String(health.activeInstances.worker),
                })}
                {health.activeInstances.missing > 0 ? ` · ${t('apm.banner.missingInstances', '{{count}} missing', { count: String(health.activeInstances.missing) })}` : ''}
                {health.activeTenants > 1 ? ` · ${t('apm.banner.tenants', '{{count}} active tenants', { count: String(health.activeTenants) })}` : ''}
                {' · '}
                {t('apm.banner.p95', 'p95 {{value}}', { value: formatMs(kpis.p95Ms) })}
                {' · '}
                {t('apm.banner.slo', 'SLO {{value}}', { value: formatPct(kpis.sloCompliancePct, 1) })}
              </p>
            </div>
          </div>
          {health.reasons.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {health.reasons.map((reason) => (
                <StatusBadge key={reason} variant={HEALTH_STATUS_MAP[health.status]}>
                  {t(`apm.reasons.${reason}`, reason)}
                </StatusBadge>
              ))}
            </div>
          ) : null}
        </div>
        <div
          className="grid grid-cols-24 gap-1"
          role="img"
          aria-label={t('apm.banner.uptimeAria', 'Window health history ({{count}} slices)', { count: String(health.windowSlices.length) })}
        >
          {health.windowSlices.map((slice, idx) => (
            <span key={idx} className={cn('h-2 rounded-xs', SLICE_CLASSES[slice])} />
          ))}
        </div>
      </section>

      {!overview.collectionEnabled ? (
        <Alert status="information" style="lighter">
          <span className="font-medium">{t('apm.alerts.pausedTitle', 'Collection is currently paused.')}</span>{' '}
          {t('apm.alerts.pausedDescription', 'Showing historical performance data. Re-enable OM_APM_ENABLED=true to resume live metrics.')}
        </Alert>
      ) : null}
      {warnings.isolationViolation ? (
        <Alert status="error" style="lighter">
          {t('apm.alerts.isolationViolation', 'Monitoring collection is disabled because the configured monitoring database failed the database isolation guard.')}
        </Alert>
      ) : null}
      {warnings.sharedClusterWarning ? (
        <Alert status="warning" style="lighter">
          {t('apm.alerts.sharedCluster', 'Development notice: the monitoring database shares the same PostgreSQL cluster as the main application database. Use a separate server in production.')}
        </Alert>
      ) : null}
      {warnings.clusterIdentityUnverified ? (
        <Alert status="warning" style="lighter">
          {t('apm.alerts.clusterIdentityUnverified', 'PostgreSQL cluster identity could not be verified with the current database role. Grant read access to pg_control_system() or use a distinct APM database name.')}
        </Alert>
      ) : null}
      {completeness.hasLoss ? (
        <Alert status="warning" style="lighter">
          {t('apm.alerts.telemetryLoss', 'Some telemetry samples were dropped or delayed in this window (dropped: {{dropped}}, flush failures: {{failures}}).', {
            dropped: String(completeness.droppedEvents),
            failures: String(completeness.flushFailures),
          })}
        </Alert>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <KpiCard appearance="default" className={KPI_TOP_ACCENT[variants.throughput]} title={t('apm.kpi.throughput', 'Throughput')} value={health.reqPerMin} suffix={t('apm.kpi.throughputUnit', 'req/min')} signal={{ variant: variants.throughput, label: badgeLabel(variants.throughput) }} footer={<span className="text-xs text-muted-foreground tabular-nums">{t('apm.kpi.throughputFooter', '{{count}} total requests', { count: formatCompactNumber(kpis.reqCount) })}</span>} />
        <KpiCard appearance="default" className={KPI_TOP_ACCENT[variants.latency]} title={t('apm.kpi.latency', 'HTTP Latency (p95)')} value={kpis.p95Ms} suffix="ms" formatValue={(v) => String(Math.round(v))} signal={{ variant: variants.latency, label: kpis.lowConfidence ? t('apm.statusBadge.lowConfidence', 'Low confidence') : badgeLabel(variants.latency) }} footer={<div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground tabular-nums">{kpis.p95Ms === null ? <StatusBadge variant="neutral">{badgeLabel(variants.latency)}</StatusBadge> : null}<span>{t('apm.kpi.latencyFooter', 'p50 {{p50}} · p99 {{p99}} · {{samples}} samples', { p50: formatMs(kpis.p50Ms), p99: formatMs(kpis.p99Ms), samples: formatCompactNumber(kpis.sampleCount) })}</span></div>} />
        <KpiCard appearance="default" className={KPI_TOP_ACCENT[variants.errors]} title={t('apm.kpi.errors', 'Server Errors (5xx)')} value={kpis.err5xxRate} suffix="%" formatValue={(v) => v.toFixed(2)} signal={{ variant: variants.errors, label: badgeLabel(variants.errors) }} footer={<span className="text-xs text-muted-foreground tabular-nums">{t('apm.kpi.errorsFooter', '{{conflicts}} HTTP 409 conflicts', { conflicts: formatCompactNumber(kpis.conflict409Count) })}</span>} />
        <KpiCard appearance="default" className={KPI_TOP_ACCENT[variants.slo]} title={t('apm.kpi.slo', 'SLO Compliance')} value={kpis.sloCompliancePct} suffix="%" formatValue={(v) => v.toFixed(1)} signal={{ variant: variants.slo, label: badgeLabel(variants.slo) }} footer={<div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground tabular-nums">{kpis.sloCompliancePct === null ? <StatusBadge variant="neutral">{badgeLabel(variants.slo)}</StatusBadge> : null}<span>{t('apm.kpi.sloFooter', 'Target >= {{targetPct}}% (<= {{targetMs}} ms) · Apdex {{apdex}}', { targetPct: String(kpis.sloTargetPct), targetMs: String(kpis.sloTargetMs), apdex: kpis.apdex !== null ? kpis.apdex.toFixed(2) : '--' })}</span></div>} />
        <KpiCard appearance="default" className={KPI_TOP_ACCENT[variants.pgPool]} title={t('apm.kpi.pgPool', 'DB Pool & Replicas')} value={poolUtilPct} suffix="%" signal={{ variant: variants.pgPool, label: badgeLabel(variants.pgPool) }} footer={<div className="space-y-1 text-xs text-muted-foreground tabular-nums">{poolUtilPct === null ? <StatusBadge variant="neutral">{badgeLabel(variants.pgPool)}</StatusBadge> : null}<div>{t('apm.kpi.pgPoolFooter', '{{used}}/{{max}} used · {{pending}} waiting', { used: formatCompactNumber(kpis.pgPoolUsed), max: formatCompactNumber(kpis.pgPoolMax), pending: String(kpis.pgPoolPending ?? 0) })}</div>{kpis.replicas.length > 0 ? <div>{t('apm.kpi.pgPoolReplicas', '{{healthy}}/{{total}} replicas healthy', { healthy: String(healthyReplicas), total: String(kpis.replicas.length) })}</div> : null}</div>} />
        <KpiCard appearance="default" className={KPI_TOP_ACCENT[variants.runtime]} title={t('apm.kpi.runtime', 'Event Loop & Heap')} value={kpis.eventLoopExcessP99Ms} suffix={t('apm.kpi.runtimeUnit', 'ms loop lag (p99)')} formatValue={(v) => String(Math.round(v))} signal={{ variant: variants.runtime, label: badgeLabel(variants.runtime) }} footer={<div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground tabular-nums">{kpis.eventLoopExcessP99Ms === null ? <StatusBadge variant="neutral">{badgeLabel(variants.runtime)}</StatusBadge> : null}<span>{t('apm.kpi.runtimeFooter', 'Heap {{heap}} · CPU {{cpu}}', { heap: formatMb(kpis.heapUsedMb), cpu: formatPct(kpis.cpuPct, 1) })}</span></div>} />
        <KpiCard appearance="default" className={KPI_TOP_ACCENT[variants.cache]} title={t('apm.kpi.cache', 'Cache Hit Ratio')} value={kpis.cacheHitRatio !== null ? Math.round(kpis.cacheHitRatio * 1000) / 10 : null} suffix="%" formatValue={(v) => formatRatioPct(v / 100).replace('%', '')} signal={{ variant: variants.cache, label: badgeLabel(variants.cache) }} footer={<div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">{kpis.cacheHitRatio === null ? <StatusBadge variant="neutral">{badgeLabel(variants.cache)}</StatusBadge> : null}<span>{kpis.cacheFallbackActive ? t('apm.kpi.cacheFallback', 'Fallback active') : t('apm.kpi.cacheHealthy', 'Primary cache active')}</span></div>} />
        <KpiCard appearance="default" className={KPI_TOP_ACCENT[variants.queues]} title={t('apm.kpi.queues', 'Queue Wait (p95)')} value={kpis.queueWaitP95Ms} suffix="ms" formatValue={(v) => String(Math.round(v))} signal={{ variant: variants.queues, label: badgeLabel(variants.queues) }} footer={<div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground tabular-nums"><span>{t('apm.kpi.queuesFooter', '{{jobs}} jobs · {{failedRate}} failed', { jobs: formatCompactNumber(kpis.queueJobs), failedRate: formatPct(kpis.queueFailedRate, 1) })}</span>{kpis.queueStatusHref ? <Link href={kpis.queueStatusHref} className="text-primary underline-offset-4 hover:underline">{t('apm.actions.openQueuesStatus', 'Open queues status')}</Link> : null}</div>} />
      </div>

      <ApmChartsSection range={range} sloTargetMs={kpis.sloTargetMs} paused={paused} latencySeries={overview.latencySeries} trafficSeries={overview.trafficSeries} runtimeSeries={overview.runtimeSeries} />
      <ApmTablesSection paused={paused} critical5xxPct={kpis.critical5xxPct} instances={overview.instances} replicas={kpis.replicas} topEndpoints={overview.topEndpoints} tenantHealth={overview.tenantHealth} />
    </div>
  )
}

export default ApmDashboardClient
