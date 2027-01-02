"use client"

import * as React from 'react'
import { useRouter } from 'next/navigation'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { Check, CheckCheck, X, MinusCircle, ChevronRight, CornerDownRight, Timer, Hash, Coins, Wrench, Play, Flag, ListTree, Plus, RotateCcw, Workflow, Inbox, ClipboardCheck, GitCompare } from 'lucide-react'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { hasFeature } from '@open-mercato/shared/security/features'
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@open-mercato/ui/primitives/breadcrumb'
import { Button } from '@open-mercato/ui/primitives/button'
import { Popover, PopoverTrigger, PopoverContent } from '@open-mercato/ui/primitives/popover'
import { SimpleTooltip } from '@open-mercato/ui/primitives/tooltip'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { apiCall, apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { BRIDGE_RECONNECTED_EVENT_ID, useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { InjectionSpot } from '@open-mercato/ui/backend/injection/InjectionSpot'
import { extensionPoints } from '../../../extension-points'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useCoalescedReload } from '../../../components/useCoalescedReload'
import {
  mapRunDetail,
  formatConfidence,
  formatDateTime,
  formatDurationMs,
  formatTokens,
  formatCost,
  formatNumber,
  type ContextBundleView,
  type ProposalView,
  type RunDetailView,
} from '../../../components/types'
import { deriveReasoning } from '../../../components/proposalFactsData'
import {
  autoDispositionBlockMessageKey,
  proposalCaseStatus,
  proposalCaseStatusVariant,
} from '../../../components/proposalCaseStatus'
import { findProposalOption, normalizeProposalEnvelope, rankProposalOptions } from '../../../data/proposalEnvelope'
import { runStatusVariant, runStatusLabelKey, confidenceFace, confidencePctOf, ConfidenceFaceValue } from '../../../components/cockpitStatus'
import { ContentHiddenLabel, ContentHiddenNotice } from '../../../components/ContentHiddenNotice'
import { EmptyArt } from '../../../components/EmptyArt'
import { RunManifestCard } from '../../../components/RunManifestCard'
import { InspectorCard } from '../../../components/trace/InspectorCard'
import { GuardrailsCard } from '../../../components/trace/GuardrailsCard'
import {
  REVIEW_DISPOSITION_VARIANT,
  ReviewAcknowledgementDialog,
  RunReviewSummaryBlock,
} from '../../../components/trace/ReviewAcknowledgementDialog'
import { LlmStepMetadataCard, useCanViewContent } from '../../../components/trace/LlmStepMetadataCard'
import { RunCopyMenu } from '../../../components/trace/RunCopyMenu'
import { OtelTraceLink } from '../../../components/trace/OtelTraceLink'
import { RunActionsCard } from '../../../components/trace/RunActionsCard'
import { RunFilesCard } from '../../../components/trace/RunFilesCard'
import { RunHierarchySection } from '../../../components/trace/RunHierarchySection'
import { TraceExplorer } from '../../../components/trace/TraceExplorer'
import { isRunGated } from '../../../components/trace/runGate'
import { agentLabelFor, useAgentLabelMap } from '../../../components/useAgentLabels'
import { isAgentPreviewUiEnabled } from '../../../lib/featureFlags'
import { isRunReviewEligible } from '../../../data/validators'
import { reasoningOutputRelation, resolveRunReasoningTokensFromSpans } from '../../../lib/trace/runReasoningTokens'

const RunCompareDialog = dynamic(() => import('../../../components/trace/RunCompareDialog'), { ssr: false })

function parseTime(value: string | null): number | null {
  if (!value) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function MetricItem({
  label,
  value,
  icon: Icon,
  iconClassName,
}: {
  label: string
  value: string
  icon: React.ComponentType<{ className?: string }>
  iconClassName?: string
}) {
  return (
    <div className="flex items-center gap-1.5" data-testid="run-metric">
      <Icon className={`size-3.5 shrink-0 text-muted-foreground ${iconClassName ?? ''}`} />
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="text-sm font-medium tabular-nums text-foreground">{value}</span>
    </div>
  )
}

// Context assembled (TDCR) — the run's persisted AgentContextBundle: routed
// sources as chips, the "+N pruned" chip expands to reveal what was dropped, so
// the routed-vs-pruned decision is inspectable.
function contextSourceLabel(source: { ref: string; locator: string | null }): string {
  return source.locator ?? source.ref
}

function ContextAssembledCard({ bundle }: { bundle: ContextBundleView | null }) {
  const t = useT()
  const [showPruned, setShowPruned] = React.useState(false)
  if (!bundle) {
    return (
      <InspectorCard
        title={t('agent_orchestrator.traces.detail.context')}
        hint={t('agent_orchestrator.traces.detail.contextHint')}
      >
        <p className="text-sm text-muted-foreground">{t('agent_orchestrator.traces.detail.contextEmpty')}</p>
      </InspectorCard>
    )
  }
  if (bundle.contentRedacted) {
    return (
      <InspectorCard
        title={t('agent_orchestrator.traces.detail.context')}
        hint={t('agent_orchestrator.traces.detail.contextHint')}
      >
        <ContentHiddenNotice />
      </InspectorCard>
    )
  }
  const routed = bundle.routedSources
  const pruned = bundle.prunedSources
  return (
    <InspectorCard
      title={t('agent_orchestrator.traces.detail.context')}
      hint={t('agent_orchestrator.traces.detail.contextHint')}
    >
      <p className="text-sm text-muted-foreground">
        {t('agent_orchestrator.traces.detail.contextSummary', undefined, {
          routed: routed.length,
          total: routed.length + pruned.length,
          used: formatTokens(bundle.tokensUsed) ?? '—',
          budget: formatTokens(bundle.tokenBudget) ?? '—',
        })}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        {routed.map((source, index) => (
          <span
            key={`${source.kind}:${source.ref}:${index}`}
            title={`${source.kind}: ${source.ref}`}
            className="max-w-56 truncate rounded-md border border-transparent bg-brand-violet-soft px-2 py-1 font-mono text-xs text-brand-violet"
          >
            {contextSourceLabel(source)}
          </span>
        ))}
        {showPruned
          ? pruned.map((source, index) => (
              <span
                key={`${source.kind}:${source.ref}:${index}`}
                title={`${source.kind}: ${source.ref} — ${source.reason}`}
                className="max-w-56 truncate rounded-md border border-dashed border-border px-2 py-1 font-mono text-xs text-muted-foreground"
              >
                {source.ref}
              </span>
            ))
          : null}
        {pruned.length > 0 ? (
          <button
            type="button"
            onClick={() => setShowPruned((value) => !value)}
            className="rounded-md border border-dashed border-border px-2 py-1 font-mono text-xs text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground"
          >
            {showPruned
              ? t('agent_orchestrator.traces.detail.contextHidePruned')
              : t('agent_orchestrator.traces.detail.contextPruned', undefined, { count: pruned.length })}
          </button>
        ) : null}
      </div>
    </InspectorCard>
  )
}

// Illustrative (Sample) model comparison — a confidence-bar leaderboard so the
// speed/cost/quality trade-off reads at a glance instead of as a flat table.
const MODEL_ALTERNATIVES = [
  { model: 'claude-sonnet-4.x', confidence: 0.79, cost: 0.42 },
  { model: 'gpt-4o', confidence: 0.83, cost: 1.1 },
]

function ModelComparisonCard({ currentModel }: { currentModel: string | null }) {
  const t = useT()
  const current = { model: currentModel ?? 'gpt-4o-mini', confidence: 0.86, cost: 2.05, current: true }
  const rows = [current, ...MODEL_ALTERNATIVES.map((row) => ({ ...row, current: false }))]
  const cheapest = rows.reduce((min, row) => (row.cost < min.cost ? row : min), rows[0])
  const cheaperPct = Math.round((1 - cheapest.cost / current.cost) * 100)
  const confLowerPct = Math.round((1 - cheapest.confidence / current.confidence) * 100)
  const showVerdict = cheapest.model !== current.model && cheaperPct > 0 && confLowerPct >= 0
  return (
    <InspectorCard
      title={t('agent_orchestrator.traces.detail.modelComparison')}
      sampleLabel={t('agent_orchestrator.common.sample')}
    >
      <div className="flex items-center gap-3 pb-2 text-xs text-muted-foreground">
        <span className="min-w-0 flex-1" />
        <span className="w-16 text-right">{t('agent_orchestrator.traces.detail.confidence')}</span>
        <span className="w-16 text-right">{t('agent_orchestrator.traces.detail.cost')}</span>
      </div>
      <ul className="space-y-2">
        {rows.map((row) => (
          <li key={row.model} className="flex items-center gap-3 text-xs">
            <span className="flex min-w-0 flex-1 items-center gap-2 font-mono text-foreground">
              <span className="truncate">{row.model}</span>
              {row.current ? (
                <span className="shrink-0 rounded-md border border-border bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                  {t('agent_orchestrator.traces.detail.modelCurrent')}
                </span>
              ) : null}
              {!row.current && row.model === cheapest.model ? (
                <span className="shrink-0 rounded-md border border-border bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                  {t('agent_orchestrator.traces.detail.modelCheapest')}
                </span>
              ) : null}
            </span>
            <ConfidenceFaceValue confidence={row.confidence} display={row.confidence.toFixed(2)} className="w-16 justify-end text-muted-foreground" />
            <span className="w-16 text-right font-medium tabular-nums text-foreground">{row.cost.toFixed(2)} zł</span>
          </li>
        ))}
      </ul>
      {showVerdict ? (
        <p className="mt-3 border-t border-border pt-3 text-xs text-muted-foreground">
          {t('agent_orchestrator.traces.detail.modelVerdict', undefined, {
            model: cheapest.model,
            cost: cheaperPct,
            conf: confLowerPct,
          })}
        </p>
      ) : null}
    </InspectorCard>
  )
}

// Tool calls as an accordion — each row expands to its captured request and
// response (both are real, redacted summaries from the trace).
// Real reasoning chain: the persisted rationale(s) of the run's proposal(s),
// then rationales of nested upstream findings carried in the run input — the
// same derivation the Caseload decision panel uses (`deriveReasoning`).
/**
 * `output` is passed only so the card can drop what the Output JSON already
 * shows verbatim. Reasoning stays the readable home for the rationale; Output
 * stays the raw record. Neither should print the same sentence twice.
 */
function ReasoningCard({
  proposals,
  input,
  output,
  contentRedacted,
}: {
  proposals: ProposalView[]
  input: unknown
  output: unknown
  contentRedacted?: boolean
}) {
  const t = useT()
  const renderedOutput = React.useMemo(() => {
    if (output == null) return ''
    try {
      return typeof output === 'string' ? output : JSON.stringify(output)
    } catch {
      return ''
    }
  }, [output])
  const derived = React.useMemo(
    () => [
      ...proposals.flatMap((proposal) => deriveReasoning(proposal.rationale, null)),
      ...deriveReasoning(null, input),
    ],
    [proposals, input],
  )
  const items = React.useMemo(
    () =>
      renderedOutput.length > 0
        ? derived.filter((item) => !(item.text && renderedOutput.includes(item.text)))
        : derived,
    [derived, renderedOutput],
  )
  if (contentRedacted) {
    return (
      <InspectorCard title={t('agent_orchestrator.traces.detail.reasoning')}>
        <ContentHiddenNotice />
      </InspectorCard>
    )
  }
  // Nothing left BECAUSE Output already carries it is not the same as nothing
  // to say — the "no reasoning" empty state would be a lie, so drop the card.
  if (items.length === 0 && derived.length > 0) return null
  return (
    <InspectorCard
      title={t('agent_orchestrator.traces.detail.reasoning')}
      hint={
        items.length > 0
          ? t('agent_orchestrator.traces.detail.reasoningHint', undefined, { count: items.length })
          : undefined
      }
    >
      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('agent_orchestrator.traces.detail.noReasoning')}</p>
      ) : (
        <ol className="space-y-2">
          {items.map((item, index) => (
            <li key={index} className="flex gap-3">
              <span className="grid size-5 shrink-0 place-items-center rounded-md bg-muted text-xs font-medium tabular-nums text-muted-foreground">
                {index + 1}
              </span>
              <span className="text-sm text-foreground">
                {item.label ? <span className="font-medium">{item.label}: </span> : null}
                {item.text}
              </span>
            </li>
          ))}
        </ol>
      )}
    </InspectorCard>
  )
}

