"use client"

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { ArrowLeftRight } from 'lucide-react'
import { LineChart } from '@open-mercato/ui/backend/charts'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { Button } from '@open-mercato/ui/primitives/button'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { Label } from '@open-mercato/ui/primitives/label'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@open-mercato/ui/primitives/table'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { formatDateTime } from '../../../../components/types'
import { evalSuiteOutcomeVariant, formatPassScore } from '../../../../components/evalRunTypes'
import {
  AgentVersionsLabel,
  DeltaPoints,
  compareRunsHref,
  formatEvalRunOptionLabel,
  shortDatasetKey,
  type EvalTrend,
  type EvalTrendPoint,
} from '../../../../components/evalRegression'
import { summarizeEvalTrendVersions } from '../../../../lib/eval/regression/trendSummary'

const TREND_LIMIT = 50
const ALL_DATASETS = '__all__'
const UNPINNED_DATASET = '__unpinned__'

export type EvalRegressionSectionProps = {
  agentId: string
  active: boolean
  reloadToken?: number
}

export default function EvalRegressionSection({ agentId, active, reloadToken = 0 }: EvalRegressionSectionProps) {
  const t = useT()
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()
  const router = useRouter()
  const scopeVersion = useOrganizationScopeVersion()
  const lastScopeVersionRef = React.useRef(scopeVersion)
  const [trend, setTrend] = React.useState<EvalTrend | null>(null)
  const [isLoading, setIsLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [dataset, setDataset] = React.useState<string>(ALL_DATASETS)
  const [baseRunId, setBaseRunId] = React.useState<string>('')
  const [headRunId, setHeadRunId] = React.useState<string>('')

  React.useEffect(() => {
    const scopeChanged = lastScopeVersionRef.current !== scopeVersion
    lastScopeVersionRef.current = scopeVersion
    if (scopeChanged) {
      setTrend(null)
      setDataset(ALL_DATASETS)
      setBaseRunId('')
      setHeadRunId('')
    }
    if (!active) return
    let cancelled = false
    setIsLoading(true)
    setError(null)
    const params = new URLSearchParams({ agentDefinitionId: agentId, limit: String(TREND_LIMIT) })
    void apiCall<EvalTrend>(`/api/agent_orchestrator/eval-runs/trend?${params.toString()}`)
      .then((call) => {
        if (cancelled) return
        if (!call.ok || !call.result) {
          setTrend(null)
          setError(t('agent_orchestrator.evalRegression.trend.error'))
          return
        }
        setTrend(call.result)
      })
      .catch(() => {
        if (!cancelled) {
          setTrend(null)
          setError(t('agent_orchestrator.evalRegression.trend.error'))
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [active, agentId, reloadToken, t, scopeVersion])

  const datasets = React.useMemo(() => {
    const keys = new Set<string>()
    for (const point of trend?.points ?? []) keys.add(point.datasetKey ?? UNPINNED_DATASET)
    return Array.from(keys)
  }, [trend])

  React.useEffect(() => {
    if (dataset !== ALL_DATASETS && !datasets.includes(dataset)) {
      setDataset(ALL_DATASETS)
    }
  }, [dataset, datasets])

  const points = React.useMemo(() => {
    const all = trend?.points ?? []
    if (dataset === ALL_DATASETS) return all
    return all.filter((point) => (point.datasetKey ?? UNPINNED_DATASET) === dataset)
  }, [trend, dataset])

  const versions = React.useMemo(() => {
    if (!trend) return []
    if (dataset === ALL_DATASETS) return trend.versions
    return summarizeEvalTrendVersions(points)
  }, [trend, dataset, points])

  const chartData = React.useMemo(
    () =>
      points.map((point) => ({
        run: `${formatDateTime(point.createdAt, locale, dateLocaleSettings) ?? point.createdAt} · ${
          point.agentVersions.map((version) => version ?? '?').join(', ') || '—'
        }`,
        passScore: point.passScore === null ? null : Math.round(point.passScore * 100),
      })),
    [points, locale, dateLocaleSettings],
  )

  const recent = React.useMemo(() => [...points].reverse(), [points])

  React.useEffect(() => {
    if (recent.length < 2) {
      setBaseRunId('')
      setHeadRunId('')
      return
    }
    const ids = new Set(recent.map((point) => point.suiteRunId))
    const nextHead = headRunId && ids.has(headRunId) ? headRunId : recent[0].suiteRunId
    const headPoint = recent.find((point) => point.suiteRunId === nextHead) ?? recent[0]
    let nextBase = baseRunId && ids.has(baseRunId) && baseRunId !== nextHead ? baseRunId : ''
    if (!nextBase) {
      if (headPoint.previousSuiteRunId && ids.has(headPoint.previousSuiteRunId) && headPoint.previousSuiteRunId !== nextHead) {
        nextBase = headPoint.previousSuiteRunId
      } else {
        nextBase = recent.find((point) => point.suiteRunId !== nextHead)?.suiteRunId ?? ''
      }
    }
    if (nextHead !== headRunId) setHeadRunId(nextHead)
    if (nextBase !== baseRunId) setBaseRunId(nextBase)
  }, [recent, baseRunId, headRunId])

  const runOptionLabel = React.useCallback(
    (point: EvalTrendPoint) =>
      formatEvalRunOptionLabel(
        {
          id: point.suiteRunId,
          agentVersions: point.agentVersions,
          createdAt: point.createdAt,
          datasetKey: point.datasetKey,
          passScore: point.passScore,
        },
        {
          locale,
          dateLocaleSettings,
          unknownVersionLabel: t('agent_orchestrator.evalRegression.version.unknown'),
          noVersionLabel: t('agent_orchestrator.evalRegression.version.none'),
          unpinnedDatasetLabel: t('agent_orchestrator.evalRegression.dataset.unpinned'),
        },
      ),
    [locale, dateLocaleSettings, t],
  )

  const canCompareSelected = Boolean(baseRunId && headRunId && baseRunId !== headRunId)

  const handleSwapRuns = React.useCallback(() => {
    if (!canCompareSelected) return
    setBaseRunId(headRunId)
    setHeadRunId(baseRunId)
  }, [baseRunId, headRunId, canCompareSelected])

  const handleCompareSelected = React.useCallback(() => {
    if (!canCompareSelected) return
    router.push(compareRunsHref(baseRunId, headRunId))
  }, [baseRunId, headRunId, canCompareSelected, router])

  if (isLoading && !trend) {
    return <LoadingMessage label={t('agent_orchestrator.evalRegression.title')} />
  }
  if (error) return <ErrorMessage label={error} />
  if (!trend || trend.points.length === 0) {
    return (
      <EmptyState
        title={t('agent_orchestrator.evalRegression.empty.title')}
        description={t('agent_orchestrator.evalRegression.empty.description')}
      />
    )
  }

  const datasetLabel = (key: string) =>
    key === UNPINNED_DATASET ? t('agent_orchestrator.evalRegression.dataset.unpinned') : shortDatasetKey(key) ?? key

  return (
    <div className="space-y-5" data-testid="eval-regression-section">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">{t('agent_orchestrator.evalRegression.description')}</p>
        {datasets.length > 1 ? (
          <Select value={dataset} onValueChange={setDataset}>
            <SelectTrigger
              className="w-64"
              aria-label={t('agent_orchestrator.evalRegression.dataset.label')}
              data-testid="eval-regression-dataset-select"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL_DATASETS}>{t('agent_orchestrator.evalRegression.dataset.all')}</SelectItem>
              {datasets.map((key) => (
                <SelectItem key={key} value={key}>
                  {datasetLabel(key)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
      </div>

      {recent.length >= 2 ? (
        <section
          className="rounded-lg border border-border bg-card p-4"
          data-testid="eval-regression-compare-picker"
        >
          <h3 className="text-sm font-semibold text-foreground">
            {t('agent_orchestrator.evalRegression.compare.pickerTitle')}
          </h3>
          <div className="mt-3 grid gap-3 md:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_auto] md:items-end">
            <div className="min-w-0 space-y-1.5">
              <Label htmlFor="eval-regression-base-select">
                {t('agent_orchestrator.evalRegression.compare.base')}
              </Label>
              <Select value={baseRunId || undefined} onValueChange={setBaseRunId}>
                <SelectTrigger
                  id="eval-regression-base-select"
                  className="w-full"
                  data-testid="eval-regression-compare-base"
                >
                  <SelectValue placeholder={t('agent_orchestrator.evalRegression.compare.basePlaceholder')} />
                </SelectTrigger>
                <SelectContent>
                  {recent.map((point) => (
                    <SelectItem
                      key={point.suiteRunId}
                      value={point.suiteRunId}
                      disabled={point.suiteRunId === headRunId}
                    >
                      {runOptionLabel(point)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex items-end justify-start md:justify-center">
              <Button
                type="button"
                variant="outline"
                size="icon"
                onClick={handleSwapRuns}
                disabled={!canCompareSelected}
                aria-label={t('agent_orchestrator.evalRegression.compare.swap')}
                title={t('agent_orchestrator.evalRegression.compare.swap')}
                data-testid="eval-regression-compare-swap"
              >
                <ArrowLeftRight className="size-4" />
              </Button>
            </div>
            <div className="min-w-0 space-y-1.5">
              <Label htmlFor="eval-regression-head-select">
                {t('agent_orchestrator.evalRegression.compare.head')}
              </Label>
              <Select value={headRunId || undefined} onValueChange={setHeadRunId}>
                <SelectTrigger
                  id="eval-regression-head-select"
                  className="w-full"
                  data-testid="eval-regression-compare-head"
                >
                  <SelectValue placeholder={t('agent_orchestrator.evalRegression.compare.headPlaceholder')} />
                </SelectTrigger>
                <SelectContent>
                  {recent.map((point) => (
                    <SelectItem
                      key={point.suiteRunId}
                      value={point.suiteRunId}
                      disabled={point.suiteRunId === baseRunId}
                    >
                      {runOptionLabel(point)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Button
              type="button"
              onClick={handleCompareSelected}
              disabled={!canCompareSelected}
              data-testid="eval-regression-compare-submit"
            >
              {t('agent_orchestrator.evalRegression.compare.action')}
            </Button>
          </div>
        </section>
      ) : null}

      <div className="rounded-lg border border-border bg-card p-4">
        <LineChart
          title={t('agent_orchestrator.evalRegression.trend.title')}
          data={chartData}
          index="run"
          categories={['passScore']}
          categoryLabels={{ passScore: t('agent_orchestrator.evalRuns.col.passScore') }}
          valueFormatter={(value) => `${value}%`}
          showLegend={false}
          connectNulls={false}
          emptyMessage={t('agent_orchestrator.evalRegression.empty.title')}
        />
        {dataset === ALL_DATASETS && datasets.length > 1 ? (
          <p className="mt-2 text-xs text-status-warning-text">{t('agent_orchestrator.evalRegression.dataset.mixedWarning')}</p>
        ) : null}
      </div>

      <section className="space-y-2" data-testid="eval-regression-versions-section">
        <h3 className="text-sm font-semibold text-foreground">{t('agent_orchestrator.evalRegression.versions.title')}</h3>
        <div className="overflow-x-auto rounded-lg border border-border">
          <Table data-testid="eval-regression-versions-table">
            <TableHeader>
              <TableRow>
                <TableHead>{t('agent_orchestrator.evalRegression.versions.col.version')}</TableHead>
                <TableHead>{t('agent_orchestrator.evalRegression.versions.col.runs')}</TableHead>
                <TableHead>{t('agent_orchestrator.evalRegression.versions.col.latestPass')}</TableHead>
                <TableHead>{t('agent_orchestrator.evalRegression.versions.col.meanPass')}</TableHead>
                <TableHead>{t('agent_orchestrator.evalRegression.versions.col.delta')}</TableHead>
                <TableHead>{t('agent_orchestrator.evalRegression.versions.col.lastSeen')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {versions.map((version) => (
                <TableRow
                  key={version.agentVersion ?? 'unknown'}
                  data-testid={`eval-regression-version-${version.agentVersion ?? 'unknown'}`}
                >
                  <TableCell>
                    <AgentVersionsLabel versions={[version.agentVersion]} />
                  </TableCell>
                  <TableCell className="tabular-nums">{version.runCount}</TableCell>
                  <TableCell>
                    <Link
                      href={`/backend/eval-runs/${encodeURIComponent(version.latestSuiteRunId)}`}
                      className="text-sm font-medium tabular-nums text-foreground underline-offset-2 hover:underline"
                    >
                      {formatPassScore(version.latestPassScore) ?? '—'}
                    </Link>
                  </TableCell>
                  <TableCell className="tabular-nums">{formatPassScore(version.meanPassScore) ?? '—'}</TableCell>
                  <TableCell>
                    {version.previousVersion !== null && version.sameDataset === false ? (
                      <span className="text-xs text-muted-foreground">
                        {t('agent_orchestrator.evalRegression.versions.otherDataset')}
                      </span>
                    ) : (
                      <DeltaPoints value={version.passScoreDelta} />
                    )}
                  </TableCell>
                  <TableCell className="text-sm tabular-nums text-muted-foreground">
                    {formatDateTime(version.lastSeenAt, locale, dateLocaleSettings) ?? '—'}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </section>

      <section className="space-y-2">
        <h3 className="text-sm font-semibold text-foreground">{t('agent_orchestrator.evalRegression.runs.title')}</h3>
        <div className="overflow-x-auto rounded-lg border border-border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('agent_orchestrator.evalRuns.col.when')}</TableHead>
                <TableHead>{t('agent_orchestrator.evalRegression.versions.col.version')}</TableHead>
                <TableHead>{t('agent_orchestrator.evalRegression.dataset.label')}</TableHead>
                <TableHead>{t('agent_orchestrator.evalRuns.col.outcome')}</TableHead>
                <TableHead>{t('agent_orchestrator.evalRuns.col.passScore')}</TableHead>
                <TableHead>{t('agent_orchestrator.evalRegression.runs.col.delta')}</TableHead>
                <TableHead className="text-right">{t('agent_orchestrator.evalRegression.runs.col.actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {recent.map((point) => (
                <TableRow key={point.suiteRunId} data-testid={`eval-regression-run-${point.suiteRunId}`}>
                  <TableCell className="text-sm tabular-nums text-muted-foreground">
                    {formatDateTime(point.createdAt, locale, dateLocaleSettings) ?? '—'}
                  </TableCell>
                  <TableCell>
                    <AgentVersionsLabel versions={point.agentVersions} />
                  </TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground">
                    {datasetLabel(point.datasetKey ?? UNPINNED_DATASET)}
                  </TableCell>
                  <TableCell>
                    {point.outcome ? (
                      <StatusBadge variant={evalSuiteOutcomeVariant[point.outcome]}>
                        {t(`agent_orchestrator.evalRuns.outcome.${point.outcome}`)}
                      </StatusBadge>
                    ) : (
                      <span className="text-sm text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell className="text-sm font-medium tabular-nums">{formatPassScore(point.passScore) ?? '—'}</TableCell>
                  <TableCell>
                    <DeltaPoints value={point.passScoreDelta} />
                  </TableCell>
                  <TableCell className="text-right">
                    <span className="inline-flex flex-wrap justify-end gap-3 text-sm">
                      {point.previousSuiteRunId ? (
                        <Link
                          href={compareRunsHref(point.previousSuiteRunId, point.suiteRunId)}
                          className="font-medium text-foreground underline-offset-2 hover:underline"
                        >
                          {t('agent_orchestrator.evalRegression.runs.compareWithPrevious')}
                        </Link>
                      ) : null}
                      <Link
                        href={`/backend/eval-runs/${encodeURIComponent(point.suiteRunId)}`}
                        className="text-muted-foreground underline-offset-2 hover:underline"
                      >
                        {t('agent_orchestrator.evalRegression.runs.openRun')}
                      </Link>
                    </span>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </section>
    </div>
  )
}
