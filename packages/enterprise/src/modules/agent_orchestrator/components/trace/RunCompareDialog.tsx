"use client"

import * as React from 'react'
import { Coins, Hash, Layers, ShieldCheck, Timer, Wrench } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { Input } from '@open-mercato/ui/primitives/input'
import { Kbd, KbdShortcut } from '@open-mercato/ui/primitives/kbd'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@open-mercato/ui/primitives/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@open-mercato/ui/primitives/tabs'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { ContentHiddenNotice } from '../ContentHiddenNotice'
import { formatDurationMs, formatTokens, mapRun, type RunView, type SpanView } from '../types'
import {
  buildCompareCandidatesUrl,
  buildCompareUrl,
  candidateLabel,
  costDeltaSign,
  countLlmSteps,
  formatDiffValue,
  formatMetricsCost,
  formatSignedCostDelta,
  formatSignedCountDelta,
  formatSignedDurationDelta,
  parseRunCompareResult,
  parseRunUuid,
  pickDefaultCompareTarget,
  recentRunCandidates,
  type CompareCandidate,
  type CompareContentStatus,
  type CompareFieldDiff,
  type CompareGuardrailSummary,
  type CompareJsonDiff,
  type CompareRunMetrics,
  type CompareRunMetricsDelta,
  type CompareSubject,
  type CompareTextDiff,
  type RunCompareResult,
  type RunCompareSide,
} from './runCompareView'

export type RunCompareDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  run: CompareSubject & Pick<RunView, 'externalRunId'>
  spans: readonly SpanView[]
}

type CompareState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'error'; notFound: boolean }
  | { status: 'ok'; result: RunCompareResult }

type CompareTab = 'summary' | 'request' | 'response'

const EMPTY_VALUE = '—'

const CONTENT_STATUS_VARIANT: Record<CompareContentStatus, StatusBadgeVariant> = {
  ok: 'success',
  expired: 'warning',
  unavailable: 'error',
  encryption_unavailable: 'warning',
  not_captured: 'neutral',
  forbidden: 'neutral',
}

const TEXT_LINE_CLASS: Record<CompareTextDiff['lines'][number]['op'], string> = {
  equal: 'text-foreground',
  added: 'bg-status-success-bg text-status-success-text',
  removed: 'bg-status-error-bg text-status-error-text',
}

const TEXT_LINE_PREFIX: Record<CompareTextDiff['lines'][number]['op'], string> = {
  equal: ' ',
  added: '+',
  removed: '-',
}

const JSON_OP_VARIANT: Record<CompareJsonDiff['entries'][number]['op'], StatusBadgeVariant> = {
  added: 'success',
  removed: 'error',
  changed: 'warning',
}

function deltaVariantLowerIsBetter(delta: number | null): StatusBadgeVariant {
  if (delta === null || delta === 0) return 'neutral'
  return delta < 0 ? 'success' : 'warning'
}

function guardrailDeltaVariant(delta: CompareGuardrailSummary): StatusBadgeVariant {
  if (delta.block > 0) return 'error'
  if (delta.block < 0) return 'success'
  if (delta.warn > 0) return 'warning'
  if (delta.warn < 0) return 'success'
  return 'neutral'
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{children}</h3>
}

function ValueCell({ value }: { value: unknown }) {
  return (
    <span className="block max-w-xs break-words [overflow-wrap:anywhere] font-mono text-xs text-foreground">
      {formatDiffValue(value)}
    </span>
  )
}

function NoDifferences() {
  const t = useT()
  return <p className="text-sm text-muted-foreground">{t('agent_orchestrator.trace.compare.noDifferences')}</p>
}

function TruncatedBadge({ truncated }: { truncated: boolean }) {
  const t = useT()
  if (!truncated) return null
  return <StatusBadge variant="warning">{t('agent_orchestrator.trace.compare.truncated')}</StatusBadge>
}

function formatNumberCell(value: number | null, locale?: string): string {
  if (value === null || !Number.isFinite(value)) return EMPTY_VALUE
  return new Intl.NumberFormat(locale).format(value)
}

function formatGuardrailLine(summary: CompareGuardrailSummary, t: ReturnType<typeof useT>): string {
  return t('agent_orchestrator.trace.compare.metrics.guardrailsSummary', undefined, {
    pass: summary.pass,
    warn: summary.warn,
    block: summary.block,
  })
}