/**
 * WHICH option the run's proposals were disposed with, and BY WHOM
 * (spec `2026-08-11-agent-taxonomy.md`, Phase 4 step 13).
 *
 * A trace that records only "approved" hides the decision: with N ranked
 * alternatives the interesting fact is which one ran and who chose it.
 * A rule verdict carries `dispositionRule` (`threshold` for an auto-approval); a
 * human verdict carries `dispositionByUserId`, shown by the server-resolved
 * `dispositionByName` when available.
 */
function DispositionCard({ proposals }: { proposals: ProposalView[] }) {
  const t = useT()
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()
  if (proposals.length === 0) return null
  return (
    <InspectorCard title={t('agent_orchestrator.traces.detail.disposition')}>
      <ul className="space-y-3">
        {proposals.map((proposal) => {
          const options = rankProposalOptions(normalizeProposalEnvelope(proposal.payload).options)
          const chosen = proposal.selectedOptionId
            ? findProposalOption(proposal.payload, proposal.selectedOptionId)
            : null
          const chosenRank = chosen ? options.findIndex((option) => option.id === chosen.id) + 1 : 0
          const disposedByRule = proposal.dispositionRule != null
          const autoBlockMessageKey = autoDispositionBlockMessageKey(proposal.autoDispositionBlock)
          return (
            <li key={proposal.id} className="space-y-1.5 border-b border-border pb-3 last:border-0 last:pb-0">
              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge variant={proposalCaseStatusVariant(proposal.disposition)} dot>
                  {t(proposal.disposition === 'edited'
                    ? 'agent_orchestrator.disposition.edited'
                    : `agent_orchestrator.caseload.status.${proposalCaseStatus(proposal.disposition)}`)}
                </StatusBadge>
                <span className="font-mono text-xs text-muted-foreground">{proposal.id.slice(0, 8)}</span>
                <span className="ml-auto text-xs text-muted-foreground">
                  {formatDateTime(proposal.updatedAt, locale, dateLocaleSettings) ?? ''}
                </span>
              </div>
              <dl className="grid grid-cols-[110px_1fr] gap-x-3 gap-y-1 text-sm">
                <dt className="text-muted-foreground">{t('agent_orchestrator.traces.detail.chosenOption')}</dt>
                <dd className="min-w-0 text-foreground">
                  {proposal.contentRedacted ? (
                    <ContentHiddenLabel />
                  ) : chosen ? (
                    <span className="truncate">
                      {t('agent_orchestrator.proposal.options.rank', undefined, { rank: chosenRank })} · {chosen.label}
                    </span>
                  ) : (
                    <span className="text-muted-foreground">
                      {options.length === 0
                        ? t('agent_orchestrator.proposal.options.noneProposed.title')
                        : t('agent_orchestrator.traces.detail.noChosenOption')}
                    </span>
                  )}
                </dd>
                <dt className="text-muted-foreground">{t('agent_orchestrator.traces.detail.disposedBy')}</dt>
                <dd className="min-w-0 truncate text-foreground">
                  {disposedByRule ? (
                    proposal.dispositionRule === 'threshold' ? (
                      t('agent_orchestrator.traces.detail.disposedByRule')
                    ) : (
                      <span title={proposal.dispositionRule ?? undefined}>{t('agent_orchestrator.audit.operator.rule')}</span>
                    )
                  ) : proposal.dispositionByUserId == null ? (
                    <span className="text-muted-foreground">
                      {proposal.disposition === 'pending' ? t('agent_orchestrator.traces.detail.notDisposed') : '—'}
                    </span>
                  ) : (
                    <span title={proposal.dispositionByUserId}>{proposal.dispositionByName ?? proposal.dispositionByUserId}</span>
                  )}
                </dd>
                {proposal.contentRedacted && proposal.disposition !== 'pending' ? (
                  <>
                    <dt className="text-muted-foreground">{t('agent_orchestrator.audit.col.reason')}</dt>
                    <dd className="min-w-0">
                      <ContentHiddenLabel />
                    </dd>
                  </>
                ) : proposal.dispositionReason ? (
                  <>
                    <dt className="text-muted-foreground">{t('agent_orchestrator.audit.col.reason')}</dt>
                    <dd className="min-w-0 break-words text-foreground">{proposal.dispositionReason}</dd>
                  </>
                ) : null}
                {options.length > 1 ? (
                  <>
                    <dt className="text-muted-foreground">{t('agent_orchestrator.traces.detail.optionsOffered')}</dt>
                    <dd className="tabular-nums text-foreground">{options.length}</dd>
                  </>
                ) : null}
              </dl>
              {autoBlockMessageKey ? (
                <p className="text-sm text-status-warning-text">{t(autoBlockMessageKey)}</p>
              ) : null}
            </li>
          )
        })}
      </ul>
    </InspectorCard>
  )
}

