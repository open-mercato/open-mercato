/**
 * Client-side view types for the cockpit UI. These mirror the snake_case
 * shapes returned by the area-01/03 list APIs, normalized to camelCase for the
 * React layer. No new entities — these are pure read projections.
 */
import { isAgentIconName, type AgentIconName } from '../data/agentIcons'
import { normalizeAgentTags } from '../data/agentTags'
import { proposalPayloadSource, deriveEnvelopeConfidence, normalizeProposalEnvelope } from '../data/proposalEnvelope'
import type { AgentType } from '../data/validators'
import type { AgentTokenUsage, TokenizedFile } from '../lib/tokens/types'
import { parseISO } from 'date-fns/parseISO'
import { readGuardEvidence, type RawOutputStatus } from './guardrailEvidence'
import { formatDisplayDateTime, toZonedWallClock, type DisplaySettings } from '@open-mercato/ui/primitives/date-format'
import { getActiveDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-store'

export type ProposalView = {
  id: string
  agentId: string
  runId: string
  /** The case reference of the run's input. Only the proposals list returns it. */
  subjectRef: string | null
  workflowInstanceId: string | null
  stepId: string | null
  payload: unknown
  confidence: number | null
  /** `payload.rationale` when the persisted proposal payload carries one. */
  rationale: string | null
  /** Guardrail verdict checks attached at proposal creation (`guard_results`). */
  guardResults: GuardCheckView[]
  disposition: string
  dispositionByUserId: string | null
  /** The rule that disposed the proposal (e.g. `threshold`); null for a human verdict. */
  dispositionRule: string | null
  /** Server-resolved display name of the `dispositionByUserId` user; null for a rule verdict or when unresolved. */
  dispositionByName: string | null
  dispositionReason: string | null
  /** Which envelope option the verdict ran; null while pending or on a reject. */
  selectedOptionId: string | null
  /**
   * Why an auto-approval that cleared its threshold was held for a human
   * (`near_tie` | `risk` | `guardrail` | `trace_incomplete` | `policy`). Distinct
   * from `dispositionReason`, which is the OPERATOR's.
   */
  autoDispositionBlock: string | null
  createdAt: string | null
  updatedAt: string | null
  /** The server withheld the content fields of this record from the current viewer. */
  contentRedacted?: boolean
}

export type GuardCheckView = {
  kind: string
  result: string
  /** The integrity rule id from the check evidence; null for non-integrity checks. */
  ruleId: string | null
  /** True when this (warn) check holds the proposal back from auto-approval. */
  holdsAutoApproval: boolean
}

/** Windowed traces KPI block on GET /metrics/overview (data-honesty pass). */
export type TracesKpiView = {
  p95LatencyMs: number | null
  errorRate: number | null
  evalPassRate: number | null
  source: 'rollup' | 'live'
}

/** Response of GET /metrics/overview — org-level cockpit aggregates. */
export type OverviewMetricsView = {
  window: string
  autoApproveRate: number | null
  pendingCount: number
  oldestPendingAt: string | null
  runsTotal: number
  dispositionCounts: Record<string, number>
  /** Windowed count of operator corrections (additive). */
  correctionsCount: number | null
  /** Traces-list KPI block (additive); null when the server predates it. */
  traces: TracesKpiView | null
  source: 'rollup' | 'live'
}

/** One item of GET /metrics/agents — per-agent window metrics. */
export type AgentWindowMetricsView = {
  agentId: string
  runsTotal: number
  errorRate: number | null
  overrideRate: number | null
  evalPassRate: number | null
  avgLatencyMs: number | null
  avgCostMinor: number | null
  costMinorTotal: number | null
  costMinorByCurrency?: Record<string, number>
  disposedProposals: number
  currency: string | null
  source: 'rollup' | 'live'
}

export type RunView = {
  id: string
  agentId: string
  /** Where this run came from (`runtime` production traffic, `eval` suite replay, or `draft` dry-run). */
  source?: 'runtime' | 'eval' | 'draft' | null
  status: string | null
  resultKind: string | null
  errorMessage: string | null
  input: unknown
  output: unknown
  /** storage-s3 key for the full offloaded output (F1); null when inline. */
  outputArtifactKey: string | null
  /** The server withheld the content fields of this record from the current viewer. */
  contentRedacted?: boolean
  createdAt: string | null
  updatedAt: string | null
  // Trace-eval overlay fields (present on the trace list + detail reads).
  runtime: string | null
  externalRunId: string | null
  model: string | null
  confidence: number | null
  evalScore: number | null
  evalPassed: boolean | null
  /** Approved golden case this run's input matched (online golden-match plane), or null. */
  goldenCaseId: string | null
  /** AND of the matched golden case's gate verdicts; null when unmatched or no gate applied. */
  goldenPassed: boolean | null
  latencyMs: number | null
  costMinor: number | null
  /** Sub-cent precise cost (micros); null on runs priced before the cost-accounting spec. */
  costMicros?: number | null
  /** Price schedule version the cost was computed with. */
  pricingVersionId?: string | null
  /** Per-meter cost lines (`CostBreakdown`), when priced. */
  costBreakdown?: RunCostBreakdownView | null
  inputTokens: number | null
  outputTokens: number | null
  /** Run-level reasoning ("thinking") tokens from `usage_detail.reasoning`; null when absent. */
  reasoningTokens?: number | null
  currency: string | null
  agentVersion: string | null
  /** Forensic completion timestamp (stamped once, flag-proof); null = running or legacy-unbackfilled. */
  completedAt: string | null
  /** Operator triage flag timestamp; null = unflagged. */
  flaggedAt: string | null
  /** FK id → workflows process instance (drives "Open process"). */
  workflowInstanceId: string | null
  /** Parent run that delegated to this run as a sub-agent; null for top-level runs. */
  parentRunId?: string | null
  /** Number of direct child runs delegated by this run (list API enrichment). */
  childRunCount?: number
  /** The run this one re-ran (`agent_runs.rerun_of_run_id`); null for original runs. */
  rerunOfRunId?: string | null
  /** Non-PII human review acknowledgement summary (when reviewed). */
  review?: RunReviewSummaryView | null
} & RunFactsView

export type RunReviewDispositionView = 'acknowledged' | 'escalated' | 'false_positive'

export type RunReviewSummaryView = {
  disposition: RunReviewDispositionView
  reviewedByUserId: string
  reviewedAt: string
}

export type RunReviewDetailView = {
  id: string
  agentRunId: string
  disposition: RunReviewDispositionView
  note: string | null
  reviewedByUserId: string
  reviewedByName: string | null
  reviewedAt: string
}

/** Run-level facts promoted onto `agent_runs` columns (invoker, principal, entry point, capture, integrity). */
export type RunFactsView = {
  invokerKind?: string | null
  invokerUserId?: string | null
  invokerApiKeyId?: string | null
  invokerOwnerUserId?: string | null
  principalId?: string | null
  principalUserId?: string | null
  onBehalfOfUserId?: string | null
  entryPoint?: string | null
  channel?: string | null
  correlationId?: string | null
  definitionHash?: string | null
  captureLevel?: string | null
  integrityOutcome?: string | null
}

export type SpanView = {
  id: string
  externalSpanId: string | null
  parentSpanId: string | null
  sequence: number
  name: string
  kind: string
  startedAt: string | null
  endedAt: string | null
  durationMs: number | null
  status: string | null
  attributes: unknown
  /** The server withheld the content fields of this record from the current viewer. */
  contentRedacted?: boolean
}

export type ToolCallView = {
  id: string
  spanId: string | null
  toolName: string
  status: string | null
  latencyMs: number | null
  errorMessage: string | null
  requestSummary: unknown
  responseSummary: unknown
  /** storage-s3 keys for the full offloaded request/response (F1); null when inline. */
  requestArtifactKey: string | null
  responseArtifactKey: string | null
  /** The server withheld the content fields of this record from the current viewer. */
  contentRedacted?: boolean
}

export type EvalResultView = {
  id: string
  assertionKey: string
  /**
   * `null` means SKIPPED — the assertion did not apply (no expected value, an
   * invalid config, or an unknown scorer). It is NOT a failure and must never be
   * rendered or counted as one.
   */
  passed: boolean | null
  score: number | null
  severity: string
  evidence: unknown
  /** Set when this verdict came from the online golden-match plane (scored against a matched golden case's `expected`). */
  matchedEvalCaseId: string | null
  /** The server withheld the content fields of this record from the current viewer. */
  contentRedacted?: boolean
}

export type ContextRoutedSourceView = {
  kind: string
  ref: string
  locator: string | null
  tokens: number | null
}

export type ContextPrunedSourceView = {
  kind: string
  ref: string
  reason: string
}

export type ContextBundleView = {
  id: string
  capability: string
  tokenBudget: number | null
  tokensUsed: number | null
  routedSources: ContextRoutedSourceView[]
  prunedSources: ContextPrunedSourceView[]
  /** The server withheld the content fields of this record from the current viewer. */
  contentRedacted?: boolean
}

export type GuardrailCheckView = {
  id: string
  phase: string
  kind: string
  result: 'pass' | 'warn' | 'block'
  capability: string
  guardrailSetVersion: string | null
  evidence: unknown
  /** Integrity rule id (the check's `rule_id` column); null for non-integrity checks. */
  ruleId: string | null
  /** The `abstain_or_review` outcome the check recorded (`needs_review` | `not_applicable` | `none`); null otherwise. */
  outcome: string | null
  holdsAutoApproval: boolean
  dropped: number
  repaired: number
  /** Recorded in shadow mode: evaluated but never enforced. */
  shadow: boolean
  /** Whether the pre-repair raw output was stored for this check's change; null when it changed nothing. */
  rawOutputStatus: RawOutputStatus | null
  /** The server withheld the content fields of this record from the current viewer. */
  contentRedacted?: boolean
}

export type IntegrityOutcomeView = 'clean' | 'repaired' | 'flagged' | 'not_applicable' | 'needs_review'

export type GoldenCaseView = {
  id: string
  /** The golden case's expected output (decrypted) — powers the actual-vs-expected diff. */
  expected: unknown
  /** True when `expected` is null because the viewer may not read the case. */
  contentRedacted?: boolean
}

export type RunOtelLinkView = {
  traceId: string
  url: string
}

export type RunHierarchySummaryView = {
  id: string
  agentId: string
  status: string
  startedAt: string | null
  completedAt: string | null
  durationMs: number | null
  parentRunId: string | null
  workflowInstanceId: string | null
  stepId: string | null
  externalRunId: string | null
  source: 'runtime' | 'eval' | 'draft' | null
  evalPassed: boolean | null
  costMinor: number | null
  costMicros: number | null
  currency: string | null
}

export type RunDetailView = {
  run: RunView
  spans: SpanView[]
  toolCalls: ToolCallView[]
  evalResults: EvalResultView[]
  contextBundle: ContextBundleView | null
  guardrailChecks: GuardrailCheckView[]
  /** The output-integrity outcome derived from the checks; null when the run recorded no integrity rule check. */
  integrityOutcome: IntegrityOutcomeView | null
  /** Artifact key of the pre-repair model output (`GET /runs/:id/artifact?kind=raw_output`); null when unchanged. */
  rawOutputKey: string | null
  /** The run's proposals (oldest first) — carry the persisted `payload.rationale`. */
  proposals: ProposalView[]
  /** Server-resolved display names keyed by the user ids recorded in the run.manifest span. */
  manifestUserNames: Record<string, string>
  /** The approved golden case this run's input matched (online golden-match plane), or null. */
  goldenCase: GoldenCaseView | null
  /** The exported OTel trace and its tracing-backend link; null when export or the link is not configured. */
  otel: RunOtelLinkView | null
  /** Persisted human review acknowledgement for this run, or null when unreviewed. */
  review: RunReviewDetailView | null
  /** Parent run summary when this run was delegated by a parent agent, or null. */
  parentRun: RunHierarchySummaryView | null
  /** Direct child runs delegated by this run, ordered by start time ascending. */
  childRuns: RunHierarchySummaryView[]
  /** All runs sharing this run's `workflowInstanceId`, ordered by start time ascending. */
  workflowRuns: RunHierarchySummaryView[]
}

export type AgentRuntime = 'native' | 'external'

export type AgentDefinitionSource = 'code' | 'file' | 'ui'

export type AgentView = {
  id: string
  label: string
  description: string
  resultKind: 'research' | 'proposal'
  /**
   * The DECLARED type — an authoring fact, distinct from `resultKind` (what came
   * back). Null when the agent declares none; a null is "undeclared", never
   * "research".
   */
  agentType: AgentType | null
  /**
   * The narrowed action vocabulary after `catalogue ∩ allowedActions`. Null means
   * the agent declared no narrowing and may propose anything in the catalogue; an
   * EMPTY array means nothing survived the intersection.
   */
  allowedActions: string[] | null
  runtime: AgentRuntime
  /** Registered runner key for `runtime: 'external'` agents; null otherwise. */
  externalRunner?: string | null
  /**
   * Where the agent is authored: `file` for an agents/<id>/ directory, `code` for
   * `defineAgent`, `ui` for a DB-backed UI definition. Independent of `runtime`.
   */
  source: AgentDefinitionSource
  /** Published definition version for `source === 'ui'`. */
  version?: number
  /** True when a UI-defined agent references a removed/forbidden tool or skill. */
  stale?: boolean
  staleReason?: string
  /** True when `instructions` was redacted for a non-author viewer on `GET /agents/:id`. */
  instructionsRedacted?: boolean
  /** Tenant-configured presentation icon (lucide name), or null for the fallback glyph. */
  icon: AgentIconName | null
  /** Tenant-configured operator tags, normalized; empty when untagged. */
  tags: string[]
  tools: string[]
  skills: string[]
  requiredFeatures: string[]
  /**
   * The agent's principal summary. Undefined when the caller may not see it
   * (non-managers); null when the agent has no principal.
   */
  principal?: AgentPrincipalView | null
  invocable: boolean
  /** Optional example input for the Playground "Insert sample" button. */
  sampleInput?: unknown
  /** Optional declared Caseload facts (from the agent's FACTS.json / defineAgent). */
  facts?: AgentFactView[]
}

export type AgentPrincipalView = {
  declared: boolean
  provisioned: boolean
  enabled: boolean
  toolAcl: 'caller' | 'intersect'
  required: boolean
  /** Declared role features; undefined when the principal is not declared. */
  roleFeatures?: string[]
}

export type AgentFactView = {
  label: string
  source: 'input' | 'payload' | 'output'
  path: string
  format?: 'text' | 'number' | 'boolean' | 'percent'
}

export type SkillDetailView = {
  id: string
  label: string
  description: string
  instructions: string
  tools: string[]
}

export type AgentDetailView = AgentView & {
  moduleId: string
  instructions: string
  /** Optimistic-lock version of the icon settings row (null when unset). */
  iconUpdatedAt: string | null
  defaultProvider: string | null
  defaultModel: string | null
  loopMaxSteps: number | null
  skillDetails: SkillDetailView[]
  subAgents: string[]
  /** Baked token-usage estimate for file-defined agents; null for native agents. */
  tokenUsage: AgentTokenUsage | null
  /** Declared output-integrity rules, in pipeline order; empty when the agent declares none. */
  integrityRules: IntegrityRuleView[]
  /** Content-hash version of the agent's integrity set; null when it declares none. */
  integritySetVersion: string | null
}

export type IntegrityRuleQuoteSourceKind = 'input' | 'fromItem' | 'fromToolResult' | 'fromCitableSources'

export type IntegrityRuleView = {
  id: string
  label: string | null
  description: string | null
  kind: string
  /** What the rule is bound to: a registered checker, a reference resolver, or the consulted/source tools. */
  checker: string | null
  resolver: string | null
  tools: string[]
  /** Quote source kind for `evidence_quote` rules (`input`/`fromItem`/`fromToolResult`/`fromCitableSources`); null otherwise. */
  sourceKind?: IntegrityRuleQuoteSourceKind | null
  /** What a violation does (`drop`/`repair`/`flag`/`block`); null for `abstain_or_review`. */
  onViolation: string | null
  /** `abstain_or_review` needs-review route (`flag`/`review`); null otherwise. */
  reviewRoute: string | null
}

function asQuoteSourceKind(value: unknown): IntegrityRuleQuoteSourceKind | null {
  return value === 'input' ||
    value === 'fromItem' ||
    value === 'fromToolResult' ||
    value === 'fromCitableSources'
    ? value
    : null
}

function mapIntegrityRules(raw: unknown): IntegrityRuleView[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((entry): IntegrityRuleView | null => {
      if (!entry || typeof entry !== 'object') return null
      const rule = entry as Record<string, unknown>
      const id = asString(rule.id)
      const kind = asString(rule.kind)
      if (!id || !kind) return null
      const sourceKind = asQuoteSourceKind(rule.sourceKind)
      return {
        id,
        label: asString(rule.label),
        description: asString(rule.description),
        kind,
        checker: asString(rule.checker),
        resolver: asString(rule.resolver),
        tools: Array.isArray(rule.tools) ? rule.tools.filter((tool): tool is string => typeof tool === 'string') : [],
        ...(sourceKind !== null ? { sourceKind } : {}),
        onViolation: asString(rule.onViolation),
        reviewRoute: asString(rule.reviewRoute),
      }
    })
    .filter((rule): rule is IntegrityRuleView => !!rule)
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

/** Display micros of an exact decimal cost amount (`"0.012345"` → 12345). */
function amountToMicros(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.round(parsed * 1_000_000) : null
}

/**
 * The exact cost amount of a run payload: list routes return the flat
 * `cost_amount` column, detail routes the serialized entity's embedded
 * `cost: { amount, currencyCode, currencyDecimalPlaces }`.
 */
function runCostAmount(item: Record<string, unknown>): unknown {
  if (item.cost_amount != null) return item.cost_amount
  const embedded = item.cost
  if (!embedded || typeof embedded !== 'object' || Array.isArray(embedded)) return null
  return (embedded as { amount?: unknown }).amount ?? null
}

function asNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  // Postgres bigint columns (e.g. cost_minor) serialize to JSON as strings —
  // coerce finite numeric strings so those fields are not silently dropped.
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

export function extractRationale(payload: unknown): string | null {
  // Goes through the shared resolver rather than a bare typeof check: an
  // encrypted jsonb payload arrives decrypted-but-unparsed (a JSON string), and
  // the bare check silently dropped the rationale for exactly the proposals
  // whose options had already vanished. See `proposalPayloadSource`.
  const source = proposalPayloadSource(payload)
  if (source.kind !== 'record') return null
  const rationale = source.record.rationale
  return typeof rationale === 'string' && rationale.trim() ? rationale : null
}

function mapGuardResults(raw: unknown): GuardCheckView[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((entry): GuardCheckView | null => {
      if (!entry || typeof entry !== 'object') return null
      const check = entry as Record<string, unknown>
      const kind = asString(check.kind)
      const result = asString(check.result)
      if (!kind || !result) return null
      const flags = readGuardEvidence(check.evidence)
      return { kind, result, ruleId: flags.ruleId, holdsAutoApproval: flags.holdsAutoApproval }
    })
    .filter((check): check is GuardCheckView => !!check)
}

export function mapOverviewMetrics(item: Record<string, unknown>): OverviewMetricsView | null {
  const source = item.source === 'rollup' ? 'rollup' : item.source === 'live' ? 'live' : null
  if (!source) return null
  const dispositionCounts: Record<string, number> = {}
  const countsRaw = item.dispositionCounts
  if (countsRaw && typeof countsRaw === 'object' && !Array.isArray(countsRaw)) {
    for (const [key, value] of Object.entries(countsRaw as Record<string, unknown>)) {
      const count = asNumber(value)
      if (count != null) dispositionCounts[key] = count
    }
  }
  return {
    window: asString(item.window) ?? '7d',
    autoApproveRate: asNumber(item.autoApproveRate),
    pendingCount: asNumber(item.pendingCount) ?? 0,
    oldestPendingAt: asString(item.oldestPendingAt),
    runsTotal: asNumber(item.runsTotal) ?? 0,
    dispositionCounts,
    correctionsCount: asNumber(item.correctionsCount),
    traces: mapTracesKpi(item.traces),
    source,
  }
}

function mapTracesKpi(raw: unknown): TracesKpiView | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const block = raw as Record<string, unknown>
  const source = block.source === 'rollup' ? 'rollup' : block.source === 'live' ? 'live' : null
  if (!source) return null
  return {
    p95LatencyMs: asNumber(block.p95LatencyMs),
    errorRate: asNumber(block.errorRate),
    evalPassRate: asNumber(block.evalPassRate),
    source,
  }
}

/** Defensive mapper for GET /metrics/agents items. */
export function mapAgentWindowMetrics(item: Record<string, unknown>): AgentWindowMetricsView | null {
  const agentId = asString(item.agentId)
  if (!agentId) return null
  const source = item.source === 'rollup' ? 'rollup' : item.source === 'live' ? 'live' : null
  if (!source) return null
  return {
    agentId,
    runsTotal: asNumber(item.runsTotal) ?? 0,
    errorRate: asNumber(item.errorRate),
    overrideRate: asNumber(item.overrideRate),
    evalPassRate: asNumber(item.evalPassRate),
    avgLatencyMs: asNumber(item.avgLatencyMs),
    avgCostMinor: asNumber(item.avgCostMinor),
    costMinorTotal: asNumber(item.costMinorTotal),
    costMinorByCurrency:
      item.costMinorByCurrency && typeof item.costMinorByCurrency === 'object' && !Array.isArray(item.costMinorByCurrency)
        ? Object.fromEntries(
            Object.entries(item.costMinorByCurrency as Record<string, unknown>).filter(
              ([, v]) => typeof v === 'number' && Number.isFinite(v),
            ),
          ) as Record<string, number>
        : undefined,
    disposedProposals: asNumber(item.disposedProposals) ?? 0,
    currency: asString(item.currency),
    source,
  }
}

export function mapProposal(item: Record<string, unknown>): ProposalView | null {
  const id = asString(item.id)
  const agentId = asString(item.agent_id) ?? asString(item.agentId)
  const runId = asString(item.run_id) ?? asString(item.runId)
  if (!id || !agentId || !runId) return null
  return {
    id,
    agentId,
    runId,
    subjectRef: asString(item.subjectRef),
    workflowInstanceId: asString(item.workflow_instance_id) ?? asString(item.workflowInstanceId),
    stepId: asString(item.step_id) ?? asString(item.stepId),
    payload: item.payload ?? null,
    confidence: asNumber(item.confidence),
    rationale: extractRationale(item.payload),
    guardResults: mapGuardResults(item.guard_results ?? item.guardResults),
    disposition: asString(item.disposition) ?? 'pending',
    dispositionByUserId: asString(item.disposition_by_user_id) ?? asString(item.dispositionByUserId),
    dispositionRule: asString(item.disposition_rule) ?? asString(item.dispositionRule),
    dispositionByName: asString(item.disposition_by_name) ?? asString(item.dispositionByName),
    dispositionReason: asString(item.disposition_reason) ?? asString(item.dispositionReason),
    selectedOptionId: asString(item.selected_option_id) ?? asString(item.selectedOptionId),
    autoDispositionBlock: asString(item.auto_disposition_block) ?? asString(item.autoDispositionBlock),
    createdAt: asString(item.created_at) ?? asString(item.createdAt),
    updatedAt: asString(item.updated_at) ?? asString(item.updatedAt),
    contentRedacted: item.contentRedacted === true,
  }
}

/**
 * A proposal a run just returned, before anyone has opened it in the Caseload.
 *
 * The Playground gets the typed `AgentResult` back from `POST /agents/:id/run`
 * instead of a persisted row, so it has no `ProposalView` to hand `ProposalCard`.
 * It builds this instead — and it builds it HERE, through the one mapper, so the
 * two surfaces cannot disagree about what an agent proposed.
 */
export type AdHocProposalView = {
  agentId: string
  confidence: number | null
  /** The proposal ENVELOPE (`{ options[], rationale? }`) — never a bare action list. */
  payload: unknown
  rationale: string | null
}

/**
 * Project a run result's `proposal` onto the same three fields `mapProposal`
 * derives from a persisted row.
 *
 * `payload` MUST stay the envelope: `ProposalCard` and `ProposalOptionList` read
 * the option set off it, so handing them the leading option's `actions[]` array
 * made a real proposal render as "the agent proposed nothing" (#5980).
 */
export function mapAdHocProposal(agentId: string, proposal: unknown): AdHocProposalView {
  // Idempotent: the runner already shaped the result through the same coercion
  // before persisting it, so this reproduces the stored payload exactly.
  const payload = normalizeProposalEnvelope(proposal)
  return {
    agentId,
    confidence: deriveEnvelopeConfidence(payload),
    payload,
    rationale: extractRationale(payload),
  }
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

function asRunSource(value: unknown): 'runtime' | 'eval' | 'draft' | null {
  return value === 'runtime' || value === 'eval' || value === 'draft' ? value : null
}

function mapUsageReasoningTokens(raw: unknown): number | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = asNumber((raw as Record<string, unknown>).reasoning)
  return value !== null && value >= 0 ? value : null
}

export function mapRun(item: Record<string, unknown>): RunView | null {
  const id = asString(item.id)
  const agentId = asString(item.agent_id) ?? asString(item.agentId)
  if (!id || !agentId) return null
  return {
    id,
    agentId,
    source: asRunSource(item.source),
    status: asString(item.status),
    resultKind: asString(item.result_kind) ?? asString(item.resultKind),
    errorMessage: asString(item.error_message) ?? asString(item.errorMessage),
    input: item.input ?? null,
    output: item.output ?? null,
    outputArtifactKey: asString(item.output_artifact_key) ?? asString(item.outputArtifactKey),
    contentRedacted: item.contentRedacted === true,
    createdAt: asString(item.created_at) ?? asString(item.createdAt),
    updatedAt: asString(item.updated_at) ?? asString(item.updatedAt),
    runtime: asString(item.runtime),
    externalRunId: asString(item.external_run_id) ?? asString(item.externalRunId),
    model: asString(item.model),
    confidence: asNumber(item.confidence),
    evalScore: asNumber(item.eval_score) ?? asNumber(item.evalScore),
    evalPassed: asBoolean(item.eval_passed) ?? asBoolean(item.evalPassed),
    goldenCaseId: asString(item.golden_case_id) ?? asString(item.goldenCaseId),
    goldenPassed: asBoolean(item.golden_passed) ?? asBoolean(item.goldenPassed),
    latencyMs: asNumber(item.latency_ms) ?? asNumber(item.latencyMs),
    costMinor: asNumber(item.cost_minor) ?? asNumber(item.costMinor),
    costMicros: amountToMicros(runCostAmount(item)) ?? asNumber(item.costMicros),
    pricingVersionId: asString(item.pricing_version_id) ?? asString(item.pricingVersionId),
    costBreakdown: mapCostBreakdown(item.cost_breakdown ?? item.costBreakdown),
    inputTokens: asNumber(item.input_tokens) ?? asNumber(item.inputTokens),
    outputTokens: asNumber(item.output_tokens) ?? asNumber(item.outputTokens),
    reasoningTokens: mapUsageReasoningTokens(item.usage_detail) ?? mapUsageReasoningTokens(item.usageDetail),
    currency: asString(item.currency),
    agentVersion: asString(item.agent_version) ?? asString(item.agentVersion),
    completedAt: asString(item.completed_at) ?? asString(item.completedAt),
    flaggedAt: asString(item.flagged_at) ?? asString(item.flaggedAt),
    workflowInstanceId: asString(item.workflow_instance_id) ?? asString(item.workflowInstanceId),
    parentRunId: asString(item.parent_run_id) ?? asString(item.parentRunId),
    childRunCount: (() => {
      const count = asNumber(item.childRunCount) ?? asNumber(item.child_run_count)
      return count !== null && count >= 0 ? Math.floor(count) : 0
    })(),
    rerunOfRunId: asString(item.rerun_of_run_id) ?? asString(item.rerunOfRunId),
    review: mapRunReviewSummary(item.review),
    invokerKind: asString(item.invoker_kind) ?? asString(item.invokerKind),
    invokerUserId: asString(item.invoker_user_id) ?? asString(item.invokerUserId),
    invokerApiKeyId: asString(item.invoker_api_key_id) ?? asString(item.invokerApiKeyId),
    invokerOwnerUserId: asString(item.invoker_owner_user_id) ?? asString(item.invokerOwnerUserId),
    principalId: asString(item.principal_id) ?? asString(item.principalId),
    principalUserId: asString(item.principal_user_id) ?? asString(item.principalUserId),
    onBehalfOfUserId: asString(item.on_behalf_of_user_id) ?? asString(item.onBehalfOfUserId),
    entryPoint: asString(item.entry_point) ?? asString(item.entryPoint),
    channel: asString(item.channel),
    correlationId: asString(item.correlation_id) ?? asString(item.correlationId),
    definitionHash: asString(item.definition_hash) ?? asString(item.definitionHash),
    captureLevel: asString(item.capture_level) ?? asString(item.captureLevel),
    integrityOutcome: asString(item.integrity_outcome) ?? asString(item.integrityOutcome),
  }
}

const RUN_REVIEW_DISPOSITIONS: readonly RunReviewDispositionView[] = [
  'acknowledged',
  'escalated',
  'false_positive',
]

function asRunReviewDisposition(value: unknown): RunReviewDispositionView | null {
  return typeof value === 'string'
    ? (RUN_REVIEW_DISPOSITIONS.find((candidate) => candidate === value) ?? null)
    : null
}

export function mapRunReviewSummary(value: unknown): RunReviewSummaryView | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const disposition = asRunReviewDisposition(record.disposition)
  const reviewedByUserId = asString(record.reviewedByUserId) ?? asString(record.reviewed_by)
  const reviewedAt = asString(record.reviewedAt) ?? asString(record.reviewed_at)
  if (!disposition || !reviewedByUserId || !reviewedAt) return null
  return { disposition, reviewedByUserId, reviewedAt }
}