function formatGuardrailDeltaLine(
  delta: CompareGuardrailSummary,
  t: ReturnType<typeof useT>,
  locale?: string,
): string {
  if (delta.pass === 0 && delta.warn === 0 && delta.block === 0) return '0'
  return t('agent_orchestrator.trace.compare.metrics.guardrailsSummary', undefined, {
    pass: formatSignedCountDelta(delta.pass, locale) ?? '0',
    warn: formatSignedCountDelta(delta.warn, locale) ?? '0',
    block: formatSignedCountDelta(delta.block, locale) ?? '0',
  })
}

function KpiTile({
  icon: Icon,
  label,
  value,
  delta,
  deltaVariant,
  testId,
}: {
  icon: React.ComponentType<{ className?: string }>
  label: string
  value: string
  delta: string | null
  deltaVariant: StatusBadgeVariant
  testId: string
}) {
  return (
    <div className="min-w-0 space-y-1.5 rounded-md border border-border bg-card p-2.5" data-testid={testId}>
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Icon className="size-3.5 shrink-0" />
        <span className="truncate">{label}</span>
      </div>
      <div className="flex flex-wrap items-baseline justify-between gap-1.5">
        <span className="truncate font-mono text-sm font-semibold tabular-nums text-foreground">{value}</span>
        {delta !== null ? <StatusBadge variant={deltaVariant}>{delta}</StatusBadge> : null}
      </div>
    </div>
  )
}

function MetricsKpiStrip({
  left,
  delta,
}: {
  left: CompareRunMetrics
  delta: CompareRunMetricsDelta
}) {
  const t = useT()
  const locale = useLocale()
  const durationValue = formatDurationMs(left.durationMs) ?? EMPTY_VALUE
  const durationDelta = formatSignedDurationDelta(delta.durationMs)
  const tokensValue = formatTokens(left.totalTokens) ?? EMPTY_VALUE
  const tokensDelta = formatSignedCountDelta(delta.totalTokens, locale)
  const costValue = formatMetricsCost(left.cost, locale) ?? EMPTY_VALUE
  const costDelta = formatSignedCostDelta(delta.cost, locale)
  const costDeltaDirection = costDeltaSign(delta.cost)
  const stepsDelta = formatSignedCountDelta(delta.llmSteps, locale)
  const toolsDelta = formatSignedCountDelta(delta.toolCalls, locale)
  const guardrailsValue = `${left.guardrails.pass}/${left.guardrails.warn}/${left.guardrails.block}`
  const guardrailsDelta = formatGuardrailDeltaLine(delta.guardrails, t, locale)

  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3" data-testid="compare-kpi-strip">
      <KpiTile
        icon={Timer}
        label={t('agent_orchestrator.trace.compare.metrics.duration')}
        value={durationValue}
        delta={durationDelta}
        deltaVariant={deltaVariantLowerIsBetter(delta.durationMs)}
        testId="compare-kpi-duration"
      />
      <KpiTile
        icon={Hash}
        label={t('agent_orchestrator.trace.compare.metrics.tokens')}
        value={tokensValue}
        delta={tokensDelta}
        deltaVariant={deltaVariantLowerIsBetter(delta.totalTokens)}
        testId="compare-kpi-tokens"
      />
      <KpiTile
        icon={Coins}
        label={t('agent_orchestrator.trace.compare.metrics.cost')}
        value={costValue}
        delta={costDelta}
        deltaVariant={deltaVariantLowerIsBetter(costDeltaDirection)}
        testId="compare-kpi-cost"
      />
      <KpiTile
        icon={Layers}
        label={t('agent_orchestrator.trace.compare.metrics.llmSteps')}
        value={String(left.llmSteps)}
        delta={stepsDelta}
        deltaVariant={deltaVariantLowerIsBetter(delta.llmSteps)}
        testId="compare-kpi-steps"
      />
      <KpiTile
        icon={Wrench}
        label={t('agent_orchestrator.trace.compare.metrics.toolCalls')}
        value={String(left.toolCalls)}
        delta={toolsDelta}
        deltaVariant="neutral"
        testId="compare-kpi-tool-calls"
      />
      <KpiTile
        icon={ShieldCheck}
        label={t('agent_orchestrator.trace.compare.metrics.guardrails')}
        value={guardrailsValue}
        delta={guardrailsDelta}
        deltaVariant={guardrailDeltaVariant(delta.guardrails)}
        testId="compare-kpi-guardrails"
      />
    </div>
  )
}

