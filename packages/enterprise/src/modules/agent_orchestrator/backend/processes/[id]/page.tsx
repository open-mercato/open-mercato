"use client"

import * as React from 'react'
import { useRouter } from 'next/navigation'
import {
  ArrowRight,
  Bot,
  Check,
  ChevronRight,
  CircleCheck,
  Inbox,
  Info,
  Code2,
  Wrench,
} from 'lucide-react'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { Button } from '@open-mercato/ui/primitives/button'
import { JsonDisplay } from '@open-mercato/ui/backend/JsonDisplay'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { CaseCostValueCard } from '../../../components/processKpis/CaseCostValueCard'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { confidenceFace, confidencePctOf } from '../../../components/cockpitStatus'
import { shortCaseId } from '../../../components/subjectRef'
import { isAgentPreviewUiEnabled } from '../../../lib/featureFlags'
import {
  formatConfidence,
  formatCost,
  formatDurationMs,
  formatNumber,
  formatTimeShort,
  mapProposal,
  mapRun,
  type ProposalView,
  type RunView,
} from '../../../components/types'
import type { MilestoneStage } from '../../../lib/tasks/milestones'
import type { ProcessOutcome } from '../../../lib/tasks/outcome'
import { ProcessOutcomeLink } from '../../../components/ProcessOutcomeLink'
import {
  mapProcessProjection,
  type ProcessInstanceStatus,
  type ProcessActorKind,
  type ProcessDetailSectionKind,
  type ProcessProjection,
  type ProcessStage,
  type ProcessStateTone,
  type ProcessStep,
} from '../../../components/processTypes'
import { formatDisplayDate, todayInZone, type DisplaySettings } from '@open-mercato/ui/primitives/date-format'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'

type StageState = 'done' | 'current' | 'upcoming'

const STATE_DOT: Record<ProcessStateTone, string> = {
  neutral: 'bg-muted-foreground',
  info: 'bg-status-info-text',
  success: 'bg-status-success-text',
  warning: 'bg-status-warning-text',
  error: 'bg-status-error-text',
}

// Maps ProcessInstanceStatus → state pill tone + i18n label (spec status derivation).
const STATUS_TONE: Record<ProcessInstanceStatus, ProcessStateTone> = {
  running: 'info',
  waiting_on_you: 'warning',
  question_open: 'info',
  docs_requested: 'warning',
  fraud_hold: 'error',
  auto_completing: 'info',
  auto_completed: 'success',
  completed: 'success',
  failed: 'error',
  cancelled: 'neutral',
}

const STATUS_LABEL_KEY: Record<ProcessInstanceStatus, string> = {
  running: 'agent_orchestrator.process.status.running',
  waiting_on_you: 'agent_orchestrator.process.status.waitingOnYou',
  question_open: 'agent_orchestrator.process.status.questionOpen',
  docs_requested: 'agent_orchestrator.process.status.docsRequested',
  fraud_hold: 'agent_orchestrator.process.status.fraudHold',
  auto_completing: 'agent_orchestrator.process.status.autoCompleting',
  auto_completed: 'agent_orchestrator.process.status.autoCompleted',
  completed: 'agent_orchestrator.process.status.completed',
  failed: 'agent_orchestrator.process.status.failed',
  cancelled: 'agent_orchestrator.process.status.cancelled',
}

// agent proposes (brand-violet) vs system/Open Mercato disposes (foreground) —
// kept far apart in hue so the two roles read at a glance.
const ACTOR_DOT: Record<ProcessActorKind, string> = {
  agent: 'bg-brand-violet',
  system: 'bg-foreground',
}

const ACTOR_TEXT: Record<ProcessActorKind, string> = {
  agent: 'text-brand-violet',
  system: 'text-foreground',
}

function formatSubjectValue(minor: number | null, currency: string | null, locale: string): string | null {
  if (minor == null) return null
  const major = formatNumber(minor / 100, locale)
  return major == null ? null : `${major}${currency ? ` ${currency}` : ''}`
}

function formatAge(iso: string | null, t: ReturnType<typeof useT>): string | null {
  if (!iso) return null
  const parsed = Date.parse(iso)
  if (!Number.isFinite(parsed)) return null
  const diff = Math.max(0, Date.now() - parsed)
  const days = Math.floor(diff / (24 * 60 * 60 * 1000))
  const hours = Math.floor((diff % (24 * 60 * 60 * 1000)) / (60 * 60 * 1000))
  const minutes = Math.floor((diff % (60 * 60 * 1000)) / (60 * 1000))
  if (days > 0) return t('agent_orchestrator.process.relTimeDh', undefined, { days, hours })
  if (hours > 0) return t('agent_orchestrator.process.relTimeH', undefined, { hours })
  return t('agent_orchestrator.process.relTimeM', undefined, { minutes })
}