export default function AgentRunTracePage({ params }: { params?: { id?: string } }) {
  const t = useT()
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()
  const router = useRouter()
  const scopeVersion = useOrganizationScopeVersion()
  const lastScopeVersionRef = React.useRef(scopeVersion)
  const runId = params?.id ?? ''
  const [detail, setDetail] = React.useState<RunDetailView | null>(null)
  const [isLoading, setIsLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [reloadToken, setReloadToken] = React.useState(0)
  const loadedRunRef = React.useRef<string | null>(null)
  const [addingToEvals, setAddingToEvals] = React.useState(false)
  const [inEvalSet, setInEvalSet] = React.useState(false)
  const [flagging, setFlagging] = React.useState(false)
  const [rerunning, setRerunning] = React.useState(false)
  const [compareOpen, setCompareOpen] = React.useState(false)
  const [reviewDialogOpen, setReviewDialogOpen] = React.useState(false)
  const canViewContent = useCanViewContent()
  const { payload: chromePayload } = useBackendChrome()
  const canManageGuardrails = React.useMemo(() => {
    const granted = chromePayload?.grantedFeatures
    return Array.isArray(granted) && hasFeature(granted, 'agent_orchestrator.guardrail.manage')
  }, [chromePayload?.grantedFeatures])

  const { runMutation, retryLastMutation } = useGuardedMutation<{ retryLastMutation: () => Promise<boolean> }>({
    contextId: 'agent_orchestrator.traces',
    blockedMessage: t('agent_orchestrator.proposal.flash.blocked'),
  })

  const addToEvals = React.useCallback(async () => {
    setAddingToEvals(true)
    try {
      let created = true
      await runMutation({
        operation: async () => {
          const call = await apiCallOrThrow<{ evalCase: { id: string; status: string }; created: boolean }>(
            `/api/agent_orchestrator/runs/${encodeURIComponent(runId)}/eval-case`,
            { method: 'POST' },
          )
          created = call.result?.created ?? true
        },
        context: { retryLastMutation },
      })
      setInEvalSet(true)
      flash(
        created
          ? t('agent_orchestrator.traces.detail.actionAddEvalDone')
          : t('agent_orchestrator.traces.detail.actionAddEvalExists'),
        'success',
      )
    } catch (err) {
      flash(err instanceof Error ? err.message : t('agent_orchestrator.traces.detail.actionAddEvalError'), 'error')
    } finally {
      setAddingToEvals(false)
    }
  }, [runMutation, retryLastMutation, runId, t])

  const toggleFlag = React.useCallback(async () => {
    setFlagging(true)
    try {
      let flagState: { flagged: boolean; flaggedAt: string | null } | null = null
      await runMutation({
        operation: async () => {
          const call = await apiCallOrThrow<{ flagged: boolean; flaggedAt: string | null }>(
            `/api/agent_orchestrator/runs/${encodeURIComponent(runId)}/flag`,
            { method: 'POST' },
          )
          flagState = call.result ?? null
        },
        context: { retryLastMutation },
      })
      if (flagState) {
        const next = flagState as { flagged: boolean; flaggedAt: string | null }
        setDetail((current) =>
          current ? { ...current, run: { ...current.run, flaggedAt: next.flaggedAt, updatedAt: null } } : current,
        )
        setReloadToken((token) => token + 1)
        flash(
          next.flagged
            ? t('agent_orchestrator.traces.detail.actionFlagDone')
            : t('agent_orchestrator.traces.detail.actionUnflagDone'),
          'success',
        )
      }
    } catch (err) {
      flash(err instanceof Error ? err.message : t('agent_orchestrator.traces.detail.actionFlagError'), 'error')
    } finally {
      setFlagging(false)
    }
  }, [runMutation, retryLastMutation, runId, t])

  const rerunAgent = React.useCallback(async () => {
    setRerunning(true)
    try {
      let newRunId: string | null = null
      await runMutation({
        operation: async () => {
          const call = await apiCallOrThrow<{ runId: string | null }>(
            `/api/agent_orchestrator/runs/${encodeURIComponent(runId)}/rerun`,
            { method: 'POST' },
          )
          newRunId = call.result?.runId ?? null
        },
        context: { retryLastMutation },
      })
      flash(t('agent_orchestrator.traces.detail.actionRerunDone'), 'success')
      if (newRunId) router.push(`/backend/traces/${encodeURIComponent(newRunId)}`)
    } catch (err) {
      flash(err instanceof Error ? err.message : t('agent_orchestrator.traces.detail.actionRerunError'), 'error')
    } finally {
      setRerunning(false)
    }
  }, [runMutation, retryLastMutation, runId, router, t])

  React.useEffect(() => {
    let cancelled = false
    const scopeChanged = lastScopeVersionRef.current !== scopeVersion
    lastScopeVersionRef.current = scopeVersion
    if (scopeChanged) {
      loadedRunRef.current = null
      setDetail(null)
      setInEvalSet(false)
      setCompareOpen(false)
      setReviewDialogOpen(false)
    }
    async function load() {
      // Live-refresh reloads (same run already rendered) refetch silently —
      // no loading flash while the operator is reading the trace.
      const silent = !scopeChanged && loadedRunRef.current === runId
      if (!silent) setIsLoading(true)
      setError(null)
      const call = await apiCall<Record<string, unknown>>(
        `/api/agent_orchestrator/runs/${encodeURIComponent(runId)}`,
        undefined,
        { fallback: {} },
      )
      if (cancelled) return
      if (!call.ok) {
        loadedRunRef.current = null
        setDetail(null)
        setError(t('agent_orchestrator.traces.detail.error'))
        setIsLoading(false)
        return
      }
      loadedRunRef.current = runId
      setDetail(mapRunDetail(call.result ?? {}))
      setIsLoading(false)
    }
    if (runId) void load()
    return () => {
      cancelled = true
    }
  }, [t, runId, reloadToken, scopeVersion])

  // Live refresh: a "Running" trace updates when its run completes or its
  // trace ingests (broadcast payloads carry the run id — filter client-side).
  const coalescedDetailReload = useCoalescedReload(
    React.useCallback(() => setReloadToken((token) => token + 1), []),
  )
  useAppEvent(
    'agent_orchestrator.run.completed',
    (event) => {
      if (event.payload?.id === runId) coalescedDetailReload()
    },
    [runId],
  )
  useAppEvent(
    'agent_orchestrator.run.progress',
    (event) => {
      if (event.payload?.id === runId && event.payload?.external === true) coalescedDetailReload()
    },
    [runId],
  )
  useAppEvent(
    'agent_orchestrator.run.ingested',
    (event) => {
      if (event.payload?.id === runId) coalescedDetailReload()
    },
    [runId],
  )
  useAppEvent(
    'agent_orchestrator.run.review_acknowledged',
    (event) => {
      if (event.payload?.agentRunId === runId) coalescedDetailReload()
    },
    [runId],
  )
  useAppEvent(
    BRIDGE_RECONNECTED_EVENT_ID,
    () => {
      coalescedDetailReload()
    },
    [runId],
  )

  const agentLabels = useAgentLabelMap()

  return (
    <Page>
      <PageBody>
        <div className="mb-4">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              if (!isLoading && (error || !detail)) router.back()
              else router.push('/backend/traces')
            }}
          >
            {t('agent_orchestrator.traces.detail.back')}
          </Button>
        </div>

        {isLoading ? (
          <LoadingMessage label={t('agent_orchestrator.traces.detail.title')} />
        ) : error ? (
          <ErrorMessage label={error} />
        ) : !detail ? (
          <ErrorMessage label={t('agent_orchestrator.traces.detail.error')} />
        ) : (
          (() => {
            const run = detail.run
            // A run whose input reproduced an approved golden case is scored twice —
            // once online (against its own output) and once against the golden case's
            // `expected` (tagged `matchedEvalCaseId`). Dedupe by assertion key,
            // preferring the online verdict, so each assertion shows once; the golden
            // match is surfaced as its own header badge, not a duplicate list.
            const dedupedEvalResults = (() => {
              const seen = new Set<string>()
              const out: typeof detail.evalResults = []
              for (const result of [...detail.evalResults].sort(
                (a, b) => (a.matchedEvalCaseId == null ? 0 : 1) - (b.matchedEvalCaseId == null ? 0 : 1),
              )) {
                if (seen.has(result.assertionKey)) continue
                seen.add(result.assertionKey)
                out.push(result)
              }
              return out
            })()
            // Skipped results (passed === null) are excluded from BOTH sides of the
            // ratio: counting them in the denominator would report "3 of 5 passed"
            // for a run where two assertions never applied.
            const evalApplied = dedupedEvalResults.filter((result) => result.passed !== null)
            const evalTotal = evalApplied.length
            const evalPass = evalApplied.filter((result) => result.passed === true).length
            const evalSkipped = dedupedEvalResults.length - evalTotal
            const allPassed = evalTotal > 0 && evalPass === evalTotal
            const tokensTotal =
              run.inputTokens != null || run.outputTokens != null
                ? (run.inputTokens ?? 0) + (run.outputTokens ?? 0)
                : null
            const tokensLabel = formatTokens(tokensTotal)
            const reasoningTokens = resolveRunReasoningTokensFromSpans(run, detail.spans)
            const formattedReasoning = reasoningTokens != null ? formatNumber(reasoningTokens, locale) : null
            const reasoningRelation = reasoningOutputRelation(run.runtime)
            const reasoningNote = formattedReasoning
              ? reasoningRelation === 'included'
                ? t('agent_orchestrator.traces.detail.tokensReasoningIncluded', 'incl. {count} reasoning', {
                    count: formattedReasoning,
                  })
                : reasoningRelation === 'separate'
                  ? t('agent_orchestrator.traces.detail.tokensReasoningSeparate', '+{count} reasoning', {
                      count: formattedReasoning,
                    })
                  : t('agent_orchestrator.traces.detail.tokensReasoning', '{count} reasoning', {
                      count: formattedReasoning,
                    })
              : null
            const tokensDetailValue = `${formatNumber(run.inputTokens ?? 0, locale) ?? '0'} ${t('agent_orchestrator.agentDetail.tokens.in', 'in')} · ${formatNumber(run.outputTokens ?? 0, locale) ?? '0'} ${t('agent_orchestrator.agentDetail.tokens.out', 'out')}${reasoningNote ? ` (${reasoningNote})` : ''}`
            const costLabel = formatCost(run.costMicros, run.costMinor, run.currency, locale)
            const gated = isRunGated(detail.proposals)
            const reviewEligible = !flagging && run.updatedAt != null && isRunReviewEligible({
              status: run.status,
              evalPassed: run.evalPassed,
              confidence: run.confidence,
              integrityOutcome: detail.integrityOutcome,
            })
            const runLabel = run.externalRunId ?? `RUN-${run.id.slice(0, 8)}`
            const subtitle = [
              run.agentId,
              run.agentVersion ? `v${run.agentVersion}` : null,
              run.model,
              run.runtime,
            ].filter(Boolean).join(' — ')
            const agentLabel = agentLabelFor(agentLabels, run.agentId)
            const parentRunId = detail.parentRun?.id ?? run.parentRunId ?? null
            const parentRunLabel = detail.parentRun
              ? `${agentLabelFor(agentLabels, detail.parentRun.agentId)} (${detail.parentRun.externalRunId ?? `RUN-${detail.parentRun.id.slice(0, 8)}`})`
              : parentRunId
                ? `RUN-${parentRunId.slice(0, 8)}`
                : null
            return (
              <div className="space-y-6">
                {parentRunId && parentRunLabel ? (
                  <Breadcrumb
                    divider="arrow"
                    aria-label={t('agent_orchestrator.traces.hierarchy.breadcrumbLabel', 'Run hierarchy')}
                    data-testid="trace-detail-hierarchy-breadcrumb"
                  >
                    <BreadcrumbList>
                      <BreadcrumbItem>
                        <BreadcrumbLink asChild>
                          <Link href="/backend/traces">{t('agent_orchestrator.traces.title')}</Link>
                        </BreadcrumbLink>
                      </BreadcrumbItem>
                      <BreadcrumbSeparator />
                      <BreadcrumbItem>
                        <BreadcrumbLink asChild>
                          <Link
                            href={`/backend/traces/${encodeURIComponent(parentRunId)}`}
                            data-testid="trace-detail-parent-link"
                          >
                            <span className="text-muted-foreground">
                              {t('agent_orchestrator.traces.hierarchy.parentRun', 'Parent run')}:
                            </span>{' '}
                            {parentRunLabel}
                          </Link>
                        </BreadcrumbLink>
                      </BreadcrumbItem>
                      <BreadcrumbSeparator />
                      <BreadcrumbItem>
                        <BreadcrumbPage>{`${agentLabel} (${runLabel})`}</BreadcrumbPage>
                      </BreadcrumbItem>
                    </BreadcrumbList>
                  </Breadcrumb>
                ) : null}

                {/* Header + run stats — one card */}
                <section className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
                  <div className="p-5">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-mono font-medium text-brand-violet">{runLabel}</span>
                      <StatusBadge variant={runStatusVariant(run.status)}>
                        {t(runStatusLabelKey(run.status))}
                      </StatusBadge>
                      {parentRunId ? (
                        <span data-testid="trace-detail-subagent-badge">
                          <Tag variant="neutral" leading={<CornerDownRight className="size-3" aria-hidden="true" />}>
                            {t('agent_orchestrator.traces.badge.subAgent', 'Sub-agent')}
                          </Tag>
                        </span>
                      ) : null}
                      {run.source === 'eval' ? (
                        <span data-testid="trace-detail-eval-badge">
                          <StatusBadge variant="info">{t('agent_orchestrator.traces.badge.eval')}</StatusBadge>
                        </span>
                      ) : run.source === 'draft' ? (
                        <span data-testid="trace-detail-draft-badge">
                          <StatusBadge variant="warning">{t('agent_orchestrator.traces.badge.draft', 'Draft')}</StatusBadge>
                        </span>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {evalTotal > 0 ? (
                        <StatusBadge variant={allPassed ? 'success' : 'error'}>
                          {t('agent_orchestrator.traces.detail.evalsBadge', undefined, {
                            passed: evalPass,
                            total: evalTotal,
                          })}
                        </StatusBadge>
                      ) : null}
                      {run.goldenCaseId ? (
                        <StatusBadge variant={run.goldenPassed === false ? 'error' : 'success'}>
                          {t('agent_orchestrator.traces.detail.goldenMatch', 'Golden match')}
                        </StatusBadge>
                      ) : null}
                      {gated ? (
                        <StatusBadge variant="info">{t('agent_orchestrator.traces.detail.gated')}</StatusBadge>
                      ) : null}
                      {detail.review ? (
                        <span data-testid="trace-detail-reviewed-badge">
                          <StatusBadge variant={REVIEW_DISPOSITION_VARIANT[detail.review.disposition]} dot>
                            {t('agent_orchestrator.traces.detail.review.headerBadge', undefined, {
                              disposition: t(
                                `agent_orchestrator.traces.detail.review.disposition.${detail.review.disposition}`,
                              ),
                            })}
                          </StatusBadge>
                        </span>
                      ) : null}
                    </div>
                  </div>

                  <div className="mt-2 flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 max-w-full">
                      <h1 className="text-2xl font-bold tracking-tight text-foreground [overflow-wrap:anywhere]">
                        <Link
                          href={`/backend/agents/${encodeURIComponent(run.agentId)}`}
                          className="underline-offset-4 hover:underline"
                          data-testid="run-agent-link"
                        >
                          {agentLabel}
                        </Link>
                      </h1>
                      {subtitle ? <p className="mt-0.5 font-mono text-sm text-muted-foreground [overflow-wrap:anywhere]">{subtitle}</p> : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {detail.proposals.length === 1 ? (
                        <SimpleTooltip side="bottom" content={t('agent_orchestrator.traces.detail.openProposalTooltip', 'Open the proposal this run produced')}>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => router.push(`/backend/caseload/${encodeURIComponent(detail.proposals[0].id)}`)}
                          >
                            <Inbox className="size-4" />
                            {t('agent_orchestrator.traces.detail.openProposal')}
                          </Button>
                        </SimpleTooltip>
                      ) : detail.proposals.length > 1 ? (
                        <Popover>
                          <PopoverTrigger asChild>
                            <Button variant="outline" size="sm">
                              <Inbox className="size-4" />
                              {t('agent_orchestrator.traces.detail.openProposal')}
                              <ChevronRight className="size-4 rotate-90" />
                            </Button>
                          </PopoverTrigger>
                          <PopoverContent align="end" className="w-64 p-1">
                            <div className="flex flex-col">
                              {[...detail.proposals]
                                .sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''))
                                .map((proposal) => (
                                  <button
                                    key={proposal.id}
                                    type="button"
                                    onClick={() => router.push(`/backend/caseload/${encodeURIComponent(proposal.id)}`)}
                                    className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm text-foreground transition-colors hover:bg-muted/60"
                                  >
                                    <span className="truncate font-mono text-xs">{proposal.id.slice(0, 8)}</span>
                                    <span className="shrink-0 text-xs text-muted-foreground">
                                      {formatDateTime(proposal.createdAt, locale, dateLocaleSettings) ?? ''}
                                    </span>
                                  </button>
                                ))}
                            </div>
                          </PopoverContent>
                        </Popover>
                      ) : null}
                      {detail.otel ? <OtelTraceLink link={detail.otel} /> : null}
                      {run.workflowInstanceId ? (
                        <SimpleTooltip side="bottom" content={t('agent_orchestrator.traces.detail.openProcessTooltip', 'Open the workflow run that started this agent')}>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => router.push(`/backend/processes/${encodeURIComponent(run.workflowInstanceId!)}`)}
                          >
                            <Workflow className="size-4" />
                            {t('agent_orchestrator.proposal.openProcess')}
                          </Button>
                        </SimpleTooltip>
                      ) : null}
                      {inEvalSet ? (
                        <SimpleTooltip side="bottom" content={t('agent_orchestrator.traces.detail.actionViewEvalSetTooltip', 'Review the draft evaluation cases')}>
                          <Button
                            variant="outline"
                            size="sm"
                            // The eval-cases LIST was deleted by the
                            // agent-centric consolidation (#4489); only
                            // `eval-cases/[id]` is a registered route, so this
                            // used to be a dead end. Eval cases now live in the
                            // owning agent's workspace, which accepts both
                            // params.
                            onClick={() =>
                              router.push(
                                `/backend/agents/${encodeURIComponent(run.agentId)}?tab=evaluation&section=cases`,
                              )
                            }
                          >
                            <ClipboardCheck className="size-4" />
                            {t('agent_orchestrator.traces.detail.actionViewEvalSet')}
                          </Button>
                        </SimpleTooltip>
                      ) : (
                        <SimpleTooltip
                          side="bottom"
                          content={
                            run.contentRedacted
                              ? t('agent_orchestrator.contentHidden.action', 'This action needs the run content, which is hidden from you')
                              : t('agent_orchestrator.traces.detail.actionAddEvalTooltip', 'Save this run as a draft evaluation case')
                          }
                        >
                          <span className="inline-flex" tabIndex={run.contentRedacted ? 0 : undefined}>
                            <Button size="sm" onClick={() => void addToEvals()} disabled={addingToEvals || run.contentRedacted}>
                              <Plus className="size-4" />
                              {t('agent_orchestrator.traces.detail.actionAddEval')}
                            </Button>
                          </span>
                        </SimpleTooltip>
                      )}
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setCompareOpen(true)}
                        data-testid="run-compare-open"
                      >
                        <GitCompare className="size-4" />
                        {t('agent_orchestrator.trace.compareWith')}
                      </Button>
                      <RunCopyMenu run={run} spans={detail.spans} canViewContent={canViewContent} />
                      <SimpleTooltip
                        side="bottom"
                        content={
                          run.source === 'draft'
                            ? t('agent_orchestrator.traces.detail.actionRerunDraftDisabled', 'Draft runs cannot be re-run')
                            : run.contentRedacted
                              ? t('agent_orchestrator.contentHidden.action', 'This action needs the run content, which is hidden from you')
                              : t('agent_orchestrator.traces.detail.actionRerunTooltip', 'Re-run this agent with the same input')
                        }
                      >
                        <span className="inline-flex" tabIndex={run.source === 'draft' || run.contentRedacted ? 0 : undefined}>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => void rerunAgent()}
                            disabled={rerunning || run.source === 'draft' || run.contentRedacted}
                          >
                            <RotateCcw className="size-4" />
                            {t('agent_orchestrator.traces.detail.actionRerun')}
                          </Button>
                        </span>
                      </SimpleTooltip>
                      {reviewEligible && !detail.review && canManageGuardrails ? (
                        <SimpleTooltip
                          side="bottom"
                          content={t('agent_orchestrator.traces.detail.review.actionMarkReviewedTooltip')}
                        >
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => setReviewDialogOpen(true)}
                            data-testid="trace-detail-mark-reviewed"
                          >
                            <CheckCheck className="size-4" />
                            {t('agent_orchestrator.traces.detail.review.actionMarkReviewed')}
                          </Button>
                        </SimpleTooltip>
                      ) : null}
                      <SimpleTooltip side="bottom" content={run.flaggedAt ? t('agent_orchestrator.traces.detail.actionUnflagTooltip', 'Remove the review flag from this run') : t('agent_orchestrator.traces.detail.actionFlagTooltip', 'Flag this run for review')}>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => void toggleFlag()}
                          disabled={flagging}
                        >
                          <Flag className={run.flaggedAt ? 'size-4 text-status-warning-text' : 'size-4'} />
                          {run.flaggedAt
                            ? t('agent_orchestrator.traces.detail.actionUnflag')
                            : t('agent_orchestrator.traces.detail.actionFlag')}
                        </Button>
                      </SimpleTooltip>
                    </div>
                  </div>

                  {compareOpen ? (
                    <RunCompareDialog open={compareOpen} onOpenChange={setCompareOpen} run={run} spans={detail.spans} />
                  ) : null}
                  {reviewDialogOpen ? (
                    <ReviewAcknowledgementDialog
                      open={reviewDialogOpen}
                      onOpenChange={setReviewDialogOpen}
                      runId={run.id}
                      runUpdatedAt={run.updatedAt}
                      onAcknowledged={(recorded) => {
                        setDetail((current) => (current ? { ...current, review: recorded } : current))
                      }}
                      onConflictReload={() => coalescedDetailReload()}
                    />
                  ) : null}
                  {run.contentRedacted ? <ContentHiddenNotice className="mt-4" /> : null}
                  {run.errorMessage ? (
                    <div className="mt-4 rounded-md border border-status-error-border bg-status-error-bg px-3 py-2 text-sm text-status-error-text">
                      <span className="font-medium">{t('agent_orchestrator.traces.detail.runError')}:</span>{' '}
                      {run.errorMessage}
                    </div>
                  ) : null}
                  </div>

                  {/* Run stats — one compact strip; tokens, cost and confidence
                      appear only when the runtime reported them, so an absent
                      metric never reads as a broken one. */}
                  <div className="flex flex-wrap items-center gap-x-6 gap-y-2 border-t border-border bg-muted/30 px-5 py-3">
                    <MetricItem
                      icon={Play}
                      label={t('agent_orchestrator.traces.detail.started')}
                      value={formatDateTime(run.createdAt, locale, dateLocaleSettings) ?? '—'}
                    />
                    <MetricItem
                      icon={Timer}
                      label={t('agent_orchestrator.traces.detail.duration')}
                      value={formatDurationMs(run.latencyMs) ?? '—'}
                    />
                    {tokensLabel ? (
                      <MetricItem
                        icon={Hash}
                        label={t('agent_orchestrator.traces.detail.tokens')}
                        value={tokensDetailValue}
                      />
                    ) : null}
                    {costLabel ? (
                      <MetricItem icon={Coins} label={t('agent_orchestrator.traces.detail.cost')} value={costLabel} />
                    ) : null}
                    <MetricItem
                      icon={Wrench}
                      label={t('agent_orchestrator.traces.detail.toolCalls')}
                      value={String(detail.toolCalls.length)}
                    />
                    <MetricItem
                      icon={ListTree}
                      label={t('agent_orchestrator.traces.detail.spansLabel', 'Spans')}
                      value={String(detail.spans.length)}
                    />
                    {run.confidence != null ? (
                      <MetricItem
                        icon={confidenceFace(confidencePctOf(run.confidence)!).Icon}
                        iconClassName={confidenceFace(confidencePctOf(run.confidence)!).color}
                        label={t('agent_orchestrator.traces.detail.confidence')}
                        value={formatConfidence(run.confidence) ?? '—'}
                      />
                    ) : null}
                  </div>
                </section>

                <RunHierarchySection
                  currentRunId={run.id}
                  childRuns={detail.childRuns}
                  workflowRuns={detail.workflowRuns}
                  workflowInstanceId={run.workflowInstanceId}
                  agentLabels={agentLabels}
                />

                <TraceExplorer
                  key={run.id}
                  run={run}
                  agentLabel={agentLabel}
                  spans={detail.spans}
                  toolCalls={detail.toolCalls}
                  canViewContent={canViewContent}
                  parentRun={detail.parentRun}
                  childRuns={detail.childRuns}
                  agentLabels={agentLabels}
                />

                <LlmStepMetadataCard runId={run.id} spans={detail.spans} currency={run.currency} />

                {/* Run analysis: Reasoning + Guardrails + Context assembled (TDCR) — three columns */}
                <div className="grid gap-6 lg:grid-cols-3">
                  {/* Eval assertions — the trust verdict */}
                  <InspectorCard title={t('agent_orchestrator.traces.detail.evalResults')}>
                        {dedupedEvalResults.length === 0 ? (
                          <div className="flex flex-col items-center justify-center gap-3 py-8 text-center">
                            <EmptyArt className="size-28 text-muted-foreground" />
                            <p className="text-sm text-muted-foreground">
                              {t('agent_orchestrator.traces.detail.noEvalResults')}
                            </p>
                          </div>
                        ) : (
                          <div className="space-y-3">
                            {evalTotal === 0 ? (
                              // Every assertion skipped — neither a pass nor a fail.
                              <div className="flex items-center gap-3 rounded-lg border border-border bg-muted px-3 py-2.5">
                                <span className="text-sm text-muted-foreground">
                                  {t('agent_orchestrator.traces.detail.evalAllSkipped', undefined, {
                                    skipped: evalSkipped,
                                  })}
                                </span>
                              </div>
                            ) : (
                            <div
                              className={`flex items-center gap-3 rounded-lg border px-3 py-2.5 ${allPassed ? 'border-status-success-border bg-status-success-bg' : 'border-status-error-border bg-status-error-bg'}`}
                            >
                              <span
                                className={`text-xl font-bold tabular-nums ${allPassed ? 'text-status-success-text' : 'text-status-error-text'}`}
                              >
                                {evalPass}/{evalTotal}
                              </span>
                              <span
                                className={`text-sm ${allPassed ? 'text-status-success-text' : 'text-status-error-text'}`}
                              >
                                {allPassed
                                  ? t('agent_orchestrator.traces.detail.evalAllPassed')
                                  : t('agent_orchestrator.traces.detail.evalSomeFailed', undefined, {
                                      failed: evalTotal - evalPass,
                                      total: evalTotal,
                                    })}
                              </span>
                              {evalSkipped > 0 ? (
                                <span className="ml-auto text-xs text-muted-foreground">
                                  {t('agent_orchestrator.traces.detail.evalSkippedCount', undefined, {
                                    skipped: evalSkipped,
                                  })}
                                </span>
                              ) : null}
                            </div>
                            )}
                            <ul className="space-y-1.5">
                              {dedupedEvalResults.map((result) => (
                                <li key={result.id} className="flex items-center gap-2">
                                  {result.passed === null ? (
                                    <MinusCircle
                                      className="size-4 shrink-0 text-muted-foreground"
                                      aria-label={t('agent_orchestrator.traces.detail.evalSkipped')}
                                    />
                                  ) : result.passed ? (
                                    <Check className="size-4 shrink-0 text-status-success-text" />
                                  ) : (
                                    <X className="size-4 shrink-0 text-status-error-text" />
                                  )}
                                  <span
                                    className={
                                      result.passed === null
                                        ? 'truncate font-mono text-xs text-muted-foreground'
                                        : 'truncate font-mono text-xs text-foreground'
                                    }
                                  >
                                    {result.assertionKey}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                  </InspectorCard>
                  <ReasoningCard
                    proposals={detail.proposals}
                    input={run.input}
                    output={run.output}
                    contentRedacted={run.contentRedacted}
                  />
                  <DispositionCard proposals={detail.proposals} />
                  {detail.guardrailChecks.length > 0 ? (
                    <GuardrailsCard
                      checks={detail.guardrailChecks}
                      runId={run.id}
                      agentId={run.agentId}
                      integrityOutcome={detail.integrityOutcome}
                      rawOutputKey={detail.rawOutputKey}
                      returnedOutput={run.output}
                      review={detail.review}
                      isReviewEligible={reviewEligible}
                      canAcknowledgeReview={canManageGuardrails}
                      onMarkReviewed={() => setReviewDialogOpen(true)}
                    />
                  ) : detail.review ? (
                    <InspectorCard title={t('agent_orchestrator.traces.detail.review.cardTitle')}>
                      <RunReviewSummaryBlock review={detail.review} testId="trace-detail-review-summary" />
                    </InspectorCard>
                  ) : null}
                  <RunFilesCard runId={run.id} />
                  <RunActionsCard runId={run.id} />
                  {detail.contextBundle ? <ContextAssembledCard bundle={detail.contextBundle} /> : null}
                  <RunManifestCard spans={detail.spans} agentVersion={run.agentVersion} run={run} userNames={detail.manifestUserNames} />
                </div>
                {/* Absence is still stated — it just no longer costs a card each.
                    The copy was right; the footprint was not. */}
                {detail.guardrailChecks.length === 0 || !detail.contextBundle ? (
                  <p className="text-xs text-muted-foreground">
                    {t('agent_orchestrator.traces.detail.notRecorded', undefined, {
                      items: [
                        detail.guardrailChecks.length === 0
                          ? t('agent_orchestrator.traces.detail.guardrails')
                          : null,
                        !detail.contextBundle ? t('agent_orchestrator.traces.detail.context') : null,
                      ]
                        .filter(Boolean)
                        .join(', '),
                    })}
                  </p>
                ) : null}

                <InjectionSpot
                  spotId={extensionPoints.hosts.runDetailSections.spotId}
                  context={{ runId: run.id, agentId: run.agentId, status: run.status, runtime: run.runtime ?? null }}
                  data={run}
                />

                {/* Illustrative — mock sections grouped + de-emphasized at the bottom */}
                {isAgentPreviewUiEnabled() ? (
                  <div className="space-y-3">
                    <div className="flex items-center gap-3">
                      <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                        {t('agent_orchestrator.traces.detail.illustrative')}
                      </span>
                      <div className="h-px flex-1 bg-border" />
                    </div>
                    <div className="grid gap-6 lg:grid-cols-2">
                      <ModelComparisonCard currentModel={run.model} />
                    </div>
                  </div>
                ) : null}
              </div>
            )
          })()
        )}
      </PageBody>
    </Page>
  )
}
