import { z, type ZodTypeAny } from 'zod'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { AGENT_ICON_NAMES } from './agentIcons'
import { AGENT_TAG_MAX_LENGTH, AGENT_TAGS_MAX_COUNT } from './agentTags'
import { caseMocksSchema } from '../lib/eval/caseMocks'
import { isValidIntegrityPath } from '../lib/guardrails/integrity/paths'
import { KPI_INDICATORS, KPI_STATISTICS, KPI_WINDOWS, VALUE_MODEL_KINDS } from '../lib/processes/kpis/indicators'
import { aiAgentHttpCallSettingsSchema } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-call-contract'

/**
 * A single proposed action emitted by a proposal agent. `payload` is shaped
 * per-agent via the agent's `result.schema`; the generic form keeps it open.
 */
export const proposedActionSchema = z.object({
  type: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
  /**
   * How much damage this action does if it is wrong — one of the inputs the
   * auto-approval policy weighs alongside confidence.
   *
   * DECLARED by the agent, never inferred from `type`: guessing "delete" is
   * high-risk from a substring gets the interesting cases exactly backwards — a
   * `notify` that emails ten thousand customers is not low risk, and a
   * `deleteDraft` is not high. Absent means `medium`, the conservative reading of
   * "nobody said".
   *
   * Model-authored, so UNTRUSTED: it can only raise the tier. The ceiling is
   * checked against the server-side tier the owning module declares on its
   * workflow-safe command (`resolveServerActionRisk`), undeclared meaning `high`.
   */
  risk: z.enum(['low', 'medium', 'high']).optional(),
})
export type ProposedAction = z.infer<typeof proposedActionSchema>

/**
 * Storage bounds on the model-authored parts of the envelope. `agent_proposals.payload`
 * is an ENCRYPTED jsonb column and every option is rendered in the Caseload, so array
 * size and free-text length are a crypto cost and a render cost, not just a schema nicety.
 */
export const PROPOSAL_OPTIONS_MAX = 10
export const PROPOSAL_OPTION_ID_MAX = 100
export const PROPOSAL_OPTION_LABEL_MAX = 120
export const PROPOSAL_RATIONALE_MAX = 2000

/**
 * One mutually-exclusive alternative within a proposal. `actions` is the plan that
 * runs if this option is the one chosen — a conjunction inside a disjunction — so it
 * is `.min(1)`: "I have nothing to propose" is an EMPTY option set, never an option
 * carrying an empty plan.
 *
 * `id` is stable within the proposal (the disposition names it, audit records it, an
 * eval asserts against it); a positional index would silently re-point if the agent
 * reordered its options.
 */
export const proposalOptionSchema = z.object({
  id: z.string().min(1).max(PROPOSAL_OPTION_ID_MAX),
  label: z.string().min(1).max(PROPOSAL_OPTION_LABEL_MAX),
  rationale: z.string().max(PROPOSAL_RATIONALE_MAX).optional(),
  confidence: z.number().min(0).max(1).optional(),
  actions: z.array(proposedActionSchema).min(1),
})
export type ProposalOption = z.infer<typeof proposalOptionSchema>

/**
 * The proposal envelope carried by a proposal AgentResult: N ranked options, of
 * which the disposition selects AT MOST one. `options` may legally be empty — "I
 * considered this and have nothing to propose" is a real answer, terminated by the
 * `none_proposed` disposition rather than queued for a human.
 *
 * Envelope `rationale` explains the option SET; why one option was ranked where it
 * was lives on the option itself.
 */
export const agentProposalSchema = z.object({
  options: z.array(proposalOptionSchema).max(PROPOSAL_OPTIONS_MAX),
  rationale: z.string().max(PROPOSAL_RATIONALE_MAX).optional(),
})
export type AgentProposalPayload = z.infer<typeof agentProposalSchema>

/**
 * One file an artifact-producing agent made. It references a captured
 * `agent_run_artifacts` row rather than carrying bytes: the file plane already
 * stores, hashes and encrypts them, and a second copy in the run output would be
 * an unencrypted one.
 */
export const agentArtifactRefSchema = z.object({
  /** FK id → agent_run_artifacts; absent when capture is still in flight. */
  artifactId: z.string().uuid().nullable().optional(),
  fileName: z.string().min(1).max(300),
  mimeType: z.string().min(1).max(150).nullable().optional(),
  /** The agent's own words about the file. */
  caption: z.string().max(2000).nullable().optional(),
})
export type AgentArtifactRef = z.infer<typeof agentArtifactRefSchema>

/**
 * What an agent PRODUCED, as opposed to what it found or what it proposes.
 *
 * A drafted email, a report, a generated document: it mutates nothing, so it is
 * terminal like a research result rather than a decision anyone must dispose.
 * The third kind exists because the other two describe it badly — folding a
 * produced document into `data` loses the file plane, and folding it into a
 * proposal invents a decision nobody was asked to make.
 */
export const agentArtifactResultSchema = z.object({
  artifacts: z.array(agentArtifactRefSchema).min(1).max(20),
  summary: z.string().max(PROPOSAL_RATIONALE_MAX).optional(),
})
export type AgentArtifactPayload = z.infer<typeof agentArtifactResultSchema>

/**
 * The AgentResult union (the return contract). Generic helper so callers can
 * narrow `data`/`proposal` against their own agent `result.schema`.
 */
export function agentResultSchema(dataSchema: ZodTypeAny = z.unknown()) {
  return z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('research'), data: dataSchema }),
    z.object({ kind: z.literal('proposal'), proposal: agentProposalSchema }),
    z.object({ kind: z.literal('artifact'), ...agentArtifactResultSchema.shape }),
  ])
}

export const baseAgentResultSchema = agentResultSchema()
export type AgentResult<T = unknown> =
  | { kind: 'research'; data: T }
  | { kind: 'proposal'; proposal: AgentProposalPayload }
  | ({ kind: 'artifact' } & AgentArtifactPayload)
  | AgentPendingResult

/**
 * The run was handed to an external hosted runtime and has not finished yet
 * (run status `waiting_external`). Only `agentRuntime.run()` returns it, for an
 * agent declared with `runtime: 'external'`; an agent's own result schema never
 * produces it. `expiresAt` is an ISO-8601 instant: past it the expiry sweeper
 * fails the run with `external_timeout`.
 */
export type AgentPendingResult = {
  kind: 'pending'
  runId: string
  externalRunId: string
  expiresAt: string
}

/** The settled result kinds — everything an agent can finish with. */
export type AgentSettledResult<T = unknown> = Exclude<AgentResult<T>, AgentPendingResult>

/**
 * What an agent is FOR. An AUTHORING fact declared on the agent definition —
 * distinct from `resultKind`, which is the RUNTIME fact of what came back. The two
 * can disagree (a `decision_maker` that found nothing returns a `research`-shaped
 * result); that is a finding, not a crash.
 *
 * The vocabularies deliberately do NOT share a word: the authoring type is
 * `researcher` and the runtime kind is `research`, so a reader can never mistake
 * one for the other (unification spec §7).
 *
 * The type is not structural: `decision_maker` and `action` return the SAME proposal
 * envelope and differ only in the action vocabulary they are narrowed to. What it
 * buys is a listable, filterable, assertable property an agent has before it has run.
 */
export const agentTypeSchema = z.enum(['researcher', 'decision_maker', 'action'])
export type AgentType = z.infer<typeof agentTypeSchema>

export const AGENT_REQUIRED_FEATURE_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.*:-]*$/

/**
 * ACL features the INVOKER of an agent must hold (`defineAgent({ requiredFeatures })`
 * and the `requiredFeatures` AGENT.md frontmatter key). Entries are trimmed, empty
 * entries dropped and duplicates removed in declaration order; a malformed feature id
 * fails validation so a typo can never silently widen access.
 */
export const agentRequiredFeaturesSchema = z
  .array(z.string())
  .transform((features) =>
    Array.from(new Set(features.map((feature) => feature.trim()).filter(Boolean))),
  )
  .pipe(z.array(z.string().max(200).regex(AGENT_REQUIRED_FEATURE_PATTERN)).max(50))

/**
 * Normalise a declared `requiredFeatures` list; `undefined` when nothing is declared.
 * Throws `[internal]` on a malformed entry.
 */
export function normalizeAgentRequiredFeatures(
  agentId: string,
  features: unknown,
): string[] | undefined {
  if (features === undefined || features === null) return undefined
  const parsed = agentRequiredFeaturesSchema.safeParse(features)
  if (!parsed.success) {
    throw new Error(`[internal] agent "${agentId}" declares invalid requiredFeatures`)
  }
  return parsed.data.length > 0 ? parsed.data : undefined
}

export const agentPrincipalToolAclModeSchema = z.enum(['caller', 'intersect'])
export type AgentPrincipalToolAclMode = z.infer<typeof agentPrincipalToolAclModeSchema>

/**
 * Declarative agent principal (`defineAgent({ principal })`): the features the
 * agent's own identity may use, kept authoritative per organization by
 * `syncAgentPrincipals`. `roleFeatures` is trimmed, deduplicated and sorted; a
 * malformed feature id fails validation. `toolAcl` and `required` are read by the
 * runtime (tool ACL composition, fail-closed binding) and never by the sync.
 */
export const agentPrincipalDeclarationSchema = z
  .object({
    roleFeatures: agentRequiredFeaturesSchema.transform((features) =>
      [...features].sort((left, right) => left.localeCompare(right)),
    ),
    displayName: z.string().trim().min(1).max(200).optional(),
    toolAcl: agentPrincipalToolAclModeSchema.optional(),
    required: z.boolean().optional(),
  })
  .strict()
export type AgentPrincipalDeclarationInput = z.input<typeof agentPrincipalDeclarationSchema>
export type AgentPrincipalDeclaration = z.output<typeof agentPrincipalDeclarationSchema>

/**
 * Parse a declared `principal`; `undefined` when nothing is declared. Throws
 * `[internal]` on a malformed declaration so a typo never silently widens access.
 */
export function normalizeAgentPrincipalDeclaration(
  agentId: string,
  declaration: unknown,
): AgentPrincipalDeclaration | undefined {
  if (declaration === undefined || declaration === null) return undefined
  const parsed = agentPrincipalDeclarationSchema.safeParse(declaration)
  if (!parsed.success) {
    throw new Error(`[internal] agent "${agentId}" declares an invalid principal`)
  }
  return parsed.data
}

/**
 * Trace-list filter facets (trace-eval overlay). `needs-review` is the union
 * facet the traces list tabs use: failed eval OR low confidence OR an integrity
 * rule that asked for a human.
 */
export const runFilterFacet = z.enum(['low-confidence', 'eval-fail', 'needs-review', 'not-applicable'])
export type RunFilterFacet = z.infer<typeof runFilterFacet>

/** Relative time windows for trace/metrics queries. */
export const runWindow = z.enum(['24h', '7d', '30d', '90d'])
export type RunWindow = z.infer<typeof runWindow>

/**
 * Case-insensitive run-id prefix search (engineers paste id prefixes from
 * logs). Accepts hex with optional dashes; normalization strips the dashes.
 * Minimum 4 hex chars keeps the range selective.
 */
export const runIdPrefixSchema = z
  .string()
  .trim()
  .regex(/^[0-9a-fA-F-]{4,36}$/)

/** Strips dashes + lowercases; null when the result is not 4–32 hex chars. */
export function normalizeUuidPrefix(raw: string): string | null {
  const hex = raw.trim().toLowerCase().replace(/-/g, '')
  if (!/^[0-9a-f]{4,32}$/.test(hex)) return null
  return hex
}

/**
 * Translates a normalized hex prefix into inclusive uuid bounds
 * (`9f3c` → `9f3c0000-…-000000` / `9f3cffff-…-ffffff`). Postgres orders uuids
 * bytewise — identical to hex-string order — so a `$gte`/`$lte` pair is exact
 * prefix semantics without the uuid-vs-`ilike` cast problem.
 */
export function uuidPrefixRange(raw: string): { from: string; to: string } | null {
  const hex = normalizeUuidPrefix(raw)
  if (!hex) return null
  const dashed = (filled: string) =>
    `${filled.slice(0, 8)}-${filled.slice(8, 12)}-${filled.slice(12, 16)}-${filled.slice(16, 20)}-${filled.slice(20, 32)}`
  return {
    from: dashed(hex.padEnd(32, '0')),
    to: dashed(hex.padEnd(32, 'f')),
  }
}

/** The run-list spelling of the same prefix normalization (`GET /runs?idPrefix=`). */
export const normalizeRunIdPrefix = normalizeUuidPrefix

/** The run-list spelling of the same uuid range (`GET /runs?idPrefix=`). */
export const runIdPrefixRange = uuidPrefixRange

export const runSourceSchema = z.enum(['runtime', 'eval', 'draft'])
export type RunSource = z.infer<typeof runSourceSchema>

export const agentFactSourceSchema = z.enum(['input', 'payload', 'output'])
export const agentFactFormatSchema = z.enum(['text', 'number', 'boolean', 'percent'])

/**
 * Shared Caseload fact declaration schema, matching `AgentFact` in `defineAgent.ts`.
 * Reused by `compileAgentDefinition.ts`, `defineFileAgent.ts`, and authoring APIs.
 */
export const agentFactSchema = z
  .object({
    label: z.string().trim().min(1).max(160),
    source: agentFactSourceSchema,
    path: z.string().trim().min(1).max(200),
    format: agentFactFormatSchema.optional(),
  })
  .strict()
export type AgentFactInput = z.infer<typeof agentFactSchema>

/** Run-level integrity outcome stamped on `agent_runs.integrity_outcome`. */
export const runIntegrityOutcomeSchema = z.enum(['clean', 'repaired', 'flagged', 'not_applicable', 'needs_review'])

export const RUN_REVIEW_NOTE_MAX_LENGTH = 500
export const LOW_CONFIDENCE_REVIEW_THRESHOLD = 0.5
export const runReviewDispositionSchema = z.enum(['acknowledged', 'escalated', 'false_positive'])
export type RunReviewDisposition = z.infer<typeof runReviewDispositionSchema>

/**
 * Whether a trace run belongs to the `needs-review` or `not-applicable` review
 * queues and is eligible for human review acknowledgement. Running traces stay
 * ineligible until they reach a terminal state.
 */
export function isRunReviewEligible(input: {
  status?: string | null
  evalPassed?: boolean | null
  confidence?: number | null
  integrityOutcome?: string | null
}): boolean {
  if (input.status === 'running') return false
  if (input.integrityOutcome === 'needs_review' || input.integrityOutcome === 'not_applicable') return true
  if (input.evalPassed === false) return true
  if (
    typeof input.confidence === 'number' &&
    Number.isFinite(input.confidence) &&
    input.confidence < LOW_CONFIDENCE_REVIEW_THRESHOLD
  ) {
    return true
  }
  return false
}

/** Body schema for POST /runs/:id/review — human review acknowledgement for Traces queues. */
export const acknowledgeRunReviewSchema = z.object({
  disposition: runReviewDispositionSchema.default('acknowledged'),
  note: z
    .string()
    .trim()
    .max(RUN_REVIEW_NOTE_MAX_LENGTH)
    .nullable()
    .optional()
    .transform((value) => (value && value.length > 0 ? value : null)),
})
export type AcknowledgeRunReviewInput = z.infer<typeof acknowledgeRunReviewSchema>