export function mapRunReviewDetail(value: unknown): RunReviewDetailView | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const id = asString(record.id)
  const agentRunId = asString(record.agentRunId) ?? asString(record.agent_run_id)
  const disposition = asRunReviewDisposition(record.disposition)
  const reviewedByUserId = asString(record.reviewedByUserId) ?? asString(record.reviewed_by)
  const reviewedAt = asString(record.reviewedAt) ?? asString(record.reviewed_at)
  if (!id || !agentRunId || !disposition || !reviewedByUserId || !reviewedAt) return null
  return {
    id,
    agentRunId,
    disposition,
    note: asString(record.note),
    reviewedByUserId,
    reviewedByName: asString(record.reviewedByName) ?? asString(record.reviewed_by_name),
    reviewedAt,
  }
}

export function mapSpan(item: Record<string, unknown>): SpanView | null {
  const id = asString(item.id)
  if (!id) return null
  return {
    id,
    externalSpanId: asString(item.external_span_id) ?? asString(item.externalSpanId),
    parentSpanId: asString(item.parent_span_id) ?? asString(item.parentSpanId),
    sequence: asNumber(item.sequence) ?? 0,
    name: asString(item.name) ?? '',
    kind: asString(item.kind) ?? 'system',
    startedAt: asString(item.started_at) ?? asString(item.startedAt),
    endedAt: asString(item.ended_at) ?? asString(item.endedAt),
    durationMs: asNumber(item.duration_ms) ?? asNumber(item.durationMs),
    status: asString(item.status),
    attributes: item.attributes ?? null,
    contentRedacted: item.contentRedacted === true,
  }
}

