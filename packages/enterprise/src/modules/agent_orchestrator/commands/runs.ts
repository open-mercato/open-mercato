import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { randomUUID } from 'node:crypto'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  AGENT_RUN_RUNNING_STATUS,
  AGENT_RUN_WAITING_EXTERNAL_STATUS,
  AgentRun,
  type AgentRunStatus,
} from '../data/entities'
import { agentTypeSchema } from '../data/validators'
import { emitAgentOrchestratorEvent } from '../events'
import { getRerunOfRunId } from '../lib/runtime/rerunContext'
import { invalidateAgentRunCache } from '../lib/crudCache'
import { costMicrosToColumns, createCostCurrencyResolver } from '../lib/pricing/costMoney'
import { integrityOutcomeSchema } from '../lib/guardrails/integrity/summary'
import { externalRunStateSchema } from '../lib/runtime/externalRunState'

const createAgentRunSchema = z.object({
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
  agentId: z.string().min(1),
  input: z.unknown(),
  /** Parent run id for a nested sub-agent run (Phase 4); null/absent for top-level runs. */
  parentRunId: z.string().uuid().nullable().optional(),
  /**
   * Runtime that produced this run; half of the trace-ingestion idempotency key
   * `(runtime, externalRunId)`. Stamped at creation so a later trace POST for the
   * same run upserts THIS row instead of creating a duplicate. Optional + nullable
   * so existing callers keep compiling.
   */
  runtime: z.string().min(1).nullable().optional(),
  /** Runtime-native run id; the other half of the ingestion idempotency key. */
  externalRunId: z.string().min(1).nullable().optional(),
  /**
   * Native runtime (spec decision H2): when true and no `externalRunId` is
   * supplied, the command pre-generates the run's uuid and stamps
   * `externalRunId = id` in the SAME insert, so a later trace ingest for
   * `(runtime, externalRunId=runId)` upserts THIS row instead of creating a
   * shadow duplicate. Additive; ignored when an explicit `externalRunId` is set.
   */
  stampExternalRunIdFromId: z.boolean().optional(),
  /** `eval` marks a replay so it never skews the agent's production metrics. */
  source: z.enum(['runtime', 'eval']).optional(),
  /** Declared model id; stamped so the cockpit can show/filter runs by model. Null when the agent uses the tenant default. */
  model: z.string().min(1).max(100).nullable().optional(),
  /** Workflow process instance id this run belongs to (INVOKE_AGENT step); links the run to the process in traces. */
  workflowInstanceId: z.string().uuid().nullable().optional(),
  /** Workflow step id this run belongs to. */
  stepId: z.string().min(1).nullable().optional(),
  /** The step's attempt id — with instance + step it IS the invocation's identity. */
  invocationId: z.string().min(1).max(100).nullable().optional(),
  /**
   * The agent's DECLARED type, stamped onto the run record. Nullable + optional: an
   * agent that declares none, and every caller written before the declaration existed,
   * leave the column null.
   */
  agentType: agentTypeSchema.nullable().optional(),
  /** Display version stamped on the run: an explicit published version or `sha256:<first 16 hex>` of the definition hash. */
  agentVersion: z.string().min(1).max(50).nullable().optional(),
  // Invocation facts — stamped on the row so they survive `OM_AGENT_TRACE_CAPTURE=off` and filter in SQL.
  invokerKind: z.enum(['user', 'api_key', 'workflow', 'agent_token', 'integration']).nullable().optional(),
  invokerUserId: z.string().uuid().nullable().optional(),
  invokerApiKeyId: z.string().uuid().nullable().optional(),
  invokerOwnerUserId: z.string().uuid().nullable().optional(),
  principalId: z.string().uuid().nullable().optional(),
  principalUserId: z.string().uuid().nullable().optional(),
  onBehalfOfUserId: z.string().uuid().nullable().optional(),
  entryPoint: z.string().min(1).max(32).nullable().optional(),
  channel: z.string().min(1).max(32).nullable().optional(),
  correlationId: z.string().min(1).max(128).nullable().optional(),
  definitionHash: z.string().min(1).max(100).nullable().optional(),
  captureLevel: z.enum(['off', 'metadata', 'full']).nullable().optional(),
})
export type CreateAgentRunInput = z.infer<typeof createAgentRunSchema>