const optionalBooleanQueryParam = z.preprocess(
  (value) => {
    if (typeof value === 'boolean') return value
    if (typeof value === 'string') {
      const parsed = parseBooleanToken(value)
      return parsed === null ? value : parsed
    }
    return value
  },
  z.boolean().optional(),
)

/** Query schema for GET /runs (list + ?id= detail). */
export const runListQuerySchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    id: z.string().uuid().optional(),
    /** Run-id prefix search (see `runIdPrefixRange`); ignored when `id` is set. */
    idPrefix: runIdPrefixSchema.optional(),
    agentId: z.string().optional(),
    /** Run origin (`runtime` for production traffic, `eval` for eval suite replays). */
    source: runSourceSchema.optional(),
    status: z.enum(['running', 'waiting_external', 'ok', 'error', 'cancelled']).optional(),
    resultKind: z.enum(['research', 'proposal', 'artifact']).optional(),
    /** The agent's DECLARED type (`agent_runs.agent_type`); runs without one never match. */
    agentType: agentTypeSchema.optional(),
    /** Only runs carrying the operator triage flag (`flagged_at` set). */
    flagged: z.coerce.boolean().optional(),
    /** Include already-reviewed runs in the `needs-review` and `not-applicable` facets (default false). */
    includeReviewed: optionalBooleanQueryParam,
    /** Only runs created strictly before this instant (ISO 8601) — the "previous run" lookup. */
    createdBefore: z.string().datetime({ offset: true }).optional(),
    /** Only runs that belong to this workflow / process instance. */
    workflowInstanceId: z.string().uuid().optional(),
    /** Only direct child runs delegated by this parent run (`agent_runs.parent_run_id`). */
    parentRunId: z.string().uuid().optional(),
    /** When true, return only top-level runs (`agent_runs.parent_run_id IS NULL`). */
    topLevelOnly: optionalBooleanQueryParam,
    /** The door the run came through (`agent_runs.entry_point`, e.g. `run_api`, `workflow`, `tool`). */
    entryPoint: z.string().min(1).max(32).optional(),
    /** Caller-supplied correlation id (`agent_runs.correlation_id`). */
    correlationId: z.string().min(1).max(128).optional(),
    /** The user that invoked the run (`agent_runs.invoker_user_id`). */
    invokerUserId: z.string().uuid().optional(),
    /** Run-level integrity outcome (`agent_runs.integrity_outcome`). */
    integrityOutcome: runIntegrityOutcomeSchema.optional(),
    // Trace facets + window (trace-eval overlay).
    filter: runFilterFacet.optional(),
    window: runWindow.optional(),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  })
  .passthrough()
export type RunListQuery = z.infer<typeof runListQuerySchema>

/**
 * Body schema for POST /agents/:id/run (playground) and POST /agent-api/agents/:id/run.
 *
 * `callSettings` are per-call model settings merged over the agent's
 * `modelSettings` key by key. Same HTTP contract as the ai-assistant
 * `run-object` route: strict keys, capped values, no `providerOptions`.
 */
export const agentRunRequestSchema = z.object({
  input: z.unknown(),
  callSettings: aiAgentHttpCallSettingsSchema.optional(),
  lifecycle: z.enum(['published', 'draft']).optional(),
  /**
   * Caller-chosen correlation id. Asks for `agent_orchestrator.run.progress`
   * events addressed to the calling user that echo it; honoured by
   * POST /agents/{id}/run only.
   */
  clientRunId: z.string().uuid().optional(),
})
export type AgentRunRequest = z.infer<typeof agentRunRequestSchema>

/** Optional body for POST /runs/:id/rerun — the original input is reused; only model settings may change. */
export const agentRerunRequestSchema = z.object({
  callSettings: aiAgentHttpCallSettingsSchema.optional(),
})
export type AgentRerunRequest = z.infer<typeof agentRerunRequestSchema>

/** The dispositions an operator may set through the dispose endpoint (area 03). */
export type ProposalDisposition = 'approved' | 'edited' | 'rejected'

/**
 * Body schema for POST /proposals/:id/dispose. The endpoint only ever serves the
 * human verdicts — `pending`/`auto_approved` are internal-only and never accepted
 * over the wire. `edited` overrides the proposal payload (requires reason);
 * `rejected` requires a reason.
 */
export const disposeProposalSchema = z
  .object({
    disposition: z.enum(['approved', 'edited', 'rejected']),
    payload: z.record(z.string(), z.unknown()).optional(),
    reason: z.string().min(1).optional(),
    /**
     * Which option the operator picked. Required for `approved` and `edited` —
     * editing means choosing an option AND changing its payload, so there is
     * nothing to edit without naming which. Forbidden for `rejected`: no option
     * runs, so naming one would record a choice that was never made.
     */
    selectedOptionId: z.string().min(1).max(PROPOSAL_OPTION_ID_MAX).optional(),
  })
  .superRefine((value, ctx) => {
    if ((value.disposition === 'edited' || value.disposition === 'rejected') && !value.reason) {
      ctx.addIssue({ code: 'custom', path: ['reason'], message: '[internal] reason required for edit/reject' })
    }
    if (value.disposition === 'edited' && !value.payload) {
      ctx.addIssue({ code: 'custom', path: ['payload'], message: '[internal] payload required for edit' })
    }
    const needsOption = value.disposition === 'approved' || value.disposition === 'edited'
    if (needsOption && !value.selectedOptionId) {
      ctx.addIssue({
        code: 'custom',
        path: ['selectedOptionId'],
        message: '[internal] selectedOptionId required for approve/edit',
      })
    }
    if (!needsOption && value.selectedOptionId) {
      ctx.addIssue({
        code: 'custom',
        path: ['selectedOptionId'],
        message: '[internal] selectedOptionId forbidden for reject',
      })
    }
  })
export type DisposeProposalInput = z.infer<typeof disposeProposalSchema>

/**
 * `none_proposed` is a STORED disposition and never operator-settable: it is written
 * at creation for a proposal whose option set is empty, so the `WAIT_FOR_SIGNAL` step
 * terminates instead of parking on a decision nobody can make.
 */
export const proposalDispositionValues = [
  'pending',
  'auto_approved',
  'approved',
  'edited',
  'rejected',
  'none_proposed',
] as const
export type ProposalDispositionValue = (typeof proposalDispositionValues)[number]

/**
 * Why an auto-approval that cleared its threshold was still held for a human.
 * Its own column rather than `disposition_reason`, which is `text` and holds the
 * OPERATOR's reason — writing a machine reason there corrupts the override signal
 * the correction flywheel and evals read.
 */
export const autoDispositionBlockValues = [
  'near_tie',
  'risk',
  'guardrail',
  'trace_incomplete',
  'policy',
] as const
export const autoDispositionBlockSchema = z.enum(autoDispositionBlockValues)
export type AutoDispositionBlock = z.infer<typeof autoDispositionBlockSchema>

/**
 * `disposition` accepts one value or a comma-separated list (e.g.
 * `approved,auto_approved,edited` for the Caseload "Approved" tab) — additive
 * on the original single-enum contract.
 */
const proposalDispositionFilter = z
  .string()
  .refine(
    (value) =>
      value
        .split(',')
        .every((token) => (proposalDispositionValues as readonly string[]).includes(token)),
    { message: '[internal] invalid disposition filter' },
  )

/** Query schema for GET /proposals (list + ?id= detail). */
export const proposalListQuerySchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    id: z.string().uuid().optional(),
    agentId: z.string().optional(),
    workflowInstanceId: z.string().uuid().optional(),
    disposition: proposalDispositionFilter.optional(),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  })
  .passthrough()
export type ProposalListQuery = z.infer<typeof proposalListQuerySchema>

// ── Sample / reference result schema ──────────────────────────────────────
// The real demo agent ships in area 05; this proposal result schema is the
// single source for the example `deals.health_check` agent referenced by the
// area-01 SDK doc and the throwaway smoke-test `ai-agents.ts`.
// Tightened so object-mode generation always yields a usable proposal: exactly
// one option with a REQUIRED confidence (drives the disposition threshold — a
// missing one would fail-closed and always park) and a typed `set_stage` action
// with a non-empty stage (the effector reads the chosen option's
// `actions[0].payload.stage`). With these required, `generateObject` constrains
// the model to fill them.
export const dealHealthCheckResult = z.object({
  kind: z.literal('proposal'),
  proposal: z.object({
    options: z
      .array(
        z.object({
          actions: z
            .array(
              z.object({
                type: z.literal('set_stage'),
                payload: z.object({ stage: z.string().min(1) }),
              }),
            )
            .min(1),
          confidence: z.number().min(0).max(1),
        }),
      )
      .length(1),
    rationale: z.string().min(1),
  }),
})
export type DealHealthCheckResult = z.infer<typeof dealHealthCheckResult>

// ── Trace ingestion (trace-eval overlay) ───────────────────────────────────
// The normalized trace a runtime adapter POSTs to /trace/ingest. tenantId and
// organizationId are NEVER taken from the body — they are derived server-side
// from the authenticated/HMAC principal so a caller cannot ingest cross-tenant.
// Idempotency key is (runtime, externalRunId). Large payloads (input/output and
// per-tool request/response) are offloaded to storage-s3 by the service; only
// redacted summaries stay on the row.

/** A single tool invocation within a span. `*Payload` are full payloads the service offloads. */
export const traceToolCallIngestSchema = z.object({
  toolName: z.string().min(1),
  requestSummary: z.unknown().optional(),
  responseSummary: z.unknown().optional(),
  requestPayload: z.unknown().optional(),
  responsePayload: z.unknown().optional(),
  status: z.enum(['ok', 'error']).default('ok'),
  latencyMs: z.number().int().nonnegative().optional(),
  errorMessage: z.string().optional(),
})
export type TraceToolCallIngest = z.infer<typeof traceToolCallIngestSchema>

export const TRACE_INGEST_LLM_BODY_MAX_BYTES = 8 * 1024 * 1024
export const TRACE_INGEST_LLM_ITEMS_MAX = 10_000
export const TRACE_INGEST_LLM_TOOLS_MAX = 1_000
export const TRACE_INGEST_STOP_SEQUENCES_MAX = 64
export const TRACE_INGEST_MANIFEST_LIST_MAX = 1_000
export const TRACE_INGEST_MANIFEST_KNOWLEDGE_MAX = 50