export function mapToolCall(item: Record<string, unknown>): ToolCallView | null {
  const id = asString(item.id)
  if (!id) return null
  return {
    id,
    spanId: asString(item.span_id) ?? asString(item.spanId),
    toolName: asString(item.tool_name) ?? asString(item.toolName) ?? '',
    status: asString(item.status),
    latencyMs: asNumber(item.latency_ms) ?? asNumber(item.latencyMs),
    errorMessage: asString(item.error_message) ?? asString(item.errorMessage),
    requestSummary: item.request_summary ?? item.requestSummary ?? null,
    responseSummary: item.response_summary ?? item.responseSummary ?? null,
    requestArtifactKey: asString(item.request_artifact_key) ?? asString(item.requestArtifactKey),
    responseArtifactKey: asString(item.response_artifact_key) ?? asString(item.responseArtifactKey),
    contentRedacted: item.contentRedacted === true,
  }
}

export function mapEvalResult(item: Record<string, unknown>): EvalResultView | null {
  const id = asString(item.id)
  if (!id) return null
  return {
    id,
    assertionKey: asString(item.assertion_key) ?? asString(item.assertionKey) ?? '',
    // Preserve null: coercing it to `false` here would silently turn every
    // skipped assertion into a visible failure and a wrong pass counter.
    passed: item.passed === null || item.passed === undefined ? null : asBoolean(item.passed) ?? null,
    score: asNumber(item.score),
    severity: asString(item.severity) ?? 'warn',
    evidence: item.evidence ?? null,
    matchedEvalCaseId: asString(item.matched_eval_case_id) ?? asString(item.matchedEvalCaseId),
    contentRedacted: item.contentRedacted === true,
  }
}