/** Calendar-day key used for the timeline's day dividers. */
function dayKeyOf(iso: string | null, timeZone?: string | null): string {
  if (!iso) return ''
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return iso.slice(0, 10)
  return todayInZone(timeZone, parsed)
}

function previousCalendarDay(dayKey: string): string {
  const [year, month, day] = dayKey.split('-').map(Number)
  if (!year || !month || !day) return ''
  return new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10)
}

function dayLabelOf(
  dayKey: string,
  t: ReturnType<typeof useT>,
  locale: string,
  settings: DisplaySettings,
): string {
  const today = todayInZone(settings.timeZone)
  const yesterday = previousCalendarDay(today)
  if (dayKey === today) return t('agent_orchestrator.process.today')
  if (dayKey === yesterday) return t('agent_orchestrator.process.yesterday')
  return formatDisplayDate(dayKey, locale, settings) ?? dayKey
}

function summarize(proposal: ProposalView, t: ReturnType<typeof useT>): string {
  if (proposal.rationale) return proposal.rationale
  return t('agent_orchestrator.process.stepProposed')
}

/** A run's output as a structured record — unwraps JSON strings and the `{ kind, data }` result envelope. */
function parseRunOutput(output: unknown): unknown {
  if (typeof output !== 'string') return output
  try {
    return JSON.parse(output)
  } catch {
    return output
  }
}

function runOutputRecord(output: unknown): Record<string, unknown> | null {
  const value = parseRunOutput(output)
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const data = record.data
  if (data && typeof data === 'object' && !Array.isArray(data)) return { ...record, ...(data as Record<string, unknown>) }
  return record
}