function ingestJsonByteLength(value: unknown): number {
  try {
    const serialized = JSON.stringify(value)
    return serialized === undefined ? 0 : new TextEncoder().encode(serialized).length
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

function boundedIngestBody<TSchema extends z.ZodTypeAny>(schema: TSchema) {
  return schema.refine((value) => ingestJsonByteLength(value) <= TRACE_INGEST_LLM_BODY_MAX_BYTES, {
    message: `[internal] trace llm body exceeds ${TRACE_INGEST_LLM_BODY_MAX_BYTES} bytes`,
  })
}

const ingestLabel = z.string().min(1).max(200)
const ingestSha256 = z.string().regex(/^(sha256:)?[0-9a-f]{64}$/)
const ingestCount = z.number().int().nonnegative()

export const traceLlmParamsIngestSchema = z.object({
  temperature: z.number().finite().optional(),
  topP: z.number().finite().optional(),
  topK: ingestCount.optional(),
  maxTokens: ingestCount.optional(),
  seed: z.number().int().optional(),
  stopSequences: z.array(z.string().max(1_000)).max(TRACE_INGEST_STOP_SEQUENCES_MAX).optional(),
  presencePenalty: z.number().finite().optional(),
  frequencyPenalty: z.number().finite().optional(),
})
export type TraceLlmParamsIngest = z.infer<typeof traceLlmParamsIngestSchema>

export const traceLlmUsageIngestSchema = z.object({
  inputTokens: ingestCount.optional(),
  outputTokens: ingestCount.optional(),
  cachedInputTokens: ingestCount.optional(),
  reasoningTokens: ingestCount.optional(),
})
export type TraceLlmUsageIngest = z.infer<typeof traceLlmUsageIngestSchema>

/** The request the model received. Stored only at capture level `full`, after redaction. */
export const traceLlmRequestIngestSchema = boundedIngestBody(
  z.object({
    reconstructed: z.boolean().optional(),
    system: z.string().optional(),
    messages: z.array(z.unknown()).max(TRACE_INGEST_LLM_ITEMS_MAX).optional(),
    tools: z.array(z.record(z.string(), z.unknown())).max(TRACE_INGEST_LLM_TOOLS_MAX).optional(),
    responseFormat: z.unknown().optional(),
  }),
)
export type TraceLlmRequestIngest = z.infer<typeof traceLlmRequestIngestSchema>

/** The model's response. Stored only at capture level `full`, after redaction. */
export const traceLlmResponseIngestSchema = boundedIngestBody(
  z.object({
    finishReason: ingestLabel.optional(),
    content: z.array(z.unknown()).max(TRACE_INGEST_LLM_ITEMS_MAX).optional(),
    object: z.unknown().optional(),
    providerMetadata: z.record(z.string(), z.unknown()).optional(),
  }),
)
export type TraceLlmResponseIngest = z.infer<typeof traceLlmResponseIngestSchema>

/** Per-llm-span model call facts an external adapter reports; mapped to `gen_ai.*` / `om.*` keys. */
export const traceLlmIngestSchema = z.object({
  provider: ingestLabel.optional(),
  requestModel: ingestLabel.optional(),
  responseModel: ingestLabel.optional(),
  params: traceLlmParamsIngestSchema.optional(),
  usage: traceLlmUsageIngestSchema.optional(),
  request: traceLlmRequestIngestSchema.optional(),
  response: traceLlmResponseIngestSchema.optional(),
})
export type TraceLlmIngest = z.infer<typeof traceLlmIngestSchema>

/**
 * Run manifest facts an external adapter reports. Identity (invoker, entry
 * point, channel, principal) and the capture level are never taken from the
 * body: the invoker is the HMAC-verified integration, the capture comes from
 * the tenant policy.
 */
export const traceManifestIngestSchema = z.object({
  definitionHash: ingestSha256.optional(),
  agentSource: z.enum(['code', 'file', 'ui']).optional(),
  promptOverride: z.object({ id: ingestLabel, version: ingestCount }).optional(),
  systemPromptSha256: ingestSha256.optional(),
  skills: z
    .array(z.object({ id: ingestLabel, sha256: ingestSha256 }))
    .max(TRACE_INGEST_MANIFEST_LIST_MAX)
    .optional(),
  toolsSha256: ingestSha256.optional(),
  toolNames: z.array(ingestLabel).max(TRACE_INGEST_MANIFEST_LIST_MAX).optional(),
  modelDeclared: ingestLabel.optional(),
  modelResolved: ingestLabel.optional(),
  provider: ingestLabel.optional(),
  knowledge: z
    .record(ingestLabel, ingestLabel)
    .refine((value) => Object.keys(value).length <= TRACE_INGEST_MANIFEST_KNOWLEDGE_MAX, {
      message: `[internal] trace manifest knowledge exceeds ${TRACE_INGEST_MANIFEST_KNOWLEDGE_MAX} keys`,
    })
    .optional(),
  correlationId: ingestLabel.optional(),
  traceparent: ingestLabel.optional(),
})
export type TraceManifestIngest = z.infer<typeof traceManifestIngestSchema>

/** One execution-trace span. `externalSpanId` links children regardless of arrival order. */
export const traceSpanIngestSchema = z.object({
  externalSpanId: z.string().min(1).max(200),
  parentExternalSpanId: z.string().nullable().optional(),
  sequence: z.number().int().nonnegative(),
  name: z.string().min(1).max(200),
  kind: z.enum(['llm', 'tool', 'system']),
  startedAt: z.string().datetime(),
  endedAt: z.string().datetime().nullable().optional(),
  durationMs: z.number().int().nonnegative().nullable().optional(),
  status: z.enum(['ok', 'error']).default('ok'),
  attributes: z.unknown().optional(),
  toolCalls: z.array(traceToolCallIngestSchema).optional(),
  llm: traceLlmIngestSchema.optional(),
})
export type TraceSpanIngest = z.infer<typeof traceSpanIngestSchema>

/**
 * Upper bound for an ingested run's `costMinor` (minor currency units). Ingested
 * cost feeds process-cost rollups and production metrics, so an unbounded value
 * let one trace inflate any total (GHSA-xch5-xj47-xcxm). 1e9 minor units is far
 * above any plausible single-run cost while keeping the field a safe integer.
 */
export const TRACE_INGEST_MAX_COST_MINOR = 1_000_000_000

/** The run envelope POSTed to /trace/ingest. */
export const traceIngestSchema = z.object({
  runtime: z.string().min(1),
  externalRunId: z.string().min(1),
  agentId: z.string().min(1),
  agentVersion: z.string().optional(),
  model: z.string().optional(),
  status: z.enum(['running', 'ok', 'error', 'cancelled']).optional(),
  workflowInstanceId: z.string().uuid().nullable().optional(),
  stepId: z.string().nullable().optional(),
  proposalId: z.string().uuid().nullable().optional(),
  confidence: z.number().min(0).max(1).optional(),
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  costMinor: z.number().int().nonnegative().max(TRACE_INGEST_MAX_COST_MINOR).optional(),
  currency: z.string().length(3).optional(),
  latencyMs: z.number().int().nonnegative().optional(),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  outputSummary: z.unknown().optional(),
  spans: z.array(traceSpanIngestSchema).optional(),
  manifest: traceManifestIngestSchema.optional(),
}).superRefine((value, ctx) => {
  if (value.workflowInstanceId == null && value.stepId != null) {
    ctx.addIssue({
      code: 'custom',
      path: ['stepId'],
      message: '[internal] stepId requires workflowInstanceId',
    })
  }
})
export type TraceIngest = z.infer<typeof traceIngestSchema>

export const TRACE_CAPTURE_LEVELS = ['off', 'metadata', 'full'] as const
export const traceCaptureLevelSchema = z.enum(TRACE_CAPTURE_LEVELS)
export const TRACE_CAPTURE_PER_AGENT_MAX = 200

export const traceCaptureAgentOverrideSchema = z.object({
  level: traceCaptureLevelSchema,
  until: z.string().datetime().optional(),
})

/**
 * Per-tenant trace capture policy (module config
 * `agent_orchestrator/trace_capture_policy`). Resolution and the deployment
 * default/ceiling live in `lib/trace/capturePolicy.ts`.
 */
export const traceCapturePolicySchema = z.object({
  level: traceCaptureLevelSchema.default('metadata'),
  evalLevel: traceCaptureLevelSchema.optional(),
  perAgent: z
    .record(z.string().max(100), traceCaptureAgentOverrideSchema)
    .refine((overrides) => Object.keys(overrides).length <= TRACE_CAPTURE_PER_AGENT_MAX, {
      message: `perAgent accepts at most ${TRACE_CAPTURE_PER_AGENT_MAX} overrides`,
    })
    .default({}),
  retentionDays: z.number().int().min(1).max(3650).default(30),
  redactPii: z.boolean().default(false),
  includeProviderBody: z.boolean().default(false),
})
export type TraceCapturePolicy = z.infer<typeof traceCapturePolicySchema>
export type TraceCapturePolicyInput = z.input<typeof traceCapturePolicySchema>

export const OTEL_EXPORT_CONTENT_MODES = ['none', 'full'] as const
export const OTEL_EXPORT_AGENT_ALLOWLIST_MAX = 200
export const OTEL_EXPORT_AGENT_ID_MAX_LENGTH = 100
export const OTEL_EXPORT_DESTINATIONS = ['deployment', 'integration'] as const
export type OtelExportDestinationKind = (typeof OTEL_EXPORT_DESTINATIONS)[number]

/**
 * Per-tenant OTel export settings (module config `agent_orchestrator/otel_export`).
 * Deployment configuration and the effective export gate live in
 * `lib/trace/otel/exportSettings.ts`. An absent `agentAllowlist` exports every agent.
 * `destination` picks the deployment endpoint or the organization's
 * `agent_orchestrator_otel_export` integration (rows saved before it existed
 * parse as `deployment`).
 */
export const otelExportSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  content: z.enum(OTEL_EXPORT_CONTENT_MODES).default('none'),
  exportUserIds: z.boolean().default(false),
  agentAllowlist: z
    .array(z.string().min(1).max(OTEL_EXPORT_AGENT_ID_MAX_LENGTH))
    .max(OTEL_EXPORT_AGENT_ALLOWLIST_MAX)
    .optional(),
  destination: z.enum(OTEL_EXPORT_DESTINATIONS).default('deployment'),
})
export type OtelExportSettings = z.infer<typeof otelExportSettingsSchema>
export type OtelExportSettingsInput = z.input<typeof otelExportSettingsSchema>

export const OTEL_EXPORT_INTEGRATION_PROTOCOLS = ['http/json', 'http/protobuf'] as const
export const OTEL_EXPORT_INTEGRATION_ENDPOINT_MAX_LENGTH = 2048
export const OTEL_EXPORT_INTEGRATION_HEADERS_MAX_LENGTH = 8192

function isCredentialFreeHttpUrl(value: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  return parsed.username === '' && parsed.password === ''
}

/**
 * Per-organization credentials of the `agent_orchestrator_otel_export`
 * integration. The endpoint never carries credentials; secrets go in the
 * `headers` secret field (`k=v,k2=v2`).
 */
export const otelExportIntegrationCredentialsSchema = z.object({
  endpoint: z
    .string()
    .trim()
    .min(1)
    .max(OTEL_EXPORT_INTEGRATION_ENDPOINT_MAX_LENGTH)
    .refine(isCredentialFreeHttpUrl, { message: 'endpoint_invalid' }),
  headers: z.string().max(OTEL_EXPORT_INTEGRATION_HEADERS_MAX_LENGTH).nullish(),
  protocol: z.preprocess(
    (value) => (value === '' || value === null ? undefined : value),
    z.enum(OTEL_EXPORT_INTEGRATION_PROTOCOLS).default('http/json'),
  ),
})
export type OtelExportIntegrationCredentials = z.infer<typeof otelExportIntegrationCredentialsSchema>

/** Shape returned by GET /runs/:id — the full run with its trace tree. */
export type RunDetailResponse = {
  run: Record<string, unknown>
  spans: Array<Record<string, unknown>>
  toolCalls: Array<Record<string, unknown>>
}

// ── Corrections & eval cases (flywheel) ────────────────────────────────────

export const correctionAction = z.enum(['edit', 'reject', 'override', 'answer'])
export type CorrectionActionInput = z.infer<typeof correctionAction>

/**
 * Body schema for POST /corrections. The route derives proposedValue, agentId,
 * run input, and scope from the proposal/run server-side; the client supplies
 * only the verdict, the mandatory reason, and (for edits) the corrected value.
 */
export const createCorrectionRequestSchema = z
  .object({
    proposalId: z.string().uuid(),
    action: correctionAction,
    reason: z.string().min(1),
    correctedValue: z.unknown().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.action === 'edit' && value.correctedValue === undefined) {
      ctx.addIssue({ code: 'custom', path: ['correctedValue'], message: '[internal] correctedValue required for edit/override' })
    }
  })
export type CreateCorrectionRequest = z.infer<typeof createCorrectionRequestSchema>

/** Versioned envelope for the agent_orchestrator eval-case export (STABLE/ADDITIVE-ONLY). */
export const EVAL_CASE_EXPORT_VERSION = 1 as const

export type EvalCaseExportItem = {
  id: string
  sourceType: 'correction' | 'golden_run' | 'file' | 'manual'
  agentDefinitionId: string
  processType: string | null
  input: unknown
  expected: unknown | null
  assertions: unknown | null
  mocks?: unknown
  approvedByUserId: string | null
  createdAt: string
}

export type EvalCaseExport = {
  version: typeof EVAL_CASE_EXPORT_VERSION
  generatedAt: string
  count: number
  cases: EvalCaseExportItem[]
}

/** Query schema for GET /eval-cases/export. */
export const evalCaseExportQuerySchema = z
  .object({
    agentDefinitionId: z.string().optional(),
  })
  .passthrough()
export type EvalCaseExportQuery = z.infer<typeof evalCaseExportQuerySchema>

export const evalCaseStatusSchema = z.enum(['draft', 'approved', 'archived'])
export const evalCaseSourceTypeSchema = z.enum(['correction', 'golden_run', 'file', 'manual'])

/**
 * Query schema for the read-only GET /eval-cases list. The route projects
 * metadata columns only — the encrypted `input`/`expected` payloads are never
 * selected, so no filter may reference them either.
 */
export const evalCaseListQuerySchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    status: evalCaseStatusSchema.optional(),
    agentDefinitionId: z.string().max(100).optional(),
    sourceType: evalCaseSourceTypeSchema.optional(),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  })
  .passthrough()
export type EvalCaseListQuery = z.infer<typeof evalCaseListQuerySchema>

// ── Eval assertion management (F9) ──────────────────────────────────────────
/**
 * Create/update schemas for `AgentEvalAssertion` rows (editable → optimistic
 * lock applies). `config` parameterizes the scorer/judge; it stays permissive
 * (`unknown`) and is narrowed only at this zod boundary. `appliesTo` is an agent
 * id or `'*'` (every agent). Severity is not coerced: an `llm_judge` `gate` is
 * honoured only when the run's `judgeMayGate` is true.
 */
export const evalAssertionType = z.enum(['deterministic', 'llm_judge'])
export type EvalAssertionType = z.infer<typeof evalAssertionType>

export const evalAssertionSeverity = z.enum(['gate', 'warn'])
export type EvalAssertionSeverity = z.infer<typeof evalAssertionSeverity>

export const evalAssertionCreateSchema = z.object({
  key: z.string().min(1).max(100),
  /**
   * Registry scorer to run. Separate from `key` so several assertions can share one scorer.
   *
   * Config is NOT validated here: `evalAssertionUpdateSchema` derives from this
   * object via `.partial()`, and Zod v4 rejects composition over refined schemas
   * (`.ai/lessons.md` — use `safeExtend`). Per-scorer config validation therefore
   * runs in the route through `parseScorerConfig`, which also yields a far better
   * 422 body than a refinement could.
   */
  scorerKey: z.string().min(1).max(100),
  title: z.string().min(1).max(200),
  description: z.string().max(4000).optional(),
  appliesTo: z.string().min(1).max(100).default('*'),
  type: evalAssertionType,
  severity: evalAssertionSeverity,
  config: z.unknown().optional(),
  enabled: z.boolean().optional(),
})
export type EvalAssertionCreateInput = z.infer<typeof evalAssertionCreateSchema>

export const evalAssertionUpdateSchema = z
  .object({ id: z.string().uuid() })
  .merge(evalAssertionCreateSchema.partial())
export type EvalAssertionUpdateInput = z.infer<typeof evalAssertionUpdateSchema>

/** Query schema for GET /eval-assertions (list). */
export const evalAssertionListQuerySchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    id: z.string().uuid().optional(),
    appliesTo: z.string().optional(),
    scorerKey: z.string().optional(),
    type: evalAssertionType.optional(),
    severity: evalAssertionSeverity.optional(),
    enabled: z.coerce.boolean().optional(),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  })
  .passthrough()
export type EvalAssertionListQuery = z.infer<typeof evalAssertionListQuerySchema>

// ── Runtime guardrails (Phase 1) ────────────────────────────────────────────
/**
 * Guardrail phase/kind/result unions — mirror the TS string-unions on the
 * AgentGuardrailCheck entity (kept as Zod enums for runtime validation of the
 * verdict + persisted check shape).
 */
export const guardrailPhase = z.enum(['input', 'output'])
export type GuardrailPhaseInput = z.infer<typeof guardrailPhase>

export const guardrailKind = z.enum([
  'prompt_injection',
  'pii',
  'grounding',
  'schema',
  'moderation',
  'tool_scope',
  'evidence_quote',
  'reference_exists',
  'tool_consulted',
  'custom_integrity',
  'abstain_or_review',
])
export type GuardrailKindInput = z.infer<typeof guardrailKind>

export const guardrailResult = z.enum(['pass', 'warn', 'block'])
export type GuardrailResultInput = z.infer<typeof guardrailResult>

/**
 * Redacted-only evidence carried on an AgentGuardrailCheck / verdict check. NEVER
 * raw PII or plaintext spans — only a redacted detail string and pointers/offsets
 * into the encrypted artifact store. Phase 1 populates `detail` (e.g. the schema
 * error path) and `pointers`; richer redaction lands with the PII phase.
 */
export const guardrailEvidenceSchema = z
  .object({
    /** Short, redacted human/debug detail — never raw PII (schema-error path etc.). */
    detail: z.string().optional(),
    /** storage-s3 keys / offsets into the encrypted artifact store. */
    pointers: z.array(z.string()).optional(),
    /**
     * Prompt-injection detector rule ids that fired (redaction-safe — the rule id,
     * never the matched text). See `lib/guardrails/promptInjection.ts`.
     */
    rules: z.array(z.string()).optional(),
    /** Count of untrusted spans flagged (a number, never the span content). */
    flaggedSpans: z.number().int().nonnegative().optional(),
    /**
     * The tool/action that triggered a tool-scope `block` (the tool id, which is a
     * configured allowlist key — not user/untrusted data).
     */
    tool: z.string().optional(),
  })
  .passthrough()
export type GuardrailEvidence = z.infer<typeof guardrailEvidenceSchema>

/** One check within a verdict (and the shape attached to the proposal's guardResults). */
export const guardrailCheckSchema = z.object({
  kind: guardrailKind,
  result: guardrailResult,
  guardrailSetVersion: z.string().min(1),
  evidence: guardrailEvidenceSchema.optional(),
})
export type GuardrailCheck = z.infer<typeof guardrailCheckSchema>

/**
 * The verdict GuardrailService.checkInput/checkOutput returns. `result` is the
 * worst severity across `checks`; `blockedReason` is set only on a `block`.
 */
export const guardrailVerdictSchema = z.object({
  result: guardrailResult,
  checks: z.array(guardrailCheckSchema),
  blockedReason: z
    .object({ phase: guardrailPhase, kind: guardrailKind })
    .optional(),
})
export type GuardrailVerdict = z.infer<typeof guardrailVerdictSchema>

