"use client"

import * as React from 'react'
import Link from 'next/link'
import { ArrowUpRight, Coins, CornerDownRight, GitBranch, Timer, Workflow } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'
import { cn } from '@open-mercato/shared/lib/utils'
import {
  formatCost,
  formatDateTime,
  formatDurationMs,
  type RunHierarchySummaryView,
} from '../types'
import { runStatusLabelKey, runStatusVariant } from '../cockpitStatus'
import { agentLabelFor } from '../useAgentLabels'
import { InspectorCard } from './InspectorCard'

export type RunHierarchySectionProps = {
  currentRunId: string
  childRuns: readonly RunHierarchySummaryView[]
  workflowRuns: readonly RunHierarchySummaryView[]
  workflowInstanceId: string | null
  agentLabels: Map<string, string>
}

function shortRunLabel(run: Pick<RunHierarchySummaryView, 'id' | 'externalRunId'>): string {
  return run.externalRunId ?? `RUN-${run.id.slice(0, 8)}`
}

export function RunHierarchySection({
  currentRunId,
  childRuns,
  workflowRuns,
  workflowInstanceId,
  agentLabels,
}: RunHierarchySectionProps) {
  const t = useT()
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()

  const showChildren = childRuns.length > 0
  const showWorkflow =
    Boolean(workflowInstanceId) &&
    (workflowRuns.length > 1 || workflowRuns.some((stepRun) => stepRun.id !== currentRunId))

  if (!showChildren && !showWorkflow) return null

  return (
    <div
      className={cn('grid gap-6', showChildren && showWorkflow ? 'lg:grid-cols-2' : 'grid-cols-1')}
      data-testid="run-hierarchy-section"
    >
      {showChildren ? (
        <div className="min-w-0">
          <InspectorCard
            title={t('agent_orchestrator.traces.hierarchy.childRunsTitle', 'Sub-agent runs')}
            hint={t('agent_orchestrator.traces.hierarchy.childRunsCount', '{count} delegated', {
              count: childRuns.length,
            })}
          >
            <ul
              className="space-y-2 border-l-2 border-border pl-4"
              data-testid="run-child-runs-list"
            >
              {childRuns.map((child) => {
                const label = agentLabelFor(agentLabels, child.agentId)
                const duration = formatDurationMs(child.durationMs)
                const cost = formatCost(child.costMicros, child.costMinor, child.currency, locale)
                const started = formatDateTime(child.startedAt, locale, dateLocaleSettings)
                return (
                  <li
                    key={child.id}
                    data-testid="run-child-run-item"
                    className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/20 px-3 py-2.5"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <CornerDownRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                        <Link
                          href={`/backend/traces/${encodeURIComponent(child.id)}`}
                          className="min-w-0 max-w-full truncate text-sm font-medium text-foreground underline-offset-4 hover:underline"
                        >
                          {label}
                        </Link>
                        <span className="max-w-full break-all font-mono text-xs text-muted-foreground">
                          {shortRunLabel(child)}
                        </span>
                        <StatusBadge variant={runStatusVariant(child.status)}>
                          {t(runStatusLabelKey(child.status))}
                        </StatusBadge>
                        {child.evalPassed === true ? (
                          <StatusBadge variant="success" dot>
                            {t('agent_orchestrator.traces.eval.pass')}
                          </StatusBadge>
                        ) : child.evalPassed === false ? (
                          <StatusBadge variant="error" dot>
                            {t('agent_orchestrator.traces.eval.fail')}
                          </StatusBadge>
                        ) : null}
                      </div>
                      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 pl-5 text-xs text-muted-foreground">
                        {started ? <span className="tabular-nums">{started}</span> : null}
                        {duration ? (
                          <span className="inline-flex items-center gap-1 tabular-nums">
                            <Timer className="size-3" aria-hidden="true" />
                            {duration}
                          </span>
                        ) : null}
                        {cost ? (
                          <span className="inline-flex items-center gap-1 tabular-nums">
                            <Coins className="size-3" aria-hidden="true" />
                            {cost}
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <Button asChild variant="outline" size="sm" className="shrink-0">
                      <Link href={`/backend/traces/${encodeURIComponent(child.id)}`}>
                        {t('agent_orchestrator.traces.hierarchy.openTrace', 'Open trace')}
                        <ArrowUpRight className="size-3.5" aria-hidden="true" />
                      </Link>
                    </Button>
                  </li>
                )
              })}
            </ul>
          </InspectorCard>
        </div>
      ) : null}

      {showWorkflow ? (
        <div className="min-w-0">
          <InspectorCard
            title={t('agent_orchestrator.traces.hierarchy.workflowRunsTitle', 'Workflow step runs')}
            hint={t('agent_orchestrator.traces.hierarchy.workflowRunsCount', '{count} steps', {
              count: workflowRuns.length,
            })}
          >
            <ol className="space-y-2" data-testid="run-workflow-runs-list">
              {workflowRuns.map((stepRun, index) => {
                const isCurrent = stepRun.id === currentRunId
                const label = agentLabelFor(agentLabels, stepRun.agentId)
                const duration = formatDurationMs(stepRun.durationMs)
                const cost = formatCost(stepRun.costMicros, stepRun.costMinor, stepRun.currency, locale)
                const started = formatDateTime(stepRun.startedAt, locale, dateLocaleSettings)
                return (
                  <li
                    key={stepRun.id}
                    data-testid="run-workflow-run-item"
                    data-current={isCurrent ? 'true' : 'false'}
                    className={cn(
                      'flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2.5 transition-colors',
                      isCurrent
                        ? 'border-brand-violet/40 bg-brand-violet/5'
                        : 'border-border bg-muted/20',
                    )}
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-3">
                      <span
                        className={cn(
                          'mt-0.5 grid size-5 shrink-0 place-items-center rounded-md text-xs font-medium tabular-nums',
                          isCurrent
                            ? 'bg-brand-violet/15 text-brand-violet'
                            : 'bg-muted text-muted-foreground',
                        )}
                      >
                        {index + 1}
                      </span>
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          {isCurrent ? (
                            <span className="min-w-0 max-w-full truncate text-sm font-semibold text-foreground">{label}</span>
                          ) : (
                            <Link
                              href={`/backend/traces/${encodeURIComponent(stepRun.id)}`}
                              className="min-w-0 max-w-full truncate text-sm font-medium text-foreground underline-offset-4 hover:underline"
                            >
                              {label}
                            </Link>
                          )}
                          {isCurrent ? (
                            <Tag variant="brand">
                              {t('agent_orchestrator.traces.hierarchy.currentRun', 'Current')}
                            </Tag>
                          ) : null}
                          {stepRun.parentRunId ? (
                            <Tag variant="neutral" leading={<GitBranch className="size-3" aria-hidden="true" />}>
                              {t('agent_orchestrator.traces.badge.subAgent', 'Sub-agent')}
                            </Tag>
                          ) : null}
                          <StatusBadge variant={runStatusVariant(stepRun.status)}>
                            {t(runStatusLabelKey(stepRun.status))}
                          </StatusBadge>
                        </div>
                        <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                          {stepRun.stepId ? (
                            <span className="inline-flex min-w-0 max-w-full items-start gap-1 font-mono break-all">
                              <Workflow className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
                              <span className="min-w-0 break-all">
                                {t('agent_orchestrator.traces.hierarchy.stepLabel', 'Step: {step}', {
                                  step: stepRun.stepId,
                                })}
                              </span>
                            </span>
                          ) : null}
                          <span className="max-w-full break-all font-mono">{shortRunLabel(stepRun)}</span>
                          {started ? <span className="tabular-nums">{started}</span> : null}
                          {duration ? (
                            <span className="inline-flex items-center gap-1 tabular-nums">
                              <Timer className="size-3" aria-hidden="true" />
                              {duration}
                            </span>
                          ) : null}
                          {cost ? (
                            <span className="inline-flex items-center gap-1 tabular-nums">
                              <Coins className="size-3" aria-hidden="true" />
                              {cost}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </div>
                    {!isCurrent ? (
                      <Button asChild variant="outline" size="sm" className="shrink-0">
                        <Link href={`/backend/traces/${encodeURIComponent(stepRun.id)}`}>
                          {t('agent_orchestrator.traces.hierarchy.openTrace', 'Open trace')}
                          <ArrowUpRight className="size-3.5" aria-hidden="true" />
                        </Link>
                      </Button>
                    ) : null}
                  </li>
                )
              })}
            </ol>
          </InspectorCard>
        </div>
      ) : null}
    </div>
  )
}

export default RunHierarchySection
