"use client"

import * as React from 'react'
import Link from 'next/link'
import { ArrowUpRight, Bot, ChevronRight, Copy, GanttChart, GitBranch, ListTree, Settings2, Sparkles, Wrench } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { SearchInput } from '@open-mercato/ui/primitives/search-input'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@open-mercato/ui/primitives/tabs'
import { JsonDisplay } from '@open-mercato/ui/backend/JsonDisplay'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import type { DisplaySettings } from '@open-mercato/ui/primitives/date-format'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'
import {
  formatCost,
  formatDurationMs,
  formatNumber,
  type RunHierarchySummaryView,
  type RunView,
  type SpanView,
  type ToolCallView,
} from '../types'
import { agentLabelFor } from '../useAgentLabels'
import { runStatusLabelKey, runStatusVariant } from '../cockpitStatus'
import { ContentHiddenLabel, ContentHiddenNotice } from '../ContentHiddenNotice'
import { buildSpanTimeline } from '../../lib/trace/spanTimeline'
import { buildSpanTree, flattenSpanTree, splitSpanName } from '../../lib/trace/spanTree'
import { reasoningOutputRelation, resolveRunReasoningTokens } from '../../lib/trace/runReasoningTokens'
import { deriveLlmStepRows, fidelityBadgeVariant, formatCostMicros, type LlmStepRow } from './llmStepRows'
import { LlmStepPanels } from './LlmStepPanels'
import { OffloadStatusNote } from './OffloadStatusNote'
import { ArtifactExpander, SummaryDisplay, hasSummary } from './TraceContent'

type ExplorerView = 'tree' | 'timeline'
type DetailTab = 'details' | 'input' | 'output'

const RUN_NODE_ID = '__run__'
const CHILD_RUN_PREFIX = 'child-run:'
const INDENT_PX = 18

type KindStyle = { icon: React.ComponentType<{ className?: string }>; chip: string; bar: string }

const KIND_STYLE: Record<string, KindStyle> = {
  run: { icon: Bot, chip: 'bg-foreground text-background', bar: 'bg-foreground' },
  subagent: { icon: GitBranch, chip: 'bg-brand-violet/15 text-brand-violet', bar: 'bg-brand-violet' },
  llm: { icon: Sparkles, chip: 'bg-brand-violet/10 text-brand-violet', bar: 'bg-brand-violet' },
  tool: { icon: Wrench, chip: 'bg-accent-indigo/10 text-accent-indigo', bar: 'bg-accent-indigo' },
  system: { icon: Settings2, chip: 'bg-muted text-muted-foreground', bar: 'bg-muted-foreground' },
}

export function formatPreciseTime(iso: string | null, locale: string, settings?: DisplaySettings): string | null {
  if (!iso) return null
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return null
  const baseOptions: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    fractionalSecondDigits: 3,
  }
  const formatLocale = settings?.locale ?? locale
  const timeZone = settings?.timeZone ?? undefined
  try {
    return parsed.toLocaleString(formatLocale, {
      ...baseOptions,
      ...(timeZone ? { timeZone } : {}),
    })
  } catch {
    try {
      return parsed.toLocaleString(locale || 'en', baseOptions)
    } catch {
      return parsed.toISOString()
    }
  }
}

function kindStyle(kind: string): KindStyle {
  return KIND_STYLE[kind] ?? KIND_STYLE.system
}

type ExplorerRow = {
  id: string
  kind: string
  name: string
  durationMs: number | null
  status: string | null
  depth: number
  hasChildren: boolean
  expanded: boolean
}

export type TraceExplorerProps = {
  run: RunView
  agentLabel: string
  spans: readonly SpanView[]
  toolCalls: readonly ToolCallView[]
  canViewContent: boolean | null
  parentRun?: RunHierarchySummaryView | null
  childRuns?: readonly RunHierarchySummaryView[]
  agentLabels?: Map<string, string>
}

/**
 * Tool calls a runtime recorded without a span still belong in the picture:
 * they become top-level tool rows instead of disappearing from the explorer.
 */
function withUnlinkedToolCalls(spans: readonly SpanView[], toolCalls: readonly ToolCallView[]): SpanView[] {
  const spanIds = new Set(spans.map((span) => span.id))
  const maxSequence = spans.reduce((max, span) => Math.max(max, span.sequence), 0)
  const synthetic = toolCalls
    .filter((call) => !call.spanId || !spanIds.has(call.spanId))
    .map<SpanView>((call, index) => ({
      id: `tool-call:${call.id}`,
      externalSpanId: null,
      parentSpanId: null,
      sequence: maxSequence + index + 1,
      name: call.toolName,
      kind: 'tool',
      startedAt: null,
      endedAt: null,
      durationMs: call.latencyMs,
      status: call.status,
      attributes: null,
    }))
  return synthetic.length ? [...spans, ...synthetic] : [...spans]
}

function toolCallFor(span: SpanView, toolCalls: readonly ToolCallView[]): ToolCallView | null {
  if (span.id.startsWith('tool-call:')) return toolCalls.find((call) => `tool-call:${call.id}` === span.id) ?? null
  return toolCalls.find((call) => call.spanId === span.id) ?? null
}

