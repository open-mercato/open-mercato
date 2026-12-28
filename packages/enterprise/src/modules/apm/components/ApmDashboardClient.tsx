"use client"

import * as React from 'react'
import dynamic from 'next/dynamic'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { RefreshCw } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { PageHeader } from '@open-mercato/ui/backend/Page'
import { LoadingMessage } from '@open-mercato/ui/backend/detail'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import type { ApmOverviewResponse } from '../lib/health'
import type { ApmRange } from '../lib/storage/types'
import { ApmOverviewPanel } from './ApmOverviewPanel'
import { ApmSetupState } from './ApmSetupState'
import { APM_RANGES, formatCompactNumber } from './apmFormatters'
import { formatSpikeMultiplier, RL_PATTERN_VARIANT_MAP, RL_STATUS_MAP } from './apmRateLimitFormatters'

type ApmTab = 'overview' | 'rate-limits'

function ApmRateLimitsLoading() {
  const t = useT()
  return <LoadingMessage label={t('apm.rateLimits.loading', 'Loading rate-limit telemetry...')} />
}

const ApmRateLimitsSection = dynamic(() => import('./ApmRateLimitsSection'), {
  ssr: false,
  loading: () => <ApmRateLimitsLoading />,
})

export function ApmDashboardClient() {
  const t = useT()
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const activeTab: ApmTab = searchParams.get('tab') === 'rate-limits' ? 'rate-limits' : 'overview'

  const [range, setRange] = React.useState<ApmRange>('24h')
  const [refreshToken, setRefreshToken] = React.useState(0)
  const [overview, setOverview] = React.useState<ApmOverviewResponse | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [errorDetail, setErrorDetail] = React.useState<string | null>(null)
  const abortRef = React.useRef<AbortController | null>(null)

  const handleTabChange = React.useCallback(
    (next: string) => {
      const targetTab: ApmTab = next === 'rate-limits' ? 'rate-limits' : 'overview'
      const params = new URLSearchParams(searchParams.toString())
      if (targetTab === 'overview') {
        params.delete('tab')
      } else {
        params.set('tab', targetTab)
      }
      const query = params.toString()
      router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false })
    },
    [pathname, router, searchParams],
  )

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

  const handleRefresh = React.useCallback(() => {
    void loadOverview(range)
    setRefreshToken((prev) => prev + 1)
  }, [loadOverview, range])

  const rlSummary = overview?.rateLimits
  const rlAlertActive = rlSummary?.level === 'elevated' || rlSummary?.level === 'under_attack'

  const header = (
    <PageHeader
      title={t('apm.page.title', 'Performance Monitoring')}
      description={t('apm.page.description', 'Real-time application health, latency SLOs, runtime capacity, and multi-tenant reliability.')}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl
            size="sm"
            value={activeTab}
            onValueChange={handleTabChange}
            aria-label={t('apm.tabs.label', 'Monitoring view')}
          >
            <SegmentedControlItem value="overview">
              {t('apm.tabs.overview', 'Overview')}
            </SegmentedControlItem>
            <SegmentedControlItem value="rate-limits">
              <span className="inline-flex items-center gap-1.5">
                <span>{t('apm.tabs.rateLimits', 'Rate Limits & Attacks')}</span>
                {rlAlertActive && rlSummary ? (
                  <StatusBadge variant={RL_STATUS_MAP[rlSummary.level]} dot>
                    {t(`apm.rateLimits.statusBadge.${rlSummary.level}`, rlSummary.level)}
                  </StatusBadge>
                ) : null}
              </span>
            </SegmentedControlItem>
          </SegmentedControl>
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
          <Button type="button" variant="outline" size="sm" onClick={handleRefresh} disabled={loading}>
            <RefreshCw className={cn('mr-1.5 h-3.5 w-3.5', loading && 'animate-spin')} aria-hidden="true" />
            {t('apm.actions.refresh', 'Refresh')}
          </Button>
        </div>
      }
    />
  )

  if (activeTab === 'rate-limits') {
    return (
      <div className="space-y-4">
        {header}
        <ApmRateLimitsSection range={range} refreshToken={refreshToken} />
      </div>
    )
  }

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
        <ApmSetupState mode="degraded" errorDetail={errorDetail} onRetry={handleRefresh} />
      </div>
    )
  }

  if (!overview.configured) {
    return (
      <div className="space-y-4">
        {header}
        <ApmSetupState mode="unconfigured" onRetry={handleRefresh} />
      </div>
    )
  }

  return (
    <div className="space-y-4">
      {header}
      {rlAlertActive && rlSummary ? (
        <Alert status={rlSummary.level === 'under_attack' ? 'error' : 'warning'} style="lighter">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span>
                <span className="font-medium">
                  {t(`apm.rateLimits.advisory.${rlSummary.level}`, rlSummary.level === 'under_attack' ? 'Active rate-limit attack detected:' : 'Elevated rate-limit activity:')}
                </span>{' '}
                {t('apm.rateLimits.advisory.detail', '{{rate}}/min (5m) · spike {{spike}} · {{total429}} blocked (429)', {
                  rate: formatCompactNumber(rlSummary.recent5mRatePerMin),
                  spike: formatSpikeMultiplier(rlSummary.spikeMultiplier),
                  total429: formatCompactNumber(rlSummary.total429),
                })}
              </span>
              {rlSummary.patterns.map((pattern) => (
                <StatusBadge key={pattern} variant={RL_PATTERN_VARIANT_MAP[pattern]}>
                  {t(`apm.rateLimits.patterns.${pattern}`, pattern)}
                </StatusBadge>
              ))}
            </div>
            <Button type="button" variant="outline" size="sm" onClick={() => handleTabChange('rate-limits')}>
              {t('apm.rateLimits.actions.inspectTab', 'Inspect Rate Limits')}
            </Button>
          </div>
        </Alert>
      ) : null}
      <ApmOverviewPanel range={range} overview={overview} />
    </div>
  )
}

export default ApmDashboardClient