/**
 * Data-honesty additive stamps (spec §3.2): confidence + token/cost fields are
 * optional — an ABSENT field leaves the column untouched, so existing callers
 * are byte-for-byte unaffected. Cost is an estimate computed by the caller
 * (see `lib/runtime/modelPricing.ts`), stored once, never recomputed at read.
 */
const runUsageStampSchema = z.object({
  inputTokens: z.number().int().nonnegative().nullable().optional(),
  outputTokens: z.number().int().nonnegative().nullable().optional(),
  costMinor: z.number().int().nonnegative().nullable().optional(),
  currency: z.string().length(3).nullable().optional(),
  costMicros: z.number().int().nonnegative().nullable().optional(),
  pricingVersionId: z.string().max(300).nullable().optional(),
  usageDetail: z.record(z.string(), z.unknown()).nullable().optional(),
  costBreakdown: z.record(z.string(), z.unknown()).nullable().optional(),
})

/**
 * Integrity stamps written at the terminal transition: the run-level integrity
 * outcome and the raw-output artifact key. Absent fields leave columns untouched.
 */
const runIntegrityStampSchema = z.object({
  integrityOutcome: integrityOutcomeSchema.nullable().optional(),
  rawOutputKey: z.string().min(1).max(500).nullable().optional(),
})

function applyIntegrityStamp(run: AgentRun, input: z.infer<typeof runIntegrityStampSchema>): void {
  if (input.integrityOutcome !== undefined) run.integrityOutcome = input.integrityOutcome
  if (input.rawOutputKey !== undefined) run.rawOutputKey = input.rawOutputKey
}

const completeAgentRunSchema = z
  .object({
    runId: z.string().uuid(),
    status: z.enum(['ok', 'error']),
    output: z.unknown().optional(),
    resultKind: z.enum(['research', 'proposal', 'artifact']).nullable().optional(),
    confidence: z.number().min(0).max(1).nullable().optional(),
  })
  .merge(runUsageStampSchema)
  .merge(runIntegrityStampSchema)
export type CompleteAgentRunInput = z.infer<typeof completeAgentRunSchema>

const failAgentRunSchema = z
  .object({
    runId: z.string().uuid(),
    errorMessage: z.string(),
  })
  .merge(runUsageStampSchema)
  .merge(runIntegrityStampSchema)
export type FailAgentRunInput = z.infer<typeof failAgentRunSchema>

const cancelAgentRunSchema = z
  .object({
    runId: z.string().uuid(),
    reason: z.string().optional(),
  })
  .merge(runUsageStampSchema)
export type CancelAgentRunInput = z.infer<typeof cancelAgentRunSchema>

/**
 * Apply the optional usage/cost stamps; absent (undefined) fields leave columns
 * untouched. The engine's micros cost becomes the run's `MoneyColumns` here, at
 * the command boundary, in the tenant's resolved currency.
 */
async function applyUsageStamp(
  run: AgentRun,
  input: z.infer<typeof runUsageStampSchema>,
  container: { resolve<T = unknown>(name: string): T },
): Promise<void> {
  if (input.inputTokens !== undefined) run.inputTokens = input.inputTokens
  if (input.outputTokens !== undefined) run.outputTokens = input.outputTokens
  if (input.costMinor !== undefined) run.costMinor = input.costMinor
  if (input.currency !== undefined) run.currency = input.currency
  if (input.costMicros !== undefined) {
    run.cost = await costMicrosToColumns(
      createCostCurrencyResolver(container),
      { tenantId: run.tenantId, organizationId: run.organizationId },
      input.costMicros,
      input.currency,
    )
  }
  if (input.pricingVersionId !== undefined) run.pricingVersionId = input.pricingVersionId
  if (input.usageDetail !== undefined) run.usageDetail = input.usageDetail
  if (input.costBreakdown !== undefined) run.costBreakdown = input.costBreakdown
}