function CopyValueButton({ value }: { value: string }) {
  const t = useT()
  return (
    <IconButton
      type="button"
      variant="ghost"
      size="xs"
      aria-label={t('agent_orchestrator.traces.explorer.copy', 'Copy')}
      onClick={() => {
        if (typeof navigator === 'undefined' || !navigator.clipboard) return
        navigator.clipboard.writeText(value).then(
          () => flash(t('agent_orchestrator.traces.explorer.copied', 'Copied to clipboard.'), 'success'),
          () => flash(t('agent_orchestrator.agentDetail.copyFailed', 'Could not copy to clipboard.'), 'error'),
        )
      }}
    >
      <Copy className="size-3.5" />
    </IconButton>
  )
}

function DetailSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2 border-b border-border px-4 py-3 last:border-b-0">
      <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{title}</h3>
      {children}
    </section>
  )
}

type DetailItem = { label: string; value: React.ReactNode; copy?: string | null; mono?: boolean }

function DetailList({ items }: { items: DetailItem[] }) {
  const visible = items.filter((item) => item.value != null && item.value !== '')
  if (!visible.length) return null
  return (
    <dl className="grid grid-cols-3 gap-x-3 gap-y-1.5 text-sm">
      {visible.map((item) => (
        <React.Fragment key={item.label}>
          <dt className="text-muted-foreground">{item.label}</dt>
          <dd className={`col-span-2 flex min-w-0 items-center gap-1 text-foreground ${item.mono ? 'font-mono text-xs' : ''}`}>
            <span className="min-w-0 truncate">{item.value}</span>
            {item.copy ? <CopyValueButton value={item.copy} /> : null}
          </dd>
        </React.Fragment>
      ))}
    </dl>
  )
}

function EmptyPanel({ message }: { message: string }) {
  return <p className="px-4 py-6 text-sm text-muted-foreground">{message}</p>
}

function usageItems(row: LlmStepRow | null, locale: string, t: ReturnType<typeof useT>): DetailItem[] {
  if (!row) return []
  return [
    { label: t('agent_orchestrator.traces.explorer.inputTokens', 'Input tokens'), value: formatNumber(row.usage.inputTokens ?? null, locale) },
    { label: t('agent_orchestrator.traces.explorer.outputTokens', 'Output tokens'), value: formatNumber(row.usage.outputTokens ?? null, locale) },
    { label: t('agent_orchestrator.traces.explorer.cachedTokens', 'Cached input'), value: formatNumber(row.usage.cachedInputTokens ?? null, locale) },
    { label: t('agent_orchestrator.traces.explorer.reasoningTokens', 'Reasoning'), value: formatNumber(row.usage.reasoningTokens ?? null, locale) },
  ]
}

function RunDetails({
  run,
  agentLabel,
  reasoningTokens,
  parentRun,
  agentLabels,
}: {
  run: RunView
  agentLabel: string
  reasoningTokens: number | null
  parentRun?: RunHierarchySummaryView | null
  agentLabels?: Map<string, string>
}) {
  const t = useT()
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()
  const tokensIn = formatNumber(run.inputTokens, locale)
  const tokensOut = formatNumber(run.outputTokens, locale)
  const formattedReasoning = reasoningTokens != null ? formatNumber(reasoningTokens, locale) : null
  const reasoningRelation = reasoningOutputRelation(run.runtime)
  const tokensReasoning = formattedReasoning
    ? reasoningRelation === 'included'
      ? t('agent_orchestrator.traces.explorer.reasoningIncludedValue', '{count} (part of output)', {
          count: formattedReasoning,
        })
      : reasoningRelation === 'separate'
        ? t('agent_orchestrator.traces.explorer.reasoningSeparateValue', '{count} (separate from output)', {
            count: formattedReasoning,
          })
        : formattedReasoning
    : null
  const parentRunId = parentRun?.id ?? run.parentRunId ?? null
  const parentRunDisplay = parentRun
    ? `${agentLabels ? agentLabelFor(agentLabels, parentRun.agentId) : parentRun.agentId} (${parentRun.id.slice(0, 8)})`
    : parentRunId
  return (
    <>
      <DetailSection title={t('agent_orchestrator.traces.explorer.section.agent', 'Agent')}>
        <DetailList
          items={[
            { label: t('agent_orchestrator.traces.explorer.agent', 'Agent'), value: agentLabel },
            { label: t('agent_orchestrator.traces.explorer.model', 'Model'), value: run.model, mono: true },
            { label: t('agent_orchestrator.traces.explorer.runtime', 'Runtime'), value: run.runtime, mono: true },
            { label: t('agent_orchestrator.traces.explorer.version', 'Version'), value: run.agentVersion, mono: true },
            {
              label: t('agent_orchestrator.traces.explorer.status', 'Status'),
              value: <StatusBadge variant={runStatusVariant(run.status)}>{t(runStatusLabelKey(run.status))}</StatusBadge>,
            },
          ]}
        />
      </DetailSection>
      <DetailSection title={t('agent_orchestrator.traces.explorer.section.timing', 'Timing')}>
        <DetailList
          items={[
            { label: t('agent_orchestrator.traces.explorer.started', 'Started'), value: formatPreciseTime(run.createdAt, locale, dateLocaleSettings) },
            { label: t('agent_orchestrator.traces.explorer.ended', 'Ended'), value: formatPreciseTime(run.completedAt, locale, dateLocaleSettings) },
            { label: t('agent_orchestrator.traces.explorer.duration', 'Duration'), value: formatDurationMs(run.latencyMs) },
          ]}
        />
      </DetailSection>
      <DetailSection title={t('agent_orchestrator.traces.explorer.section.usage', 'Usage')}>
        <DetailList
          items={[
            { label: t('agent_orchestrator.traces.explorer.inputTokens', 'Input tokens'), value: tokensIn },
            { label: t('agent_orchestrator.traces.explorer.outputTokens', 'Output tokens'), value: tokensOut },
            { label: t('agent_orchestrator.traces.explorer.reasoningTokens', 'Reasoning'), value: tokensReasoning },
            { label: t('agent_orchestrator.traces.explorer.cost', 'Cost (est.)'), value: formatCost(run.costMicros, run.costMinor, run.currency, locale) },
          ]}
        />
        {!tokensIn && !tokensOut && !tokensReasoning ? (
          <p className="text-sm text-muted-foreground">{t('agent_orchestrator.traces.explorer.noUsage', 'This runtime did not report token usage.')}</p>
        ) : null}
      </DetailSection>
      <DetailSection title={t('agent_orchestrator.traces.explorer.section.identifiers', 'Identifiers')}>
        <DetailList
          items={[
            { label: t('agent_orchestrator.traces.explorer.runId', 'Run'), value: run.id, copy: run.id, mono: true },
            {
              label: t('agent_orchestrator.traces.explorer.parentRun', 'Parent run'),
              value: parentRunId ? (
                <Link
                  href={`/backend/traces/${encodeURIComponent(parentRunId)}`}
                  className="text-brand-violet underline-offset-4 hover:underline"
                  data-testid="trace-explorer-parent-link"
                >
                  {parentRunDisplay}
                </Link>
              ) : null,
              copy: parentRunId,
              mono: !parentRun,
            },
            { label: t('agent_orchestrator.traces.explorer.externalRunId', 'Runtime run'), value: run.externalRunId, copy: run.externalRunId, mono: true },
            { label: t('agent_orchestrator.traces.explorer.workflowRun', 'Workflow run'), value: run.workflowInstanceId, copy: run.workflowInstanceId, mono: true },
          ]}
        />
      </DetailSection>
    </>
  )
}

