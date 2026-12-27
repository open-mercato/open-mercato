"use client"

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { CheckCircle2, FileText, Inbox, ShieldCheck, TriangleAlert, XCircle } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@open-mercato/ui/primitives/table'
import { DashCard } from './workspacePrimitives'
import { formatConfidence, formatDateTime, formatDurationMs, formatNumber } from '../../../../components/types'
import { outcomeVariant, runVolumeByDay, titleCase, type AgentMetrics, type RunRow, type WorkspaceTab } from './workspaceShared'
import { IllustratedEmptyState } from '../../../../components/IllustratedEmptyState'
import { CostTiles } from '../../../../components/costs/CostTiles'
import { useCostStats } from '../../../../components/costs/costStatsView'

type EvalSection = 'assertions' | 'cases' | 'runs'

type OverviewTabProps = {
  agentId: string
  metrics: AgentMetrics
  runs: Array<Record<string, unknown>>
  active: boolean
  integrityRuleCount?: number | null
  onNavigate: (tab: WorkspaceTab, section?: EvalSection) => void
}

type AttentionState = {
  draftCases: number | null
  lastFailedRun: { id: string; passScore: number | null } | null
  loaded: boolean
}

function asNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value)
  return null
}
function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

export function OverviewTab({ agentId, metrics, runs, active, integrityRuleCount = null, onNavigate }: OverviewTabProps) {
  const t = useT()
  const router = useRouter()
  const scopeVersion = useOrganizationScopeVersion()
  const [attention, setAttention] = React.useState<AttentionState>({ draftCases: null, lastFailedRun: null, loaded: false })

  React.useEffect(() => {
    if (!active || !agentId) return
    let cancelled = false
    setAttention({ draftCases: null, lastFailedRun: null, loaded: false })
    async function load() {
      const id = encodeURIComponent(agentId)
      const [casesCall, runsCall] = await Promise.all([
        apiCall<{ total?: number; items?: unknown[] }>(
          `/api/agent_orchestrator/eval-cases?agentDefinitionId=${id}&status=draft&pageSize=1`,
          undefined,
          { fallback: { total: 0, items: [] } },
        ),
        apiCall<{ items?: Array<Record<string, unknown>> }>(
          `/api/agent_orchestrator/eval-runs?agentDefinitionId=${id}&pageSize=10`,
          undefined,
          { fallback: { items: [] } },
        ),
      ])
      if (cancelled) return
      const draftCases = casesCall.ok
        ? asNumber(casesCall.result?.total) ?? (Array.isArray(casesCall.result?.items) ? casesCall.result.items.length : 0)
        : null
      let lastFailedRun: AttentionState['lastFailedRun'] = null
      if (runsCall.ok && Array.isArray(runsCall.result?.items)) {
        const failed = runsCall.result.items.find((item) => {
          const outcome = asString(item.outcome)
          return outcome === 'failed' || outcome === 'advisory'
        })
        if (failed) {
          const id2 = asString(failed.id)
          if (id2) lastFailedRun = { id: id2, passScore: asNumber(failed.pass_score ?? failed.passScore) }
        }
      }
      setAttention({ draftCases, lastFailedRun, loaded: true })
    }
    load()
    return () => {
      cancelled = true
    }
  }, [active, agentId, scopeVersion])

  const overridePct = metrics.overrideRate == null ? null : Math.round(metrics.overrideRate * 100)
  const overrideGate = overridePct != null && overridePct > 30

  const recommendations: Recommendation[] = []
  if (overrideGate) {
    recommendations.push({
      key: 'override-gate',
      severity: 'high',
      icon: TriangleAlert,
      title: t('agent_orchestrator.agentDetail.attention.override.title', 'People override {pct}% of results', { pct: overridePct }),
      body: t('agent_orchestrator.agentDetail.autonomy.gateWarning', 'Override {pct}% is above the 30% gate — consider Gated.', { pct: overridePct }),
      actionLabel: t('agent_orchestrator.agentDetail.attention.openConfiguration', 'Open configuration'),
      onAction: () => onNavigate('configuration'),
    })
  }
  if (attention.lastFailedRun) {
    recommendations.push({
      key: 'failed-eval',
      severity: 'high',
      icon: TriangleAlert,
      title: t('agent_orchestrator.agentDetail.attention.failedRun.title', 'Last evaluation did not pass'),
      body: attention.lastFailedRun.passScore == null
        ? t('agent_orchestrator.agentDetail.attention.failedRun.bodyNoScore', 'A gate assertion regressed against the baseline.')
        : t('agent_orchestrator.agentDetail.attention.failedRun.body', 'Pass score {pct}% — a gate assertion regressed against the baseline.', { pct: Math.round(attention.lastFailedRun.passScore * 100) }),
      actionLabel: t('agent_orchestrator.agentDetail.attention.viewRun', 'View run'),
      onAction: () => onNavigate('evaluation', 'runs'),
    })
  }
  if (metrics.errorCount > 0) {
    recommendations.push({
      key: 'failed-runs',
      severity: 'high',
      icon: XCircle,
      title: t('agent_orchestrator.agentDetail.attention.failedRuns.title', '{count} failed runs', { count: metrics.errorCount }),
      body: t('agent_orchestrator.agentDetail.attention.failedRuns.body', 'Open the trace to see which step failed and why.'),
      actionLabel: t('agent_orchestrator.agentDetail.attention.viewRuns', 'View runs'),
      onAction: () => onNavigate('activity'),
    })
  }
  if (metrics.pending > 0) {
    recommendations.push({
      key: 'pending-proposals',
      severity: 'medium',
      icon: Inbox,
      title: t('agent_orchestrator.agentDetail.attention.pending.title', '{count} proposals waiting', { count: metrics.pending }),
      body: t('agent_orchestrator.agentDetail.attention.pending.body', 'Parked below the auto-approve threshold for a human decision.'),
      actionLabel: t('agent_orchestrator.agentDetail.attention.openCaseload', 'Open caseload'),
      onAction: () => router.push('/backend/caseload'),
    })
  }
  const draftCases = attention.draftCases ?? 0
  if (draftCases > 0) {
    recommendations.push({
      key: 'draft-cases',
      severity: 'medium',
      icon: FileText,
      title: t('agent_orchestrator.agentDetail.attention.draftCases.title', '{count} draft eval cases', { count: draftCases }),
      body: t('agent_orchestrator.agentDetail.attention.draftCases.body', 'Corrections drafted them — approve to grow the regression set.'),
      actionLabel: t('agent_orchestrator.agentDetail.attention.review', 'Review'),
      onAction: () => onNavigate('evaluation', 'cases'),
    })
  }
  if (integrityRuleCount === 0) {
    recommendations.push({
      key: 'no-integrity-rules',
      severity: 'low',
      icon: ShieldCheck,
      title: t('agent_orchestrator.agentDetail.attention.noIntegrity.title', 'No integrity rules'),
      body: t('agent_orchestrator.agentDetail.attention.noIntegrity.body', 'Nothing checks this agent\'s results before people act on them.'),
      actionLabel: t('agent_orchestrator.agentDetail.attention.openConfiguration', 'Open configuration'),
      onAction: () => onNavigate('configuration'),
    })
  }

  const costStats = useCostStats({ window: '30d', groupBy: 'model', agentId, enabled: active })
  const spark = runVolumeByDay(runs, 14, Date.now())
  const sparkMax = Math.max(1, ...spark)

  return (
    <div className="space-y-4">
    <section className="space-y-2" data-testid="agent-cost-tiles">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-foreground">{t('agent_orchestrator.costs.agentTitle', 'AI cost · last 30 days')}</h3>
        <Link href={`/backend/costs`} className="text-xs text-primary hover:underline">
          {t('agent_orchestrator.costs.openCosts', 'All costs')}
        </Link>
      </div>
      <CostTiles stats={costStats.data} loading={costStats.loading && !costStats.data} scope="agent" />
    </section>
    <div className="grid gap-4 lg:grid-cols-[2fr_1fr]">
      <div className="space-y-4">
        <DashCard title={t('agent_orchestrator.agentDetail.runVolume.title', 'Run volume · last 14 days')}>
          {metrics.runCount === 0 ? (
            <IllustratedEmptyState compact title={t('agent_orchestrator.agentDetail.recent.empty', 'No runs yet for this agent.')} />
          ) : (
            <div className="flex h-24 items-end gap-1" role="img" aria-label={t('agent_orchestrator.agentDetail.runVolume.title', 'Run volume · last 14 days')}>
              {spark.map((count, index) => (
                <div
                  key={index}
                  className={`flex-1 rounded-t ${index >= spark.length - 4 ? 'bg-primary/70' : 'bg-primary/25'}`}
                  style={{ height: `${Math.max(4, (count / sparkMax) * 100)}%` }}
                  title={String(count)}
                />
              ))}
            </div>
          )}
        </DashCard>
      </div>

      <DashCard
        title={t('agent_orchestrator.agentDetail.attention.title', 'Needs your attention')}
        actions={recommendations.length > 0 ? <StatusBadge variant={recommendations.some((item) => item.severity === 'high') ? 'error' : 'warning'} dot>{String(recommendations.length)}</StatusBadge> : null}
      >
        {!attention.loaded ? (
          <p className="text-sm text-muted-foreground">{t('agent_orchestrator.agentDetail.attention.loading', 'Checking…')}</p>
        ) : recommendations.length === 0 ? (
          <div className="flex items-center gap-2.5 text-sm text-muted-foreground">
            <CheckCircle2 className="size-4 shrink-0 text-status-success-icon" />
            {t('agent_orchestrator.agentDetail.attention.clear', 'Nothing needs you right now.')}
          </div>
        ) : (
          <ul className="space-y-2.5" data-testid="agent-attention">
            {recommendations.map((item) => <RecommendationCard key={item.key} item={item} />)}
          </ul>
        )}
      </DashCard>
    </div>
      {metrics.recent.length > 0 ? <RecentRunsCard rows={metrics.recent} onViewAll={() => onNavigate('activity')} /> : null}
    </div>
  )
}