export function mapContextBundle(item: Record<string, unknown> | null | undefined): ContextBundleView | null {
  if (!item) return null
  const id = asString(item.id)
  if (!id) return null
  const routedSources = (Array.isArray(item.routed_sources ?? item.routedSources) ? (item.routed_sources ?? item.routedSources) as unknown[] : [])
    .map((row): ContextRoutedSourceView | null => {
      if (!row || typeof row !== 'object') return null
      const source = row as Record<string, unknown>
      const ref = asString(source.ref)
      if (!ref) return null
      return {
        kind: asString(source.kind) ?? 'entity',
        ref,
        locator: asString(source.locator),
        tokens: asNumber(source.tokens),
      }
    })
    .filter((row): row is ContextRoutedSourceView => !!row)
  const prunedSources = (Array.isArray(item.pruned_sources ?? item.prunedSources) ? (item.pruned_sources ?? item.prunedSources) as unknown[] : [])
    .map((row): ContextPrunedSourceView | null => {
      if (!row || typeof row !== 'object') return null
      const source = row as Record<string, unknown>
      const ref = asString(source.ref)
      if (!ref) return null
      return {
        kind: asString(source.kind) ?? 'entity',
        ref,
        reason: asString(source.reason) ?? '',
      }
    })
    .filter((row): row is ContextPrunedSourceView => !!row)
  return {
    id,
    capability: asString(item.capability) ?? '',
    tokenBudget: asNumber(item.token_budget ?? item.tokenBudget),
    tokensUsed: asNumber(item.tokens_used ?? item.tokensUsed),
    routedSources,
    prunedSources,
    contentRedacted: item.contentRedacted === true,
  }
}