function ChildRunDetails({
  childRun,
  agentLabel,
}: {
  childRun: RunHierarchySummaryView
  agentLabel: string
}) {
  const t = useT()
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()
  return (
    <>
      <DetailSection title={t('agent_orchestrator.traces.explorer.section.subAgent', 'Sub-agent run')}>
        <DetailList
          items={[
            { label: t('agent_orchestrator.traces.explorer.agent', 'Agent'), value: agentLabel },
            {
              label: t('agent_orchestrator.traces.explorer.status', 'Status'),
              value: <StatusBadge variant={runStatusVariant(childRun.status)}>{t(runStatusLabelKey(childRun.status))}</StatusBadge>,
            },
            { label: t('agent_orchestrator.traces.explorer.cost', 'Cost (est.)'), value: formatCost(childRun.costMicros, childRun.costMinor, childRun.currency, locale) },
          ]}
        />
        <div className="pt-1">
          <Button asChild variant="outline" size="sm">
            <Link href={`/backend/traces/${encodeURIComponent(childRun.id)}`} data-testid="trace-explorer-open-child-link">
              {t('agent_orchestrator.traces.hierarchy.openTrace', 'Open trace')}
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </Link>
          </Button>
        </div>
      </DetailSection>
      <DetailSection title={t('agent_orchestrator.traces.explorer.section.timing', 'Timing')}>
        <DetailList
          items={[
            { label: t('agent_orchestrator.traces.explorer.started', 'Started'), value: formatPreciseTime(childRun.startedAt, locale, dateLocaleSettings) },
            { label: t('agent_orchestrator.traces.explorer.ended', 'Ended'), value: formatPreciseTime(childRun.completedAt, locale, dateLocaleSettings) },
            { label: t('agent_orchestrator.traces.explorer.duration', 'Duration'), value: formatDurationMs(childRun.durationMs) },
          ]}
        />
      </DetailSection>
      <DetailSection title={t('agent_orchestrator.traces.explorer.section.identifiers', 'Identifiers')}>
        <DetailList
          items={[
            { label: t('agent_orchestrator.traces.explorer.runId', 'Run'), value: childRun.id, copy: childRun.id, mono: true },
            { label: t('agent_orchestrator.traces.explorer.externalRunId', 'Runtime run'), value: childRun.externalRunId, copy: childRun.externalRunId, mono: true },
          ]}
        />
      </DetailSection>
    </>
  )
}