type Severity = 'high' | 'medium' | 'low'

type Recommendation = {
  key: string
  severity: Severity
  icon: React.ComponentType<{ className?: string }>
  title: string
  body: string
  actionLabel: string
  onAction: () => void
}

const SEVERITY_VARIANT: Record<Severity, 'error' | 'warning' | 'info'> = { high: 'error', medium: 'warning', low: 'info' }
const SEVERITY_ICON_CLASS: Record<Severity, string> = {
  high: 'text-status-error-icon',
  medium: 'text-status-warning-icon',
  low: 'text-status-info-icon',
}

function RecommendationCard({ item }: { item: Recommendation }) {
  const t = useT()
  const Icon = item.icon
  return (
    <li className="rounded-lg border border-border bg-card p-3.5" data-severity={item.severity}>
      <StatusBadge variant={SEVERITY_VARIANT[item.severity]}>
        <Icon className={`size-3 ${SEVERITY_ICON_CLASS[item.severity]}`} />
        {t(`agent_orchestrator.agentDetail.attention.severity.${item.severity}`, item.severity)}
      </StatusBadge>
      <p className="mt-2 text-sm font-semibold text-foreground">{item.title}</p>
      <p className="mt-0.5 text-xs text-muted-foreground">{item.body}</p>
      <Button type="button" size="2xs" className="mt-3" onClick={item.onAction}>{item.actionLabel}</Button>
    </li>
  )
}

