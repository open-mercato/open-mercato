import type { AwilixContainer } from 'awilix'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import {
  agentArtifactResultSchema,
  type AgentResult,
  type AgentProposalPayload,
  type AgentType,
  type GuardResults,
} from '../../data/validators'
import type { AgentResultKind } from '../sdk/defineAgent'
import { hasProposalOptions, normalizeProposalEnvelope } from '../../data/proposalEnvelope'
import { AgentOutputInvalidError } from './errors'
import { loadInvokerAcl, resolveInvoker } from '../access/agentInvokeAccess'
import { withAuditedCommand } from '../identity/agentWriteScope'
import { resolveRunAgentVersion } from '../trace/definitionHash'
import type { RunManifestEntryPoint } from '../trace/runManifest'
import type { DispositionOnResult } from '../disposition/autoApprovalPolicy'
import type { AgentDispositionReview } from '@open-mercato/core/modules/workflows/lib/agent-disposition-task'
import type {
  AgentProposalSource,
  AgentRunInvokerKind,
  AgentRunSource,
  PersistedRunInputAttachment,
} from '../../data/entities'
import type { IntegrityOutcome } from '../guardrails/integrity/summary'
import type {
  AiAgentCallSettings,
  AiAgentRunChannel,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-call-contract'

/**
 * Shared persistence + scope helpers used by agent runtimes (`NativeAgentRunner`
 * and `ExternalAgentRunDispatcher`) so the AgentRun/AgentProposal lifecycle,
 * command-context shape, and result shaping stay consistent across paths.
 * tail the in-process path already proved, rather than duplicating it.
 */

export type AgentRunCtx = {
  tenantId: string
  organizationId: string
  userId: string
  /**
   * WHICH agent invocation this run is, for workflow-originated runs (`INVOKE_AGENT`).
   *
   * `(workflowInstanceId, stepId, invocationId)` is the invocation's identity and
   * a partial unique index enforces it. Correlation is always an explicit
   * identifier: a caller that needed to find the run it had just caused used to
   * ask for "the newest run for this agent since T", which cannot tell two
   * concurrent runs of the same agent apart.
   *
   * All three are absent together for a Playground or eval run, which belongs to
   * no workflow and correlates to nothing.
   */
  workflowInstanceId?: string
  stepId?: string
  invocationId?: string
  /**
   * Parent run id when this run is a nested sub-agent delegation (Phase 4 trace).
   * Additive + optional: top-level runs leave it undefined. The in-process
   * `delegate_agent` tool passes the parent run's id here so nested in-process
   * delegations are traceable via `agent_runs.parent_run_id`.
   */
  parentRunId?: string
  /**
   * Per-run wall-clock deadline override (ms). Delegated sub-agent runs pass a
   * SHORT budget here (see the `delegate_agent` tool) so a hung sub-agent tool
   * fails fast and cleanly, rather than blocking its parent orchestrator for the
   * full top-level run timeout. Undefined for top-level runs, which use
   * `OM_AGENT_RUN_TIMEOUT_MS` / the default.
   */
  runTimeoutMs?: number
  /**
   * On-behalf-of attribution (Agent Identity & On-Behalf-Of, Wave 4 P2). When the
   * run executes under a provisioned agent principal, this carries the agent's
   * `auth.User` id (the actor stamped on every write) and the invoking human's
   * `auth.User` id (recorded as `onBehalfOfUserId`). When set, `buildCommandContext`
   * threads it onto `CommandRuntimeContext.runAs` so the audited Command path
   * attributes every ActionLog to the agent on behalf of the human, with
   * `sourceKey='agent'`. Omitted for legacy/playground runs (no principal yet),
   * which keep the prior `ctx.userId`-derived attribution.
   */
  runAs?: AgentRunAs
  /**
   * Invoked by both runners immediately after the AgentRun row is created, with
   * the new run id — lets a caller (e.g. the playground run route) learn the run
   * id without changing `agentRuntime.run`'s return type. Nested sub-agent
   * delegations that inherit the ctx fire it again with the child run id, so a
   * caller wanting the top-level run must keep the FIRST invocation only.
   * Runners invoke it inside try/catch: a throwing hook is logged, never fatal.
   */
  onRunPersisted?: (runId: string) => void
  /**
   * Set by an interactive caller that wants `agent_orchestrator.run.progress`
   * events for this run, addressed to `userId` only. Native runner only; not
   * inherited by delegated sub-agent runs.
   */
  progressClientRunId?: string
  /**
   * Marks the whole run tree as production traffic, an eval replay, or a draft
   * dry-run. Threaded into BOTH the AgentRun and any AgentProposal the run
   * produces, so non-production records are born tagged rather than patched
   * afterwards — there is no window in which an eval/draft proposal looks like
   * operator work, and nested sub-agent delegations inherit the tag
   * automatically because they inherit this ctx.
   */
  source?: AgentRunSource
  /**
   * Selects which UI-defined agent version to resolve (`'published'` default,
   * or `'draft'` for Playground dry-runs). When `'draft'`, `agentRuntime.run`
   * resolves via `agentRegistry.getDraft(...)` and stamps `source: 'draft'`.
   */
  lifecycle?: 'published' | 'draft'
  /**
   * The identity whose ACL decides whether this agent may be invoked, distinct
   * from the execution identity. Absent ⇒ derived from `userId` as
   * `{ kind: 'user' }` (BC for third-party callers of `agentRuntime.run`).
   */
  invoker?: AgentInvoker
  /** Which door started the run; recorded for observability. */
  entryPoint?: AgentEntryPoint
  /** The ai-assistant door when the run came through it (`ai_assistant` / `tool`). */
  channel?: AiAgentRunChannel
  /** Shared correlation id across the run tree and its audit rows. */
  correlationId?: string
  /** Per-call model settings, forwarded to `runAiAgentObject` by the native runner. */
  callSettings?: AiAgentCallSettings
  /**
   * Optional caller cancellation signal (e.g. MCP timeout or client disconnect).
   * Propagated through admission, provider budget waits, and AI SDK calls so an
   * aborted run stops burning tokens and settles cleanly as `'cancelled'`.
   */
  abortSignal?: AbortSignal
  /**
   * Set by a workflow caller that can wait for a deferred outcome (the queued
   * INVOKE_AGENT path). Without it an external-runtime agent invoked from a
   * workflow is refused with `external_runtime_not_deferrable` before its runner
   * starts. Ignored by the native runtime.
   */
  deferrable?: boolean
  /**
   * The INVOKE_AGENT disposition config an external proposal run needs when it
   * settles later (`agentExternalRunService.complete()` disposes the proposal
   * it creates). Stored on the waiting run; ignored by the other runtimes.
   */
  deferredDisposition?: AgentDeferredDisposition
}

export type AgentDeferredDisposition = {
  onResult: DispositionOnResult
  review?: AgentDispositionReview
}

export type AgentInvoker =
  | { kind: 'user'; userId: string }
  | { kind: 'api_key'; apiKeyId: string; ownerUserId: string | null }
  | { kind: 'workflow'; actingUserId: string }
  | { kind: 'agent_token'; agentUserId: string; onBehalfOfUserId: string | null; grantId: string }

export type AgentEntryPoint = RunManifestEntryPoint

export type AgentRunAs = {
  /** The provisioned `agent_principals` row id, when the runner resolved one. */
  agentPrincipalId?: string | null
  /** The provisioned agent principal's `auth.User` id — actor on every write. */
  agentUserId: string
  /** The invoking human's `auth.User` id, or null for system-invoked agent runs. */
  onBehalfOfUserId?: string | null
}

/**
 * The invocation facts stamped on `agent_runs` at creation — who invoked the run,
 * under which principal, through which door — independent of trace capture, so
 * they survive `OM_AGENT_TRACE_CAPTURE=off` and are filterable in SQL.
 */
export type RunInvocationStamp = {
  invokerKind: AgentRunInvokerKind
  invokerUserId: string | null
  invokerApiKeyId: string | null
  invokerOwnerUserId: string | null
  principalId: string | null
  principalUserId: string | null
  onBehalfOfUserId: string | null
  entryPoint: AgentEntryPoint | null
  channel: string | null
  correlationId: string | null
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CORRELATION_ID_MAX_LENGTH = 128
const CHANNEL_ENTRY_POINTS: ReadonlySet<AgentEntryPoint> = new Set<AgentEntryPoint>(['ai_assistant', 'tool'])

function uuidOrNull(value: string | null | undefined): string | null {
  return typeof value === 'string' && UUID_PATTERN.test(value) ? value : null
}

function resolveInvokerColumns(ctx: AgentRunCtx): Pick<
  RunInvocationStamp,
  'invokerKind' | 'invokerUserId' | 'invokerApiKeyId' | 'invokerOwnerUserId'
> {
  const invoker = ctx.invoker ?? { kind: 'user' as const, userId: ctx.userId }
  switch (invoker.kind) {
    case 'user':
      return { invokerKind: 'user', invokerUserId: uuidOrNull(invoker.userId), invokerApiKeyId: null, invokerOwnerUserId: null }
    case 'api_key':
      return {
        invokerKind: 'api_key',
        invokerUserId: null,
        invokerApiKeyId: uuidOrNull(invoker.apiKeyId),
        invokerOwnerUserId: uuidOrNull(invoker.ownerUserId),
      }
    case 'workflow':
      return { invokerKind: 'workflow', invokerUserId: uuidOrNull(invoker.actingUserId), invokerApiKeyId: null, invokerOwnerUserId: null }
    case 'agent_token':
      return {
        invokerKind: 'agent_token',
        invokerUserId: uuidOrNull(invoker.agentUserId),
        invokerApiKeyId: null,
        invokerOwnerUserId: uuidOrNull(invoker.onBehalfOfUserId),
      }
  }
}

export function buildRunInvocationStamp(ctx: AgentRunCtx): RunInvocationStamp {
  const entryPoint = ctx.entryPoint ?? null
  const correlationId =
    ctx.correlationId && ctx.correlationId.length <= CORRELATION_ID_MAX_LENGTH ? ctx.correlationId : null
  return {
    ...resolveInvokerColumns(ctx),
    principalId: uuidOrNull(ctx.runAs?.agentPrincipalId),
    principalUserId: uuidOrNull(ctx.runAs?.agentUserId),
    onBehalfOfUserId: uuidOrNull(ctx.runAs?.onBehalfOfUserId),
    entryPoint,
    channel: entryPoint && ctx.channel && CHANNEL_ENTRY_POINTS.has(entryPoint) ? ctx.channel : null,
    correlationId,
  }
}

export function buildCommandContext(
  container: AwilixContainer,
  ctx: AgentRunCtx,
): CommandRuntimeContext {
  return {
    container,
    auth: {
      sub: ctx.userId,
      tenantId: ctx.tenantId,
      orgId: ctx.organizationId,
    } as CommandRuntimeContext['auth'],
    organizationScope: null,
    selectedOrganizationId: ctx.organizationId,
    organizationIds: [ctx.organizationId],
    // When the run is bound to a provisioned agent principal, every ActionLog the
    // command path writes is attributed to the agent (actor) on behalf of the
    // human, sourced `'agent'` — through the SAME audited path, no parallel route.
    ...(ctx.runAs
      ? {
          runAs: {
            actorUserId: ctx.runAs.agentUserId,
            onBehalfOfUserId: ctx.runAs.onBehalfOfUserId ?? null,
            source: 'agent' as const,
          },
        }
      : {}),
  }
}

/** Which agent, at which version, produced the run — stamped so an audit row names it without a join. */
export type RunAuditAgent = {
  agentId: string
  agentVersion?: string | null
}

/**
 * Correlation ids stamped on every action log a run's command context writes, so
 * the audit trail can answer "what did this run change" and "which agent, at which
 * version". Ids only, present values only; attached after `createRun` because the
 * run id does not exist before it.
 */
export function buildRunAuditCorrelation(
  ctx: AgentRunCtx,
  runId: string,
  agent?: RunAuditAgent | null,
): Record<string, string> {
  const correlation: Record<string, string> = { agentRunId: runId }
  if (agent?.agentId) correlation.agentId = agent.agentId
  if (agent?.agentVersion) correlation.agentVersion = agent.agentVersion
  if (ctx.parentRunId) correlation.parentAgentRunId = ctx.parentRunId
  if (ctx.workflowInstanceId) correlation.workflowInstanceId = ctx.workflowInstanceId
  if (ctx.correlationId) correlation.correlationId = ctx.correlationId
  if (ctx.invoker?.kind === 'api_key') correlation.apiKeyId = ctx.invoker.apiKeyId
  if (ctx.invoker?.kind === 'agent_token') correlation.grantId = ctx.invoker.grantId
  return correlation
}

export function withRunAuditCorrelation(
  commandCtx: CommandRuntimeContext,
  ctx: AgentRunCtx,
  runId: string,
  agent?: RunAuditAgent | null,
): CommandRuntimeContext {
  return {
    ...commandCtx,
    auditCorrelation: { ...(commandCtx.auditCorrelation ?? {}), ...buildRunAuditCorrelation(ctx, runId, agent) },
  }
}

export async function resolveCallerAcl(
  container: AwilixContainer,
  ctx: AgentRunCtx,
): Promise<{ features: string[]; isSuperAdmin: boolean }> {
  const invoker = resolveInvoker(ctx)
  if (!invoker) {
    return { features: [], isSuperAdmin: false }
  }
  return loadInvokerAcl(container, invoker, {
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
  })
}

export async function createRun(
  commandBus: CommandBus,
  commandCtx: CommandRuntimeContext,
  input: {
    tenantId: string
    organizationId: string
    agentId: string
    input: unknown
    /** Verified attachment provenance for native `__files` runs (encrypted at rest; never raw bytes). */
    inputAttachments?: PersistedRunInputAttachment[] | null
    /** Nested sub-agent run trace (Phase 4); omit/null for top-level runs. */
    parentRunId?: string | null
    /**
     * Runtime that produced this run + its runtime-native run id — the
     * trace-ingestion idempotency key `(runtime, externalRunId)`. Stamped at
     * creation so a later trace POST upserts THIS row. Optional/nullable: the
     * in-process path has no external session id, so it stamps `runtime` only.
     */
    runtime?: string | null
    externalRunId?: string | null
    /** Native runtime: pre-generate the run uuid and stamp `externalRunId = id` in one insert (spec H2). */
    stampExternalRunIdFromId?: boolean
    /** Declared model id (e.g. `anthropic/claude-sonnet-4-5`); null when the agent uses the tenant default. */
    model?: string | null
    /** The invocation this run IS (INVOKE_AGENT): instance + step + attempt. */
    workflowInstanceId?: string | null
    stepId?: string | null
    invocationId?: string | null
    /** `eval` / `draft` mark non-production runs so they never skew production metrics. */
    source?: AgentRunSource
    /** The agent's declared type (authoring fact); null when it declares none. */
    agentType?: AgentType | null
    /** Explicit published agent version; wins over the definition-hash short version. */
    agentVersion?: string | null
    /** `sha256:<hex>` definition hash; stamped on the run and as `sha256:<first 16 hex>` when no explicit version is set. */
    definitionHash?: string | null
    /** External runtime: the runner key and a provisional deadline, stamped at creation. */
    externalRunner?: string | null
    externalExpiresAt?: Date | null
    /** Invoker / principal / entry-point facts (`buildRunInvocationStamp`). */
    invocation?: RunInvocationStamp | null
    /** Resolved trace content capture level; null when trace capture is disabled. */
    captureLevel?: 'off' | 'metadata' | 'full' | null
  },
): Promise<string> {
  const { definitionHash, agentVersion, invocation, ...runInput } = input
  const commandInput = {
    ...runInput,
    ...(invocation ?? {}),
    definitionHash: definitionHash ?? null,
    agentVersion: resolveRunAgentVersion({ agentVersion, definitionHash }),
  }
  // Audited-command scope (Phase 3, layer B-b): the agent's own AgentRun write
  // goes through the audited Command path, so it passes the flush-time no-bypass
  // guard while a raw `em.flush()` under the same agent actor would throw.
  const { result } = await withAuditedCommand(() =>
    commandBus.execute<typeof commandInput, { runId: string }>(
      'agent_orchestrator.runs.create',
      { input: commandInput, ctx: commandCtx },
    ),
  )
  return result.runId
}

/**
 * Optional usage/cost stamp attached at a run's terminal transition (data-honesty
 * spec §3.2). Absent fields leave the run columns untouched, so pre-existing
 * callers are byte-for-byte unaffected. Cost is the caller-computed ESTIMATE
 * from `modelPricing.ts` — stored once, never recomputed at read time.
 */
export type RunUsageStamp = {
  inputTokens?: number | null
  outputTokens?: number | null
  costMinor?: number | null
  currency?: string | null
  /** Sub-cent precise cost (micros), per-meter breakdown, usage split and pricing version (cost accounting spec). */
  costMicros?: number | null
  pricingVersionId?: string | null
  usageDetail?: Record<string, unknown> | null
  costBreakdown?: Record<string, unknown> | null
}

/**
 * Run-level integrity facts stamped at the terminal transition: the summary
 * outcome of the output integrity checks and the raw-output artifact key.
 * Absent fields leave the run columns untouched.
 */
export type RunIntegrityStamp = {
  integrityOutcome?: IntegrityOutcome | null
  rawOutputKey?: string | null
}

export async function completeRun(
  commandBus: CommandBus,
  commandCtx: CommandRuntimeContext,
  input: {
    runId: string
    output: AgentResult
    resultKind: AgentResultKind
    /** Proposal confidence for proposal results; researcher runs have no confidence semantics. */
    confidence?: number | null
    /** External runs: the settlement claim token (`runs.claim_external`); null for an unclaimed run settled by its starter. */
    externalClaimToken?: string | null
    /** The run's proposal, committed in the same write as the terminal transition. */
    proposal?: CreateProposalInput
  } & RunUsageStamp &
    RunIntegrityStamp,
): Promise<boolean> {
  const { result } = await withAuditedCommand(() =>
    commandBus.execute<
      {
        runId: string
        status: 'ok'
        output: AgentResult
        resultKind: AgentResultKind
        confidence?: number | null
        externalClaimToken?: string | null
        proposal?: CreateProposalInput
      } & RunUsageStamp &
        RunIntegrityStamp,
      { runId: string; applied?: boolean }
    >('agent_orchestrator.runs.complete', {
      input: {
        runId: input.runId,
        status: 'ok',
        output: input.output,
        resultKind: input.resultKind,
        ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
        ...(input.externalClaimToken !== undefined ? { externalClaimToken: input.externalClaimToken } : {}),
        ...(input.proposal ? { proposal: input.proposal } : {}),
        ...pickUsageStamp(input),
        ...pickIntegrityStamp(input),
      },
      ctx: commandCtx,
    }),
  )
  return result?.applied !== false
}

export async function failRun(
  commandBus: CommandBus,
  commandCtx: CommandRuntimeContext,
  input: { runId: string; errorMessage: string; externalClaimToken?: string | null } & RunUsageStamp & RunIntegrityStamp,
): Promise<boolean> {
  const { result } = await withAuditedCommand(() =>
    commandBus.execute<
      { runId: string; errorMessage: string; externalClaimToken?: string | null } & RunUsageStamp & RunIntegrityStamp,
      { runId: string; applied?: boolean }
    >(
      'agent_orchestrator.runs.fail',
      {
        input: {
          runId: input.runId,
          errorMessage: input.errorMessage,
          ...(input.externalClaimToken !== undefined ? { externalClaimToken: input.externalClaimToken } : {}),
          ...pickUsageStamp(input),
          ...pickIntegrityStamp(input),
        },
        ctx: commandCtx,
      },
    ),
  )
  return result?.applied !== false
}

function pickIntegrityStamp(input: RunIntegrityStamp): RunIntegrityStamp {
  const stamp: RunIntegrityStamp = {}
  if (input.integrityOutcome !== undefined) stamp.integrityOutcome = input.integrityOutcome
  if (input.rawOutputKey !== undefined) stamp.rawOutputKey = input.rawOutputKey
  return stamp
}

export async function cancelRun(
  commandBus: CommandBus,
  commandCtx: CommandRuntimeContext,
  input: { runId: string; reason?: string } & RunUsageStamp,
): Promise<void> {
  await withAuditedCommand(() =>
    commandBus.execute<{ runId: string; reason?: string } & RunUsageStamp, { runId: string }>(
      'agent_orchestrator.runs.cancel',
      {
        input: {
          runId: input.runId,
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
          ...pickUsageStamp(input),
        },
        ctx: commandCtx,
      },
    ),
  )
}

function pickUsageStamp(input: RunUsageStamp): RunUsageStamp {
  const stamp: RunUsageStamp = {}
  if (input.inputTokens !== undefined) stamp.inputTokens = input.inputTokens
  if (input.outputTokens !== undefined) stamp.outputTokens = input.outputTokens
  if (input.costMinor !== undefined) stamp.costMinor = input.costMinor
  if (input.currency !== undefined) stamp.currency = input.currency
  if (input.costMicros !== undefined) stamp.costMicros = input.costMicros
  if (input.pricingVersionId !== undefined) stamp.pricingVersionId = input.pricingVersionId
  if (input.usageDetail !== undefined) stamp.usageDetail = input.usageDetail
  if (input.costBreakdown !== undefined) stamp.costBreakdown = input.costBreakdown
  return stamp
}

export type CreateProposalInput = {
  tenantId: string
  organizationId: string
  agentId: string
  runId: string
  payload: AgentProposalPayload
  confidence: number | null
  workflowInstanceId: string | null
  stepId: string | null
  /** Output-phase guardrail verdict checks attached at creation (Phase 1). */
  guardResults?: GuardResults | null
  /** `eval` / `draft` keep non-production proposals out of the operator caseload permanently. */
  source?: AgentProposalSource
}

export async function createProposal(
  commandBus: CommandBus,
  commandCtx: CommandRuntimeContext,
  input: CreateProposalInput,
): Promise<void> {
  await withAuditedCommand(() =>
    commandBus.execute('agent_orchestrator.proposals.create', { input, ctx: commandCtx }),
  )
}

/**
 * The agent `result.schema` already produces the AgentResult shape (an object
 * with `kind` plus `data` or `proposal`). We re-key by the declared `resultKind`
 * so the persisted output/proposal is always well-formed even if a schema omits
 * the literal `kind` discriminator.
 */
export function shapeResult(
  resultKind: AgentResultKind,
  data: unknown,
  agentId?: string,
): AgentResult {
  const record = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>
  if (resultKind === 'research') {
    return { kind: 'research', data: 'data' in record ? record.data : data }
  }
  if (resultKind === 'artifact') {
    // The file plane already stored, hashed and encrypted the bytes; what the
    // result carries is a reference list. A malformed one is an EMPTY list rather
    // than a throw — the run produced files either way, and the schema validation
    // that runs next is the place to refuse them.
    const parsed = agentArtifactResultSchema.safeParse(record)
    return parsed.success
      ? { kind: 'artifact', artifacts: parsed.data.artifacts, ...(parsed.data.summary ? { summary: parsed.data.summary } : {}) }
      : { kind: 'artifact', artifacts: [] }
  }
  // The option envelope is the one proposal contract. An OUTCOME that still declares
  // the retired `{ actions, confidence, rationale }` shape fails the run loudly rather
  // than persisting as an empty option set the operator would read as "nothing proposed".
  const raw = record.proposal ?? data
  if (!hasProposalOptions(raw)) {
    throw new AgentOutputInvalidError(
      agentId ?? 'unknown',
      'a proposal must be the { options[], rationale? } envelope; top-level `actions` is no longer accepted',
    )
  }
  return { kind: 'proposal', proposal: normalizeProposalEnvelope(raw, agentId) }
}