function LlmParameters({ row }: { row: LlmStepRow }) {
  const t = useT()
  if (!row.recorded) return <span className="text-muted-foreground">{t('agent_orchestrator.trace.notRecorded')}</span>
  return (
    <span className="block space-y-0.5">
      {row.parameters.length === 0 ? (
        <span className="block text-muted-foreground">{t('agent_orchestrator.trace.providerDefault')}</span>
      ) : (
        row.parameters.map((parameter) => (
          <span key={parameter.name} className="block break-all font-mono text-xs">
            {parameter.name}={parameter.value}
          </span>
        ))
      )}
      {row.ignoredParameters.length > 0 ? (
        <span className="block text-xs text-muted-foreground">
          {t('agent_orchestrator.trace.paramsIgnored', undefined, { names: row.ignoredParameters.join(', ') })}
        </span>
      ) : null}
    </span>
  )
}

function SpanDetails({ span, llmRow, toolCall }: { span: SpanView; llmRow: LlmStepRow | null; toolCall: ToolCallView | null }) {
  const t = useT()
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()
  const synthetic = span.id.startsWith('tool-call:')
  const hasAttributes = span.attributes != null && typeof span.attributes === 'object' && Object.keys(span.attributes as Record<string, unknown>).length > 0
  return (
    <>
      {llmRow ? (
        <DetailSection title={t('agent_orchestrator.traces.explorer.section.model', 'Model')}>
          <DetailList
            items={[
              {
                label: t('agent_orchestrator.traces.explorer.model', 'Model'),
                value: llmRow.requestModel && llmRow.responseModel && llmRow.requestModel !== llmRow.responseModel
                  ? `${llmRow.requestModel} → ${llmRow.responseModel}`
                  : llmRow.responseModel ?? llmRow.requestModel,
                mono: true,
              },
              { label: t('agent_orchestrator.traces.explorer.provider', 'Provider'), value: llmRow.provider, mono: true },
              { label: t('agent_orchestrator.traces.explorer.finishReason', 'Finish reason'), value: llmRow.finishReasons.join(', '), mono: true },
              { label: t('agent_orchestrator.trace.parameters'), value: <LlmParameters row={llmRow} /> },
              {
                label: t('agent_orchestrator.trace.columns.fidelity'),
                value: llmRow.fidelity ? (
                  <StatusBadge variant={fidelityBadgeVariant(llmRow.fidelity)}>
                    {t(`agent_orchestrator.trace.fidelity.${llmRow.fidelity}`)}
                  </StatusBadge>
                ) : null,
              },
              { label: t('agent_orchestrator.trace.costPerStep'), value: llmRow.costMicros == null ? null : formatCostMicros(llmRow.costMicros, llmRow.currency, locale) },
            ]}
          />
        </DetailSection>
      ) : null}
      {toolCall ? (
        <DetailSection title={t('agent_orchestrator.traces.explorer.section.tool', 'Tool')}>
          <DetailList
            items={[
              { label: t('agent_orchestrator.traces.explorer.tool', 'Tool'), value: toolCall.toolName, mono: true },
              {
                label: t('agent_orchestrator.traces.explorer.status', 'Status'),
                value: (
                  <StatusBadge variant={toolCall.status === 'error' ? 'error' : 'success'}>
                    {t(`agent_orchestrator.traces.detail.toolStatus.${toolCall.status ?? 'ok'}`, toolCall.status ?? 'ok')}
                  </StatusBadge>
                ),
              },
            ]}
          />
          {toolCall.errorMessage ? (
            <p className="text-sm text-status-error-text">
              <span className="font-medium">{t('agent_orchestrator.traces.detail.toolError')}:</span> {toolCall.errorMessage}
            </p>
          ) : toolCall.contentRedacted && toolCall.status === 'error' ? (
            <p className="text-sm">
              <span className="font-medium">{t('agent_orchestrator.traces.detail.toolError')}:</span> <ContentHiddenLabel />
            </p>
          ) : null}
        </DetailSection>
      ) : null}
      <DetailSection title={t('agent_orchestrator.traces.explorer.section.timing', 'Timing')}>
        <DetailList
          items={[
            { label: t('agent_orchestrator.traces.explorer.started', 'Started'), value: formatPreciseTime(span.startedAt, locale, dateLocaleSettings) },
            { label: t('agent_orchestrator.traces.explorer.ended', 'Ended'), value: formatPreciseTime(span.endedAt, locale, dateLocaleSettings) },
            { label: t('agent_orchestrator.traces.explorer.duration', 'Duration'), value: formatDurationMs(span.durationMs) },
          ]}
        />
      </DetailSection>
      {llmRow ? (
        <DetailSection title={t('agent_orchestrator.traces.explorer.section.usage', 'Usage')}>
          <DetailList items={usageItems(llmRow, locale, t)} />
        </DetailSection>
      ) : null}
      {!synthetic ? (
        <DetailSection title={t('agent_orchestrator.traces.explorer.section.identifiers', 'Identifiers')}>
          <DetailList
            items={[
              { label: t('agent_orchestrator.traces.explorer.spanId', 'Span'), value: span.id, copy: span.id, mono: true },
              { label: t('agent_orchestrator.traces.explorer.externalSpanId', 'Runtime span'), value: span.externalSpanId, copy: span.externalSpanId, mono: true },
              { label: t('agent_orchestrator.traces.explorer.parentSpanId', 'Parent span'), value: span.parentSpanId, copy: span.parentSpanId, mono: true },
            ]}
          />
        </DetailSection>
      ) : null}
      {hasAttributes ? (
        <DetailSection title={t('agent_orchestrator.traces.explorer.section.attributes', 'Attributes')}>
          <JsonDisplay data={span.attributes} maxInitialDepth={1} />
        </DetailSection>
      ) : null}
    </>
  )
}