export function mapGuardrailCheck(item: Record<string, unknown>): GuardrailCheckView | null {
  const id = asString(item.id)
  if (!id) return null
  const rawResult = asString(item.result)
  const result = rawResult === 'block' || rawResult === 'warn' ? rawResult : 'pass'
  const evidence = item.evidence ?? null
  const flags = readGuardEvidence(evidence)
  const count = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
  return {
    id,
    phase: asString(item.phase) ?? 'output',
    kind: asString(item.kind) ?? '',
    result,
    capability: asString(item.capability) ?? '',
    guardrailSetVersion: asString(item.guardrail_set_version) ?? asString(item.guardrailSetVersion),
    evidence,
    ruleId: asString(item.ruleId) || asString(item.rule_id) || null,
    outcome: asString(item.outcome),
    holdsAutoApproval: (item.holdsAutoApproval ?? item.holds_auto_approval) === true,
    dropped: count(item.droppedCount ?? item.dropped_count),
    repaired: count(item.repairedCount ?? item.repaired_count),
    shadow: item.shadow === true,
    rawOutputStatus: flags.rawOutputStatus,
    contentRedacted: item.contentRedacted === true,
  }
}

const INTEGRITY_OUTCOMES: readonly IntegrityOutcomeView[] = ['clean', 'repaired', 'flagged', 'not_applicable', 'needs_review']