function RecentRunsCard({ rows, onViewAll }: { rows: RunRow[]; onViewAll: () => void }) {
  const t = useT()
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()
  const router = useRouter()
  const open = (runId: string) => router.push(`/backend/traces/${encodeURIComponent(runId)}`)
  return (
    <DashCard
      title={t('agent_orchestrator.agentDetail.recent.title', 'Recent runs')}
      actions={
        <Button type="button" variant="ghost" size="2xs" onClick={onViewAll}>
          {t('agent_orchestrator.agentDetail.recent.viewAll', 'View all')}
        </Button>
      }
    >
      <div className="-mx-5 -mb-5 overflow-x-auto border-t border-border">
        <Table data-testid="agent-recent-runs">
          <TableHeader>
            <TableRow>
              <TableHead className="pl-5">{t('agent_orchestrator.traces.col.status')}</TableHead>
              <TableHead>{t('agent_orchestrator.agentDetail.recent.claim')}</TableHead>
              <TableHead>{t('agent_orchestrator.agentDetail.recent.result', 'Result')}</TableHead>
              <TableHead className="text-right">{t('agent_orchestrator.traces.col.confidence')}</TableHead>
              <TableHead>{t('agent_orchestrator.traces.col.eval')}</TableHead>
              <TableHead className="text-right">{t('agent_orchestrator.agentDetail.recent.duration', 'Duration')}</TableHead>
              <TableHead className="text-right">{t('agent_orchestrator.agentDetail.recent.tokens', 'Tokens')}</TableHead>
              <TableHead className="pr-5 text-right">{t('agent_orchestrator.traces.col.when')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((run) => (
              <TableRow
                key={run.id}
                role="link"
                tabIndex={0}
                aria-label={t('agent_orchestrator.agentDetail.recent.openTrace', 'Open run trace')}
                className="cursor-pointer outline-none focus-visible:bg-muted/60"
                onClick={() => open(run.id)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    open(run.id)
                  }
                }}
              >
                <TableCell className="pl-5">
                  <StatusBadge variant={outcomeVariant[run.outcome]} dot>
                    {t(`agent_orchestrator.agentDetail.outcome.${run.outcome}`, titleCase(run.outcome))}
                  </StatusBadge>
                </TableCell>
                <TableCell className="font-mono text-xs text-foreground">{run.claim}</TableCell>
                <TableCell className="max-w-md">
                  {run.result ? (
                    <div className="min-w-0">
                      <div className="truncate font-mono text-xs font-medium text-foreground">{run.result}</div>
                      {run.resultDetail ? (
                        <div className="truncate text-xs text-muted-foreground" title={run.resultDetail}>{run.resultDetail}</div>
                      ) : null}
                    </div>
                  ) : (
                    <span className="text-xs text-muted-foreground">—</span>
                  )}
                </TableCell>
                <TableCell className="text-right text-xs tabular-nums text-foreground">{formatConfidence(run.confidence) ?? '—'}</TableCell>
                <TableCell>
                  {run.evalPassed === true ? (
                    <StatusBadge variant="success">{t('agent_orchestrator.traces.eval.pass')}</StatusBadge>
                  ) : run.evalPassed === false ? (
                    <StatusBadge variant="error">{t('agent_orchestrator.traces.eval.fail')}</StatusBadge>
                  ) : (
                    <span className="text-xs text-muted-foreground">—</span>
                  )}
                </TableCell>
                <TableCell className="text-right text-xs tabular-nums text-foreground">{formatDurationMs(run.durationMs) ?? '—'}</TableCell>
                <TableCell className="whitespace-nowrap text-right text-xs tabular-nums text-muted-foreground">
                  {run.inputTokens != null || run.outputTokens != null
                    ? t('agent_orchestrator.traces.tokensSplit', undefined, {
                        input: formatNumber(run.inputTokens ?? 0, locale) ?? '0',
                        output: formatNumber(run.outputTokens ?? 0, locale) ?? '0',
                      })
                    : '—'}
                </TableCell>
                <TableCell className="whitespace-nowrap pr-5 text-right text-xs tabular-nums text-muted-foreground" title={run.when ?? undefined}>
                  {formatDateTime(run.when, locale, dateLocaleSettings) ?? '—'}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </DashCard>
  )
}