function SpanContent({
  side,
  span,
  run,
  llmRow,
  toolCall,
  canViewContent,
}: {
  side: 'input' | 'output'
  span: SpanView | null
  run: RunView
  llmRow: LlmStepRow | null
  toolCall: ToolCallView | null
  canViewContent: boolean | null
}) {
  const t = useT()
  const empty = side === 'input'
    ? t('agent_orchestrator.traces.explorer.noInput', 'No input was recorded for this span.')
    : t('agent_orchestrator.traces.explorer.noOutput', 'No output was recorded for this span.')

  if (!llmRow && (span ? (toolCall?.contentRedacted ?? false) : run.contentRedacted)) {
    return (
      <div className="px-4 py-3">
        <ContentHiddenNotice />
      </div>
    )
  }

  if (!span) {
    const value = side === 'input' ? run.input : run.output
    if (value == null) return <EmptyPanel message={empty} />
    return (
      <div className="space-y-1 px-4 py-3">
        <SummaryDisplay value={value} />
        {side === 'output' ? (
          <>
            <ArtifactExpander runId={run.id} artifactKey={run.outputArtifactKey} kind="output" />
            <OffloadStatusNote summary={run.output} />
          </>
        ) : null}
      </div>
    )
  }

  if (llmRow) {
    return (
      <div className="px-4 py-3">
        <LlmStepPanels
          key={`${llmRow.id}:${side}`}
          runId={run.id}
          row={llmRow}
          canViewContent={canViewContent}
          kind={side === 'input' ? 'llm_request' : 'llm_response'}
        />
      </div>
    )
  }

  if (toolCall) {
    const summary = side === 'input' ? toolCall.requestSummary : toolCall.responseSummary
    if (!hasSummary(summary)) return <EmptyPanel message={empty} />
    return (
      <div className="space-y-1 px-4 py-3">
        {side === 'input' ? <SummaryDisplay value={toolCall.requestSummary} /> : <SummaryDisplay value={toolCall.responseSummary} />}
        <ArtifactExpander
          runId={run.id}
          artifactKey={side === 'input' ? toolCall.requestArtifactKey : toolCall.responseArtifactKey}
          kind={side === 'input' ? 'tool_request' : 'tool_response'}
        />
        <OffloadStatusNote summary={summary} />
      </div>
    )
  }

  return <EmptyPanel message={empty} />
}

function SpanName({ name, kind, agentLabel }: { name: string; kind: string; agentLabel: string }) {
  const t = useT()
  if (kind === 'run') {
    return (
      <span className="truncate">
        <span className="text-muted-foreground">{t('agent_orchestrator.traces.explorer.runNode', 'agent run')} › </span>
        {agentLabel}
      </span>
    )
  }
  if (kind === 'subagent') {
    return (
      <span className="truncate">
        <span className="text-muted-foreground">{t('agent_orchestrator.traces.explorer.subAgentNode', 'sub-agent')} › </span>
        {name}
      </span>
    )
  }
  const { group, label } = splitSpanName(name)
  return (
    <span className="truncate">
      {group ? <span className="text-muted-foreground">{group} › </span> : null}
      {label}
    </span>
  )
}