export function mapIntegrityOutcome(value: unknown): IntegrityOutcomeView | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const outcome = (value as Record<string, unknown>).outcome
  return INTEGRITY_OUTCOMES.find((candidate) => candidate === outcome) ?? null
}

export function mapRunHierarchySummary(raw: unknown): RunHierarchySummaryView | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const item = raw as Record<string, unknown>
  const id = asString(item.id)
  const agentId = asString(item.agentId) ?? asString(item.agent_id)
  if (!id || !agentId) return null
  return {
    id,
    agentId,
    status: asString(item.status) ?? 'ok',
    startedAt:
      asString(item.startedAt) ??
      asString(item.started_at) ??
      asString(item.createdAt) ??
      asString(item.created_at),
    completedAt: asString(item.completedAt) ?? asString(item.completed_at),
    durationMs: asNumber(item.durationMs) ?? asNumber(item.latencyMs) ?? asNumber(item.latency_ms),
    parentRunId: asString(item.parentRunId) ?? asString(item.parent_run_id),
    workflowInstanceId: asString(item.workflowInstanceId) ?? asString(item.workflow_instance_id),
    stepId: asString(item.stepId) ?? asString(item.step_id),
    externalRunId: asString(item.externalRunId) ?? asString(item.external_run_id),
    source: asRunSource(item.source),
    evalPassed: asBoolean(item.evalPassed) ?? asBoolean(item.eval_passed),
    costMinor: asNumber(item.costMinor) ?? asNumber(item.cost_minor),
    costMicros: amountToMicros(item.costAmount ?? runCostAmount(item)) ?? asNumber(item.costMicros),
    currency: asString(item.costCurrencyCode) ?? asString(item.currency),
  }
}

export function mapRunDetail(payload: Record<string, unknown>): RunDetailView | null {
  const run = mapRun((payload.run as Record<string, unknown>) ?? {})
  if (!run) return null
  const spans = (Array.isArray(payload.spans) ? payload.spans : [])
    .map((row) => mapSpan(row as Record<string, unknown>))
    .filter((row): row is SpanView => !!row)
    .sort((left, right) => left.sequence - right.sequence)
  const toolCalls = (Array.isArray(payload.toolCalls) ? payload.toolCalls : [])
    .map((row) => mapToolCall(row as Record<string, unknown>))
    .filter((row): row is ToolCallView => !!row)
  const evalResults = (Array.isArray(payload.evalResults) ? payload.evalResults : [])
    .map((row) => mapEvalResult(row as Record<string, unknown>))
    .filter((row): row is EvalResultView => !!row)
  const contextBundle = mapContextBundle(payload.contextBundle as Record<string, unknown> | null | undefined)
  const guardrailChecks = (Array.isArray(payload.guardrailChecks) ? payload.guardrailChecks : [])
    .map((row) => mapGuardrailCheck(row as Record<string, unknown>))
    .filter((row): row is GuardrailCheckView => !!row)
  const proposals = (Array.isArray(payload.proposals) ? payload.proposals : [])
    .map((row) => mapProposal(row as Record<string, unknown>))
    .filter((row): row is ProposalView => !!row)
  const goldenCaseRaw = payload.goldenCase
  let goldenCase: GoldenCaseView | null = null
  if (goldenCaseRaw && typeof goldenCaseRaw === 'object' && !Array.isArray(goldenCaseRaw)) {
    const goldenId = asString((goldenCaseRaw as Record<string, unknown>).id)
    if (goldenId) {
      goldenCase = {
        id: goldenId,
        expected: (goldenCaseRaw as Record<string, unknown>).expected ?? null,
        contentRedacted: (goldenCaseRaw as Record<string, unknown>).contentRedacted === true,
      }
    }
  }
  return {
    run,
    spans,
    toolCalls,
    evalResults,
    contextBundle,
    guardrailChecks,
    integrityOutcome: mapIntegrityOutcome(payload.integrity),
    rawOutputKey: asString(payload.rawOutputKey) || null,
    proposals,
    manifestUserNames: mapUserNames(payload.manifestUserNames),
    goldenCase,
    otel: mapRunOtelLink(payload.otel),
    review: mapRunReviewDetail(payload.review),
    parentRun: mapRunHierarchySummary(payload.parentRun),
    childRuns: (Array.isArray(payload.childRuns) ? payload.childRuns : [])
      .map((row) => mapRunHierarchySummary(row))
      .filter((row): row is RunHierarchySummaryView => !!row),
    workflowRuns: (Array.isArray(payload.workflowRuns) ? payload.workflowRuns : [])
      .map((row) => mapRunHierarchySummary(row))
      .filter((row): row is RunHierarchySummaryView => !!row),
  }
}