export const createAgentRunCommand: CommandHandler<CreateAgentRunInput, { runId: string }> = {
  id: 'agent_orchestrator.runs.create',
  async execute(rawInput, ctx) {
    const input = createAgentRunSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const selfStampedId =
      input.stampExternalRunIdFromId && !input.externalRunId ? randomUUID() : null
    const run = em.create(AgentRun, {
      source: input.source ?? 'runtime',
      ...(selfStampedId ? { id: selfStampedId } : {}),
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      agentId: input.agentId,
      status: 'running' as AgentRunStatus,
      input: input.input,
      parentRunId: input.parentRunId ?? null,
      // Re-run lineage: only the top-level run of a trace-inspector re-run is
      // stamped; nested delegations carry parentRunId and skip it.
      rerunOfRunId: input.parentRunId ? null : getRerunOfRunId() ?? null,
      runtime: input.runtime ?? null,
      externalRunId: selfStampedId ?? input.externalRunId ?? null,
      model: input.model ?? null,
      workflowInstanceId: input.workflowInstanceId ?? null,
      stepId: input.stepId ?? null,
      invocationId: input.invocationId ?? null,
      agentType: input.agentType ?? null,
      agentVersion: input.agentVersion ?? null,
      invokerKind: input.invokerKind ?? null,
      invokerUserId: input.invokerUserId ?? null,
      invokerApiKeyId: input.invokerApiKeyId ?? null,
      invokerOwnerUserId: input.invokerOwnerUserId ?? null,
      principalId: input.principalId ?? null,
      principalUserId: input.principalUserId ?? null,
      onBehalfOfUserId: input.onBehalfOfUserId ?? null,
      entryPoint: input.entryPoint ?? null,
      channel: input.channel ?? null,
      correlationId: input.correlationId ?? null,
      definitionHash: input.definitionHash ?? null,
      captureLevel: input.captureLevel ?? null,
    })
    em.persist(run)
    await em.flush()
    await invalidateAgentRunCache(
      ctx.container,
      { id: run.id, tenantId: run.tenantId, organizationId: run.organizationId },
      'agent_orchestrator.runs.create',
    )

    await emitAgentOrchestratorEvent('agent_orchestrator.run.created', {
      id: run.id,
      agentId: run.agentId,
      tenantId: run.tenantId,
      organizationId: run.organizationId,
    }, { persistent: true, ...organizationEventScope(run) })

    return { runId: run.id }
  },
}

function requireRunScope(ctx: CommandRuntimeContext, action: string): { tenantId: string; organizationId: string } {
  const tenantId = ctx.auth?.tenantId
  const organizationId = ctx.selectedOrganizationId
  if (!tenantId || !organizationId) throw new Error(`[internal] agent run ${action} requires tenant and organization`)
  return { tenantId, organizationId }
}

/**
 * An external run is settled only by the caller holding the `running` claim. Once
 * another settler (the interrupted-settlement sweeper, a cancel) moved it to a
 * terminal status, a late `complete` / `fail` from a stalled process is a no-op.
 */
function isSettledExternalRun(run: AgentRun): boolean {
  return run.externalRunner != null && run.status !== AGENT_RUN_RUNNING_STATUS
}

export const completeAgentRunCommand: CommandHandler<CompleteAgentRunInput, { runId: string }> = {
  id: 'agent_orchestrator.runs.complete',
  async execute(rawInput, ctx) {
    const input = completeAgentRunSchema.parse(rawInput)
    const scope = requireRunScope(ctx, 'completion')
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const run = await findOneWithDecryption(em, AgentRun, { id: input.runId, ...scope }, undefined, scope)
    if (!run) throw new Error(`[internal] agent run not found: ${input.runId}`)
    if (isSettledExternalRun(run)) return { runId: run.id }
    run.status = input.status
    run.output = input.output ?? null
    run.resultKind = input.resultKind ?? null
    if (input.confidence !== undefined) run.confidence = input.confidence
    await applyUsageStamp(run, input, ctx.container)
    applyIntegrityStamp(run, input)
    // Forensic fact: stamped once at the terminal transition, never overwritten
    // (same flush as the status change — atomic per row).
    if (!run.completedAt) run.completedAt = new Date()
    run.updatedAt = new Date()
    await em.flush()
    await invalidateAgentRunCache(
      ctx.container,
      { id: run.id, tenantId: run.tenantId, organizationId: run.organizationId },
      'agent_orchestrator.runs.complete',
    )

    await emitAgentOrchestratorEvent('agent_orchestrator.run.completed', {
      id: run.id,
      agentId: run.agentId,
      status: run.status,
      resultKind: run.resultKind,
      tenantId: run.tenantId,
      organizationId: run.organizationId,
    }, { persistent: true })

    return { runId: run.id }
  },
}