/** The `guardResults` jsonb attached to an AgentProposal (the verdict's checks). */
export const guardResultsSchema = z.array(guardrailCheckSchema)
export type GuardResults = z.infer<typeof guardResultsSchema>

/**
 * One UNTRUSTED span screened by the pre-call prompt-injection check (Wave 3,
 * Phase 3). `text` is attacker-controllable document/retrieval content — the
 * detector reads it but it is NEVER persisted to evidence (only the provenance
 * locator + matched rule ids are). Mirrors the `document`/`retrieval` sources the
 * Wave-2 ContextResolver assembles.
 */
export const untrustedSpanSchema = z.object({
  sourceKind: z.enum(['document', 'retrieval', 'input']),
  /** Source attachment id / retrieval ref — a pointer, never the content. */
  sourceRef: z.string().min(1),
  /** `page:N[#bbox]` (document) or the retrieval locator — a pointer into the artifact. */
  locator: z.string().min(1),
  /** The raw untrusted text. Screened in-memory; never written to evidence. */
  text: z.string(),
  /** `input` spans only: the declared field's action when the screen flags the span. */
  injection: z.enum(['warn', 'block']).optional(),
})
export type UntrustedSpan = z.infer<typeof untrustedSpanSchema>

/**
 * A tool/action the model attempted (output phase tool-scope backstop). Untrusted
 * document text must NEVER authorize a tool call — the tool-scope check rejects any
 * attempt outside the per-capability `ai_assistant` allowlist regardless of how it
 * was elicited. `isMutation` reflects the tool's registered mutation flag (a
 * read-only agent under `read-only` policy may invoke NO mutation tool).
 */
export const attemptedToolSchema = z.object({
  name: z.string().min(1),
  isMutation: z.boolean().optional(),
})
export type AttemptedTool = z.infer<typeof attemptedToolSchema>

/** Query schema for GET /guardrail-checks (list + ?id= detail). */
export const guardrailCheckListQuerySchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    id: z.string().uuid().optional(),
    agentRunId: z.string().uuid().optional(),
    proposalId: z.string().uuid().optional(),
    phase: guardrailPhase.optional(),
    kind: guardrailKind.optional(),
    result: guardrailResult.optional(),
    ruleId: z.string().min(1).max(100).optional(),
    outcome: z.string().min(1).max(32).optional(),
    holdsAutoApproval: z.preprocess(
      (value) => (typeof value === 'string' ? (value.trim() === '' ? undefined : parseBooleanToken(value) ?? value) : value),
      z.boolean().optional(),
    ),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  })
  .passthrough()
export type GuardrailCheckListQuery = z.infer<typeof guardrailCheckListQuerySchema>

// ── Metric rollups (F2) ─────────────────────────────────────────────────────
/**
 * The `metrics` jsonb shape stored on an AgentMetricRollup row — the same KPIs
 * the /agents/:id/metrics endpoint computes live, precomputed per window. Null
 * rates mean "no denominator" (e.g. no evaluated runs) rather than zero. A stored
 * row that does not parse is treated as no fresh rollup and live-computed.
 */
export const agentMetricRollupMetricsSchema = z.object({
  totalRuns: z.number().int().nonnegative(),
  evaluatedRuns: z.number().int().nonnegative(),
  evalPassRate: z.number().min(0).max(1).nullable(),
  overrides: z.number().int().nonnegative(),
  overrideRate: z.number().min(0).max(1).nullable(),
  avgLatencyMs: z.number().nonnegative().nullable(),
  /** Null when runs in the window span multiple currencies; see `costMinorByCurrency`. */
  costMinorTotal: z.number().nonnegative().nullable(),
  /** Per-ISO-currency minor-unit spend totals (never sums across distinct currencies). */
  costMinorByCurrency: z.record(z.string(), z.number().nonnegative()),
  /** Unambiguous ISO currency code when all priced runs share one currency; else null. */
  currency: z.string().length(3).nullable(),
  disposedProposals: z.number().int().nonnegative(),
  approveUnchangedRate: z.number().min(0).max(1).nullable(),
  errorRuns: z.number().int().nonnegative(),
  errorRate: z.number().min(0).max(1).nullable(),
  p95LatencyMs: z.number().nonnegative().nullable(),
  evalPassedRuns: z.number().int().nonnegative(),
})
export type AgentMetricRollupMetrics = z.infer<typeof agentMetricRollupMetricsSchema>

/**
 * Query schema for GET /metrics/agents — batch per-agent window metrics for
 * the registry/overview surfaces. `ids` is comma-separated; the route enforces
 * the 1–50 cap after splitting.
 */
export const agentMetricsBatchQuerySchema = z.object({
  window: z.enum(['24h', '7d', '30d']).default('7d'),
  ids: z.string().min(1),
})
export type AgentMetricsBatchQuery = z.infer<typeof agentMetricsBatchQuerySchema>

// ── Context bundles / TDCR assembly (context overlay, Phase 1) ──────────────
/**
 * Source kind a `ContextModule` may expose. `entity` = an OM structured record
 * read via `queryEngine`/`query_index`; `document` = an ingested attachment
 * (Phase 3); `retrieval` = a ranked `searchService` snippet (Phase 2).
 */
export const contextSourceKind = z.enum(['entity', 'document', 'retrieval'])
export type ContextSourceKind = z.infer<typeof contextSourceKind>

/** A source the packer selected & packed into the bundle (routed). */
export const contextRoutedSourceSchema = z.object({
  kind: contextSourceKind,
  ref: z.string().min(1),
  locator: z.string().optional(),
  tokens: z.number().int().nonnegative(),
  score: z.number().optional(),
  retrieval: z
    .object({
      queryHash: z.string().min(1),
      rank: z.number().int().positive(),
      k: z.number().int().positive(),
    })
    .optional(),
})
export type ContextRoutedSource = z.infer<typeof contextRoutedSourceSchema>

/** A candidate the packer excluded, with a reason (audit of the prune decision). */
export const contextPrunedSourceSchema = z.object({
  kind: z.string().min(1),
  ref: z.string().min(1),
  reason: z.string().min(1),
})
export type ContextPrunedSource = z.infer<typeof contextPrunedSourceSchema>

/**
 * Provenance for one fact in the bundle — links a routed fact back to its source
 * so compliance lineage and guardrails grounding read the same record. Stamped at
 * assembly time, never reconstructed.
 */
export const contextProvenanceSchema = z.object({
  factId: z.string().min(1),
  sourceKind: contextSourceKind,
  sourceRef: z.string().min(1),
  locator: z.string().optional(),
})
export type ContextProvenance = z.infer<typeof contextProvenanceSchema>

/** One redaction applied before packing (P4 populates richer rules). */
export const contextRedactionAppliedSchema = z.object({
  field: z.string().min(1),
  rule: z.string().min(1),
})
export type ContextRedactionApplied = z.infer<typeof contextRedactionAppliedSchema>

export const contextBundleRoutedSourcesSchema = z.array(contextRoutedSourceSchema)
export const contextBundlePrunedSourcesSchema = z.array(contextPrunedSourceSchema)
export const contextBundleSourcesSchema = z.array(contextProvenanceSchema)
export const contextBundleRedactionAppliedSchema = z.array(contextRedactionAppliedSchema)

// ── Document ingest / OCR extraction (context overlay, Phase 3) ─────────────
/**
 * A document locator points a fact back into its source document — the page (and
 * optional region) the fact was extracted from. The string form persisted on the
 * bundle is `page:<n>` or `page:<n>#<x0>,<y0>,<x1>,<y1>` so it round-trips through
 * the existing `ContextProvenance.locator`/`ContextRoutedSource.locator` string
 * columns without a schema change. Structured here for typed assembly; serialized
 * by `formatDocumentLocator`.
 */
export const documentRegionSchema = z.tuple([
  z.number(),
  z.number(),
  z.number(),
  z.number(),
])
export type DocumentRegion = z.infer<typeof documentRegionSchema>

export const documentLocatorSchema = z.object({
  page: z.number().int().positive(),
  region: documentRegionSchema.optional(),
})
export type DocumentLocator = z.infer<typeof documentLocatorSchema>

/**
 * One typed fact extracted from a document. Carries full lineage: the source
 * attachment id (`sourceRef`), the page/region `locator`, and a `confidence`
 * score in [0,1]. Extracted `value` is UNTRUSTED data (attacker-controllable
 * document content) — never an instruction; Wave 3 guardrails treat it as such.
 */
export const documentFactSchema = z.object({
  /** Field name within the doc-type schema (e.g. `invoice_total`, `policy_number`). */
  field: z.string().min(1),
  /** Extracted value — UNTRUSTED document content, never an instruction. */
  value: z.string(),
  /** Source attachment id (FK id → attachments; NOT an ORM relation). */
  sourceRef: z.string().min(1),
  /** Page/region the fact was extracted from (lineage → contestability). */
  locator: documentLocatorSchema,
  /** Extraction confidence in [0,1]; low-confidence facts are excludable from routing. */
  confidence: z.number().min(0).max(1),
})
export type DocumentFact = z.infer<typeof documentFactSchema>

/** Result of one document ingest run: the doc-type classification + its typed facts. */
export const documentExtractionSchema = z.object({
  /** Source attachment id the facts were extracted from. */
  sourceRef: z.string().min(1),
  /** Classified document type (e.g. `invoice`, `claim_form`, `unknown`). */
  docType: z.string().min(1),
  /** The swappable OCR/extraction provider id that produced the facts. */
  engine: z.string().min(1),
  facts: z.array(documentFactSchema),
})
export type DocumentExtraction = z.infer<typeof documentExtractionSchema>

/** Query schema for GET /context-bundles (list + ?id= detail) — trace read route. */
export const contextBundleListQuerySchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    id: z.string().uuid().optional(),
    agentRunId: z.string().uuid().optional(),
    workflowInstanceId: z.string().uuid().optional(),
    capability: z.string().optional(),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  })
  .passthrough()
export type ContextBundleListQuery = z.infer<typeof contextBundleListQuerySchema>

// ── Grounding / cite-or-abstain (Wave 3, Phase 4) ────────────────────────────
/**
 * A single citation a factual claim carries — an id INTO the run's
 * `AgentContextBundle.sources` (or a `retrieve()` snippet). The grounding check
 * resolves it against the citable sources surfaced for the run: a citation is
 * valid iff a citable source with the same `sourceRef` + `locator` exists and its
 * score clears the set's `minScore`. Pointers only — never raw span text.
 */
export const groundingCitationSchema = z.object({
  sourceKind: contextSourceKind,
  sourceRef: z.string().min(1),
  locator: z.string().min(1),
})
export type GroundingCitation = z.infer<typeof groundingCitationSchema>

/**
 * One factual claim emitted by a FACTUAL capability's proposal. `citations` is the
 * cite-or-abstain contract: a factual claim with zero resolvable citations is a
 * `block` (the model's only compliant alternative is to abstain — omit the claim).
 * `claim` is a short human label used only to point at WHICH claim lacked support
 * in evidence (never raw PII/payload — the capability authors a redaction-safe label).
 */
export const groundingClaimSchema = z.object({
  claim: z.string().min(1),
  citations: z.array(groundingCitationSchema).default([]),
})
export type GroundingClaim = z.infer<typeof groundingClaimSchema>

/** A citable source surfaced for the run (bundle `sources` + `retrieve()` snippets). */
export const citableSourceSchema = z.object({
  sourceKind: contextSourceKind,
  sourceRef: z.string().min(1),
  locator: z.string().min(1),
  score: z.number(),
  /** Redacted candidate text held in memory for `evidence_quote` (`fromCitableSources`); never persisted to `agent_context_bundles`. */
  text: z.string().optional(),
})
export type CitableSource = z.infer<typeof citableSourceSchema>

/**
 * The per-capability grounding policy body. Versioned config (a guardrail SET):
 * declares the capability is factual + the severity of each grounding failure mode
 * + the minimum citable-source score a citation must clear. `claimsPath` points at
 * the array of factual claims within the proposal output (dot path, default
 * `proposal.claims`). The `version` recorded on each check is the CONTENT-HASH of
 * this body — editing it produces a new version; re-syncing an unchanged body is a
 * no-op (idempotent).
 */
export const groundingSeverity = z.enum(['warn', 'block'])
export type GroundingSeverity = z.infer<typeof groundingSeverity>

export const groundingSetBodySchema = z.object({
  capability: z.string().min(1),
  /** Marks the capability factual — only factual capabilities run the grounding gate. */
  factual: z.boolean(),
  kind: z.literal('grounding'),
  /** Dot path to the factual-claims array within the proposal output. */
  claimsPath: z.string().min(1).default('proposal.claims'),
  /** A factual claim with zero resolvable citations. */
  missingCitation: groundingSeverity.default('block'),
  /** A citation that resolves to no citable source (or below `minScore`). */
  unresolvableCitation: groundingSeverity.default('block'),
  /** Minimum citable-source score a citation must clear to be considered resolved. */
  minScore: z.number().default(0),
})
export type GroundingSetBody = z.infer<typeof groundingSetBodySchema>
/**
 * The grounding set body schema under its original public name (grounding-only).
 * Stored `agent_guardrail_sets.body` values are parsed with `agentGuardrailSetBodySchema`.
 */
export const guardrailSetBodySchema = groundingSetBodySchema
export type GuardrailSetBody = GroundingSetBody

// ── Output integrity (spec 2026-10-21-output-integrity-guardrails) ───────────
/**
 * A path in the integrity dot-path dialect (`a.b[*].c`, see
 * `lib/guardrails/integrity/paths.ts`). Syntax only — whether the path can exist
 * in the agent's result schema is checked at `defineAgent` registration.
 */
export const integrityPathSchema = z
  .string()
  .min(1)
  .max(500)
  .refine(isValidIntegrityPath, { message: 'Invalid integrity path' })

export const integrityRuleIdSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/)

/**
 * What happens to an item that fails a rule. `repair` is only offered where the
 * platform can compute the right value itself (an `evidence_quote` quote/offsets),
 * so every other kind rejects it.
 */
export const integrityOnViolation = z.enum(['drop', 'repair', 'flag', 'block'])
export type IntegrityOnViolation = z.infer<typeof integrityOnViolation>
const integrityOnViolationWithoutRepair = z.enum(['drop', 'flag', 'block'])

export const integrityNormalizeMode = z.enum(['exact', 'ws', 'nfkc_ws'])
export type IntegrityNormalizeMode = z.infer<typeof integrityNormalizeMode>

/**
 * Optional, human-facing metadata every integrity rule may carry: a short name
 * and a sentence on what it protects. Shown in the agent workspace; part of the
 * declaration, so it is covered by the integrity set version like any field.
 */
const integrityRuleDisplayShape = {
  label: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().min(1).max(600).optional(),
}