function mapUserNames(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0),
  )
}

export function mapRunOtelLink(value: unknown): RunOtelLinkView | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const traceId = asString(record.traceId)
  const url = asString(record.url)
  if (!traceId || !url || !/^https?:\/\//i.test(url)) return null
  return { traceId, url }
}

export function mapAgent(item: Record<string, unknown>): AgentView | null {
  const id = asString(item.id)
  if (!id) return null
  const resultKind = item.resultKind === 'proposal' ? 'proposal' : 'research'
  const runtime: AgentRuntime = item.runtime === 'external' ? 'external' : 'native'
  return {
    id,
    label: asString(item.label) ?? id,
    description: asString(item.description) ?? '',
    resultKind,
    agentType: asAgentType(item.agentType),
    allowedActions: Array.isArray(item.allowedActions)
      ? item.allowedActions.filter((action): action is string => typeof action === 'string')
      : null,
    runtime,
    externalRunner: runtime === 'external' ? asString(item.externalRunner) : null,
    source: item.source === 'file' ? 'file' : item.source === 'ui' ? 'ui' : 'code',
    ...(typeof item.version === 'number' ? { version: item.version } : {}),
    ...(item.stale === true ? { stale: true } : {}),
    ...(typeof item.staleReason === 'string' ? { staleReason: item.staleReason } : {}),
    ...(item.instructionsRedacted === true ? { instructionsRedacted: true } : {}),
    icon: isAgentIconName(item.icon) ? item.icon : null,
    tags: normalizeAgentTags(item.tags),
    tools: Array.isArray(item.tools) ? item.tools.filter((tool): tool is string => typeof tool === 'string') : [],
    skills: Array.isArray(item.skills) ? item.skills.filter((skill): skill is string => typeof skill === 'string') : [],
    requiredFeatures: Array.isArray(item.requiredFeatures)
      ? item.requiredFeatures.filter((feature): feature is string => typeof feature === 'string')
      : [],
    ...(item.principal !== undefined ? { principal: mapAgentPrincipal(item.principal) } : {}),
    invocable: item.invocable !== false,
    sampleInput: item.sampleInput,
    facts: mapAgentFacts(item.facts),
  }
}

export function mapAgentPrincipal(raw: unknown): AgentPrincipalView | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  return {
    declared: record.declared === true,
    provisioned: record.provisioned === true,
    enabled: record.enabled === true,
    toolAcl: record.toolAcl === 'intersect' ? 'intersect' : 'caller',
    required: record.required === true,
    ...(Array.isArray(record.roleFeatures)
      ? { roleFeatures: record.roleFeatures.filter((feature): feature is string => typeof feature === 'string') }
      : {}),
  }
}

const AGENT_TYPE_VALUES: readonly AgentType[] = ['researcher', 'decision_maker', 'action']

function asAgentType(value: unknown): AgentType | null {
  return typeof value === 'string' && (AGENT_TYPE_VALUES as readonly string[]).includes(value)
    ? (value as AgentType)
    : null
}

function mapAgentFacts(raw: unknown): AgentFactView[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const facts = raw
    .map((entry): AgentFactView | null => {
      if (!entry || typeof entry !== 'object') return null
      const fact = entry as Record<string, unknown>
      const label = asString(fact.label)
      const path = asString(fact.path)
      const source = asString(fact.source)
      if (!label || !path || (source !== 'input' && source !== 'payload' && source !== 'output')) return null
      const format = asString(fact.format)
      return {
        label,
        source,
        path,
        ...(format === 'text' || format === 'number' || format === 'boolean' || format === 'percent'
          ? { format }
          : {}),
      }
    })
    .filter((fact): fact is AgentFactView => !!fact)
  return facts.length > 0 ? facts : undefined
}

function mapTokenUsage(raw: unknown): AgentTokenUsage | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const num = (value: unknown): number => asNumber(value) ?? 0
  const mapFiles = (value: unknown): TokenizedFile[] =>
    Array.isArray(value)
      ? value.map((file) => {
          const entry = (file ?? {}) as Record<string, unknown>
          return { path: asString(entry.path) ?? '', tokens: num(entry.tokens) }
        })
      : []
  return {
    total: num(record.total),
    self: num(record.self),
    agent: num(record.agent),
    outcome: num(record.outcome),
    skills: Array.isArray(record.skills)
      ? record.skills.map((skill) => {
          const entry = (skill ?? {}) as Record<string, unknown>
          return { id: asString(entry.id) ?? '', tokens: num(entry.tokens), files: mapFiles(entry.files) }
        })
      : [],
    tools: Array.isArray(record.tools)
      ? record.tools.map((tool) => {
          const entry = (tool ?? {}) as Record<string, unknown>
          return {
            name: asString(entry.name) ?? '',
            path: asString(entry.path) ?? '',
            tokens: num(entry.tokens),
          }
        })
      : [],
    subAgents: Array.isArray(record.subAgents)
      ? record.subAgents.map((sub) => {
          const entry = (sub ?? {}) as Record<string, unknown>
          return { id: asString(entry.id) ?? '', tokens: num(entry.tokens) }
        })
      : [],
  }
}