export function TraceExplorer({
  run,
  agentLabel,
  spans,
  toolCalls,
  canViewContent,
  parentRun,
  childRuns,
  agentLabels,
}: TraceExplorerProps) {
  const t = useT()
  const [view, setView] = React.useState<ExplorerView>('tree')
  const [query, setQuery] = React.useState('')
  const [collapsed, setCollapsed] = React.useState<ReadonlySet<string>>(() => new Set())
  const [selectedId, setSelectedId] = React.useState<string>(RUN_NODE_ID)
  const [tab, setTab] = React.useState<DetailTab>(run.output != null ? 'output' : 'details')
  const rowRefs = React.useRef(new Map<string, HTMLDivElement>())

  const allSpans = React.useMemo(() => withUnlinkedToolCalls(spans, toolCalls), [spans, toolCalls])
  const spanById = React.useMemo(() => new Map(allSpans.map((span) => [span.id, span])), [allSpans])
  const tree = React.useMemo(() => buildSpanTree(allSpans), [allSpans])
  const llmRows = React.useMemo(
    () => new Map(deriveLlmStepRows(spans, run.currency).map((row) => [row.id, row])),
    [spans, run.currency],
  )
  const runReasoningTokens = React.useMemo(
    () => resolveRunReasoningTokens(run, Array.from(llmRows.values())),
    [run, llmRows],
  )
  const timeline = React.useMemo(() => buildSpanTimeline(allSpans, run.latencyMs), [allSpans, run.latencyMs])
  const barById = React.useMemo(() => new Map((timeline?.bars ?? []).map((bar) => [bar.id, bar])), [timeline])

  const normalizedChildRuns = React.useMemo(() => childRuns ?? [], [childRuns])
  const childRunByNodeId = React.useMemo(
    () => new Map(normalizedChildRuns.map((child) => [`${CHILD_RUN_PREFIX}${child.id}`, child])),
    [normalizedChildRuns],
  )
  const childRunBars = React.useMemo(() => {
    const map = new Map<string, { offsetRatio: number; widthRatio: number }>()
    if (!timeline || normalizedChildRuns.length === 0) return map
    for (const child of normalizedChildRuns) {
      const startedMs = child.startedAt ? Date.parse(child.startedAt) : Number.NaN
      if (!Number.isFinite(startedMs)) continue
      const durationMs =
        child.durationMs != null && child.durationMs >= 0
          ? child.durationMs
          : child.completedAt && Number.isFinite(Date.parse(child.completedAt))
            ? Math.max(0, Date.parse(child.completedAt) - startedMs)
            : 0
      const offsetRatio = timeline.ratioAtTime(startedMs)
      const endRatio = timeline.ratioAtTime(startedMs + durationMs)
      const widthRatio = Math.max(0, Math.min(1 - offsetRatio, endRatio - offsetRatio))
      map.set(`${CHILD_RUN_PREFIX}${child.id}`, { offsetRatio, widthRatio })
    }
    return map
  }, [timeline, normalizedChildRuns])

  const searching = query.trim().length > 0
  const spanRows = React.useMemo(() => flattenSpanTree(tree, { collapsed, query }), [tree, collapsed, query])
  const matchingChildRows = React.useMemo<ExplorerRow[]>(() => {
    const q = query.trim().toLowerCase()
    return normalizedChildRuns
      .filter((child) => {
        if (!q) return true
        const resolvedLabel = agentLabels ? agentLabelFor(agentLabels, child.agentId) : child.agentId
        return (
          resolvedLabel.toLowerCase().includes(q) ||
          child.agentId.toLowerCase().includes(q) ||
          child.id.toLowerCase().includes(q) ||
          (child.stepId?.toLowerCase().includes(q) ?? false)
        )
      })
      .map((child) => ({
        id: `${CHILD_RUN_PREFIX}${child.id}`,
        kind: 'subagent',
        name: agentLabels ? agentLabelFor(agentLabels, child.agentId) : child.agentId,
        durationMs: child.durationMs,
        status: child.status,
        depth: 1,
        hasChildren: false,
        expanded: false,
      }))
  }, [normalizedChildRuns, query, agentLabels])
  const rootExpanded = searching || !collapsed.has(RUN_NODE_ID)
  const rows = React.useMemo<ExplorerRow[]>(() => {
    const root: ExplorerRow = {
      id: RUN_NODE_ID,
      kind: 'run',
      name: run.agentId,
      durationMs: run.latencyMs,
      status: run.status,
      depth: 0,
      hasChildren: allSpans.length > 0 || normalizedChildRuns.length > 0,
      expanded: rootExpanded,
    }
    if (!rootExpanded) return [root]
    return [
      root,
      ...spanRows.map((row) => ({
        id: row.span.id,
        kind: row.span.kind,
        name: row.span.name,
        durationMs: row.span.durationMs,
        status: row.span.status,
        depth: row.depth + 1,
        hasChildren: row.hasChildren,
        expanded: row.expanded,
      })),
      ...matchingChildRows,
    ]
  }, [allSpans.length, normalizedChildRuns.length, matchingChildRows, rootExpanded, run.agentId, run.latencyMs, run.status, spanRows])

  const toggle = React.useCallback((id: string, expand?: boolean) => {
    setCollapsed((previous) => {
      const next = new Set(previous)
      const shouldExpand = expand ?? next.has(id)
      if (shouldExpand) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const select = React.useCallback((id: string, focus = false) => {
    setSelectedId(id)
    if (focus) rowRefs.current.get(id)?.focus()
  }, [])

  const onRowKeyDown = (event: React.KeyboardEvent<HTMLDivElement>, row: ExplorerRow, index: number) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const next = rows[index + (event.key === 'ArrowDown' ? 1 : -1)]
      if (next) select(next.id, true)
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      if (row.hasChildren && !row.expanded && !searching) toggle(row.id, true)
      else if (row.hasChildren && rows[index + 1]) select(rows[index + 1].id, true)
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault()
      if (row.hasChildren && row.expanded && !searching) toggle(row.id, false)
      else {
        const parent = rows.slice(0, index).reverse().find((candidate) => candidate.depth < row.depth)
        if (parent) select(parent.id, true)
      }
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      select(row.id)
    }
  }

  const selectedChildRun = selectedId.startsWith(CHILD_RUN_PREFIX) ? childRunByNodeId.get(selectedId) ?? null : null
  const selectedSpan = selectedId === RUN_NODE_ID || selectedChildRun ? null : spanById.get(selectedId) ?? null
  const selectedLlmRow = selectedSpan ? llmRows.get(selectedSpan.id) ?? null : null
  const selectedToolCall = selectedSpan && selectedSpan.kind === 'tool' ? toolCallFor(selectedSpan, toolCalls) : null
  const selectedKind = selectedChildRun ? 'subagent' : selectedSpan?.kind ?? 'run'
  const selectedChildLabel = selectedChildRun
    ? (agentLabels ? agentLabelFor(agentLabels, selectedChildRun.agentId) : selectedChildRun.agentId)
    : null
  const SelectedIcon = kindStyle(selectedKind).icon
  const axisTicks = timeline
    ? [0, 0.25, 0.5, 0.75, 1].map((fraction) => formatDurationMs(timeline.timeAtRatio(fraction) - timeline.startMs) ?? '')
    : []

  return (
    <section className="overflow-hidden rounded-xl border border-border bg-card shadow-sm" data-testid="trace-explorer">
      <div className="grid lg:grid-cols-5">
        <div className="flex min-w-0 flex-col border-b border-border lg:col-span-3 lg:border-b-0 lg:border-r">
          <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-3">
            <SearchInput
              size="sm"
              value={query}
              onChange={setQuery}
              placeholder={t('agent_orchestrator.traces.explorer.search', 'Search spans')}
              className="min-w-0 flex-1"
              aria-label={t('agent_orchestrator.traces.explorer.search', 'Search spans')}
            />
            <SegmentedControl
              size="sm"
              className="shrink-0"
              value={view}
              onValueChange={(value) => setView(value === 'timeline' ? 'timeline' : 'tree')}
              aria-label={t('agent_orchestrator.traces.explorer.viewLabel', 'Trace view')}
            >
              <SegmentedControlItem value="tree" data-testid="trace-explorer-view-tree">
                <ListTree className="mr-1 size-3.5" aria-hidden />
                {t('agent_orchestrator.traces.explorer.view.tree', 'Tree')}
              </SegmentedControlItem>
              <SegmentedControlItem value="timeline" data-testid="trace-explorer-view-timeline">
                <GanttChart className="mr-1 size-3.5" aria-hidden />
                {t('agent_orchestrator.traces.explorer.view.timeline', 'Timeline')}
              </SegmentedControlItem>
            </SegmentedControl>
          </div>

          {view === 'timeline' && timeline ? (
            <div className="flex items-center gap-3 border-b border-border px-3 py-1.5 text-xs tabular-nums text-muted-foreground">
              <div className="w-64 shrink-0" />
              <div className="flex flex-1 justify-between">
                {axisTicks.map((tick, index) => (
                  <span key={index}>{tick}</span>
                ))}
              </div>
            </div>
          ) : null}

          <div role="tree" aria-label={t('agent_orchestrator.traces.explorer.treeLabel', 'Spans')} className="max-h-160 overflow-auto p-2">
            {rows.map((row, index) => {
              const style = kindStyle(row.kind)
              const Icon = style.icon
              const selected = row.id === selectedId
              const bar = row.id === RUN_NODE_ID
                ? { offsetRatio: 0, widthRatio: 1 }
                : barById.get(row.id) ?? childRunBars.get(row.id)
              const leftPct = bar ? bar.offsetRatio * 100 : 0
              const widthPct = bar ? Math.max(0.75, Math.min(100 - leftPct, bar.widthRatio * 100)) : 0
              return (
                <div
                  key={row.id}
                  ref={(node) => {
                    if (node) rowRefs.current.set(row.id, node)
                    else rowRefs.current.delete(row.id)
                  }}
                  role="treeitem"
                  aria-level={row.depth + 1}
                  aria-selected={selected}
                  aria-expanded={row.hasChildren ? row.expanded : undefined}
                  tabIndex={selected ? 0 : -1}
                  data-testid="trace-explorer-row"
                  data-span-kind={row.kind}
                  onClick={() => select(row.id)}
                  onKeyDown={(event) => onRowKeyDown(event, row, index)}
                  className={`flex cursor-pointer items-center gap-3 rounded-md px-2 py-1.5 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${selected ? 'bg-muted' : 'hover:bg-muted/50'}`}
                >
                  <div
                    className={`flex min-w-0 items-center gap-2 ${view === 'timeline' ? 'w-64 shrink-0' : 'flex-1'}`}
                    style={{ paddingLeft: row.depth * INDENT_PX }}
                  >
                    {row.hasChildren && !searching ? (
                      <IconButton
                        type="button"
                        variant="ghost"
                        size="xs"
                        tabIndex={-1}
                        aria-label={row.expanded
                          ? t('agent_orchestrator.traces.explorer.collapse', 'Collapse')
                          : t('agent_orchestrator.traces.explorer.expand', 'Expand')}
                        onClick={(event) => {
                          event.stopPropagation()
                          toggle(row.id)
                        }}
                      >
                        <ChevronRight className={`size-3.5 transition-transform ${row.expanded ? 'rotate-90' : ''}`} />
                      </IconButton>
                    ) : (
                      <span className="size-6 shrink-0" aria-hidden />
                    )}
                    <span className={`inline-flex size-6 shrink-0 items-center justify-center rounded-md ${style.chip}`}>
                      <Icon className="size-3.5" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-1.5 text-sm text-foreground">
                        <SpanName name={row.name} kind={row.kind} agentLabel={agentLabel} />
                        {row.status === 'error' ? (
                          <StatusBadge variant="error">{t('agent_orchestrator.traces.explorer.error', 'Error')}</StatusBadge>
                        ) : null}
                      </div>
                      {view === 'tree' ? (
                        <div className="text-xs tabular-nums text-muted-foreground">{formatDurationMs(row.durationMs) ?? '—'}</div>
                      ) : null}
                    </div>
                  </div>
                  {view === 'timeline' ? (
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <div className="relative h-4 flex-1">
                        {timeline?.gaps.map((gap, gapIndex) => (
                          <span
                            key={gapIndex}
                            aria-hidden="true"
                            className="absolute inset-y-0 bg-muted"
                            style={{ left: `${gap.offsetRatio * 100}%`, width: `${gap.widthRatio * 100}%` }}
                          />
                        ))}
                        {bar ? (
                          <div
                            className={`absolute top-1/2 h-2.5 -translate-y-1/2 rounded ${style.bar} ${row.status === 'error' ? 'opacity-60 ring-1 ring-status-error-border' : ''}`}
                            style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                          />
                        ) : null}
                      </div>
                      <span className="w-14 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
                        {formatDurationMs(row.durationMs) ?? ''}
                      </span>
                    </div>
                  ) : null}
                </div>
              )
            })}
            {searching && rows.length === 1 ? (
              <p className="px-2 py-3 text-sm text-muted-foreground">
                {t('agent_orchestrator.traces.explorer.noMatches', 'No span matches “{query}”.', { query: query.trim() })}
              </p>
            ) : null}
            {!searching && allSpans.length === 0 && normalizedChildRuns.length === 0 ? (
              <p className="px-2 py-3 text-sm text-muted-foreground">{t('agent_orchestrator.traces.detail.noSpans')}</p>
            ) : null}
          </div>

          <div className="mt-auto flex flex-wrap items-center gap-4 border-t border-border px-3 py-2 text-xs text-muted-foreground">
            <span className="flex items-center gap-1.5">
              <span className={`size-2 rounded-sm ${KIND_STYLE.llm.bar}`} />
              {t('agent_orchestrator.traces.detail.legend.llm')}
            </span>
            <span className="flex items-center gap-1.5">
              <span className={`size-2 rounded-sm ${KIND_STYLE.tool.bar}`} />
              {t('agent_orchestrator.traces.detail.legend.tool')}
            </span>
            {normalizedChildRuns.length > 0 ? (
              <span className="flex items-center gap-1.5">
                <span className={`size-2 rounded-sm ${KIND_STYLE.subagent.bar}`} />
                {t('agent_orchestrator.traces.explorer.legend.subAgent', 'Sub-agent run')}
              </span>
            ) : null}
            {view === 'timeline' && timeline && timeline.compressedMs > 0 ? (
              <span className="ml-auto">
                {t('agent_orchestrator.traces.detail.timelineCompressed', undefined, {
                  duration: formatDurationMs(timeline.compressedMs) ?? '',
                })}
              </span>
            ) : null}
          </div>
        </div>

        <div className="flex min-w-0 flex-col lg:col-span-2" data-testid="trace-explorer-detail">
          <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-4">
            <span className={`inline-flex size-6 shrink-0 items-center justify-center rounded-md ${kindStyle(selectedKind).chip}`}>
              <SelectedIcon className="size-3.5" />
            </span>
            <span className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">
              <SpanName
                name={selectedChildLabel ?? selectedSpan?.name ?? run.agentId}
                kind={selectedKind}
                agentLabel={agentLabel}
              />
            </span>
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
              {formatDurationMs(selectedChildRun ? selectedChildRun.durationMs : selectedSpan ? selectedSpan.durationMs : run.latencyMs) ?? ''}
            </span>
          </div>
          <Tabs value={selectedChildRun ? 'details' : tab} onValueChange={(value) => setTab(value === 'input' || value === 'output' ? value : 'details')} variant="underline">
            <TabsList className="px-2">
              <TabsTrigger value="details">{t('agent_orchestrator.traces.explorer.tab.details', 'Details')}</TabsTrigger>
              {!selectedChildRun ? (
                <>
                  <TabsTrigger value="input">{t('agent_orchestrator.traces.explorer.tab.input', 'Input')}</TabsTrigger>
                  <TabsTrigger value="output">{t('agent_orchestrator.traces.explorer.tab.output', 'Output')}</TabsTrigger>
                </>
              ) : null}
            </TabsList>
            <div className="max-h-160 overflow-auto">
              <TabsContent value="details" className="mt-0">
                {selectedChildRun ? (
                  <ChildRunDetails childRun={selectedChildRun} agentLabel={selectedChildLabel ?? selectedChildRun.agentId} />
                ) : selectedSpan ? (
                  <SpanDetails span={selectedSpan} llmRow={selectedLlmRow} toolCall={selectedToolCall} />
                ) : (
                  <RunDetails
                    run={run}
                    agentLabel={agentLabel}
                    reasoningTokens={runReasoningTokens}
                    parentRun={parentRun}
                    agentLabels={agentLabels}
                  />
                )}
              </TabsContent>
              <TabsContent value="input" className="mt-0">
                <SpanContent side="input" span={selectedSpan} run={run} llmRow={selectedLlmRow} toolCall={selectedToolCall} canViewContent={canViewContent} />
              </TabsContent>
              <TabsContent value="output" className="mt-0">
                <SpanContent side="output" span={selectedSpan} run={run} llmRow={selectedLlmRow} toolCall={selectedToolCall} canViewContent={canViewContent} />
              </TabsContent>
            </div>
          </Tabs>
        </div>
      </div>
    </section>
  )
}

export default TraceExplorer