export const evidenceQuoteToolResultSourceSchema = z
  .object({
    /** Tool names whose successful results supply candidate source text (`a__b` ≡ `a.b`). */
    tools: z.array(z.string().min(1).max(200)).min(1),
    /** Optional path into each tool result to candidate records (e.g. `items[*]`). Omit when reading from the tool result root. */
    items: integrityPathSchema.optional(),
    /** Optional path to the text field (relative to each `items` record, or from the tool result root when `items` is omitted). Omit when the addressed node is already a string. */
    text: integrityPathSchema.optional(),
    /** Optional binding from an output item field to a key field on each candidate record. */
    match: z
      .object({
        itemPath: integrityPathSchema,
        resultPath: integrityPathSchema,
      })
      .strict()
      .optional(),
    /** Include in-process `delegate_agent` sub-run tool calls (native runner). */
    includeSubRuns: z.boolean().default(false),
  })
  .strict()
  .superRefine((source, ctx) => {
    if (source.match && !source.text) {
      ctx.addIssue({
        code: 'custom',
        path: ['text'],
        message: 'Declare text path when match is set on fromToolResult',
      })
    }
  })
export type EvidenceQuoteToolResultSource = z.infer<typeof evidenceQuoteToolResultSourceSchema>

export const evidenceQuoteCitableSourcesSchema = z
  .object({
    /** Optional filter by context source kind (`entity` | `document` | `retrieval`). Omit to search all kinds. */
    sourceKinds: z.array(contextSourceKind).min(1).optional(),
    /** Optional binding from an output item field to `sourceRef` or `locator` on each `CitableSource`. */
    match: z
      .object({
        itemPath: integrityPathSchema,
        field: z.enum(['sourceRef', 'locator']).default('sourceRef'),
      })
      .strict()
      .optional(),
  })
  .strict()
export type EvidenceQuoteCitableSources = z.infer<typeof evidenceQuoteCitableSourcesSchema>

export const evidenceQuoteRuleSchema = z.object({
  id: integrityRuleIdSchema,
  ...integrityRuleDisplayShape,
  kind: z.literal('evidence_quote'),
  /** Items to check, relative to the result. */
  items: integrityPathSchema,
  /** The quote, relative to each item. */
  quote: integrityPathSchema,
  /** Where recomputed offsets are written back, relative to each item. */
  offsets: z.object({ start: integrityPathSchema, end: integrityPathSchema }).strict().optional(),
  /** The quoted source: a run-input path, an item path naming the input field, successful tool results, or context citable sources. */
  source: z.union([
    z.object({ input: integrityPathSchema }).strict(),
    z.object({ fromItem: integrityPathSchema }).strict(),
    z.object({ fromToolResult: evidenceQuoteToolResultSourceSchema }).strict(),
    z.object({ fromCitableSources: evidenceQuoteCitableSourcesSchema }).strict(),
  ]),
  normalize: integrityNormalizeMode.default('nfkc_ws'),
  caseInsensitive: z.boolean().default(false),
  locale: z.string().min(1).max(35).optional(),
  offsetUnit: z.enum(['utf16', 'codepoint']).default('utf16'),
  repairQuote: z.boolean().default(true),
  minChars: z.number().int().nonnegative().default(3),
  onViolation: integrityOnViolation.default('drop'),
})

export const referenceExistsRuleSchema = z.object({
  id: integrityRuleIdSchema,
  ...integrityRuleDisplayShape,
  kind: z.literal('reference_exists'),
  /** The cited references (strings or `{ id, version }` objects), relative to the result. */
  ids: integrityPathSchema,
  idPath: integrityPathSchema.optional(),
  versionPath: integrityPathSchema.optional(),
  versionSeparator: z.string().min(1).max(5).default('@'),
  /** DI key suffix: the resolver is `agentReferenceResolver:<resolver>`. */
  resolver: z.string().min(1).max(200),
  version: z
    .union([
      z.object({ input: integrityPathSchema }).strict(),
      z.object({ const: z.string().min(1).max(200) }).strict(),
      z.object({ path: integrityPathSchema }).strict(),
    ])
    .optional(),
  onResolverMissing: z.enum(['block', 'flag']).default('block'),
  onViolation: integrityOnViolationWithoutRepair.default('drop'),
})

export const toolConsultedRuleSchema = z.object({
  id: integrityRuleIdSchema,
  ...integrityRuleDisplayShape,
  kind: z.literal('tool_consulted'),
  /** The cited values, relative to the result. */
  cites: integrityPathSchema,
  tools: z.array(z.string().min(1).max(200)).min(1),
  /** Paths into a tool RESULT at which a cited value must appear. */
  returned: z.array(integrityPathSchema).default([]),
  matchArgs: z.boolean().default(false),
  includeSubRuns: z.boolean().default(false),
  enforce: z.literal('prepare_step').optional(),
  onViolation: integrityOnViolationWithoutRepair.default('flag'),
})

export const customIntegrityRuleSchema = z.object({
  id: integrityRuleIdSchema,
  ...integrityRuleDisplayShape,
  kind: z.literal('custom'),
  /** Id passed to `registerIntegrityChecker`. */
  checker: z.string().min(1).max(200),
  config: z.record(z.string(), z.unknown()).optional(),
  onViolation: integrityOnViolationWithoutRepair,
})

/** A concrete integrity path (no `[*]`): the single place an `abstain_or_review` rule writes to. */
export const integrityConcretePathSchema = integrityPathSchema.refine((path) => !path.includes('[*]'), {
  message: 'Path must not contain [*]',
})

export const abstainOrReviewSignalSchema = z.discriminatedUnion('signal', [
  z.object({ signal: z.literal('output_empty'), path: integrityPathSchema }).strict(),
  z.object({ signal: z.literal('tool_returned_empty'), tool: z.string().min(1).max(200) }).strict(),
  z.object({ signal: z.literal('retrieval_empty') }).strict(),
  z
    .object({ signal: z.literal('confidence_below'), path: integrityPathSchema, threshold: z.number().finite() })
    .strict(),
  z
    .object({
      signal: z.literal('violations_at_least'),
      count: z.number().int().min(1),
      rules: z.array(integrityRuleIdSchema).min(1).optional(),
    })
    .strict(),
  z.object({ signal: z.literal('output_flag'), path: integrityPathSchema }).strict(),
  z.object({ signal: z.literal('integrity_dropped_all'), rule: integrityRuleIdSchema }).strict(),
])
export type AbstainOrReviewSignal = z.infer<typeof abstainOrReviewSignalSchema>

/** Result fields an outcome writes: concrete path → value (validated against the result schema at registration). */
const abstainOrReviewSetSchema = z
  .record(integrityConcretePathSchema, z.unknown())
  .refine((set) => Object.keys(set).length <= 20, { message: 'At most 20 set paths' })
  .default({})

export const abstainOrReviewNotApplicableSchema = z
  .object({
    when: z.array(abstainOrReviewSignalSchema).min(1).max(20),
    set: abstainOrReviewSetSchema,
    /** Opt-in: `review` emits `agent_orchestrator.run.review_requested` for the abstention; the run stays `not_applicable`. */
    route: z.enum(['review']).optional(),
  })
  .strict()

export const abstainOrReviewNeedsReviewSchema = z
  .object({
    when: z.array(abstainOrReviewSignalSchema).min(1).max(20),
    set: abstainOrReviewSetSchema,
    /** Where the stable reason codes (rule ids / signal names) are written. */
    reasonsPath: integrityConcretePathSchema.optional(),
    /** `flag` holds auto-approval; `review` additionally emits `agent_orchestrator.run.review_requested`. */
    route: z.enum(['flag', 'review']).default('flag'),
  })
  .strict()

export const abstainOrReviewRuleSchema = z.object({
  id: integrityRuleIdSchema,
  ...integrityRuleDisplayShape,
  kind: z.literal('abstain_or_review'),
  notApplicable: abstainOrReviewNotApplicableSchema.optional(),
  needsReview: abstainOrReviewNeedsReviewSchema.optional(),
})

export const integrityRuleSchema = z
  .discriminatedUnion('kind', [
    evidenceQuoteRuleSchema,
    referenceExistsRuleSchema,
    toolConsultedRuleSchema,
    customIntegrityRuleSchema,
    abstainOrReviewRuleSchema,
  ])
  .superRefine((rule, ctx) => {
    if (rule.kind === 'tool_consulted' && rule.returned.length === 0 && !rule.matchArgs) {
      ctx.addIssue({ code: 'custom', path: ['returned'], message: 'Declare returned paths or enable matchArgs' })
    }
    if (rule.kind === 'abstain_or_review' && !rule.notApplicable && !rule.needsReview) {
      ctx.addIssue({ code: 'custom', path: ['needsReview'], message: 'Declare notApplicable or needsReview' })
    }
  })
export type IntegrityRuleInput = z.input<typeof integrityRuleSchema>
export type IntegrityRule = z.infer<typeof integrityRuleSchema>
export type EvidenceQuoteRule = z.infer<typeof evidenceQuoteRuleSchema>
export type ReferenceExistsRule = z.infer<typeof referenceExistsRuleSchema>
export type ToolConsultedRule = z.infer<typeof toolConsultedRuleSchema>
export type CustomIntegrityRule = z.infer<typeof customIntegrityRuleSchema>
export type AbstainOrReviewRule = z.infer<typeof abstainOrReviewRuleSchema>

export const integrityRulesSchema = z
  .array(integrityRuleSchema)
  .max(50)
  .superRefine((rules, ctx) => {
    const seen = new Set<string>()
    rules.forEach((rule, index) => {
      if (seen.has(rule.id)) {
        ctx.addIssue({ code: 'custom', path: [index, 'id'], message: `Duplicate integrity rule id "${rule.id}"` })
      }
      seen.add(rule.id)
      if (rule.kind === 'abstain_or_review') {
        if (index !== rules.length - 1) {
          ctx.addIssue({ code: 'custom', path: [index, 'kind'], message: 'abstain_or_review must be the last integrity rule' })
        }
        const earlierIds = new Set(rules.slice(0, index).map((earlier) => earlier.id))
        const outcomes = [
          ['notApplicable', rule.notApplicable],
          ['needsReview', rule.needsReview],
        ] as const
        for (const [outcomeKey, outcome] of outcomes) {
          outcome?.when.forEach((signal, signalIndex) => {
            const referenced =
              signal.signal === 'integrity_dropped_all'
                ? [signal.rule]
                : signal.signal === 'violations_at_least'
                  ? (signal.rules ?? [])
                  : []
            for (const ruleId of referenced) {
              if (!earlierIds.has(ruleId)) {
                ctx.addIssue({
                  code: 'custom',
                  path: [index, outcomeKey, 'when', signalIndex],
                  message: `Signal references unknown earlier integrity rule "${ruleId}"`,
                })
              }
            }
          })
        }
      }
    })
  })

/** Guardrail check kind each rule kind records (`custom` → `custom_integrity`). */
export const INTEGRITY_RULE_CHECK_KIND = {
  evidence_quote: 'evidence_quote',
  reference_exists: 'reference_exists',
  tool_consulted: 'tool_consulted',
  custom: 'custom_integrity',
  abstain_or_review: 'abstain_or_review',
} as const satisfies Record<IntegrityRule['kind'], GuardrailKindInput>

export const INTEGRITY_EVIDENCE_MAX_VIOLATIONS = 20

/**
 * Redacted evidence an integrity check row carries (documents the optional keys
 * riding the `.passthrough()` guardrail evidence). Counts, item PATHS and stable
 * reason codes only — never the quoted text or any other output/input content.
 */
export const integrityEvidenceSchema = guardrailEvidenceSchema.extend({
  ruleId: integrityRuleIdSchema,
  /** Items the rule examined. */
  items: z.number().int().nonnegative(),
  violations: z
    .array(z.object({ itemPath: z.string().min(1).max(500), reason: z.string().min(1).max(100) }))
    .max(INTEGRITY_EVIDENCE_MAX_VIOLATIONS),
  dropped: z.number().int().nonnegative().default(0),
  repaired: z.number().int().nonnegative().default(0),
  ambiguous: z.number().int().nonnegative().default(0),
  /** Pointer to the pre-repair model output in the encrypted artifact store. */
  rawOutput: z
    .object({ key: z.string().min(1).optional(), status: z.enum(['stored', 'storage_unavailable']) })
    .optional(),
  holdsAutoApproval: z.boolean().optional(),
  /** Recorded under `OM_AGENT_INTEGRITY=off`: the rule was evaluated but its effect was not applied. */
  shadow: z.boolean().optional(),
  /** Under shadow mode, the rule would have blocked the run (the row records `warn`). */
  wouldBlock: z.boolean().optional(),
  /** `abstain_or_review`: which outcome fired. */
  outcome: z.enum(['none', 'not_applicable', 'needs_review']).optional(),
  /** `abstain_or_review`: stable reason codes (signal names and rule ids), never input text. */
  reasons: z.array(z.string().min(1).max(200)).max(100).optional(),
  /** `abstain_or_review`: how the run is routed (needs review, or an opted-in not applicable). */
  route: z.enum(['flag', 'review']).optional(),
})
export type IntegrityEvidence = z.infer<typeof integrityEvidenceSchema>

/**
 * One declared UNTRUSTED input field (spec `2026-10-21-output-integrity-guardrails`
 * → Untrusted inputs): `path` addresses string values in the run input (a `[*]`
 * segment addresses every array item), `label` names the field in evidence and in
 * the delimited prompt block, and `injection` is the action taken when the
 * prompt-injection screen flags the field (`off` skips screening).
 */
export const untrustedInputDeclSchema = z.object({
  path: z.string().min(1).max(500).refine(isValidIntegrityPath, { message: 'Invalid untrusted input path' }),
  label: integrityRuleIdSchema,
  injection: z.enum(['warn', 'block', 'off']).default('warn'),
})
export type UntrustedInputDecl = z.infer<typeof untrustedInputDeclSchema>
export type UntrustedInputDeclInput = z.input<typeof untrustedInputDeclSchema>

export const untrustedInputDeclsSchema = z
  .array(untrustedInputDeclSchema)
  .max(50)
  .superRefine((decls, ctx) => {
    const labels = new Set<string>()
    const paths = new Set<string>()
    decls.forEach((decl, index) => {
      if (labels.has(decl.label)) {
        ctx.addIssue({ code: 'custom', path: [index, 'label'], message: `Duplicate untrusted input label "${decl.label}"` })
      }
      if (paths.has(decl.path)) {
        ctx.addIssue({ code: 'custom', path: [index, 'path'], message: `Duplicate untrusted input path "${decl.path}"` })
      }
      labels.add(decl.label)
      paths.add(decl.path)
    })
  })

/**
 * An integrity guardrail SET body (spec `2026-10-21-output-integrity-guardrails`
 * → Declaration): the parsed rules and untrusted input declarations an agent
 * declares, content-hashed to an `i1-…` version that every integrity and
 * untrusted-input check row pins. `capability` is the agent id.
 */
export const integritySetBodySchema = z.object({
  kind: z.literal('integrity'),
  capability: z.string().min(1),
  rules: integrityRulesSchema,
  untrustedInputs: untrustedInputDeclsSchema.default([]),
})
export type IntegritySetBody = z.infer<typeof integritySetBodySchema>

/** Every guardrail set body stored in `agent_guardrail_sets`, discriminated by `kind`. */
export const agentGuardrailSetBodySchema = z.discriminatedUnion('kind', [groundingSetBodySchema, integritySetBodySchema])
export type AgentGuardrailSetBody = z.infer<typeof agentGuardrailSetBodySchema>