function MetricsBreakdownSection({
  left,
  right,
  delta,
}: {
  left: CompareRunMetrics
  right: CompareRunMetrics
  delta: CompareRunMetricsDelta
}) {
  const t = useT()
  const locale = useLocale()
  const rows: Array<{ key: string; label: string; leftValue: string; rightValue: string; deltaValue: string }> = [
    {
      key: 'duration',
      label: t('agent_orchestrator.trace.compare.metrics.duration'),
      leftValue: formatDurationMs(left.durationMs) ?? EMPTY_VALUE,
      rightValue: formatDurationMs(right.durationMs) ?? EMPTY_VALUE,
      deltaValue: formatSignedDurationDelta(delta.durationMs) ?? EMPTY_VALUE,
    },
    {
      key: 'inputTokens',
      label: t('agent_orchestrator.trace.compare.metrics.inputTokens'),
      leftValue: formatNumberCell(left.inputTokens, locale),
      rightValue: formatNumberCell(right.inputTokens, locale),
      deltaValue: formatSignedCountDelta(delta.inputTokens, locale) ?? EMPTY_VALUE,
    },
    {
      key: 'outputTokens',
      label: t('agent_orchestrator.trace.compare.metrics.outputTokens'),
      leftValue: formatNumberCell(left.outputTokens, locale),
      rightValue: formatNumberCell(right.outputTokens, locale),
      deltaValue: formatSignedCountDelta(delta.outputTokens, locale) ?? EMPTY_VALUE,
    },
    {
      key: 'cachedInputTokens',
      label: t('agent_orchestrator.trace.compare.metrics.cachedTokens'),
      leftValue: formatNumberCell(left.cachedInputTokens, locale),
      rightValue: formatNumberCell(right.cachedInputTokens, locale),
      deltaValue: formatSignedCountDelta(delta.cachedInputTokens, locale) ?? EMPTY_VALUE,
    },
    {
      key: 'reasoningTokens',
      label: t('agent_orchestrator.trace.compare.metrics.reasoningTokens'),
      leftValue: formatNumberCell(left.reasoningTokens, locale),
      rightValue: formatNumberCell(right.reasoningTokens, locale),
      deltaValue: formatSignedCountDelta(delta.reasoningTokens, locale) ?? EMPTY_VALUE,
    },
    {
      key: 'cost',
      label: t('agent_orchestrator.trace.compare.metrics.cost'),
      leftValue: formatMetricsCost(left.cost, locale) ?? EMPTY_VALUE,
      rightValue: formatMetricsCost(right.cost, locale) ?? EMPTY_VALUE,
      deltaValue: formatSignedCostDelta(delta.cost, locale) ?? EMPTY_VALUE,
    },
    {
      key: 'llmSteps',
      label: t('agent_orchestrator.trace.compare.metrics.llmSteps'),
      leftValue: String(left.llmSteps),
      rightValue: String(right.llmSteps),
      deltaValue: formatSignedCountDelta(delta.llmSteps, locale) ?? EMPTY_VALUE,
    },
    {
      key: 'toolCalls',
      label: t('agent_orchestrator.trace.compare.metrics.toolCalls'),
      leftValue: String(left.toolCalls),
      rightValue: String(right.toolCalls),
      deltaValue: formatSignedCountDelta(delta.toolCalls, locale) ?? EMPTY_VALUE,
    },
    {
      key: 'guardrails',
      label: t('agent_orchestrator.trace.compare.metrics.guardrails'),
      leftValue: formatGuardrailLine(left.guardrails, t),
      rightValue: formatGuardrailLine(right.guardrails, t),
      deltaValue: formatGuardrailDeltaLine(delta.guardrails, t, locale),
    },
  ]

  return (
    <section className="space-y-2" data-testid="compare-metrics-table">
      <SectionTitle>{t('agent_orchestrator.trace.compare.metrics.title')}</SectionTitle>
      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('agent_orchestrator.trace.compare.metrics.metric')}</TableHead>
              <TableHead>{t('agent_orchestrator.trace.compare.thisRun')}</TableHead>
              <TableHead>{t('agent_orchestrator.trace.compare.otherRun')}</TableHead>
              <TableHead>{t('agent_orchestrator.trace.compare.metrics.delta')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={row.key}>
                <TableCell className="text-xs font-medium text-muted-foreground">{row.label}</TableCell>
                <TableCell className="font-mono text-xs tabular-nums text-foreground">{row.leftValue}</TableCell>
                <TableCell className="font-mono text-xs tabular-nums text-foreground">{row.rightValue}</TableCell>
                <TableCell className="font-mono text-xs tabular-nums text-muted-foreground">{row.deltaValue}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </section>
  )
}

