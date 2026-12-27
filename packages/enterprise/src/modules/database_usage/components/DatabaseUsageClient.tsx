"use client"

import * as React from 'react'
import dynamic from 'next/dynamic'
import { Button } from '@open-mercato/ui/primitives/button'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { EntityDetailDrawer } from './EntityDetailDrawer'
import { UsageKpiSummary } from './UsageKpiSummary'
import { UsagePageHeader } from './UsagePageHeader'
import { UsageRankingTable } from './UsageRankingTable'
import { UsageStatusBanners } from './UsageStatusBanners'
import { UsageToolbar } from './UsageToolbar'
import type {
  DatabaseUsageMetric,
  DatabaseUsageOverviewDto,
  DatabaseUsageRefreshDto,
  DatabaseUsageViewMode,
} from './types'

function TreemapLoadingFallback() {
  const t = useT()
  return (
    <div className="flex h-80 items-center justify-center rounded-lg border border-border bg-muted/20">
      <LoadingMessage label={t('database_usage.treemap.loading', 'Loading treemap...')} />
    </div>
  )
}

const LazyUsageTreemap = dynamic(() => import('./UsageTreemap'), {
  ssr: false,
  loading: () => <TreemapLoadingFallback />,
})

export default function DatabaseUsageClient() {
  const t = useT()
  const { runMutation } = useGuardedMutation<{ action: string }>({
    contextId: 'enterprise.database-usage',
  })

  const [metric, setMetric] = React.useState<DatabaseUsageMetric>('size')
  const [viewMode, setViewMode] = React.useState<DatabaseUsageViewMode>('treemap')
  const [moduleFilter, setModuleFilter] = React.useState('')
  const [searchInput, setSearchInput] = React.useState('')
  const [debouncedQuery, setDebouncedQuery] = React.useState('')
  const [page, setPage] = React.useState(1)
  const [snapshot, setSnapshot] = React.useState<DatabaseUsageOverviewDto | null>(null)
  const overview = snapshot?.metric === metric ? snapshot : null
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [overviewRevision, setOverviewRevision] = React.useState(0)
  const [refreshing, setRefreshing] = React.useState(false)
  const [refreshNotice, setRefreshNotice] = React.useState<string | null>(null)
  const [refreshError, setRefreshError] = React.useState<string | null>(null)
  const [liveAnnouncement, setLiveAnnouncement] = React.useState('')
  const [selectedEntityId, setSelectedEntityId] = React.useState<string | null>(null)
  const triggerRef = React.useRef<HTMLElement | null>(null)
  const tableRegionRef = React.useRef<HTMLDivElement | null>(null)
  const requestSeqRef = React.useRef(0)

  React.useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(searchInput.trim())
      setPage(1)
    }, 180)
    return () => clearTimeout(timer)
  }, [searchInput])

  const loadOverview = React.useCallback(
    async () => {
      const seq = ++requestSeqRef.current
      setLoading(true)
      setError(null)
      const params = new URLSearchParams({ metric, page: String(page), pageSize: '50' })
      if (moduleFilter) params.set('module', moduleFilter)
      if (debouncedQuery) params.set('q', debouncedQuery)

      try {
        const res = await apiCall<DatabaseUsageOverviewDto>(
          `/api/database_usage/overview?${params.toString()}`,
        )
        if (seq !== requestSeqRef.current) return
        if (!res.ok || !res.result || res.result.metric !== metric) {
          if (res.status === 401 || res.status === 403) {
            setSnapshot(null)
            setSelectedEntityId(null)
            setError(t('database_usage.errors.forbidden', 'Installation superadmin privileges are required to view database usage.'))
          } else {
            setError(t('database_usage.errors.unavailable', 'Database usage snapshot is currently unavailable. Try refreshing shortly.'))
          }
          return
        }
        setSnapshot(res.result)
      } catch {
        if (seq !== requestSeqRef.current) return
        setError(t('database_usage.errors.unavailable', 'Database usage snapshot is currently unavailable. Try refreshing shortly.'))
      } finally {
        if (seq === requestSeqRef.current) setLoading(false)
      }
    },
    [debouncedQuery, metric, moduleFilter, page, t],
  )

  React.useEffect(() => {
    void loadOverview()
  }, [loadOverview, overviewRevision])

  const handleMetricChange = (nextMetric: DatabaseUsageMetric) => {
    if (nextMetric === metric) return
    setMetric(nextMetric)
    setPage(1)
    setLiveAnnouncement(
      nextMetric === 'size'
        ? t('database_usage.announce.metricSize', 'Entities ranked by allocated disk size.')
        : t('database_usage.announce.metricRecords', 'Entities ranked by estimated live records.'),
    )
  }

  const handleModuleChange = (nextModule: string) => {
    setModuleFilter(nextModule)
    setPage(1)
  }

  const handleClearFilters = () => {
    setModuleFilter('')
    setSearchInput('')
    setDebouncedQuery('')
    setPage(1)
  }

  const handleSelectEntity = React.useCallback(
    (entityId: string, trigger: HTMLElement | null) => {
      triggerRef.current = trigger
      setSelectedEntityId(entityId)
    },
    [],
  )

  const handleInspectOther = React.useCallback(() => {
    setViewMode('table')
    tableRegionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }, [])

  const handleRefresh = async () => {
    setRefreshing(true)
    setRefreshError(null)
    setRefreshNotice(null)
    try {
      await runMutation({
        operation: async () => {
          const res = await apiCall<DatabaseUsageRefreshDto & { code?: string; retryAfterSeconds?: number }>(
            '/api/database_usage/refresh',
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({}),
            },
          )
          if (res.status === 401 || res.status === 403) {
            setSnapshot(null)
            setSelectedEntityId(null)
            setError(t('database_usage.errors.forbidden', 'Installation superadmin privileges are required to view database usage.'))
            return
          }
          if (res.status === 429) {
            const notice =
              res.result?.code === 'refresh_disabled'
                ? t('database_usage.refresh.disabled', 'Manual refresh is disabled without shared cross-replica coordination; cached snapshots refresh automatically.')
                : t('database_usage.refresh.cooldown', 'Snapshot was recently refreshed. Try again in {seconds}s.', {
                    seconds: res.result?.retryAfterSeconds ?? 60,
                  })
            setRefreshNotice(notice)
            setLiveAnnouncement(notice)
            return
          }
          if (!res.ok) {
            const msg = t('database_usage.refresh.failed', 'Live refresh could not complete. Showing last-good data if available.')
            setRefreshError(msg)
            setLiveAnnouncement(msg)
            return
          }
          const doneMsg =
            res.result?.freshness === 'stale'
              ? t('database_usage.refresh.staleFallback', 'Live collection failed; showing the last-good cached snapshot.')
              : t('database_usage.refresh.succeeded', 'Database usage snapshot refreshed.')
          setRefreshNotice(doneMsg)
          setLiveAnnouncement(doneMsg)
          setOverviewRevision((revision) => revision + 1)
        },
        context: { action: 'refresh' },
      })
    } catch {
      setRefreshError(t('database_usage.refresh.failed', 'Live refresh could not complete.'))
    } finally {
      setRefreshing(false)
    }
  }

  const orderedModuleIds = React.useMemo(
    () => (overview?.modules ?? []).map((mod) => mod.id),
    [overview?.modules],
  )
  const activeModuleSummary = React.useMemo(
    () => overview?.modules.find((mod) => mod.id === moduleFilter) ?? null,
    [overview?.modules, moduleFilter],
  )
  const hasActiveFilters = Boolean(moduleFilter || debouncedQuery)

  return (
    <div className="flex flex-col gap-5">
      <div className="sr-only" role="status" aria-live="polite">
        {overview ? liveAnnouncement : null}
      </div>

      <UsagePageHeader
        collectedAt={overview?.collectedAt ?? null}
        refreshing={refreshing}
        onRefresh={handleRefresh}
      />

      {overview ? (
        <UsageStatusBanners overview={overview} loadError={error} refreshNotice={refreshNotice} refreshError={refreshError} />
      ) : null}

      {loading && !overview ? (
        <LoadingMessage label={t('database_usage.loading', 'Loading database usage snapshot...')} />
      ) : error && !overview ? (
        <div className="flex flex-col gap-3">
          <ErrorMessage label={error} />
          <div>
            <Button type="button" variant="outline" size="sm" onClick={() => void loadOverview()}>
              {t('database_usage.actions.retry', 'Retry')}
            </Button>
          </div>
        </div>
      ) : overview ? (
        <>
          <UsageKpiSummary overview={overview} />

          <section className="flex flex-col gap-4 rounded-xl border border-border bg-card p-4">
            <UsageToolbar
              metric={metric}
              viewMode={viewMode}
              moduleFilter={moduleFilter}
              searchInput={searchInput}
              modules={overview.modules}
              activeModuleSummary={activeModuleSummary}
              hasActiveFilters={hasActiveFilters}
              onMetricChange={handleMetricChange}
              onViewModeChange={setViewMode}
              onModuleChange={handleModuleChange}
              onSearchChange={setSearchInput}
              onClearFilters={handleClearFilters}
            />

            {viewMode === 'treemap' ? (
              <LazyUsageTreemap
                tiles={overview.treemap.tiles}
                metric={metric}
                activeModuleId={moduleFilter}
                orderedModuleIds={orderedModuleIds}
                onSelectEntity={handleSelectEntity}
                onSelectModule={handleModuleChange}
                onInspectOther={handleInspectOther}
              />
            ) : null}
          </section>

          <div ref={tableRegionRef}>
            <UsageRankingTable
              items={overview.items}
              metric={metric}
              page={overview.pagination.page}
              pageSize={overview.pagination.pageSize}
              total={overview.pagination.total}
              totalPages={overview.pagination.totalPages}
              loading={loading}
              hasActiveFilters={hasActiveFilters}
              onPageChange={setPage}
              onSelectEntity={handleSelectEntity}
              onSelectModule={handleModuleChange}
              onClearFilters={handleClearFilters}
            />
          </div>
        </>
      ) : null}

      <EntityDetailDrawer
        entityId={selectedEntityId}
        triggerRef={triggerRef}
        onClose={() => setSelectedEntityId(null)}
      />
    </div>
  )
}