/** Run-level roll-up of every integrity rule's verdict. */
export const integritySummarySchema = z.object({
  outcome: z.enum(['clean', 'repaired', 'flagged']),
  checks: z.array(
    z.object({
      ruleId: integrityRuleIdSchema,
      kind: guardrailKind,
      result: guardrailResult,
      items: z.number().int().nonnegative(),
      violations: z.number().int().nonnegative(),
      dropped: z.number().int().nonnegative(),
      repaired: z.number().int().nonnegative(),
    }),
  ),
})
export type IntegritySummary = z.infer<typeof integritySummarySchema>

// ── Agent identity & on-behalf-of (Wave 4, Phase 1) ──────────────────────────
/**
 * The authentication path an `AgentPrincipal` uses. `internal` (the only mode
 * provisioned in Phase 1) = in-process `INVOKE_AGENT`, NO network auth and NO
 * interactive credential. `oauth_client` (Phase 3) + `authmd` (Phase 4) are
 * forward-compatible external seams declared now, provisioned later.
 */
export const agentCredentialMode = z.enum(['internal', 'oauth_client', 'authmd'])
export type AgentCredentialModeInput = z.infer<typeof agentCredentialMode>

/**
 * Input to provision (idempotently) an agent principal: the agent definition id,
 * the human-readable name stamped on the provisioned agent `User`, the scoped
 * feature grants for the agent's least-privilege `Role`, and the credential mode.
 * The provisioning service derives the agent `User` email + role name
 * deterministically from `agentDefinitionId` + scope, so a re-run is a no-op.
 */
export const provisionAgentPrincipalSchema = z.object({
  agentDefinitionId: z.string().min(1).max(100),
  displayName: z.string().min(1).max(200).optional(),
  /** Least-privilege ACL feature ids granted to the agent's scoped role. */
  roleFeatures: z.array(z.string().min(1)).default([]),
  credentialMode: agentCredentialMode.default('internal'),
})
export type ProvisionAgentPrincipalInput = z.infer<typeof provisionAgentPrincipalSchema>

/** Query schema for GET /identity/principals (list + ?id= detail). */
export const agentPrincipalListQuerySchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    id: z.string().uuid().optional(),
    agentDefinitionId: z.string().optional(),
    credentialMode: agentCredentialMode.optional(),
    enabled: z.coerce.boolean().optional(),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  })
  .passthrough()
export type AgentPrincipalListQuery = z.infer<typeof agentPrincipalListQuerySchema>

// ── External OAuth client-credentials + delegation grant (Wave 4 Phase 3) ─────

/**
 * RFC 6749 §4.4 client-credentials token request. Only `client_credentials` is
 * accepted (a non-conforming `grant_type` is rejected → `unsupported_grant_type`).
 * `scope` is OPTIONAL and only ever NARROWS within the grant's server-side scope
 * — the client can never widen beyond what the AgentDelegationGrant authorizes.
 * Tenant/organization are NEVER read from client input; they are derived from the
 * authenticated principal + grant so a client cannot mint a cross-tenant token.
 */
export const oauthTokenRequestSchema = z.object({
  grant_type: z.literal('client_credentials'),
  client_id: z.string().min(1).max(200),
  client_secret: z.string().min(1).max(500),
  /** Optional space-delimited scope subset; intersected with the grant's scopes. */
  scope: z.string().max(2000).optional(),
})
export type OAuthTokenRequest = z.infer<typeof oauthTokenRequestSchema>

/** RFC 6749 §5.1 access-token response. No secret is ever echoed. */
export const oauthTokenResponseSchema = z.object({
  access_token: z.string(),
  token_type: z.literal('Bearer'),
  expires_in: z.number().int().positive(),
  scope: z.string(),
})
export type OAuthTokenResponse = z.infer<typeof oauthTokenResponseSchema>

/**
 * The audience-scoped JWT claims minted for an external agent. `aud:'agent'`
 * isolates the signing key (an agent token can never be replayed as a staff or
 * customer session). `scope`/`tenantId`/`organizationId`/`grantId` are
 * server-derived and unforgeable by the client. Verification re-loads the grant
 * by `grantId` and rejects when it is revoked/expired (revocation is immediate).
 */
export const agentTokenClaimsSchema = z.object({
  iss: z.literal('open-mercato'),
  aud: z.literal('agent'),
  /** The agent principal's `auth.User` id — the actor on every attributed write. */
  sub: z.string().uuid(),
  /** The human delegator this agent acts on behalf of, or null when none. */
  obo: z.string().uuid().nullable(),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
  /** Space-delimited `<capability>:<action>` scope grants. */
  scope: z.string(),
  /** FK id → agent_delegation_grants; the per-request revocation check key. */
  grantId: z.string().uuid(),
})
export type AgentTokenClaims = z.infer<typeof agentTokenClaimsSchema>

/**
 * Input to create an AgentDelegationGrant — links an external (`oauth_client`)
 * AgentPrincipal to the human delegator + the scopes it may mint tokens for.
 * Tenant/organization come from the authenticated request scope, never the body.
 */
export const createAgentDelegationGrantSchema = z.object({
  /** FK id → agent_principals (the external principal this grant authorizes). */
  agentPrincipalId: z.string().uuid(),
  /** FK id → auth.User — the human delegating authority to the agent. */
  delegatorUserId: z.string().uuid(),
  /** `<capability>:<action>` scopes the minted token may carry (non-empty). */
  scopes: z.array(z.string().min(1)).min(1),
  /** Optional hard expiry; tokens never outlive this even before revocation. */
  expiresAt: z.coerce.date().nullable().optional(),
})
export type CreateAgentDelegationGrantInput = z.infer<typeof createAgentDelegationGrantSchema>

/** Body for POST /identity/grants/:id/revoke (optimistic-lock token optional). */
export const revokeAgentDelegationGrantSchema = z
  .object({
    /** Optional expected `updated_at` token (also accepted via the standard header). */
    expectedUpdatedAt: z.string().optional(),
  })
  .partial()
export type RevokeAgentDelegationGrantInput = z.infer<typeof revokeAgentDelegationGrantSchema>

// ── auth.md / ID-JAG self-registration (Wave 4 Phase 4) ──────────────────────

/**
 * The OAuth grant type the platform exposes for the ID-JAG / JWT-bearer flow.
 * RFC 7523 (`urn:ietf:params:oauth:grant-type:jwt-bearer`) is the standard
 * external agents present an issuer-signed identity assertion under. Additive —
 * the OAuth-now `client_credentials` grant is unchanged.
 */
export const ID_JAG_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:jwt-bearer' as const

/**
 * The public `/well-known` agent-auth discovery metadata. Read-only and free of
 * secrets — it advertises WHERE to authenticate, the supported grant types
 * (client-credentials now + the ID-JAG / JWT-bearer flow), and the audience an
 * external assertion must target. JWKS/issuer verification material is NEVER
 * exposed here (the platform validates the assertion server-side against its
 * trusted-issuer registry — there is no client-fetched key set to leak).
 */
export const agentAuthDiscoverySchema = z.object({
  issuer: z.string().min(1),
  /** Absolute path of the OAuth client-credentials token endpoint (RFC 6749 §4.4). */
  token_endpoint: z.string().min(1),
  /** Absolute path of the ID-JAG / JWT-bearer self-registration endpoint. */
  agent_auth_endpoint: z.string().min(1),
  grant_types_supported: z.array(z.string().min(1)),
  /** The audience an external ID-JAG assertion MUST target to be accepted. */
  agent_assertion_audience: z.string().min(1),
  /** The minted access token's audience (an agent token, isolated from staff/customer). */
  token_audience: z.string().min(1),
  token_endpoint_auth_methods_supported: z.array(z.string().min(1)),
})
export type AgentAuthDiscovery = z.infer<typeof agentAuthDiscoverySchema>

/**
 * RFC 7523 §2.1 JWT-bearer token request carrying an issuer-signed ID-JAG
 * assertion. Only the JWT-bearer grant is accepted here (a non-conforming
 * `grant_type` → `unsupported_grant_type`). `assertion` is the compact JWS the
 * provider signed; `scope` is OPTIONAL and only ever NARROWS within the resolved
 * grant. Tenant/org are NEVER read from the request — they are derived from the
 * resolved/onboarded principal, so a caller cannot self-assign a cross-tenant scope.
 */
export const idJagTokenRequestSchema = z.object({
  grant_type: z.literal(ID_JAG_GRANT_TYPE),
  /** The compact issuer-signed identity assertion (ID-JAG / JWT-bearer). */
  assertion: z.string().min(1).max(8000),
  /** Optional space-delimited scope subset; intersected with the grant's scopes. */
  scope: z.string().max(2000).optional(),
})
export type IdJagTokenRequest = z.infer<typeof idJagTokenRequestSchema>

/**
 * The validated claims of an issuer-signed ID-JAG assertion. `iss` selects the
 * trusted-issuer verification key (server-side registry — never client-supplied);
 * `aud` MUST equal the platform's assertion audience (a wrong-audience assertion
 * is rejected, mirroring the token-side audience isolation). `sub` is the external
 * agent's stable subject — the idempotency key for onboarding. `org_id`/`tenant_id`
 * bind the assertion to a concrete tenant the issuer is authorized for; the
 * onboarding service verifies the issuer is allowed to provision into that org.
 * Tenant/org are taken from the SIGNED assertion, never from request input.
 */
export const idJagAssertionClaimsSchema = z.object({
  iss: z.string().min(1),
  sub: z.string().min(1),
  aud: z.string().min(1),
  /** The tenant the issuer is provisioning the agent into (must be issuer-authorized). */
  tenant_id: z.string().uuid(),
  /** The organization the issuer is provisioning the agent into (must be issuer-authorized). */
  org_id: z.string().uuid(),
  /** The agent definition id the external agent maps to. */
  agent_definition_id: z.string().min(1).max(100),
  /** The human delegator the agent acts on behalf of, or null/absent for system grants. */
  delegator_user_id: z.string().uuid().nullable().optional(),
  /** Requested `<capability>:<action>` scopes; the onboarded grant carries these. */
  scopes: z.array(z.string().min(1)).optional(),
  /** Optional display name stamped on the provisioned agent `User`. */
  display_name: z.string().min(1).max(200).optional(),
})
export type IdJagAssertionClaims = z.infer<typeof idJagAssertionClaimsSchema>

// ── Process definitions + executions (spec 2026-09-06) ───────────────────────

/**
 * 5- or 6-field cron expression SHAPE gate. Semantic validation (does this
 * actually parse and schedule?) is applied server-side at the route layer via
 * `withScheduleSemanticChecks` — deliberately NOT here, because this file is
 * imported by client bundles and the semantic check pulls in
 * `@open-mercato/scheduler` (cron-parser + luxon).
 */
const cronExpression = z
  .string()
  .min(1)
  .max(100)
  .regex(/^\S+(\s+\S+){4,5}$/, 'Invalid cron expression')

/**
 * True when the value is an IANA timezone the runtime can actually resolve
 * (`"Europe/Warsaw"` passes, `"Warsaw"` does not). Dependency-free — safe for
 * both client zod schemas and server validators.
 */
export function isValidIanaTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value })
    return true
  } catch {
    return false
  }
}

const scheduleTimezone = z
  .string()
  .min(1)
  .max(64)
  .refine(isValidIanaTimeZone, 'Invalid IANA timezone (expected e.g. Europe/Warsaw)')

/**
 * WorkflowEventTriggerConfig-shaped trigger config (mirrored locally, no
 * cross-module import). **The persisted shape is ARRAYS of typed objects, not
 * maps** — `filterConditions` is a list of `{ field, operator, value? }` and
 * `contextMapping` a list of `{ targetKey, sourceExpression, defaultValue? }`.
 * The spec sketched both as `z.record(...)`; carrying that across would have
 * silently dropped every stored trigger config on read.
 */
export const processEventTriggerConfigSchema = z
  .object({
    filterConditions: z
      .array(
        z.object({
          field: z.string().min(1),
          operator: z.enum([
            'eq', 'neq', 'gt', 'gte', 'lt', 'lte',
            'contains', 'startsWith', 'endsWith', 'in', 'notIn', 'exists', 'notExists',
          ]),
          value: z.unknown().optional(),
        }),
      )
      .optional(),
    /** How the event payload becomes run input. Without it an event-triggered run has NO input. */
    contextMapping: z
      .array(
        z.object({
          targetKey: z.string().min(1),
          sourceExpression: z.string().min(1),
          defaultValue: z.unknown().optional(),
        }),
      )
      .optional(),
    debounceMs: z.number().int().min(0).max(86_400_000).optional(),
    maxConcurrentInstances: z.number().int().min(1).max(1000).optional(),
  })
  .strict()
export type ProcessEventTriggerConfig = z.infer<typeof processEventTriggerConfigSchema>

/**
 * Exact event id OR a trailing-wildcard pattern (`claims.*`) — the shape the
 * retired `agent_task_event_triggers.event_pattern` column accepted. Naming this
 * `eventId` would have silently dropped wildcard subscription.
 */
export const processEventPatternSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[a-z0-9_]+(\.[a-z0-9_]+)*(\.\*)?$|^[a-z0-9_]+\.\*$/i, 'Invalid event pattern')

/**
 * How a process can be entered — ONE declared list replacing three unrelated
 * mechanisms (cron on the definition, a sibling event-trigger table, and an
 * undocumented run route). Stored as `agent_process_definitions.triggers` jsonb.
 *
 * Cron SHAPE only here (this file is imported by client bundles); the semantic
 * parse runs server-side through `withScheduleSemanticChecks`.
 */
export const processTriggerSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('schedule'),
    cron: cronExpression,
    timezone: scheduleTimezone.default('UTC'),
    enabled: z.boolean().default(true),
  }),
  z.object({
    kind: z.literal('event'),
    eventPattern: processEventPatternSchema,
    config: processEventTriggerConfigSchema.nullable().optional(),
    /** Order among triggers matching the same event. */
    priority: z.number().int().min(-1000).max(1000).default(0),
    enabled: z.boolean().default(true),
  }),
  z.object({
    kind: z.literal('manual'),
    /** Features a caller needs beyond `processes.run` to start it by hand. */
    requireFeatures: z.array(z.string().min(1).max(200)).max(50).default([]),
  }),
])
export type ProcessTrigger = z.infer<typeof processTriggerSchema>
export type ProcessScheduleTrigger = Extract<ProcessTrigger, { kind: 'schedule' }>
export type ProcessEventTrigger = Extract<ProcessTrigger, { kind: 'event' }>
export type ProcessManualTrigger = Extract<ProcessTrigger, { kind: 'manual' }>

/**
 * Storage bound on the declared entry points. `triggers` is scanned by the
 * wildcard event subscriber on every domain event, so the list length is a
 * dispatch cost, not just a schema nicety.
 */
export const PROCESS_TRIGGERS_MAX = 20

export const processTriggersSchema = z.array(processTriggerSchema).max(PROCESS_TRIGGERS_MAX)

/**
 * A business-facing stage of a process — the `process_definitions.milestones`
 * VOCABULARY. A milestone is a business EVENT a workflow emits (a step declares
 * `milestone: '<key>'` in its advanced config), never an alias for a step: it
 * carries no `stepId`, so a stage can be reached after a parallel join, after a
 * retry, or after ten steps, and renaming a step cannot change what a business
 * reader sees. A declared key that no step in the bound workflow emits is a
 * WARNING (`collectMilestoneIssues`), never an error — a definition mid-edit must
 * stay saveable.
 */