export function mapAgentDetail(item: Record<string, unknown>): AgentDetailView | null {
  const base = mapAgent(item)
  if (!base) return null
  const loop = item.loop && typeof item.loop === 'object' ? (item.loop as Record<string, unknown>) : null
  const skillDetailsRaw = Array.isArray(item.skillDetails) ? item.skillDetails : []
  const skillDetails = skillDetailsRaw
    .map((raw): SkillDetailView | null => {
      if (!raw || typeof raw !== 'object') return null
      const entry = raw as Record<string, unknown>
      const id = asString(entry.id)
      if (!id) return null
      return {
        id,
        label: asString(entry.label) ?? id,
        description: asString(entry.description) ?? '',
        instructions: asString(entry.instructions) ?? '',
        tools: Array.isArray(entry.tools)
          ? entry.tools.filter((tool): tool is string => typeof tool === 'string')
          : [],
      }
    })
    .filter((skill): skill is SkillDetailView => !!skill)
  return {
    ...base,
    moduleId: asString(item.moduleId) ?? '',
    instructions: asString(item.instructions) ?? '',
    iconUpdatedAt: asString(item.iconUpdatedAt),
    defaultProvider: asString(item.defaultProvider),
    defaultModel: asString(item.defaultModel),
    loopMaxSteps: loop ? asNumber(loop.maxSteps) : null,
    skillDetails,
    subAgents: Array.isArray(item.subAgents)
      ? item.subAgents.filter((sub): sub is string => typeof sub === 'string')
      : [],
    tokenUsage: mapTokenUsage(item.tokenUsage),
    integrityRules: mapIntegrityRules(item.integrityRules),
    integritySetVersion: asString(item.integritySetVersion),
  }
}

export function formatConfidence(confidence: number | null): string | null {
  if (confidence == null) return null
  const pct = confidence <= 1 ? confidence * 100 : confidence
  return `${Math.round(pct)}%`
}

export function formatDurationMs(ms: number | null): string | null {
  if (ms == null) return null
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

export function formatTokens(total: number | null): string | null {
  if (total == null) return null
  if (total >= 1000) return `${(total / 1000).toFixed(1)}k`
  return String(Math.round(total))
}

export function formatCostMinor(costMinor: number | null, currency: string | null): string | null {
  if (costMinor == null) return null
  const code = currency ?? 'USD'
  return `${(costMinor / 100).toFixed(2)} ${code}`
}

/**
 * A cost estimate with the precision it deserves: sub-cent amounts keep four
 * decimals (`0.0093 USD`), cents-range amounts three, larger amounts two.
 * Prefers micros; falls back to the legacy minor value; null renders `—`.
 */
export function formatCost(
  costMicros: number | null | undefined,
  costMinor: number | null | undefined,
  currency: string | null | undefined,
  locale?: string,
): string | null {
  const micros = costMicros ?? (costMinor != null ? costMinor * 10_000 : null)
  if (micros == null) return null
  const major = micros / 1_000_000
  const abs = Math.abs(major)
  const maximumFractionDigits = abs === 0 ? 2 : abs < 0.01 ? 4 : abs < 1 ? 3 : 2
  const formatter = new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits })
  return `${formatter.format(major)} ${currency ?? 'USD'}`
}

export type RunCostLineView = { meter: string; units: number; usdPerMillion: string; costPico: string }
export type RunCostBreakdownView = {
  pricingVersionId: string
  source: string
  currency: string
  lines: RunCostLineView[]
  totalMicros: number
}

export function mapCostBreakdown(value: unknown): RunCostBreakdownView | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const lines = Array.isArray(record.lines)
    ? record.lines.flatMap((line) => {
        const entry = line as Record<string, unknown>
        return typeof entry?.meter === 'string' && typeof entry.units === 'number' && typeof entry.usdPerMillion === 'string'
          ? [{ meter: entry.meter, units: entry.units, usdPerMillion: entry.usdPerMillion, costPico: String(entry.costPico ?? '0') }]
          : []
      })
    : []
  if (typeof record.totalMicros !== 'number') return null
  return {
    pricingVersionId: typeof record.pricingVersionId === 'string' ? record.pricingVersionId : '',
    source: typeof record.source === 'string' ? record.source : '',
    currency: typeof record.currency === 'string' ? record.currency : 'USD',
    lines,
    totalMicros: record.totalMicros,
  }
}

/**
 * Locale-aware display formatters shared by every cockpit page.
 *
 * Policy: LIST surfaces render relative age (queues are about urgency), DETAIL
 * headers render absolute date+time (forensics); when a cell needs the other
 * form it belongs in the tooltip/title. Pages obtain the active locale once via
 * `useLocale()` and pass it down — the helpers stay pure (no hook coupling).
 *
 * `formatRelativeAge`/`formatWaitMinutes`/`formatTimeShort` are locale-neutral
 * by design: their output is digits plus single-letter duration units ("5m",
 * "3h 20m", "2d 4h") or a 24h clock label, which carry no locale content —
 * only grouping/date-order formatters take a locale parameter.
 */
export function formatNumber(value: number | null | undefined, locale: string): string | null {
  if (value == null || !Number.isFinite(value)) return null
  return new Intl.NumberFormat(locale).format(value)
}

const FLOATING_ISO_RE = /^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?$/

export function formatDateTime(
  iso: string | null | undefined,
  locale: string,
  settings?: DisplaySettings,
): string | null {
  return formatDisplayDateTime(iso, locale, settings)
}

/** Compact HH:mm label for dense timeline rows (locale-neutral 24h clock in the active display timezone). */
export function formatTimeShort(iso: string | null | undefined, timeZone?: string | null): string | null {
  if (!iso) return null
  const trimmed = iso.trim()
  if (!trimmed) return null
  const raw = parseISO(trimmed)
  if (Number.isNaN(raw.getTime())) return null
  const resolvedZone = FLOATING_ISO_RE.test(trimmed)
    ? null
    : (timeZone !== undefined ? timeZone : getActiveDateLocaleSettings().timeZone)
  const date = resolvedZone ? toZonedWallClock(raw, resolvedZone) : raw
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

export function formatRelativeAge(iso: string | null | undefined, nowMs: number = Date.now()): string | null {
  if (!iso) return null
  const parsed = Date.parse(iso)
  if (!Number.isFinite(parsed)) return null
  const minutes = Math.floor(Math.max(0, nowMs - parsed) / 60_000)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  const restHours = hours % 24
  return restHours > 0 ? `${days}d ${restHours}h` : `${days}d`
}

export function formatWaitMinutes(minutes: number | null | undefined): string | null {
  if (minutes == null || !Number.isFinite(minutes)) return null
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const restMinutes = minutes % 60
  if (hours < 24) return restMinutes ? `${hours}h ${restMinutes}m` : `${hours}h`
  const days = Math.floor(hours / 24)
  const restHours = hours % 24
  return restHours ? `${days}d ${restHours}h` : `${days}d`
}