function FieldDiffSection({ title, diffs, testId }: { title: string; diffs: CompareFieldDiff[]; testId: string }) {
  const t = useT()
  return (
    <section className="space-y-2" data-testid={testId}>
      <SectionTitle>{title}</SectionTitle>
      {diffs.length === 0 ? (
        <NoDifferences />
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('agent_orchestrator.trace.compare.field')}</TableHead>
                <TableHead>{t('agent_orchestrator.trace.compare.thisRun')}</TableHead>
                <TableHead>{t('agent_orchestrator.trace.compare.otherRun')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {diffs.map((diff) => (
                <TableRow key={diff.key}>
                  <TableCell className="break-all font-mono text-xs text-muted-foreground">{diff.key}</TableCell>
                  <TableCell>
                    <ValueCell value={diff.left} />
                  </TableCell>
                  <TableCell>
                    <ValueCell value={diff.right} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  )
}

function TextDiffSection({ title, diff, testId }: { title: string; diff: CompareTextDiff; testId: string }) {
  return (
    <section className="space-y-2" data-testid={testId}>
      <div className="flex flex-wrap items-center gap-2">
        <SectionTitle>{title}</SectionTitle>
        <TruncatedBadge truncated={diff.truncated} />
      </div>
      {!diff.changed ? (
        <NoDifferences />
      ) : (
        <div className="max-h-96 overflow-auto rounded-md border border-border bg-muted">
          <pre className="font-mono text-xs">
            {diff.lines.map((line, index) => (
              <div
                key={index}
                data-op={line.op}
                className={`whitespace-pre-wrap break-words px-3 ${TEXT_LINE_CLASS[line.op]}`}
              >
                <span aria-hidden="true" className="mr-2 select-none">
                  {TEXT_LINE_PREFIX[line.op]}
                </span>
                {line.text}
              </div>
            ))}
          </pre>
        </div>
      )}
    </section>
  )
}

function JsonDiffSection({
  title,
  diff,
  testId,
  badge,
}: {
  title: string
  diff: CompareJsonDiff
  testId: string
  badge?: React.ReactNode
}) {
  const t = useT()
  return (
    <section className="space-y-2" data-testid={testId}>
      <div className="flex flex-wrap items-center gap-2">
        <SectionTitle>{title}</SectionTitle>
        {badge}
        <TruncatedBadge truncated={diff.truncated} />
      </div>
      {!diff.changed ? (
        <NoDifferences />
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('agent_orchestrator.trace.compare.path')}</TableHead>
                <TableHead>{t('agent_orchestrator.trace.compare.change')}</TableHead>
                <TableHead>{t('agent_orchestrator.trace.compare.thisRun')}</TableHead>
                <TableHead>{t('agent_orchestrator.trace.compare.otherRun')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {diff.entries.map((entry) => (
                <TableRow key={`${entry.op}:${entry.path}`}>
                  <TableCell className="break-words [overflow-wrap:anywhere] font-mono text-xs text-muted-foreground">
                    {entry.path}
                  </TableCell>
                  <TableCell>
                    <StatusBadge variant={JSON_OP_VARIANT[entry.op]}>
                      {t(`agent_orchestrator.trace.compare.op.${entry.op}`)}
                    </StatusBadge>
                  </TableCell>
                  <TableCell>
                    <ValueCell value={entry.left} />
                  </TableCell>
                  <TableCell>
                    <ValueCell value={entry.right} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  )
}

function SideSummary({ title, side }: { title: string; side: RunCompareSide }) {
  const t = useT()
  return (
    <div className="min-w-0 space-y-1.5 rounded-md border border-border p-3" data-testid={`compare-side-${side.runId}`}>
      <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{title}</p>
      <p className="truncate font-mono text-sm text-foreground">{candidateLabel({ id: side.runId, externalRunId: null })}</p>
      <p className="truncate font-mono text-xs text-muted-foreground">
        {[side.model, side.runtime, side.spanName].filter(Boolean).join(' — ') ||
          t('agent_orchestrator.trace.compare.stepMissing')}
      </p>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-xs text-muted-foreground">{t('agent_orchestrator.trace.request')}:</span>
        <StatusBadge variant={CONTENT_STATUS_VARIANT[side.content.request]}>
          {t(`agent_orchestrator.trace.compare.contentStatus.${side.content.request}`)}
        </StatusBadge>
        <span className="text-xs text-muted-foreground">{t('agent_orchestrator.trace.response')}:</span>
        <StatusBadge variant={CONTENT_STATUS_VARIANT[side.content.response]}>
          {t(`agent_orchestrator.trace.compare.contentStatus.${side.content.response}`)}
        </StatusBadge>
      </div>
    </div>
  )
}

function ContentStatusPair({
  leftStatus,
  rightStatus,
  message,
  testId,
}: {
  leftStatus: CompareContentStatus
  rightStatus: CompareContentStatus
  message: string
  testId: string
}) {
  const t = useT()
  return (
    <div className="space-y-2 rounded-md border border-border bg-muted/40 p-3" data-testid={testId}>
      <p className="text-sm text-muted-foreground">{message}</p>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-muted-foreground">{t('agent_orchestrator.trace.compare.thisRun')}:</span>
        <StatusBadge variant={CONTENT_STATUS_VARIANT[leftStatus]}>
          {t(`agent_orchestrator.trace.compare.contentStatus.${leftStatus}`)}
        </StatusBadge>
        <span className="text-muted-foreground">{t('agent_orchestrator.trace.compare.otherRun')}:</span>
        <StatusBadge variant={CONTENT_STATUS_VARIANT[rightStatus]}>
          {t(`agent_orchestrator.trace.compare.contentStatus.${rightStatus}`)}
        </StatusBadge>
      </div>
    </div>
  )
}

function CompareResultView({
  result,
  activeTab,
  onTabChange,
}: {
  result: RunCompareResult
  activeTab: CompareTab
  onTabChange: (tab: CompareTab) => void
}) {
  const t = useT()
  const { diff, metrics } = result
  const requestDiff = diff.request
  const responseDiff = diff.response
  const bothOutputsMissing = result.left.outputSource === 'none' && result.right.outputSource === 'none'

  return (
    <div className="space-y-4" data-testid="run-compare-result">
      <MetricsKpiStrip left={metrics.left} delta={metrics.delta} />
      <Tabs
        variant="underline"
        value={activeTab}
        onValueChange={(value) => {
          if (value === 'summary' || value === 'request' || value === 'response') onTabChange(value)
        }}
      >
        <TabsList aria-label={t('agent_orchestrator.trace.compare.tabsLabel')} className="max-w-full overflow-x-auto">
          <TabsTrigger value="summary">
            {t('agent_orchestrator.trace.compare.tabs.summary')}
          </TabsTrigger>
          <TabsTrigger value="request">
            {t('agent_orchestrator.trace.compare.tabs.request')}
          </TabsTrigger>
          <TabsTrigger value="response">
            {t('agent_orchestrator.trace.compare.tabs.response')}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="summary" className="space-y-5 pt-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <SideSummary title={t('agent_orchestrator.trace.compare.thisRun')} side={result.left} />
            <SideSummary title={t('agent_orchestrator.trace.compare.otherRun')} side={result.right} />
          </div>
          <MetricsBreakdownSection left={metrics.left} right={metrics.right} delta={metrics.delta} />
          <FieldDiffSection
            title={t('agent_orchestrator.trace.compare.manifest')}
            diffs={diff.manifest}
            testId="compare-manifest"
          />
          <FieldDiffSection
            title={t('agent_orchestrator.trace.compare.params')}
            diffs={diff.params}
            testId="compare-params"
          />
        </TabsContent>

        <TabsContent value="request" className="space-y-5 pt-3">
          {result.content === 'forbidden' ? (
            <Alert status="information" data-testid="compare-content-forbidden">
              <AlertTitle>{t('agent_orchestrator.trace.compare.contentForbiddenTitle')}</AlertTitle>
              <AlertDescription>{t('agent_orchestrator.trace.compare.contentForbidden')}</AlertDescription>
            </Alert>
          ) : !requestDiff ? (
            <ContentStatusPair
              leftStatus={result.left.content.request}
              rightStatus={result.right.content.request}
              message={t('agent_orchestrator.trace.compare.contentUnavailable')}
              testId="compare-content-unavailable"
            />
          ) : (
            <>
              <TextDiffSection
                title={t('agent_orchestrator.trace.compare.systemPrompt')}
                diff={requestDiff.systemPrompt}
                testId="compare-system-prompt"
              />
              <JsonDiffSection
                title={t('agent_orchestrator.trace.compare.messages')}
                diff={requestDiff.messages}
                testId="compare-messages"
              />
              <JsonDiffSection
                title={t('agent_orchestrator.trace.compare.tools')}
                diff={requestDiff.tools}
                testId="compare-tools"
              />
            </>
          )}
        </TabsContent>

        <TabsContent value="response" className="space-y-5 pt-3">
          <div className="space-y-4" data-testid="compare-response-section">
            <SectionTitle>{t('agent_orchestrator.trace.compare.responseSectionTitle')}</SectionTitle>
            {result.content === 'forbidden' ? (
              <Alert status="information" data-testid="compare-response-forbidden">
                <AlertTitle>{t('agent_orchestrator.trace.compare.responseForbiddenTitle')}</AlertTitle>
                <AlertDescription>{t('agent_orchestrator.trace.compare.responseForbidden')}</AlertDescription>
              </Alert>
            ) : !responseDiff ? (
              <ContentStatusPair
                leftStatus={result.left.content.response}
                rightStatus={result.right.content.response}
                message={t('agent_orchestrator.trace.compare.responseUnavailable')}
                testId="compare-response-unavailable"
              />
            ) : (
              <div className="space-y-4">
                {responseDiff.finishReason ? (
                  <FieldDiffSection
                    title={t('agent_orchestrator.trace.compare.responseFinishReason')}
                    diffs={[responseDiff.finishReason]}
                    testId="compare-response-finish-reason"
                  />
                ) : null}
                <TextDiffSection
                  title={t('agent_orchestrator.trace.compare.responseText')}
                  diff={responseDiff.text}
                  testId="compare-response-text"
                />
                <JsonDiffSection
                  title={t('agent_orchestrator.trace.compare.responseToolCalls')}
                  diff={responseDiff.toolCalls}
                  testId="compare-response-tool-calls"
                />
                {responseDiff.object ? (
                  <JsonDiffSection
                    title={t('agent_orchestrator.trace.compare.responseObject')}
                    diff={responseDiff.object}
                    testId="compare-response-object"
                  />
                ) : null}
              </div>
            )}
          </div>

          <div className="border-t border-border pt-4">
            {result.contentRedacted ? (
              <section className="space-y-2" data-testid="compare-output">
                <SectionTitle>{t('agent_orchestrator.trace.compare.finalOutput')}</SectionTitle>
                <ContentHiddenNotice />
              </section>
            ) : bothOutputsMissing || !diff.output ? (
              <section className="space-y-2" data-testid="compare-output">
                <SectionTitle>{t('agent_orchestrator.trace.compare.finalOutput')}</SectionTitle>
                <p className="text-sm text-muted-foreground">
                  {t('agent_orchestrator.trace.compare.noFinalOutput')}
                </p>
              </section>
            ) : (
              <JsonDiffSection
                title={t('agent_orchestrator.trace.compare.finalOutput')}
                diff={diff.output}
                testId="compare-output"
                badge={
                  result.left.outputSource === 'artifact' || result.right.outputSource === 'artifact' ? (
                    <StatusBadge variant="info">
                      {t('agent_orchestrator.trace.compare.outputFromArtifact')}
                    </StatusBadge>
                  ) : null
                }
              />
            )}
          </div>
        </TabsContent>
      </Tabs>
    </div>
  )
}

function withCandidate(candidates: CompareCandidate[], candidateId: string | null): CompareCandidate[] {
  if (!candidateId || candidates.some((candidate) => candidate.id === candidateId)) return candidates
  return [
    { id: candidateId, createdAt: null, status: null, label: candidateLabel({ id: candidateId, externalRunId: null }) },
    ...candidates,
  ]
}

export function RunCompareDialog({ open, onOpenChange, run, spans }: RunCompareDialogProps) {
  const t = useT()
  const scopeVersion = useOrganizationScopeVersion()
  const lastScopeVersionRef = React.useRef(scopeVersion)
  const [candidates, setCandidates] = React.useState<CompareCandidate[] | null>(null)
  const [candidatesError, setCandidatesError] = React.useState(false)
  const [targetSelection, setTargetSelection] = React.useState<{ id: string | null; scopeVersion: number }>({
    id: null,
    scopeVersion,
  })
  const targetId = targetSelection.scopeVersion === scopeVersion ? targetSelection.id : null
  const setTargetId = React.useCallback(
    (next: string | null | ((current: string | null) => string | null)) => {
      setTargetSelection((prev) => {
        const current = prev.scopeVersion === scopeVersion ? prev.id : null
        const resolved = typeof next === 'function' ? next(current) : next
        return { id: resolved, scopeVersion }
      })
    },
    [scopeVersion],
  )
  const [manualRunId, setManualRunId] = React.useState('')
  const [manualError, setManualError] = React.useState<string | null>(null)
  const [step, setStep] = React.useState(0)
  const [activeTab, setActiveTab] = React.useState<CompareTab>('summary')
  const [state, setState] = React.useState<CompareState>({ status: 'idle' })
  const requestRef = React.useRef(0)

  const runId = run.id
  const agentId = run.agentId
  const createdAt = run.createdAt
  const rerunOfRunId = run.rerunOfRunId ?? null

  React.useEffect(() => {
    const scopeChanged = lastScopeVersionRef.current !== scopeVersion
    if (scopeChanged) {
      lastScopeVersionRef.current = scopeVersion
      requestRef.current += 1
      setCandidates(null)
      setTargetId(null)
      setState({ status: 'idle' })
    }
    if (!open) return
    let cancelled = false
    const subject: CompareSubject = { id: runId, agentId, createdAt, rerunOfRunId }
    setCandidatesError(false)
    apiCall<{ items?: unknown[] }>(buildCompareCandidatesUrl(subject), undefined, { fallback: null }).then(
      (call) => {
        if (cancelled) return
        if (!call.ok) setCandidatesError(true)
        const runs = (call.ok && Array.isArray(call.result?.items) ? call.result.items : [])
          .map((item) => (item && typeof item === 'object' ? mapRun(item as Record<string, unknown>) : null))
          .filter((item): item is RunView => item !== null)
        const recent = recentRunCandidates(subject, runs)
        const nextList = withCandidate(recent, rerunOfRunId)
        setCandidates(nextList)
        setTargetId((current) => (scopeChanged ? pickDefaultCompareTarget(subject, recent) : current ?? pickDefaultCompareTarget(subject, recent)))
      },
      () => {
        if (cancelled) return
        setCandidatesError(true)
        setCandidates(withCandidate([], rerunOfRunId))
        setTargetId((current) => (scopeChanged ? pickDefaultCompareTarget(subject, []) : current ?? pickDefaultCompareTarget(subject, [])))
      },
    )
    return () => {
      cancelled = true
    }
  }, [open, runId, agentId, createdAt, rerunOfRunId, scopeVersion])

  const recompute = React.useCallback(
    (target: string | null, stepIndex: number) => {
      if (!target) return
      const requestId = requestRef.current + 1
      requestRef.current = requestId
      setState({ status: 'loading' })
      apiCall<unknown>(buildCompareUrl(runId, target, stepIndex), undefined, { fallback: null }).then(
        (call) => {
          if (requestRef.current !== requestId) return
          const result = call.ok ? parseRunCompareResult(call.result) : null
          setState(result ? { status: 'ok', result } : { status: 'error', notFound: call.status === 404 })
        },
        () => {
          if (requestRef.current === requestId) setState({ status: 'error', notFound: false })
        },
      )
    },
    [runId],
  )

  React.useEffect(() => {
    if (!open || !targetId) return
    recompute(targetId, step)
    return () => {
      requestRef.current += 1
    }
  }, [open, targetId, step, recompute])

  const applyManualRunId = React.useCallback(() => {
    const parsed = parseRunUuid(manualRunId)
    if (!parsed) {
      setManualError(t('agent_orchestrator.trace.compare.invalidRunId'))
      return
    }
    if (parsed === runId.toLowerCase()) {
      setManualError(t('agent_orchestrator.trace.compare.sameRunError'))
      return
    }
    setManualError(null)
    setCandidates((previous) => withCandidate(previous ?? [], parsed))
    setTargetId(parsed)
    setStep(0)
  }, [manualRunId, runId, t])

  const stepCount = Math.max(
    1,
    countLlmSteps(spans),
    state.status === 'ok' ? Math.max(state.result.left.llmStepCount, state.result.right.llmStepCount) : 0,
  )
  const stepOptions = [...Array(stepCount).keys()]
  const effectiveCandidates = React.useMemo(() => withCandidate(candidates ?? [], targetId), [candidates, targetId])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        size="xl"
        data-testid="run-compare-dialog"
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault()
            recompute(targetId, step)
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('agent_orchestrator.trace.compare.title')}</DialogTitle>
          <DialogDescription>{t('agent_orchestrator.trace.compare.description')}</DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs font-medium text-muted-foreground">
              {t('agent_orchestrator.trace.compare.target')}
              <Select
                value={targetId ?? undefined}
                onValueChange={(value) => {
                  setTargetId(value)
                  setManualError(null)
                }}
                disabled={effectiveCandidates.length === 0}
              >
                <SelectTrigger aria-label={t('agent_orchestrator.trace.compare.target')} data-testid="compare-target">
                  <SelectValue placeholder={t('agent_orchestrator.trace.compare.targetPlaceholder')} />
                </SelectTrigger>
                <SelectContent>
                  {effectiveCandidates.map((candidate) => (
                    <SelectItem key={candidate.id} value={candidate.id}>
                      {candidate.id === rerunOfRunId
                        ? t('agent_orchestrator.trace.compare.rerunOf', undefined, { label: candidate.label })
                        : candidate.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
              {t('agent_orchestrator.trace.compare.step')}
              <Select value={String(step)} onValueChange={(value) => setStep(Number(value))}>
                <SelectTrigger aria-label={t('agent_orchestrator.trace.compare.step')} data-testid="compare-step">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {stepOptions.map((option) => (
                    <SelectItem key={option} value={String(option)}>
                      {t('agent_orchestrator.trace.compare.stepOption', undefined, { step: option + 1 })}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          </div>

          <div className="space-y-1">
            <div className="flex flex-wrap items-end gap-2">
              <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs font-medium text-muted-foreground">
                {t('agent_orchestrator.trace.compare.manualRunIdLabel')}
                <Input
                  value={manualRunId}
                  onChange={(event) => {
                    setManualRunId(event.target.value)
                    if (manualError) setManualError(null)
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey) {
                      event.preventDefault()
                      applyManualRunId()
                    }
                  }}
                  placeholder={t('agent_orchestrator.trace.compare.manualRunIdPlaceholder')}
                  aria-label={t('agent_orchestrator.trace.compare.manualRunIdLabel')}
                  aria-invalid={manualError !== null}
                  data-testid="compare-uuid-input"
                />
              </label>
              <Button
                type="button"
                variant="outline"
                onClick={applyManualRunId}
                disabled={manualRunId.trim().length === 0}
                data-testid="compare-uuid-apply"
              >
                {t('agent_orchestrator.trace.compare.manualRunIdApply')}
              </Button>
            </div>
            {manualError ? (
              <p className="text-xs text-status-error-text" data-testid="compare-uuid-error">
                {manualError}
              </p>
            ) : null}
          </div>
        </div>

        {candidatesError ? <ErrorMessage label={t('agent_orchestrator.trace.compare.candidatesError')} /> : null}
        {candidates !== null && !targetId ? (
          <p className="text-sm text-muted-foreground" data-testid="compare-no-target">
            {t('agent_orchestrator.trace.compare.noTarget')}
          </p>
        ) : null}
        {state.status === 'loading' ? <LoadingMessage label={t('agent_orchestrator.trace.compare.loading')} /> : null}
        {state.status === 'error' ? (
          <ErrorMessage
            label={t(
              state.notFound ? 'agent_orchestrator.trace.compare.notFoundError' : 'agent_orchestrator.trace.compare.error',
            )}
          />
        ) : null}
        {state.status === 'ok' ? (
          <CompareResultView result={state.result} activeTab={activeTab} onTabChange={setActiveTab} />
        ) : null}

        <DialogFooter
          leading={
            <span className="text-xs text-muted-foreground">
              <KbdShortcut keys={['⌘', 'Enter']} /> <Kbd>Esc</Kbd>
            </span>
          }
        >
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t('agent_orchestrator.trace.compare.close')}
          </Button>
          <Button
            type="button"
            onClick={() => recompute(targetId, step)}
            disabled={!targetId || state.status === 'loading'}
          >
            {t('agent_orchestrator.trace.compare.recompute')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default RunCompareDialog