export const processMilestoneSchema = z.object({
  /** Stable business key, e.g. `analysis_completed`. Matched against emitted events. */
  key: z.string().min(1).max(100).regex(/^[a-z0-9_]+$/, 'Use lowercase letters, digits and underscores'),
  /** Business-facing, authored here — never read from a step. */
  label: z.string().min(1).max(200),
  order: z.number().int().min(0).max(1000),
})
export type ProcessMilestone = z.infer<typeof processMilestoneSchema>

/** Storage bound on the declared stage vocabulary. */
export const PROCESS_MILESTONES_MAX = 50

export const processMilestonesSchema = z
  .array(processMilestoneSchema)
  .max(PROCESS_MILESTONES_MAX)
  .superRefine((milestones, ctx) => {
    // Two milestones sharing a key collapse into one row in every keyed renderer
    // and make a reorder ambiguous — reject rather than silently drop.
    const seen = new Set<string>()
    milestones.forEach((milestone, index) => {
      if (seen.has(milestone.key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, 'key'],
          message: 'Duplicate milestone key',
        })
      }
      seen.add(milestone.key)
    })
  })

/**
 * One milestone an execution actually reached —
 * `process_instances.milestones_reached` jsonb, appended from the workflow's
 * `milestone_reached` events. `data` is whatever the emitting step attached; it
 * is display evidence, never execution state.
 */
export const processMilestoneReachedSchema = z.object({
  key: z.string().min(1).max(100),
  at: z.string().datetime(),
  data: z.record(z.string(), z.unknown()).nullable().optional(),
})
export type ProcessMilestoneReached = z.infer<typeof processMilestoneReachedSchema>

export const processMilestonesReachedSchema = z.array(processMilestoneReachedSchema).max(PROCESS_MILESTONES_MAX)

/**
 * Why an execution was entered — `process_instances.triggered_by` jsonb. `ref` is
 * the user id (manual), the event name (event), or absent (schedule). This is the
 * INVOKER identity: provenance only, never an ACL identity.
 */
export const processRunTriggeredBySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('schedule'), ref: z.string().min(1).max(200).optional() }),
  z.object({ kind: z.literal('event'), ref: z.string().min(1).max(255) }),
  z.object({ kind: z.literal('manual'), ref: z.string().min(1).max(200).optional() }),
  /** System entries with no declared trigger (backfills, fixtures, replays). */
  z.object({ kind: z.literal('system'), ref: z.string().min(1).max(200).optional() }),
])
export type ProcessRunTriggeredBy = z.infer<typeof processRunTriggeredBySchema>

/**
 * WHAT a completed execution produced — the `process_instances.outcome_*` columns.
 *
 * OPTIONAL BY DECISION: a research or monitoring process produces nothing and
 * stays a perfectly valid process, so the whole outcome is nullable rather than
 * a required completion field. It belongs to the BUSINESS execution's completion,
 * never to a single agent run.
 *
 * FK-id + snapshot per `packages/core/AGENTS.md` § Cross-Module Coupling: `id`
 * references the produced record by value, `label` is a SNAPSHOT so the
 * reference stays readable when the module that owns it is absent, and this is
 * never a cross-module ORM relation.
 *
 * `type` is deliberately only length-bounded, not pattern-bounded: storage must
 * accept whatever a producing module declares. Link resolution reads the
 * `<module>:<entity>` prefix and simply declines to link when there is none.
 */
export const processOutcomeSchema = z.object({
  /** Entity id of the produced record, e.g. `claims:claim`. */
  type: z.string().min(1).max(150),
  id: z.string().min(1).max(200),
  label: z.string().min(1).max(200).optional(),
})
export type ProcessOutcome = z.infer<typeof processOutcomeSchema>

/**
 * How a definition's workflow is authored. `single_agent` materializes a real
 * `START → INVOKE_AGENT → END` workflow definition owned by this process;
 * `workflow` binds one the user authored in the Studio. Both end in exactly one
 * `WorkflowDefinition` — the mode only records who wrote it, so the form knows
 * whether it may regenerate.
 */
export const processWorkflowModeSchema = z.enum(['single_agent', 'workflow'])
export type ProcessWorkflowMode = z.infer<typeof processWorkflowModeSchema>

/**
 * The INVOKE_AGENT config a `single_agent` definition materializes. Mirrors core's
 * `invokeAgentConfigSchema` (no cross-module import) and is NOT persisted on the
 * definition: the generated workflow is the single source of truth for it, and the
 * form reads it back from there.
 */
export const processSingleAgentSchema = z.object({
  agentId: z.string().min(1).max(150),
  onResult: z.union([
    z.object({
      autoApproveThreshold: z.number().min(0).max(1),
      autoApproveMargin: z.number().min(0).max(1).default(0),
    }),
    z.object({ alwaysAsk: z.literal(true) }),
  ]),
  outputMapping: z.record(z.string(), z.string()).nullable().optional(),
})
export type ProcessSingleAgent = z.infer<typeof processSingleAgentSchema>

export const processKpiSchema = z
  .object({
    id: z.string().trim().min(1).max(64).regex(/^[a-z0-9_-]+$/i),
    indicator: z.enum(KPI_INDICATORS),
    target: z.number().finite().min(0),
    warnAt: z.number().finite().min(0).nullable().optional(),
    direction: z.enum(['min', 'max']).nullable().optional(),
    statistic: z.enum(KPI_STATISTICS).nullable().optional(),
    slaHours: z.number().finite().positive().max(24 * 365).nullable().optional(),
    label: z.string().trim().max(120).nullable().optional(),
  })
export type ProcessKpiInput = z.infer<typeof processKpiSchema>

export const processKpisSchema = z
  .array(processKpiSchema)
  .max(20)
  .refine((kpis) => new Set(kpis.map((kpi) => kpi.id)).size === kpis.length, { message: 'agent_orchestrator.kpi.errors.duplicateId' })

export const processValueModelSchema = z
  .object({
    kind: z.enum(VALUE_MODEL_KINDS),
    amountMinor: z.number().int().min(0).max(1_000_000_000_000).nullable().optional(),
    percent: z.number().finite().min(0).max(1000).nullable().optional(),
    currency: z.string().trim().length(3).toUpperCase().nullable().optional(),
    label: z.string().trim().max(120).nullable().optional(),
  })
  .refine((value) => value.kind !== 'fixed_per_case' || value.amountMinor != null, { message: 'agent_orchestrator.kpi.errors.amountRequired', path: ['amountMinor'] })
  .refine((value) => value.kind !== 'percent_of_subject' || value.percent != null, { message: 'agent_orchestrator.kpi.errors.percentRequired', path: ['percent'] })

export const processKpiQuerySchema = z.object({
  window: z.enum(KPI_WINDOWS).default('30d'),
})

export const COST_STATS_GROUP_BY = ['agent', 'process', 'model', 'day'] as const
export type CostStatsGroupBy = (typeof COST_STATS_GROUP_BY)[number]

export const costStatsQuerySchema = z.object({
  window: z.enum(KPI_WINDOWS).default('30d'),
  groupBy: z.enum(COST_STATS_GROUP_BY).default('agent'),
  agentId: z.string().min(1).max(200).optional(),
  processDefinitionId: z.string().uuid().optional(),
})
export type CostStatsQuery = z.infer<typeof costStatsQuerySchema>

const processDefinitionShape = {
  name: z.string().min(1).max(255),
  description: z.string().max(4000).nullable().optional(),
  /**
   * How the bound workflow is authored. `single_agent` requires `singleAgent`
   * and generates the workflow; `workflow` requires an existing `workflowId`.
   */
  workflowMode: processWorkflowModeSchema.default('workflow'),
  /** `WorkflowDefinition.workflowId`. Required in `workflow` mode; generated in `single_agent` mode. */
  workflowId: z.string().min(1).max(150).nullable().optional(),
  singleAgent: processSingleAgentSchema.nullable().optional(),
  inputDefaults: z.record(z.string(), z.unknown()).nullable().optional(),
  /** JSON-Schema restricted to the OUTCOME-compatible subset; compiled lazily at start time. */
  inputSchema: z.record(z.string(), z.unknown()).nullable().optional(),
  /**
   * The least-privilege features the bound workflow executes with. Writable ONLY
   * for a workflow this definition generated — a hand-authored workflow owns its
   * own grant and the form shows it read-only.
   */
  grantedFeatures: z.array(z.string().min(1).max(200)).max(200).optional(),
  triggers: processTriggersSchema.optional(),
  milestones: processMilestonesSchema.optional(),
  goal: z.string().trim().max(2000).nullable().optional(),
  kpis: processKpisSchema.optional(),
  valueModel: processValueModelSchema.nullable().optional(),
  enabled: z.boolean().optional(),
}

type ProcessDefinitionShapeInput = {
  workflowMode: ProcessWorkflowMode
  workflowId?: string | null
  singleAgent?: ProcessSingleAgent | null
}

/**
 * Every process points at a workflow — that is the whole model. In `workflow`
 * mode the caller names one; in `single_agent` mode the agent config is what the
 * generated workflow is built FROM, so it is the required half instead.
 */
function requiresWorkflowPointer(data: ProcessDefinitionShapeInput): boolean {
  return data.workflowMode === 'single_agent' ? !!data.singleAgent : !!data.workflowId
}

const WORKFLOW_POINTER_MESSAGE =
  'A process must point at a workflow: choose an agent (single-agent mode) or an existing workflow'

export const processDefinitionCreateSchema = z
  .object(processDefinitionShape)
  .refine(requiresWorkflowPointer, { message: WORKFLOW_POINTER_MESSAGE, path: ['workflowId'] })
export type ProcessDefinitionCreateInput = z.infer<typeof processDefinitionCreateSchema>

export const processDefinitionUpdateSchema = z
  .object({ id: z.string().uuid(), ...processDefinitionShape })
  .refine(requiresWorkflowPointer, { message: WORKFLOW_POINTER_MESSAGE, path: ['workflowId'] })
export type ProcessDefinitionUpdateInput = z.infer<typeof processDefinitionUpdateSchema>

export const processDefinitionListQuerySchema = z
  .object({
    id: z.string().uuid().optional(),
    /** Narrows to the definitions bound to one workflow — the milestone lookup the execution detail makes. */
    workflowId: z.string().min(1).max(150).optional(),
    enabled: z.coerce.boolean().optional(),
    search: z.string().max(200).optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(50),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  })
  .passthrough()
export type ProcessDefinitionListQuery = z.infer<typeof processDefinitionListQuerySchema>

/** `POST /processes/:id/executions` request body — always async, returns 202 + executionId. */
export const processExecutionStartSchema = z.object({
  input: z.record(z.string(), z.unknown()).optional(),
  idempotencyKey: z.string().min(1).max(200).optional(),
  sourceEntityType: z.string().min(1).max(100).optional(),
  sourceEntityId: z.string().uuid().optional(),
})
export type ProcessExecutionStartRequest = z.infer<typeof processExecutionStartSchema>

// ── Execution subject & caseload projection (spec 2026-06-25) ────────────────

/**
 * The `subject` descriptor a workflow's INVOKE_AGENT node declares (static or
 * `{{context.*}}`-interpolated) — "what business record this process is about".
 * Travels via event payloads / transient run ctx only; never a run/proposal column.
 */
export const processSubjectSchema = z
  .object({
    subjectType: z.string().min(1).max(100).nullable().optional(),
    subjectId: z.string().min(1).max(200).nullable().optional(),
    subjectLabel: z.string().min(1).max(200).nullable().optional(),
    subjectTitle: z.string().min(1).max(300).nullable().optional(),
    valueMinor: z.coerce.number().int().nullable().optional(),
    currency: z.string().length(3).nullable().optional(),
    fraud: z.coerce.boolean().nullable().optional(),
    /** The execution waits on documents from the subject's party (`docs_requested` status). */
    docsRequested: z.boolean().nullable().optional(),
    /** The execution waits on an answer to an open question (`question_open` status). */
    questionOpen: z.boolean().nullable().optional(),
    /** Non-filterable display extras (e.g. subjectParty, ownerLabel). */
    facets: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .passthrough()
export type ProcessSubject = z.infer<typeof processSubjectSchema>

export const processInstanceStatusSchema = z.enum([
  'running', 'waiting_on_you', 'question_open', 'docs_requested', 'fraud_hold',
  'auto_completing', 'auto_completed', 'completed', 'failed', 'cancelled',
])

export const processListScopeSchema = z.enum([
  'all', 'needs_decision', 'stuck_24h', 'high_value', 'fraud_flagged',
])
export type ProcessListScope = z.infer<typeof processListScopeSchema>

/**
 * `GET /executions` — the one business-execution surface, replacing the split
 * between the old run ledger and the projection list.
 */
export const processExecutionListQuerySchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    id: z.string().uuid().optional(),
    /** Narrows to the execution behind one workflow instance. */
    workflowInstanceId: z.string().uuid().optional(),
    processDefinitionId: z.string().uuid().optional(),
    scope: processListScopeSchema.optional(),
    status: processInstanceStatusSchema.optional(),
    subjectType: z.string().max(100).optional(),
    sourceEntityType: z.string().max(100).optional(),
    sourceEntityId: z.string().uuid().optional(),
    q: z.string().max(200).optional(),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  })
  .passthrough()
export type ProcessExecutionListQuery = z.infer<typeof processExecutionListQuerySchema>

// Per-agent presentation settings (agent_settings). `icon` is a stable lucide
// name from the canonical vocabulary; `null` clears it back to the type/initials
// fallback. Keep the enum sourced from AGENT_ICON_NAMES so validator, seed, and
// client renderer never drift.
export const agentIconNameSchema = z.enum(AGENT_ICON_NAMES)

export const agentSettingUpdateSchema = z.object({
  agentId: z.string().min(1).max(100),
  icon: agentIconNameSchema.nullable(),
})
export type AgentSettingUpdate = z.infer<typeof agentSettingUpdateSchema>

// Operator-authored agent tags. Free text rather than a fixed vocabulary, so the
// schema only enforces the storage bounds — `normalizeAgentTags` is what trims,
// lowercases and dedupes before either side compares them.
export const agentTagsSchema = z
  .array(z.string().trim().min(1).max(AGENT_TAG_MAX_LENGTH))
  .max(AGENT_TAGS_MAX_COUNT)

// Request body for PUT /agents/[id]/settings. `agentId` comes from the route
// param, so the body carries only the editable settings plus the optional
// optimistic-lock expectation (the settings row's current updatedAt). Both
// fields are optional and an omitted one is left untouched, so a caller can save
// tags without restating the icon (and older clients that only send `icon` keep
// working unchanged).
export const agentIconWriteSchema = z.object({
  icon: agentIconNameSchema.nullable().optional(),
  tags: agentTagsSchema.optional(),
  updatedAt: z.string().datetime().nullable().optional(),
})
export type AgentIconWrite = z.infer<typeof agentIconWriteSchema>

// ── Eval runs (replay engine) ───────────────────────────────────────────────

/**
 * Per-case override of a suite-level assertion, stored in
 * `AgentEvalCase.assertions`. References are by `assertionId`, NOT by key: the
 * unique index is per (org, appliesTo, key), so a `'*'` row and an agent-specific
 * row routinely share a slug and a key-based reference would be ambiguous.
 */