function runSummaryOf(run: RunView, t: ReturnType<typeof useT>): string {
  if (run.status === 'error') return run.errorMessage ?? t('agent_orchestrator.process.stepRunFailed')
  if (run.status === 'running') return t('agent_orchestrator.process.stepRunRunning')
  const record = runOutputRecord(run.output)
  if (record) {
    for (const key of ['summary', 'rationale', 'recommendation', 'conclusion']) {
      const value = record[key]
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
  } else if (typeof run.output === 'string' && run.output.trim()) {
    return run.output.trim()
  }
  return t('agent_orchestrator.process.stepRunCompleted')
}

function runConfidenceOf(run: RunView): number | null {
  if (run.confidence != null) return run.confidence
  const value = runOutputRecord(run.output)?.confidence
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * Builds the propose/dispose timeline from real proposals (+ their runs for the
 * confidence/latency/cost metrics), plus one agent step for every run of the
 * process that produced no proposal (research / decision-support agents), so
 * the whole agent trail is visible — ordered chronologically.
 */
function buildSteps(
  proposals: ProposalView[],
  runsById: Map<string, RunView>,
  t: ReturnType<typeof useT>,
  timeZone?: string | null,
): ProcessStep[] {
  const timed: Array<{ at: string; step: ProcessStep }> = []
  const proposalRunIds = new Set(proposals.map((proposal) => proposal.runId))
  for (const run of runsById.values()) {
    if (proposalRunIds.has(run.id)) continue
    timed.push({
      at: run.createdAt ?? '',
      step: {
        id: `${run.id}:run`,
        runId: run.id,
        proposalId: null,
        disposition: null,
        agentId: run.agentId,
        stepId: null,
        actor: run.agentId,
        actorKind: 'agent',
        summary: runSummaryOf(run, t),
        time: formatTimeShort(run.createdAt, timeZone) ?? '',
        day: dayKeyOf(run.createdAt, timeZone),
        detail: {
          confidence: formatConfidence(runConfidenceOf(run)),
          latency: formatDurationMs(run.latencyMs),
          cost: formatCost(run.costMicros, run.costMinor, run.currency),
          sections: [],
          payload: parseRunOutput(run.output) ?? null,
        },
      },
    })
  }
  const steps: ProcessStep[] = []
  for (const proposal of proposals) {
    const run = runsById.get(proposal.runId) ?? null
    steps.push({
      id: `${proposal.id}:proposed`,
      runId: proposal.runId,
      proposalId: proposal.id,
      disposition: proposal.disposition,
      agentId: proposal.agentId,
      stepId: proposal.stepId,
      actor: proposal.agentId,
      actorKind: 'agent',
      summary: summarize(proposal, t),
      time: formatTimeShort(proposal.createdAt, timeZone) ?? '',
      day: dayKeyOf(proposal.createdAt, timeZone),
      detail: {
        confidence: formatConfidence(proposal.confidence ?? run?.confidence ?? null),
        latency: formatDurationMs(run?.latencyMs ?? null),
        cost: formatCost(run?.costMicros, run?.costMinor, run?.currency),
        sections: [],
        payload: proposal.payload,
      },
    })
    if (proposal.disposition !== 'pending') {
      steps.push({
        id: `${proposal.id}:disposed`,
        runId: proposal.runId,
        proposalId: proposal.id,
        disposition: proposal.disposition,
        agentId: null,
        stepId: proposal.stepId,
        actor: t('agent_orchestrator.process.disposes'),
        actorKind: 'system',
        summary: t('agent_orchestrator.process.stepDisposed', undefined, {
          disposition: t(`agent_orchestrator.disposition.${proposal.disposition}`),
        }),
        time: formatTimeShort(proposal.updatedAt ?? proposal.createdAt, timeZone) ?? '',
        day: dayKeyOf(proposal.updatedAt ?? proposal.createdAt, timeZone),
        detail: {
          confidence: proposal.dispositionRule ? 'auto' : null,
          latency: null,
          cost: null,
          sections: [],
          payload: {
            disposition: proposal.disposition,
            dispositionByUserId: proposal.dispositionByUserId,
            dispositionRule: proposal.dispositionRule,
            dispositionReason: proposal.dispositionReason,
          },
        },
      })
    }
  }
  for (const step of steps) {
    const proposal = proposals.find((row) => row.id === step.proposalId)
    const at = step.actorKind === 'system' ? proposal?.updatedAt ?? proposal?.createdAt : proposal?.createdAt
    timed.push({ at: at ?? '', step })
  }
  return timed
    .map((entry, index) => ({ ...entry, index }))
    .sort((left, right) => (left.at === right.at ? left.index - right.index : left.at < right.at ? -1 : 1))
    .map((entry) => entry.step)
}

/**
 * Ordered distinct workflow step ids observed on the process's activity — the
 * fallback when the process's definition declares no milestones. Raw step ids
 * are the Studio's vocabulary, not a business reader's; the milestone list
 * above replaces them whenever one is authored.
 */
function buildStages(proposals: ProposalView[], currentStage: string | null): ProcessStage[] {
  const seen = new Set<string>()
  const stages: ProcessStage[] = []
  for (const proposal of proposals) {
    if (proposal.stepId && !seen.has(proposal.stepId)) {
      seen.add(proposal.stepId)
      stages.push({ key: proposal.stepId, label: proposal.stepId })
    }
  }
  if (currentStage && !seen.has(currentStage)) {
    stages.push({ key: currentStage, label: currentStage })
  }
  return stages
}

const SECTION_META: Record<
  ProcessDetailSectionKind,
  { icon: React.ComponentType<{ className?: string }>; titleKey: string; success?: boolean }
> = {
  input: { icon: Inbox, titleKey: 'agent_orchestrator.process.sectionInput' },
  tools: { icon: Wrench, titleKey: 'agent_orchestrator.process.sectionTools' },
  output: { icon: CircleCheck, titleKey: 'agent_orchestrator.process.sectionOutput', success: true },
}

function DetailMetric({
  label,
  value,
  face,
}: {
  label: string
  value: string | null
  face?: { Icon: React.ComponentType<{ className?: string }>; color: string } | null
}) {
  const FaceIcon = face?.Icon
  return (
    <div className="px-4 py-2 text-center">
      <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className="mt-0.5 flex items-center justify-center gap-1.5 text-base font-semibold tabular-nums text-foreground">
        {FaceIcon ? <FaceIcon className={`size-4 shrink-0 ${face!.color}`} /> : null}
        {value ?? '—'}
      </p>
    </div>
  )
}

function StepDetailPanel({
  step,
  dayLabel,
  onOpenTrace,
  onReviewInCaseload,
}: {
  step: ProcessStep
  dayLabel: string
  onOpenTrace: () => void
  onReviewInCaseload?: () => void
}) {
  const t = useT()
  const roleLabel = t(
    step.actorKind === 'agent'
      ? 'agent_orchestrator.process.proposes'
      : 'agent_orchestrator.process.disposes',
  )
  // Confidence is a pre-formatted string ("0.95" / "auto"); a numeric one gets a face.
  const confNum = step.detail.confidence != null ? Number(step.detail.confidence) : Number.NaN
  const confFace = Number.isFinite(confNum) ? confidenceFace(confidencePctOf(confNum)!) : null
  return (
    <section className="flex flex-col rounded-xl border border-border bg-card p-5 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className={`size-2 shrink-0 rounded-full ${ACTOR_DOT[step.actorKind]}`} />
            <span className={`text-xs font-semibold uppercase tracking-wide ${ACTOR_TEXT[step.actorKind]}`}>
              {roleLabel}
            </span>
            <span className="text-xs text-muted-foreground">
              {dayLabel} {step.time}
            </span>
          </div>
          <h2 className="mt-1 text-lg font-semibold text-foreground">{step.actor}</h2>
        </div>
        <div className="flex shrink-0 items-stretch divide-x divide-border overflow-hidden rounded-lg border border-border">
          <DetailMetric label={t('agent_orchestrator.process.confidence')} value={step.detail.confidence} face={confFace} />
          <DetailMetric label={t('agent_orchestrator.process.latency')} value={step.detail.latency} />
          <DetailMetric label={t('agent_orchestrator.process.cost')} value={step.detail.cost} />
        </div>
      </div>

      <div className="mt-5 grid flex-1 gap-4 sm:grid-cols-2">
        <div className="space-y-4">
          {step.detail.sections.map((section) => {
            const meta = SECTION_META[section.kind]
            const Icon = meta.icon
            return (
              <div key={section.kind} className="overflow-hidden rounded-lg border border-border">
                <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
                  <div className="flex items-center gap-2">
                    <Icon
                      className={`size-4 ${meta.success ? 'text-status-success-text' : 'text-muted-foreground'}`}
                    />
                    <span className="text-sm font-medium text-foreground">{t(meta.titleKey)}</span>
                  </div>
                  <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs tabular-nums text-muted-foreground">
                    {section.rows.length}
                  </span>
                </div>
                <dl className="divide-y divide-border">
                  {section.rows.map((row) => (
                    <div key={row.label} className="flex items-center justify-between gap-3 px-3 py-2">
                      <dt
                        className={`min-w-0 truncate text-xs text-muted-foreground ${section.kind === 'input' ? '' : 'font-mono'}`}
                      >
                        {row.label}
                      </dt>
                      <dd className="truncate text-right text-xs font-medium text-foreground">{row.value}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            )
          })}
          {step.detail.sections.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {t('agent_orchestrator.process.detail.payloadOnly')}
            </p>
          ) : null}
        </div>

        <div className="overflow-hidden rounded-lg border border-border">
          <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
            <div className="flex items-center gap-2">
              <Code2 className="size-4 text-muted-foreground" />
              <span className="text-sm font-medium text-foreground">
                {t('agent_orchestrator.process.outputPayload')}
              </span>
            </div>
            <span className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">json</span>
          </div>
          <div className="p-3">
            <JsonDisplay data={step.detail.payload} defaultExpanded maxInitialDepth={3} showCopy />
          </div>
        </div>
      </div>

      <div className="mt-5 flex justify-end gap-2 border-t border-border pt-4">
        <Button type="button" variant="outline" size="sm" onClick={onOpenTrace}>
          {t('agent_orchestrator.process.openTrace')}
          <ArrowRight className="size-4" />
        </Button>
        {step.disposition === 'pending' && step.proposalId && onReviewInCaseload ? (
          <Button type="button" size="sm" onClick={onReviewInCaseload}>
            {t('agent_orchestrator.process.reviewInCaseload')}
            <ArrowRight className="size-4" />
          </Button>
        ) : null}
      </div>
    </section>
  )
}

type ListResponse = { items?: Array<Record<string, unknown>> }

export default function ProcessDetailPage({ params }: { params?: { id?: string } }) {
  const t = useT()
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()
  const router = useRouter()
  const workflowInstanceId = params?.id ?? ''

  const [projection, setProjection] = React.useState<ProcessProjection | null>(null)
  const [milestoneStages, setMilestoneStages] = React.useState<MilestoneStage[]>([])
  const [outcome, setOutcome] = React.useState<{ value: ProcessOutcome; href: string | null } | null>(null)
  const [degraded, setDegraded] = React.useState(false)
  const [proposals, setProposals] = React.useState<ProposalView[]>([])
  const [runsById, setRunsById] = React.useState<Map<string, RunView>>(new Map())
  const [isLoading, setIsLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)

  React.useEffect(() => {
    let cancelled = false
    async function load() {
      setIsLoading(true)
      setError(null)
      // ONE read for the whole business view. The execution endpoint already
      // composes the projection, the milestones it reached against the declared
      // vocabulary, and the outcome with its resolved href — three round trips
      // that used to be made here, and three chances for them to disagree.
      const [headerCall, proposalsCall, instanceRunsCall] = await Promise.all([
        apiCall<{
          execution?: Record<string, unknown>
          milestones?: MilestoneStage[]
          outcome?: (ProcessOutcome & { href: string | null }) | null
        }>(
          `/api/agent_orchestrator/executions/${encodeURIComponent(workflowInstanceId)}`,
          undefined,
          { fallback: {} },
        ),
        apiCall<ListResponse>(
          `/api/agent_orchestrator/proposals?workflowInstanceId=${encodeURIComponent(workflowInstanceId)}&pageSize=100&sortField=createdAt&sortDir=asc`,
          undefined,
          { fallback: { items: [] } },
        ),
        apiCall<ListResponse>(
          `/api/agent_orchestrator/runs?workflowInstanceId=${encodeURIComponent(workflowInstanceId)}&pageSize=100&sortField=createdAt&sortDir=asc`,
          undefined,
          { fallback: { items: [] } },
        ),
      ])
      if (cancelled) return

      const proposalRows = (Array.isArray(proposalsCall.result?.items) ? proposalsCall.result.items : [])
        .map((row) => mapProposal(row))
        .filter((row): row is ProposalView => !!row)

      const header = headerCall.ok && headerCall.result?.execution
        ? mapProcessProjection(headerCall.result.execution)
        : null

      const instanceRuns = (instanceRunsCall.ok && Array.isArray(instanceRunsCall.result?.items) ? instanceRunsCall.result.items : [])
        .map((row) => mapRun(row))
        .filter((row): row is RunView => !!row)

      if (!header && proposalRows.length === 0 && instanceRuns.length === 0) {
        setError(t('agent_orchestrator.process.detail.error'))
        setIsLoading(false)
        return
      }

      // Header degradation (spec): no projection row yet → render the process by
      // its id from activity data alone, clearly hinted, instead of failing.
      const fallbackHeader: ProcessProjection = {
        workflowInstanceId,
        workflowId: null,
        workflowVersion: null,
        subjectType: null,
        subjectId: null,
        subjectLabel: null,
        subjectTitle: null,
        subjectValueMinor: null,
        subjectFraud: null,
        subjectFacets: null,
        status: proposalRows.some((p) => p.disposition === 'pending') ? 'waiting_on_you' : 'running',
        currentStage: proposalRows[proposalRows.length - 1]?.stepId ?? null,
        agentIds: Array.from(new Set([...instanceRuns.map((r) => r.agentId), ...proposalRows.map((p) => p.agentId)])),
        costMinor: null,
        currency: null,
        runCount: new Set([...instanceRuns.map((r) => r.id), ...proposalRows.map((p) => p.runId)]).size,
        pendingProposalCount: proposalRows.filter((p) => p.disposition === 'pending').length,
        waitingSince: null,
        openedAt: instanceRuns[0]?.createdAt ?? proposalRows[0]?.createdAt ?? null,
        lastActivityAt: proposalRows[proposalRows.length - 1]?.updatedAt ?? null,
      }
      setProjection(header ?? fallbackHeader)
      setDegraded(!header)
      setProposals(proposalRows)

      // The business narrative: the declared stages, with the ones the workflow
      // actually announced marked done. An execution whose process declares none
      // falls back to the observed-step stepper below.
      setMilestoneStages(Array.isArray(headerCall.result?.milestones) ? headerCall.result.milestones : [])

      // What this execution PRODUCED, as the endpoint resolved it. Optional by
      // decision — a research or monitoring process produces nothing — so an
      // absent outcome renders nothing at all rather than an empty row. A null
      // href means the owning module is absent from this deployment and the
      // label snapshot is all a reader gets.
      const produced = headerCall.result?.outcome ?? null
      setOutcome(produced ? { value: produced, href: produced.href ?? null } : null)

      const map = new Map<string, RunView>()
      for (const run of instanceRuns) map.set(run.id, run)
      setRunsById(new Map(map))
      const runIds = Array.from(new Set(proposalRows.map((p) => p.runId))).filter((id) => id && !map.has(id))
      if (runIds.length > 0) {
        const runsCall = await apiCall<ListResponse>(
          `/api/agent_orchestrator/runs?ids=${runIds.map((id) => encodeURIComponent(id)).join(',')}&pageSize=${Math.min(runIds.length, 100)}`,
          undefined,
          { fallback: { items: [] } },
        )
        if (!cancelled && runsCall.ok) {
          for (const row of runsCall.result?.items ?? []) {
            const run = mapRun(row)
            if (run) map.set(run.id, run)
          }
          setRunsById(new Map(map))
        }
      }
      if (!cancelled) setIsLoading(false)
    }
    if (workflowInstanceId) void load()
    return () => {
      cancelled = true
    }
  }, [workflowInstanceId, t])

  const steps = React.useMemo(
    () => buildSteps(proposals, runsById, t, dateLocaleSettings.timeZone),
    [proposals, runsById, t, dateLocaleSettings.timeZone],
  )
  const stages = React.useMemo(
    () => buildStages(proposals, projection?.currentStage ?? null),
    [proposals, projection],
  )

  const [selectedId, setSelectedId] = React.useState<string>('')
  // Default focus: the first pending step (the one demanding a decision), else
  // the newest step — never the oldest, which is history the operator has seen.
  const selected =
    steps.find((step) => step.id === selectedId) ??
    steps.find((step) => step.disposition === 'pending') ??
    steps[steps.length - 1]

  const openTrace = React.useCallback(() => {
    if (selected?.runId) {
      router.push(`/backend/traces/${selected.runId}`)
      return
    }
    router.push('/backend/traces')
  }, [router, selected])

  const reviewSelectedInCaseload = React.useCallback(() => {
    if (selected?.proposalId) {
      router.push(`/backend/caseload/${encodeURIComponent(selected.proposalId)}`)
    }
  }, [router, selected])

  const oldestPendingProposalId = React.useMemo(
    () => proposals.find((proposal) => proposal.disposition === 'pending')?.id ?? null,
    [proposals],
  )

  if (isLoading) {
    return (
      <Page>
        <PageBody>
          <LoadingMessage label={t('agent_orchestrator.process.list.title')} />
        </PageBody>
      </Page>
    )
  }

  if (error || !projection) {
    return (
      <Page>
        <PageBody>
          <div className="mb-4">
            <Button type="button" variant="outline" size="sm" onClick={() => router.back()}>
              {t('agent_orchestrator.process.back')}
            </Button>
          </div>
          <ErrorMessage label={error ?? t('agent_orchestrator.process.detail.error')} />
        </PageBody>
      </Page>
    )
  }

  const process = projection
  const currentStageIndex = stages.findIndex(
    (stage) => stage.key === process.currentStage || stage.label === process.currentStage,
  )
  // Terminal processes render every stage as done — no phantom "current" stage
  // on a completed/failed/cancelled case.
  const isTerminal = ['auto_completed', 'completed', 'failed', 'cancelled'].includes(process.status)
  /**
   * The business-facing milestone view: the declared stages, with what the
   * workflow announced marked done. Falls back to the raw step ids the activity
   * observed when the process declares none, so an execution without a milestone
   * vocabulary still reads as a sequence.
   */
  const stageRows: Array<{ key: string; label: string; state: StageState }> =
    milestoneStages.length > 0
      ? milestoneStages
      : stages.map((stage, index) => ({
          ...stage,
          state: isTerminal
            ? 'done'
            : currentStageIndex < 0
              ? 'upcoming'
              : index < currentStageIndex
                ? 'done'
                : index === currentStageIndex
                  ? 'current'
                  : 'upcoming',
        }))
  const claimedValue = formatSubjectValue(process.subjectValueMinor, process.subjectCurrency ?? process.currency, locale)
  const openedAge = formatAge(process.openedAt, t)

  // Day dividers are emitted inline as the day changes down the trace.
  let lastDay: string | null = null

  return (
    <Page>
      <PageBody>
        <div className="mb-4">
          <Button type="button" variant="outline" size="sm" onClick={() => router.push('/backend/processes')}>
            {t('agent_orchestrator.process.back')}
          </Button>
        </div>

        {degraded ? (
          <div className="mb-4 flex items-start gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            <Info className="mt-0.5 size-3.5 shrink-0" />
            <p>{t('agent_orchestrator.process.detail.degraded')}</p>
          </div>
        ) : null}

        {/* Claim header + stage stepper */}
        <section className="rounded-xl border border-border bg-card p-5 shadow-sm">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {process.subjectType ?? t('agent_orchestrator.process.list.title')}{' '}
                <span className="font-semibold text-foreground">
                  {process.subjectLabel ?? shortCaseId(process.workflowInstanceId)}
                </span>
              </p>
              <h1 className="mt-1 text-2xl font-bold tracking-tight text-foreground">
                {process.subjectTitle ?? process.workflowId ?? process.workflowInstanceId}
              </h1>
            </div>
            <div className="flex flex-col items-end gap-1.5">
              <div className="flex flex-wrap items-center gap-2">
                {process.status === 'waiting_on_you' && oldestPendingProposalId ? (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => router.push(`/backend/caseload/${encodeURIComponent(oldestPendingProposalId)}`)}
                  >
                    {t('agent_orchestrator.process.reviewInCaseload')}
                    <ArrowRight className="size-4" />
                  </Button>
                ) : null}
                {isAgentPreviewUiEnabled() ? (
                  <>
                    <Button type="button" variant="outline" size="sm" disabled>
                      {t('agent_orchestrator.process.actionPause')}
                    </Button>
                    <Button type="button" variant="outline" size="sm" disabled>
                      {t('agent_orchestrator.process.actionReassign')}
                    </Button>
                    <Button type="button" variant="outline" size="sm" disabled>
                      {t('agent_orchestrator.process.actionTakeOver')}
                    </Button>
                  </>
                ) : null}
              </div>
              {isAgentPreviewUiEnabled() ? (
                <p className="text-xs text-muted-foreground">{t('agent_orchestrator.process.actionsComingSoon')}</p>
              ) : null}
            </div>
          </div>

          <div className="mt-4 flex flex-wrap items-start gap-x-10 gap-y-4">
            {(() => {
              const facets = (process.subjectFacets ?? null) as { subjectParty?: string | null; ownerLabel?: string | null } | null
              return (
                <>
                  {facets?.subjectParty ? (
                    <HeaderFact
                      label={t('agent_orchestrator.process.factOwner')}
                      value={facets.subjectParty}
                    />
                  ) : null}
                  {claimedValue ? (
                    <HeaderFact label={t('agent_orchestrator.process.factClaimed')} value={claimedValue} />
                  ) : null}
                  {openedAge ? (
                    <HeaderFact label={t('agent_orchestrator.process.factOpened')} value={openedAge} />
                  ) : null}
                  {facets?.ownerLabel ? (
                    <HeaderFact
                      label={t('agent_orchestrator.process.factOwner')}
                      value={facets.ownerLabel}
                    />
                  ) : null}
                </>
              )
            })()}
            <div className="min-w-0">
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {t('agent_orchestrator.process.factState')}
              </p>
              <p className="mt-0.5 flex items-center gap-1.5 text-sm font-medium text-foreground">
                <span className={`size-2 shrink-0 rounded-full ${STATE_DOT[STATUS_TONE[process.status]]}`} />
                {t(STATUS_LABEL_KEY[process.status])}
              </p>
            </div>
            {/* Absent by design on a research or monitoring process — nothing renders. */}
            {outcome ? (
              <div className="min-w-0">
                <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {t('agent_orchestrator.process.factOutcome')}
                </p>
                <p className="mt-0.5">
                  <ProcessOutcomeLink outcome={outcome.value} href={outcome.href} t={t} />
                </p>
              </div>
            ) : null}
          </div>

          {stageRows.length > 0 ? (
            <div className="mt-5 border-t border-border pt-4">
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {t(
                  milestoneStages.length > 0
                    ? 'agent_orchestrator.process.milestonesTitle'
                    : 'agent_orchestrator.process.stagesObservedTitle',
                )}
              </p>
              <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-3">
                {stageRows.map((stage, index) => (
                  <React.Fragment key={stage.key}>
                    <div className="flex items-center gap-2">
                      <StageNode state={stage.state} position={index + 1} />
                      <span
                        className={
                          stage.state === 'upcoming'
                            ? 'text-sm text-muted-foreground'
                            : stage.state === 'current'
                              ? 'text-sm font-semibold text-foreground'
                              : 'text-sm text-foreground'
                        }
                      >
                        {stage.label}
                      </span>
                    </div>
                    {index < stageRows.length - 1 ? (
                      <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                    ) : null}
                  </React.Fragment>
                ))}
              </div>
            </div>
          ) : null}
        </section>

        <div className="mt-6">
          <CaseCostValueCard
            processDefinitionId={process.processDefinitionId ?? null}
            costMicros={process.costMicros ?? (process.costMinor != null ? process.costMinor * 10_000 : null)}
            runCount={process.runCount}
            subjectValueMinor={process.subjectValueMinor}
            subjectCurrency={process.subjectCurrency ?? null}
          />
        </div>

        {/* Split view: activity trace ↔ selected step detail */}
        <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,360px)_minmax(0,1fr)]">
          <section className="rounded-xl border border-border bg-card p-5 shadow-sm">
            <h2 className="text-sm font-semibold text-foreground">
              {t('agent_orchestrator.process.activityTrace')}
            </h2>

            <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5">
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <span className={`size-2 rounded-full ${ACTOR_DOT.agent}`} />
                {t('agent_orchestrator.process.legendProposes')}
              </span>
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <span className={`size-2 rounded-full ${ACTOR_DOT.system}`} />
                {t('agent_orchestrator.process.legendDisposes')}
              </span>
            </div>

            {steps.length === 0 ? (
              <p className="mt-4 text-sm text-muted-foreground">
                {t('agent_orchestrator.process.detail.noActivity')}
              </p>
            ) : (
              <div className="mt-4">
                {steps.map((step) => {
                  const showDay = step.day !== lastDay
                  lastDay = step.day
                  const isSelected = step.id === selected?.id
                  return (
                    <React.Fragment key={step.id}>
                      {showDay ? (
                        <div className="flex items-center gap-2">
                          <span className="relative flex w-5 flex-none items-center justify-center self-stretch py-1.5">
                            <span className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-border" />
                            <span className="relative size-1.5 rounded-full bg-muted-foreground ring-2 ring-card" />
                          </span>
                          <p className="py-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                            {dayLabelOf(step.day, t, locale, dateLocaleSettings)}
                          </p>
                        </div>
                      ) : null}
                      <button
                        type="button"
                        onClick={() => setSelectedId(step.id)}
                        aria-pressed={isSelected}
                        className="flex w-full items-stretch gap-2 text-left"
                      >
                        <span className="relative flex w-5 flex-none items-center justify-center">
                          <span className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-border" />
                          <span
                            className={`relative rounded-full ring-2 ring-card ${ACTOR_DOT[step.actorKind]} ${isSelected ? 'size-3' : 'size-2.5'}`}
                          />
                        </span>
                        <span
                          className={`flex min-w-0 flex-1 items-center gap-3 rounded-lg px-3 py-2.5 transition-colors ${isSelected ? 'bg-brand-violet-soft' : 'hover:bg-muted/50'}`}
                        >
                          {step.actorKind === 'system' ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src="/open-mercato.svg" alt="" className="size-7 shrink-0 rounded-md" />
                          ) : (
                            <span className="grid size-7 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
                              <Bot className="size-4" />
                            </span>
                          )}
                          <span className="min-w-0 flex-1">
                            <span className="flex items-center justify-between gap-2">
                              <span className="truncate text-sm font-medium text-foreground">{step.actor}</span>
                              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{step.time}</span>
                            </span>
                            <span className="mt-0.5 block truncate text-xs text-muted-foreground">{step.summary}</span>
                          </span>
                        </span>
                      </button>
                    </React.Fragment>
                  )
                })}
              </div>
            )}
          </section>

          {selected ? (
            <StepDetailPanel
              step={selected}
              dayLabel={dayLabelOf(selected.day, t, locale, dateLocaleSettings)}
              onOpenTrace={openTrace}
              onReviewInCaseload={reviewSelectedInCaseload}
            />
          ) : null}
        </div>
      </PageBody>
    </Page>
  )
}

function HeaderFact({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className="mt-0.5 truncate text-sm font-medium text-foreground">{value}</p>
    </div>
  )
}

function StageNode({ state, position }: { state: StageState; position: number }) {
  if (state === 'done') {
    return (
      <span className="grid size-6 shrink-0 place-items-center rounded-full bg-status-success-icon text-status-success-bg">
        <Check className="size-3.5" />
      </span>
    )
  }
  if (state === 'current') {
    return (
      <span className="grid size-6 shrink-0 place-items-center rounded-full border-2 border-brand-violet text-xs font-semibold tabular-nums text-brand-violet">
        {position}
      </span>
    )
  }
  return (
    <span className="grid size-6 shrink-0 place-items-center rounded-full border border-border text-xs tabular-nums text-muted-foreground">
      {position}
    </span>
  )
}