export const failAgentRunCommand: CommandHandler<FailAgentRunInput, { runId: string }> = {
  id: 'agent_orchestrator.runs.fail',
  async execute(rawInput, ctx) {
    const input = failAgentRunSchema.parse(rawInput)
    const scope = requireRunScope(ctx, 'failure')
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const run = await findOneWithDecryption(em, AgentRun, { id: input.runId, ...scope }, undefined, scope)
    if (!run) throw new Error(`[internal] agent run not found: ${input.runId}`)
    if (isSettledExternalRun(run)) return { runId: run.id }
    run.status = 'error'
    run.errorMessage = input.errorMessage
    // Failed runs still consumed tokens — stamp usage/cost when supplied.
    await applyUsageStamp(run, input, ctx.container)
    applyIntegrityStamp(run, input)
    if (!run.completedAt) run.completedAt = new Date()
    run.updatedAt = new Date()
    await em.flush()
    await invalidateAgentRunCache(
      ctx.container,
      { id: run.id, tenantId: run.tenantId, organizationId: run.organizationId },
      'agent_orchestrator.runs.fail',
    )

    await emitAgentOrchestratorEvent('agent_orchestrator.run.completed', {
      id: run.id,
      agentId: run.agentId,
      status: run.status,
      errorMessage: run.errorMessage,
      tenantId: run.tenantId,
      organizationId: run.organizationId,
    }, { persistent: true })

    return { runId: run.id }
  },
}

const runScopeSchema = z.object({
  runId: z.string().uuid(),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
})

const waitExternalAgentRunSchema = runScopeSchema.extend({
  externalRunId: z.string().min(1).max(200),
  externalRunner: z.string().min(1).max(100),
  expiresAt: z.coerce.date(),
  state: externalRunStateSchema,
})
export type WaitExternalAgentRunInput = z.infer<typeof waitExternalAgentRunSchema>

/**
 * `running → waiting_external`: the external runner accepted the run. Stamps the
 * runtime-native id (trace-ingest key half), the runner key and the deadline
 * columns, and parks the settlement state in the run's `output`. Conditional on
 * `running`, so a run cancelled meanwhile stays put.
 */
export const waitExternalAgentRunCommand: CommandHandler<WaitExternalAgentRunInput, { runId: string; waiting: boolean }> = {
  id: 'agent_orchestrator.runs.wait_external',
  async execute(rawInput, ctx) {
    const input = waitExternalAgentRunSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const run = await em.findOne(AgentRun, { id: input.runId, tenantId: input.tenantId, organizationId: input.organizationId })
    if (!run) throw new Error(`[internal] agent run not found: ${input.runId}`)
    if (run.status !== 'running') return { runId: run.id, waiting: false }
    run.status = AGENT_RUN_WAITING_EXTERNAL_STATUS
    run.externalRunId = input.externalRunId
    run.externalRunner = input.externalRunner
    run.externalExpiresAt = input.expiresAt
    run.externalClaimedAt = null
    run.output = input.state
    run.updatedAt = new Date()
    await em.flush()
    await invalidateAgentRunCache(
      ctx.container,
      { id: run.id, tenantId: run.tenantId, organizationId: run.organizationId },
      'agent_orchestrator.runs.wait_external',
    )
    return { runId: run.id, waiting: true }
  },
}

