"use client"

import * as React from 'react'
import { AlertTriangle, CheckCircle2, PauseCircle, ShieldAlert, X } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { ComposedSeriesChart, KpiCard } from '@open-mercato/ui/backend/charts'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import type { ApmRateLimitsResponse } from '../lib/rateLimitHealth'
import type { ApmRange, ApmRateLimitsFilters } from '../lib/storage/types'
import { ApmRateLimitTablesSection } from './ApmRateLimitTablesSection'
import { ApmSetupState } from './ApmSetupState'
import { formatBucketTime, formatCompactNumber, KPI_TOP_ACCENT } from './apmFormatters'
import {
  buildRateLimitsApiUrl,
  computeRateLimitKpiVariants,
  formatSpikeMultiplier,
  hasActiveRateLimitFilters,
  RL_BANNER_TONE_CLASSES,
  RL_PATTERN_VARIANT_MAP,
  RL_STATUS_MAP,
} from './apmRateLimitFormatters'

export type ApmRateLimitsSectionProps = {
  range: ApmRange
  refreshToken: number
}

export function ApmRateLimitsSection({ range, refreshToken }: ApmRateLimitsSectionProps) {
  const t = useT()
  const [filters, setFilters] = React.useState<ApmRateLimitsFilters>({})
  const [data, setData] = React.useState<ApmRateLimitsResponse | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [errorDetail, setErrorDetail] = React.useState<string | null>(null)
  const abortRef = React.useRef<AbortController | null>(null)

  const loadData = React.useCallback(async () => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    setLoading(true)
    setErrorDetail(null)
    try {
      const res = await apiCall<ApmRateLimitsResponse & { error?: string; detail?: string }>(
        buildRateLimitsApiUrl(range, filters),
        { signal: controller.signal },
      )
      if (controller.signal.aborted) return
      if (!res.ok || !res.result) {
        setData(null)
        setErrorDetail(
          res.result?.detail
            ?? res.result?.error
            ?? t('apm.rateLimits.errors.loadFailed', 'Failed to load rate-limit overruns.'),
        )
        return
      }
      setData(res.result)
    } catch {
      if (!controller.signal.aborted) {
        setData(null)
        setErrorDetail(
          t('apm.rateLimits.errors.unavailable', 'Rate-limit telemetry storage is temporarily unreachable.'),
        )
      }
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false)
      }
    }
  }, [filters, range, t])

  React.useEffect(() => {
    void loadData()
    return () => {
      abortRef.current?.abort()
    }
  }, [loadData, refreshToken])

  const applyFilter = React.useCallback((patch: Partial<ApmRateLimitsFilters>) => {
    setFilters((prev) => ({ ...prev, ...patch }))
  }, [])

  const clearFilters = React.useCallback(() => {
    setFilters({})
  }, [])

  const chartData = React.useMemo(
    () =>
      (data?.series ?? []).map((pt) => ({
        label: formatBucketTime(pt.bucketTs, range),
        limited429: pt.limited429,
        failClosed503: pt.failClosed503,
        estimatedDistinctClients: pt.estimatedDistinctClients,
      })),
    [data?.series, range],
  )

  if (loading && !data) {
    return <LoadingMessage label={t('apm.rateLimits.loading', 'Loading rate-limit telemetry...')} />
  }

  if (errorDetail || !data) {
    return (
      <ErrorMessage
        label={t('apm.rateLimits.errors.loadFailed', 'Failed to load rate-limit overruns.')}
        description={errorDetail ?? undefined}
        action={
          <Button type="button" variant="outline" size="sm" onClick={() => void loadData()}>
            {t('apm.actions.retry', 'Retry')}
          </Button>
        }
      />
    )
  }

  if (!data.configured) {
    return <ApmSetupState mode="unconfigured" onRetry={() => void loadData()} />
  }

  if (!data.schemaReady) {
    return (
      <Alert status="information" style="lighter">
        <span className="font-medium">
          {t('apm.rateLimits.migrationPending.title', 'Rate-limit schema migration pending.')}
        </span>{' '}
        {t(
          'apm.rateLimits.migrationPending.description',
          'Run `yarn mercato apm migrate` (or enable OM_APM_AUTO_MIGRATE=true) to apply external APM migration 002_rate_limit_overruns.',
        )}
      </Alert>
    )
  }

  const { status, kpis, completeness } = data
  const variants = computeRateLimitKpiVariants(data)
  const filtersActive = hasActiveRateLimitFilters(filters)
  const hasAnyOverruns =
    kpis.total429 > 0 || kpis.totalFailClosed503 > 0 || kpis.totalFailOpenDegraded > 0

  const statusIcon =
    status.level === 'under_attack' ? (
      <ShieldAlert className="h-5 w-5 text-status-error-icon" aria-hidden="true" />
    ) : status.level === 'elevated' ? (
      <AlertTriangle className="h-5 w-5 text-status-warning-icon" aria-hidden="true" />
    ) : status.level === 'paused' ? (
      <PauseCircle className="h-5 w-5 text-status-info-icon" aria-hidden="true" />
    ) : (
      <CheckCircle2 className="h-5 w-5 text-status-success-icon" aria-hidden="true" />
    )

  return (
    <div className="space-y-4">
      <section className={cn('rounded-lg border p-4 space-y-3', RL_BANNER_TONE_CLASSES[status.level])}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            {statusIcon}
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-semibold">
                  {t(`apm.rateLimits.status.${status.level}`, status.level)}
                </h2>
                <StatusBadge variant={RL_STATUS_MAP[status.level]} dot>
                  {t(`apm.rateLimits.statusBadge.${status.level}`, status.level)}
                </StatusBadge>
              </div>
              <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                {t('apm.rateLimits.banner.velocity', '{{rate}}/min (5m) · baseline {{baseline}}/min · spike {{spike}}', {
                  rate: formatCompactNumber(status.recent5mRatePerMin),
                  baseline: formatCompactNumber(status.baselineRatePerMin),
                  spike: formatSpikeMultiplier(status.spikeMultiplier),
                })}
              </p>
            </div>
          </div>
          {status.patterns.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {status.patterns.map((pattern) => (
                <StatusBadge key={pattern} variant={RL_PATTERN_VARIANT_MAP[pattern]}>
                  {t(`apm.rateLimits.patterns.${pattern}`, pattern)}
                </StatusBadge>
              ))}
            </div>
          ) : null}
        </div>
        {filtersActive ? (
          <div className="flex flex-wrap items-center gap-2 pt-1">
            {filters.routeKey ? <StatusBadge variant="info">{t('apm.rateLimits.filter.route', 'Route: {{value}}', { value: filters.routeKey })}</StatusBadge> : null}
            {filters.policyKey ? <StatusBadge variant="info">{t('apm.rateLimits.filter.policy', 'Policy: {{value}}', { value: filters.policyKey })}</StatusBadge> : null}
            {filters.tenantId ? <StatusBadge variant="info">{t('apm.rateLimits.filter.tenant', 'Tenant: {{value}}', { value: filters.tenantId })}</StatusBadge> : null}
            {filters.source ? <StatusBadge variant="info">{t('apm.rateLimits.filter.source', 'Source: {{value}}', { value: filters.source })}</StatusBadge> : null}
            <Button type="button" variant="outline" size="sm" onClick={clearFilters}>
              <X className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
              {t('apm.rateLimits.actions.clearFilters', 'Clear filters')}
            </Button>
          </div>
        ) : null}
      </section>

      {completeness.hasOverflowOrShedding ? (
        <Alert status="information" style="lighter">
          {t(
            'apm.rateLimits.alerts.shedding',
            'High-volume protection active in this window (overflow hits: {{overflow}}, shed rows: {{shed}}, breaker open: {{breaker}}s). Core route/policy totals remain preserved.',
            {
              overflow: String(completeness.rlOverflowHits),
              shed: String(completeness.rlShedRows),
              breaker: String(completeness.breakerOpenSeconds),
            },
          )}
        </Alert>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <KpiCard appearance="default" className={KPI_TOP_ACCENT[variants.blocked429]} title={t('apm.rateLimits.kpi.blocked429', 'Blocked (429)')} value={kpis.total429} formatValue={(v) => formatCompactNumber(v)} signal={{ variant: variants.blocked429, label: t(`apm.rateLimits.statusBadge.${status.level}`, status.level) }} footer={<span className="text-xs text-muted-foreground tabular-nums">{t('apm.rateLimits.kpi.blockedFooter', 'Peak {{peak}}/min', { peak: formatCompactNumber(kpis.peakBucketRatePerMin) })}</span>} />
        <KpiCard appearance="default" className={KPI_TOP_ACCENT[variants.failClosed503]} title={t('apm.rateLimits.kpi.failClosed503', 'Fail-Closed (503)')} value={kpis.totalFailClosed503} formatValue={(v) => formatCompactNumber(v)} signal={{ variant: variants.failClosed503, label: status.level === 'paused' ? t('apm.statusBadge.historical', 'Historical') : kpis.totalFailClosed503 > 0 ? t('apm.statusBadge.critical', 'Critical') : t('apm.statusBadge.healthy', 'Healthy') }} footer={<span className="text-xs text-muted-foreground">{t('apm.rateLimits.kpi.failClosedFooter', 'Rate-limit backing store outages')}</span>} />
        <KpiCard appearance="default" className={KPI_TOP_ACCENT[variants.currentRate]} title={t('apm.rateLimits.kpi.currentRate', 'Current Rate (/min)')} value={status.recent5mRatePerMin} suffix={t('apm.rateLimits.kpi.rateUnit', '/min')} signal={{ variant: variants.currentRate, label: formatSpikeMultiplier(status.spikeMultiplier) }} footer={<span className="text-xs text-muted-foreground tabular-nums">{t('apm.rateLimits.kpi.rateFooter', 'Window avg {{avg}}/min', { avg: formatCompactNumber(kpis.overrunsPerMin) })}</span>} />
        <KpiCard appearance="default" className={KPI_TOP_ACCENT[variants.distinctClients]} title={t('apm.rateLimits.kpi.distinctClients', 'Est. Distinct Clients')} value={kpis.estimatedDistinctClients} formatValue={(v) => formatCompactNumber(v)} signal={{ variant: variants.distinctClients, label: t('apm.rateLimits.kpi.hllBadge', 'HLL') }} footer={<span className="text-xs text-muted-foreground">{t('apm.rateLimits.kpi.hllFooter', 'Approximate HyperLogLog estimate (no raw IPs)')}</span>} />
        <KpiCard appearance="default" className={KPI_TOP_ACCENT[variants.affectedRoutes]} title={t('apm.rateLimits.kpi.affectedRoutes', 'Affected Routes')} value={kpis.affectedRoutesCount} signal={{ variant: variants.affectedRoutes, label: t('apm.rateLimits.kpi.policiesCount', '{{count}} policies', { count: String(data.topPolicies.length) }) }} footer={<span className="text-xs text-muted-foreground">{t('apm.rateLimits.kpi.routesFooter', 'Unique endpoints hitting limits')}</span>} />
        {kpis.totalFailOpenDegraded > 0 ? (
          <KpiCard appearance="default" className={KPI_TOP_ACCENT[variants.sixthCard]} title={t('apm.rateLimits.kpi.failOpenDegraded', 'Fail-Open Degraded')} value={kpis.totalFailOpenDegraded} formatValue={(v) => formatCompactNumber(v)} signal={{ variant: variants.sixthCard, label: status.level === 'paused' ? t('apm.statusBadge.historical', 'Historical') : t('apm.statusBadge.degraded', 'Degraded') }} footer={<span className="text-xs text-muted-foreground">{t('apm.rateLimits.kpi.failOpenFooter', 'Store errors passed through fail-open')}</span>} />
        ) : (
          <KpiCard appearance="default" className={KPI_TOP_ACCENT[variants.sixthCard]} title={t('apm.rateLimits.kpi.affectedTenants', 'Affected Tenants')} value={data.byTenant.hidden ? null : kpis.affectedTenantsCount} signal={data.byTenant.hidden ? undefined : { variant: variants.sixthCard, label: status.level === 'paused' ? t('apm.statusBadge.historical', 'Historical') : t('apm.rateLimits.kpi.multiTenantBadge', 'Multi-tenant') }} footer={data.byTenant.hidden ? <div className="flex flex-wrap items-center gap-1.5"><StatusBadge variant="neutral">{t('apm.rateLimits.kpi.hiddenBadge', 'Hidden')}</StatusBadge><span className="text-xs text-muted-foreground">{t('apm.rateLimits.kpi.tenantsHiddenFooter', 'Single-tenant or attribution disabled')}</span></div> : <span className="text-xs text-muted-foreground">{t('apm.rateLimits.kpi.tenantsFooter', 'Tenants with rate-limited requests')}</span>} />
        )}
      </div>

      {!hasAnyOverruns ? (
        <EmptyState
          variant="outlined"
          title={t('apm.rateLimits.empty.title', 'No rate-limit overruns recorded')}
          description={t(
            'apm.rateLimits.empty.description',
            'Traffic remained within configured rate limits for the selected window.',
          )}
        />
      ) : (
        <>
          <section className="rounded-lg border bg-card p-4">
            <div className="mb-3">
              <h2 className="text-base font-medium text-card-foreground">
                {t('apm.rateLimits.chart.title', 'Overruns & Distinct Clients Timeline')}
              </h2>
              <p className="text-xs text-muted-foreground">
                {t(
                  'apm.rateLimits.chart.subtitle',
                  'Blocked 429 and fail-closed 503 counts on left axis; estimated distinct clients on right axis.',
                )}
              </p>
            </div>
            <ComposedSeriesChart
              bare
              data={chartData}
              index="label"
              heightClassName="h-60"
              animate={false}
              rightAxisMinMax={10}
              emptyMessage={t('apm.charts.empty', 'No series data recorded for this window.')}
              leftAxisFormatter={(val) => formatCompactNumber(val)}
              rightAxisFormatter={(val) => formatCompactNumber(val)}
              series={[
                { key: 'limited429', label: t('apm.rateLimits.chart.series429', '429 Blocked'), type: 'area', color: 'amber', yAxisId: 'left' },
                { key: 'failClosed503', label: t('apm.rateLimits.chart.series503', '503 Fail-Closed'), type: 'line', color: 'rose', yAxisId: 'left' },
                { key: 'estimatedDistinctClients', label: t('apm.rateLimits.chart.seriesClients', 'Est. Distinct Clients'), type: 'line', color: 'blue', yAxisId: 'right' },
              ]}
            />
          </section>

          <ApmRateLimitTablesSection
            offendersFilterScope={data.offendersFilterScope}
            topOffenders={data.topOffenders}
            topRoutes={data.topRoutes}
            byTenant={data.byTenant}
            onApplyFilter={applyFilter}
          />
        </>
      )}
    </div>
  )
}

export default ApmRateLimitsSection