export const evalCaseAssertionRefSchema = z.object({
  assertionId: z.string().uuid(),
  /** Shallow-merged over the stored config, then re-validated against the scorer. */
  configOverride: z.record(z.string(), z.unknown()).nullable().optional(),
  disabled: z.boolean().optional(),
})
export type EvalCaseAssertionRefInput = z.infer<typeof evalCaseAssertionRefSchema>

export const EVAL_SET_SNAPSHOT_LATEST = 'latest' as const
export const EVAL_SET_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/

/**
 * A frozen eval-set pin: `latest` freezes the current approved cases and
 * assertions, `sha256:<hex>` replays a previously frozen manifest.
 */
export const evalSetSnapshotSchema = z.union([
  z.literal(EVAL_SET_SNAPSHOT_LATEST),
  z.string().regex(EVAL_SET_HASH_PATTERN, 'snapshot must be "latest" or sha256:<64 lowercase hex>'),
])
export type EvalSetSnapshot = z.infer<typeof evalSetSnapshotSchema>

export const evalRunCreateSchema = z.object({
  agentDefinitionId: z.string().min(1).max(100),
  /** Required unless `snapshot` is set; with a snapshot it narrows the manifest's cases. */
  evalCaseIds: z.array(z.string().uuid()).min(1).max(500).optional(),
  snapshot: evalSetSnapshotSchema.optional(),
  /** Repeat each case to MEASURE judge/model variance rather than assume it away. */
  repeatCount: z.coerce.number().int().min(1).max(20).default(1),
  /**
   * A human reads a manual run, so a rubric may decide pass/fail there. CI passes
   * false: the gate stays deterministic and promotion reproducible.
   */
  judgeMayGate: z.boolean().default(true),
  /**
   * Eval-run model settings, merged over the agent's `modelSettings` for every
   * case run. HTTP caps apply and `providerOptions` is rejected.
   */
  callSettings: aiAgentHttpCallSettingsSchema.optional(),
  /** Optional minimum pass score (0..1); runs finishing below it resolve to `outcome: 'failed'`. */
  minPassScore: z.number().finite().min(0).max(1).nullable().optional(),
}).superRefine((value, ctx) => {
  if (!value.snapshot && !value.evalCaseIds) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['evalCaseIds'], message: 'evalCaseIds is required without snapshot' })
  }
})
export type EvalRunCreateInput = z.infer<typeof evalRunCreateSchema>

export const evalSuiteRunStatus = z.enum(['queued', 'running', 'completed', 'failed', 'cancelled'])

export const evalRunListQuerySchema = z.object({
  page: z.coerce.number().min(1).default(1),
  pageSize: z.coerce.number().min(1).max(100).default(50),
  agentDefinitionId: z.string().optional(),
  status: evalSuiteRunStatus.optional(),
})
export type EvalRunListQuery = z.infer<typeof evalRunListQuerySchema>

/** Case runs are paged by keyset on (suite_run_id, created_at) — see _suite_idx. */
export const evalCaseRunListQuerySchema = z.object({
  pageSize: z.coerce.number().min(1).max(100).default(50),
  after: z.string().optional(),
})
export type EvalCaseRunListQuery = z.infer<typeof evalCaseRunListQuerySchema>

/** Regression dashboard: completed suite runs of one agent, oldest → newest. */
export const evalRunTrendQuerySchema = z.object({
  agentDefinitionId: z.string().min(1).max(100),
  evalSetVersion: z.string().min(1).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
})
export type EvalRunTrendQuery = z.infer<typeof evalRunTrendQuerySchema>

export const evalRunCompareQuerySchema = z
  .object({
    base: z.string().uuid(),
    head: z.string().uuid(),
  })
  .refine((value) => value.base !== value.head, { message: 'base and head must differ', path: ['head'] })
export type EvalRunCompareQuery = z.infer<typeof evalRunCompareQuerySchema>

const queryBooleanSchema = z
  .string()
  .optional()
  .transform((raw, ctx) => {
    if (raw === undefined || raw === '') return false
    const parsed = parseBooleanToken(raw)
    if (parsed === null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Expected a boolean' })
      return z.NEVER
    }
    return parsed
  })

export const EVAL_REPORT_FORMATS = ['json', 'md', 'junit'] as const
export type EvalReportFormat = (typeof EVAL_REPORT_FORMATS)[number]

export const evalReportQuerySchema = z.object({
  format: z.enum(EVAL_REPORT_FORMATS).default('json'),
  partial: queryBooleanSchema,
  includePayloads: queryBooleanSchema,
  evidenceMaxChars: z.coerce.number().int().min(100).max(20000).optional(),
})
export type EvalReportQuery = z.infer<typeof evalReportQuerySchema>

export const EVAL_SET_EXPORT_CURRENT = 'current' as const
export const EVAL_SET_TEXT_FORMATS = ['json', 'yaml'] as const

/**
 * `:version` of GET /eval-sets/:version/export: `current` freezes the approved
 * cases on the fly, `sha256:<hex>` loads a manifest frozen by an earlier run.
 */
export const evalSetExportVersionSchema = z.union([
  z.literal(EVAL_SET_EXPORT_CURRENT),
  z.string().regex(EVAL_SET_HASH_PATTERN, 'version must be "current" or sha256:<64 lowercase hex>'),
])

export const evalSetExportQuerySchema = z.object({
  agentDefinitionId: z.string().min(1).max(100),
  format: z.enum(EVAL_SET_TEXT_FORMATS).default('json'),
  includeCaseVersions: queryBooleanSchema,
})
export type EvalSetExportQuery = z.infer<typeof evalSetExportQuerySchema>

/**
 * POST /eval-sets/import. The set travels either parsed (`file`) or as the raw
 * file text (`text`, JSON or YAML); the file itself is validated by
 * `lib/eval/evalSetFile.ts`, so it stays `unknown` here.
 */
export const evalSetImportRequestSchema = z
  .object({
    file: z.unknown().optional(),
    text: z.string().optional(),
    format: z.enum([...EVAL_SET_TEXT_FORMATS, 'auto']).default('auto'),
    approve: z.boolean().default(false),
  })
  .strict()
  .superRefine((value, ctx) => {
    const provided = (value.file !== undefined ? 1 : 0) + (value.text !== undefined ? 1 : 0)
    if (provided !== 1) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['file'], message: 'provide exactly one of file or text' })
    }
  })
export type EvalSetImportRequest = z.infer<typeof evalSetImportRequestSchema>

/**
 * Eval-case authoring. `input`/`expected` are free-form per agent (the agent's own
 * `result.schema` constrains what a real run produces), so they stay `unknown`
 * here; both columns are ENCRYPTED at rest via the module's `defaultEncryptionMaps`.
 */
export const evalCaseCreateSchema = z.object({
  agentDefinitionId: z.string().min(1).max(100),
  name: z.string().max(200).nullable().optional(),
  input: z.unknown(),
  expected: z.unknown().optional(),
  processType: z.string().max(100).nullable().optional(),
  /** Per-case overrides of the suite-level assertion set. */
  assertions: z.array(evalCaseAssertionRefSchema).nullable().optional(),
  /** Tool mocks used instead of live tools in an eval run. Null = none. */
  mocks: caseMocksSchema.nullable().optional(),
})
export type EvalCaseCreateInput = z.infer<typeof evalCaseCreateSchema>

export const evalCaseUpdateSchema = z
  .object({ id: z.string().uuid() })
  .merge(evalCaseCreateSchema.partial())
export type EvalCaseUpdateInput = z.infer<typeof evalCaseUpdateSchema>

// ── Model pricing (spec 2026-12-10 cost accounting) ──────────────────────────

const priceDecimalSchema = z
  .string()
  .trim()
  .regex(/^\d{1,6}(\.\d{1,9})?$/, 'agent_orchestrator.pricing.errors.invalidPrice')

export const priceRuleSchema = z.object({
  meter: z.enum(['input', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'output', 'reasoning', 'input_audio', 'output_audio', 'request']),
  usdPerMillion: priceDecimalSchema,
  when: z
    .object({
      minPromptTokens: z.number().int().positive().max(100_000_000).optional(),
      serviceTier: z.enum(['standard', 'batch', 'flex', 'priority']).optional(),
      region: z.string().trim().min(1).max(64).optional(),
    })
    .optional(),
})
export type PriceRuleInput = z.infer<typeof priceRuleSchema>

const pricingModelIdSchema = z.string().trim().min(1).max(256).regex(/^[A-Za-z0-9._:@/-]+$/, 'agent_orchestrator.pricing.errors.invalidModel')
const pricingProviderIdSchema = z.string().trim().min(1).max(64).regex(/^[a-z0-9._-]+$/, 'agent_orchestrator.pricing.errors.invalidProvider')

export const pricingOverrideCreateSchema = z
  .object({
    provider: pricingProviderIdSchema,
    model: pricingModelIdSchema,
    rules: z.array(priceRuleSchema).min(1).max(100),
    effectiveFrom: z.string().datetime({ offset: true }).optional(),
    contextWindow: z.number().int().positive().max(100_000_000).nullable().optional(),
    notes: z.string().trim().max(2000).nullable().optional(),
  })
  .refine((value) => value.rules.some((rule) => rule.meter === 'input' && !rule.when), {
    message: 'agent_orchestrator.pricing.errors.inputRequired',
    path: ['rules'],
  })
  .refine((value) => value.rules.some((rule) => rule.meter === 'output' && !rule.when), {
    message: 'agent_orchestrator.pricing.errors.outputRequired',
    path: ['rules'],
  })
export type PricingOverrideCreateInput = z.infer<typeof pricingOverrideCreateSchema>

export const pricingCatalogQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  provider: pricingProviderIdSchema.optional(),
  onlyAvailable: queryBooleanSchema,
  onlyUsed: queryBooleanSchema,
  refresh: queryBooleanSchema,
  scope: z.enum(['tracked', 'all', 'available', 'used']).optional(),
  model: pricingModelIdSchema.optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
})

export const pricingWatchedModelSchema = z.object({
  provider: pricingProviderIdSchema,
  model: pricingModelIdSchema,
})
export type PricingWatchedModelInput = z.infer<typeof pricingWatchedModelSchema>

export const PRICING_DISCREPANCY_STATUSES = ['open', 'accepted', 'dismissed', 'outdated'] as const
export type PricingDiscrepancyStatus = (typeof PRICING_DISCREPANCY_STATUSES)[number]

export const pricingDiscrepancyListQuerySchema = z.object({
  status: z.enum([...PRICING_DISCREPANCY_STATUSES, 'all']).default('open'),
  q: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
})

export const PRICING_DISCREPANCY_REVIEW_STATUSES = ['accepted', 'dismissed'] as const
export type PricingDiscrepancyReviewStatus = (typeof PRICING_DISCREPANCY_REVIEW_STATUSES)[number]

export const pricingDiscrepancyUpdateSchema = z.object({
  status: z.enum(['open', ...PRICING_DISCREPANCY_REVIEW_STATUSES]),
  updatedAt: z.string().datetime({ offset: true }).optional(),
})

export const pricingHistoryQuerySchema = z.object({
  provider: z.string().trim().min(1).max(64),
  model: pricingModelIdSchema,
})

// ---------------------------------------------------------------------------
// UI-defined agent definitions (spec 2026-12-24-ui-defined-agents)
// ---------------------------------------------------------------------------

export const agentDefinitionLifecycleSchema = z.enum(['draft', 'published', 'archived'])
export type AgentDefinitionLifecycleValue = z.infer<typeof agentDefinitionLifecycleSchema>

export const agentDefinitionResultKindSchema = z.enum(['research', 'proposal'])
export type AgentDefinitionResultKindValue = z.infer<typeof agentDefinitionResultKindSchema>

export const agentDefinitionSlugSchema = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9_-]{1,56}$/, 'Slug must start with a lowercase letter and be 2-57 characters (a-z, 0-9, _, -)')

export const agentDefinitionAcceptedMediaTypeSchema = z.enum(['image', 'pdf', 'file'])
export type AgentDefinitionAcceptedMediaTypeValue = z.infer<typeof agentDefinitionAcceptedMediaTypeSchema>

export const agentDefinitionAttachmentLimitsSchema = z
  .object({
    maxCount: z.number().int().min(1).max(20).optional(),
    maxImageBytes: z.number().int().min(1).max(20 * 1024 * 1024).optional(),
    maxPdfBytes: z.number().int().min(1).max(25 * 1024 * 1024).optional(),
    maxTextBytes: z.number().int().min(1).max(2 * 1024 * 1024).optional(),
    maxTextChars: z.number().int().min(1).max(512_000).optional(),
    maxTotalBytes: z.number().int().min(1).max(32 * 1024 * 1024).optional(),
  })
  .strict()
export type AgentDefinitionAttachmentLimitsValue = z.infer<typeof agentDefinitionAttachmentLimitsSchema>

export const agentDefinitionBaseFieldsSchema = z.object({
  label: z.string().trim().min(1, 'Label is required').max(160),
  description: z.string().trim().max(4000).default(''),
  agentType: agentTypeSchema,
  resultKind: agentDefinitionResultKindSchema,
  instructions: z.string().min(1, 'Instructions are required').max(32_768),
  tools: z.array(z.string().trim().min(1).max(160)).max(50).default([]),
  skills: z.array(z.string().trim().min(1).max(160)).max(20).default([]),
  allowedActions: z.array(z.string().trim().min(1).max(160)).max(50).nullable().optional(),
  facts: z.array(agentFactSchema).max(30).nullable().optional(),
  outcomeSchema: z.record(z.string(), z.unknown()),
  defaultProvider: z.string().trim().min(1).max(64).nullable().optional(),
  defaultModel: z.string().trim().min(1).max(160).nullable().optional(),
  modelSettings: z.record(z.string(), z.unknown()).nullable().optional(),
  maxSteps: z.number().int().min(1).max(25).nullable().optional(),
  sampleInput: z.unknown().nullable().optional(),
  requiredFeatures: z.array(z.string().trim().min(1).max(160)).max(20).optional(),
  acceptedMediaTypes: z.array(agentDefinitionAcceptedMediaTypeSchema).max(3).nullable().optional(),
  attachmentLimits: agentDefinitionAttachmentLimitsSchema.nullable().optional(),
})

export const agentDefinitionCreateSchema = agentDefinitionBaseFieldsSchema.extend({
  slug: agentDefinitionSlugSchema,
})
export type AgentDefinitionCreateInput = z.infer<typeof agentDefinitionCreateSchema>

export const agentDefinitionUpdateSchema = agentDefinitionBaseFieldsSchema
export type AgentDefinitionUpdateInput = z.infer<typeof agentDefinitionUpdateSchema>

export const agentDefinitionArchiveSchema = z.object({
  includeDraft: z.boolean().optional().default(false),
})
export type AgentDefinitionArchiveInput = z.infer<typeof agentDefinitionArchiveSchema>

export const agentDefinitionListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  lifecycle: agentDefinitionLifecycleSchema.optional(),
  search: z.string().trim().max(200).optional(),
})
export type AgentDefinitionListQuery = z.infer<typeof agentDefinitionListQuerySchema>