const claimExternalAgentRunSchema = runScopeSchema.extend({
  /**
   * Recovery mode: re-claim a run whose settlement was interrupted — still
   * `running` with a claim older than this instant. Absent: the normal
   * `waiting_external → running` claim.
   */
  interruptedClaimBefore: z.coerce.date().optional(),
})
export type ClaimExternalAgentRunInput = z.infer<typeof claimExternalAgentRunSchema>

/**
 * Atomic claim of a waiting run for settlement: `waiting_external → running` in
 * one conditional UPDATE that stamps `external_claimed_at`. Exactly one of
 * concurrent `complete()` / `fail()` / sweeper / cancel calls wins; the others
 * see `claimed: false` and return the stored result. The winner then settles
 * through `runs.complete` / `runs.fail` / `runs.cancel`.
 *
 * With `interruptedClaimBefore` it instead re-claims an external run left
 * `running` by a settling process that died (claim older than the cutoff),
 * re-stamping the claim so concurrent sweepers recover it exactly once.
 */
export const claimExternalAgentRunCommand: CommandHandler<ClaimExternalAgentRunInput, { runId: string; claimed: boolean }> = {
  id: 'agent_orchestrator.runs.claim_external',
  async execute(rawInput, ctx) {
    const input = claimExternalAgentRunSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope = { id: input.runId, tenantId: input.tenantId, organizationId: input.organizationId }
    const now = new Date()
    const where: FilterQuery<AgentRun> = input.interruptedClaimBefore
      ? {
          ...scope,
          status: AGENT_RUN_RUNNING_STATUS,
          externalRunner: { $ne: null },
          externalClaimedAt: { $lt: input.interruptedClaimBefore },
        }
      : { ...scope, status: AGENT_RUN_WAITING_EXTERNAL_STATUS }
    const affected = await em.nativeUpdate(AgentRun, where, {
      status: AGENT_RUN_RUNNING_STATUS,
      externalClaimedAt: now,
      updatedAt: now,
    })
    return { runId: input.runId, claimed: affected > 0 }
  },
}

/** Terminal `cancelled` transition for a run the caller already claimed (status `running`). */
export const cancelAgentRunCommand: CommandHandler<CancelAgentRunInput, { runId: string; cancelled: boolean }> = {
  id: 'agent_orchestrator.runs.cancel',
  async execute(rawInput, ctx) {
    const input = cancelAgentRunSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const tenantId = ctx.auth?.tenantId
    const organizationId = ctx.selectedOrganizationId
    if (!tenantId || !organizationId) throw new Error('[internal] agent run cancellation requires tenant and organization')
    const scope = { tenantId, organizationId }
    const run = await findOneWithDecryption(em, AgentRun, { id: input.runId, ...scope }, undefined, scope)
    if (!run) throw new Error(`[internal] agent run not found: ${input.runId}`)
    if (run.status !== 'running' && run.status !== 'waiting_external') return { runId: run.id, cancelled: false }
    run.status = 'cancelled'
    if (input.reason !== undefined) run.errorMessage = input.reason
    // Cancelled runs may still have consumed tokens before aborting — stamp usage/cost when supplied.
    await applyUsageStamp(run, input, ctx.container)
    if (!run.completedAt) run.completedAt = new Date()
    run.updatedAt = new Date()
    await em.flush()
    await invalidateAgentRunCache(
      ctx.container,
      { id: run.id, tenantId: run.tenantId, organizationId: run.organizationId },
      'agent_orchestrator.runs.cancel',
    )

    await emitAgentOrchestratorEvent('agent_orchestrator.run.completed', {
      id: run.id,
      agentId: run.agentId,
      status: run.status,
      ...(run.errorMessage ? { errorMessage: run.errorMessage } : {}),
      tenantId: run.tenantId,
      organizationId: run.organizationId,
    }, { persistent: true })

    return { runId: run.id, cancelled: true }
  },
}

registerCommand(createAgentRunCommand)
registerCommand(completeAgentRunCommand)
registerCommand(failAgentRunCommand)
registerCommand(waitExternalAgentRunCommand)
registerCommand(claimExternalAgentRunCommand)
registerCommand(cancelAgentRunCommand)
