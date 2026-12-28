import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type {
  DeferredInvokeAgentResult,
  WorkflowDeferredAgentCompletion,
} from '@open-mercato/core/modules/workflows/lib/invoke-agent-deferred-completion'
import {
  AGENT_RUN_RUNNING_STATUS,
  AGENT_RUN_WAITING_EXTERNAL_STATUS,
  AgentGuardrailCheck,
  AgentProposal,
  AgentRun,
  type AgentRunStatus,
} from '../../data/entities'
import type { ClaimExternalAgentRunInput, ClaimExternalAgentRunResult } from '../../commands/runs'
import type { AgentSettledResult, GuardResults } from '../../data/validators'
import {
  deriveEnvelopeConfidence,
  listProposalOptionIds,
  proposalPayloadSource,
  selectProposalPayloadOption,
} from '../../data/proposalEnvelope'
import { emitAgentOrchestratorEvent } from '../../events'
import type { AgentRegistryEntry } from '../sdk/defineAgent'
import { resolveAgentRegistry } from '../sdk/agentRegistry'
import { GuardrailService, persistVerdict, GUARDRAIL_SET_VERSION } from '../guardrails/guardrailService'
import { readCheckRuleId } from '../guardrails/integrity/summary'
import { withAuditedCommand, withRuntimeAuditWrite } from '../identity/agentWriteScope'
import { evaluateRun } from '../eval/evalRuntimeService'
import type { DispositionCtx, DispositionOutcome, DispositionService } from '../disposition/dispositionService'
import {
  buildCommandContext,
  completeRun,
  failRun,
  shapeResult,
  withRunAuditCorrelation,
  type AgentRunCtx,
  type RunUsageStamp,
} from './persistence'
import { deriveRunConfidence } from './runConfidence'
import { AgentGuardrailBlockedError, AgentOutputInvalidError } from './errors'
import { readExternalRunState, type ExternalRunState } from './externalRunState'
import { getAgentRuntimeRunner, type ExternalRunRef } from './runnerRegistry'

const logger = createLogger('agent_orchestrator').child({ component: 'external-run-service' })

export const AGENT_EXTERNAL_RUN_SERVICE_DI_KEY = 'agentExternalRunService'
export const WORKFLOW_DEFERRED_AGENT_COMPLETION_DI_KEY = 'workflowDeferredAgentCompletion'
export const EXTERNAL_RUNTIME_LABEL = 'external'
export const EXTERNAL_TIMEOUT_CODE = 'external_timeout'
export const EXTERNAL_RUN_DELIVERY_FAILED_CODE = 'external_run_delivery_failed'
export const EXTERNAL_SETTLEMENT_INTERRUPTED_CODE = 'external_settlement_interrupted'
export const EXTERNAL_START_INTERRUPTED_CODE = 'external_start_interrupted'
export const EXTERNAL_RUN_NOT_WAITING_CODE = 'external_run_not_waiting'
export const EXTERNAL_RUN_SUPERSEDED_CODE = 'external_run_superseded'
/** How long a claimed external run may stay `running` before the sweeper treats its settlement as interrupted. */
export const EXTERNAL_SETTLEMENT_GRACE_MS = 5 * 60 * 1000
/** How long an external run may stay `running` without ever reaching `waiting_external` before the sweeper fails it. */
export const EXTERNAL_START_GRACE_MS = 10 * 60 * 1000
/** Provisional deadline stamped on an external run at creation; `runs.wait_external` replaces it with the runner's. */
export const EXTERNAL_START_DEADLINE_MS = 60 * 60 * 1000
/** A settled run's failed workflow delivery is retried by the sweeper no sooner than this after the last attempt. */
export const EXTERNAL_REDELIVERY_DELAY_MS = 60 * 1000

type ExternalRunHead = Pick<
  AgentRun,
  'id' | 'agentId' | 'tenantId' | 'organizationId' | 'externalRunner' | 'externalRunId'
>

const EXTERNAL_RUN_HEAD_FIELDS = [
  'id',
  'agentId',
  'tenantId',
  'organizationId',
  'externalRunner',
  'externalRunId',
] as const

export type AgentExternalRunSweepResult = {
  scanned: number
  expired: number
  interrupted: number
  /** Runs stuck `running` before ever reaching `waiting_external`, failed with `external_start_interrupted`. */
  startInterrupted: number
  /** Settled runs whose pending workflow delivery landed on this sweep. */
  redelivered: number
  failed: number
}

/** What the provider reports when the external run ends. */
export type AgentExternalRunCompletion = {
  /** `error` settles like `fail(errorCode)`. Default `ok`. */
  status?: 'ok' | 'error'
  /** Raw agent output, validated against the agent's result schema (as model output is). */
  output?: unknown
  /** Safe error code for `status: 'error'`; default `external_run_failed`. */
  errorCode?: string
  /** Optional usage/cost stamp, as the native runtime records it. */
  usage?: RunUsageStamp
}

export type AgentExternalRunWorkflowDelivery = 'delivered' | 'ignored' | 'not_applicable' | 'unavailable'

/** The run as it stands after the call. A call on a settled run returns the stored values unchanged. */
export type AgentExternalRunSettlement = {
  runId: string
  status: AgentRunStatus
  result: AgentSettledResult | null
  errorCode: string | null
  alreadySettled: boolean
  workflowDelivery: AgentExternalRunWorkflowDelivery
}

export type AgentExternalRunInfo = ExternalRunRef & {
  status: AgentRunStatus
  expiresAt: string | null
  workflowInstanceId: string | null
  stepId: string | null
  invocationId: string | null
}

export interface AgentExternalRunService {
  complete(runId: string, payload: AgentExternalRunCompletion): Promise<AgentExternalRunSettlement>
  fail(runId: string, code: string): Promise<AgentExternalRunSettlement>
  cancel(runId: string, reason: string): Promise<AgentExternalRunSettlement>
  progress(runId: string, data: Record<string, unknown>): Promise<void>
  findByExternalRunId(
    runtime: string,
    externalRunId: string,
    scope?: { tenantId: string; organizationId: string },
  ): Promise<AgentExternalRunInfo | null>
}

/**
 * Thrown by `complete()` / `fail()` for an external run that is still `running`
 * and unclaimed: its starter has not parked it in `waiting_external` yet (e.g. a
 * provider callback racing the start). Retry later: the run either parks, or
 * the sweeper fails it with `external_start_interrupted`.
 */
export class ExternalRunNotWaitingError extends Error {
  readonly code = EXTERNAL_RUN_NOT_WAITING_CODE
  readonly retryable = true
  constructor(readonly runId: string) {
    super(`[internal] ${EXTERNAL_RUN_NOT_WAITING_CODE}: run ${runId} has not reached waiting_external yet`)
    this.name = 'ExternalRunNotWaitingError'
  }
}

/**
 * Thrown after settlement when the workflows completion keeps failing; the run
 * is settled and stays marked `external_delivery_pending`, so the sweeper (or a
 * repeated call) redelivers it.
 */
export class ExternalRunDeliveryError extends Error {
  readonly code = EXTERNAL_RUN_DELIVERY_FAILED_CODE
  readonly retryable = true
  constructor(readonly runId: string, cause: unknown) {
    super(`[internal] ${EXTERNAL_RUN_DELIVERY_FAILED_CODE}: run ${runId} settled but the workflow step was not resumed`)
    this.name = 'ExternalRunDeliveryError'
    this.cause = cause
  }
}

const SAFE_CODE_PATTERN = /^[a-z][a-z0-9_.-]{0,99}$/

function safeCode(code: string | undefined, fallback: string): string {
  const trimmed = code?.trim()
  return trimmed && SAFE_CODE_PATTERN.test(trimmed) ? trimmed : fallback
}

const GUARDRAIL_BLOCKED_CODE = 'agent_guardrail_blocked'

function reportFailure(error: unknown, code: string, runId: string): void {
  logger.warn('external run settlement step failed', {
    runId,
    code,
    error: error instanceof Error ? error.message : String(error),
  })
  getTelemetryRuntime()?.reportError(error, { module: 'agent_orchestrator', code, attributes: { runId } })
}

function isRetryable(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { retryable?: unknown }).retryable === true
}

function settledResultOf(run: AgentRun): AgentSettledResult | null {
  if (run.status !== 'ok' || !run.output || typeof run.output !== 'object') return null
  const kind = (run.output as { kind?: unknown }).kind
  return kind === 'research' || kind === 'proposal' || kind === 'artifact' ? (run.output as AgentSettledResult) : null
}

function errorCodeOf(run: AgentRun): string | null {
  if (run.status !== 'error' && run.status !== 'cancelled') return null
  const token = run.errorMessage?.trim().split(/[:\s]/)[0]
  return token && SAFE_CODE_PATTERN.test(token) ? token : run.status === 'cancelled' ? 'cancelled' : 'agent_run_failed'
}

type SettleOutcome =
  | { status: 'ok'; result: AgentSettledResult; guardResults: GuardResults }
  | { status: 'error'; errorCode: string; error: AgentOutputInvalidError }
  /** The settling write did not apply: another settler holds (or finished) the run. Nothing else ran. */
  | { status: 'superseded' }

function isStartingExternalRun(run: Pick<AgentRun, 'status' | 'externalRunner' | 'externalClaimedAt'>): boolean {
  return run.status === AGENT_RUN_RUNNING_STATUS && !!run.externalRunner && !run.externalClaimedAt
}

function isHeldBy(run: Pick<AgentRun, 'externalClaimedAt'>, claimToken: string | null): boolean {
  const claimedAt = run.externalClaimedAt ? run.externalClaimedAt.toISOString() : null
  return claimedAt === claimToken
}

type SettleDeps = { container: AwilixContainer; commandBus: CommandBus }

function commandContextFor(
  container: AwilixContainer,
  run: Pick<AgentRun, 'id' | 'tenantId' | 'organizationId' | 'agentId' | 'workflowInstanceId'>,
  state: ExternalRunState | null,
): { ctx: AgentRunCtx; commandCtx: CommandRuntimeContext } {
  const ctx: AgentRunCtx = {
    tenantId: run.tenantId,
    organizationId: run.organizationId,
    userId: state?.external.userId ?? '',
    ...(run.workflowInstanceId ? { workflowInstanceId: run.workflowInstanceId } : {}),
    ...(state?.external.runAs
      ? { runAs: { agentUserId: state.external.runAs.agentUserId, onBehalfOfUserId: state.external.runAs.onBehalfOfUserId ?? null } }
      : {}),
  }
  const commandCtx = withRunAuditCorrelation(buildCommandContext(container, ctx), ctx, run.id, { agentId: run.agentId })
  return { ctx, commandCtx }
}

/**
 * Settles a run the caller holds in `running` (freshly started, or claimed from
 * `waiting_external`): output schema + output guardrails, the terminal run
 * transition together with the proposal row of a proposal agent (one write, so
 * a run never settles `ok` without its proposal: a failed or interrupted write
 * leaves the run held in `running` for the error path or the sweeper), and the
 * inline deterministic evals. Shared by the synchronous `completed` start path and by
 * `complete()`. Every settling write presents `claimToken` (null for the
 * unclaimed start path); when it does not apply the outcome is `superseded`
 * and no proposal, eval or delivery follows.
 */
export async function settleExternalRunOutput(
  deps: SettleDeps,
  run: Pick<AgentRun, 'id' | 'tenantId' | 'organizationId' | 'agentId' | 'workflowInstanceId' | 'stepId' | 'source'>,
  entry: AgentRegistryEntry,
  state: ExternalRunState | null,
  output: unknown,
  usage: RunUsageStamp = {},
  claimToken: string | null = null,
): Promise<SettleOutcome> {
  const { commandCtx } = commandContextFor(deps.container, run, state)
  const guardrailService = new GuardrailService(deps.container)
  const verdict = await guardrailService.checkOutput({
    capability: entry.id,
    schema: entry.schema,
    output,
    allowedTools: entry.tools,
  })
  const guardEm = (deps.container.resolve('em') as EntityManager).fork()
  const guardScope = { tenantId: run.tenantId, organizationId: run.organizationId, agentRunId: run.id }
  const parsed = entry.schema.safeParse(output)
  if (!parsed.success || verdict.result === 'block') {
    await persistVerdict({ em: guardEm }, guardScope, { verdict, capability: entry.id, phase: 'output', proposalId: null })
    const detail = parsed.success ? 'guardrail block' : parsed.error.message
    const blocked = verdict.blockedReason
    const failureCode = blocked ? GUARDRAIL_BLOCKED_CODE : 'agent_output_invalid'
    const failed = await failRun(deps.commandBus, commandCtx, {
      runId: run.id,
      errorMessage: `${failureCode}: ${detail}`,
      externalClaimToken: claimToken,
      ...usage,
    })
    if (!failed) return { status: 'superseded' }
    if (blocked) {
      const blockingCheck = verdict.checks.find((check) => check.result === 'block')
      const error = new AgentGuardrailBlockedError(entry.id, detail, {
        phase: blocked.phase,
        kind: blocked.kind,
        guardrailSetVersion: blockingCheck?.guardrailSetVersion ?? GUARDRAIL_SET_VERSION,
        ruleId: readCheckRuleId(blockingCheck?.evidence),
      })
      return { status: 'error', errorCode: error.code, error }
    }
    const error = new AgentOutputInvalidError(entry.id, detail)
    return { status: 'error', errorCode: error.code, error }
  }

  const guardResults = await persistVerdict({ em: guardEm }, guardScope, {
    verdict,
    capability: entry.id,
    phase: 'output',
    proposalId: null,
  })
  const shaped = shapeResult(entry.resultKind, parsed.data, entry.id)
  if (shaped.kind === 'pending') throw new Error('[internal] external run settled with a pending result')
  const completed = await completeRun(deps.commandBus, commandCtx, {
    runId: run.id,
    output: shaped,
    resultKind: entry.resultKind,
    confidence: deriveRunConfidence(shaped),
    externalClaimToken: claimToken,
    ...(shaped.kind === 'proposal'
      ? {
          proposal: {
            source: run.source,
            tenantId: run.tenantId,
            organizationId: run.organizationId,
            agentId: entry.id,
            runId: run.id,
            payload: shaped.proposal,
            confidence: deriveEnvelopeConfidence(shaped.proposal),
            workflowInstanceId: run.workflowInstanceId ?? null,
            stepId: run.stepId ?? null,
            guardResults,
          },
        }
      : {}),
    ...usage,
  })
  if (!completed) return { status: 'superseded' }
  try {
    const evalEm = (deps.container.resolve('em') as EntityManager).fork()
    await withRuntimeAuditWrite(() =>
      evaluateRun(evalEm, { tenantId: run.tenantId, organizationId: run.organizationId }, run.id),
    )
  } catch (error) {
    reportFailure(error, 'agent_orchestrator.external_run_inline_eval_failed', run.id)
  }
  return { status: 'ok', result: shaped, guardResults }
}

function proposalOutcomeFromDisposition(proposal: AgentProposal): DeferredInvokeAgentResult {
  if (proposal.disposition === 'none_proposed') {
    return { kind: 'none_proposed', proposalId: proposal.id, payload: proposal.payload }
  }
  if (proposal.disposition === 'auto_approved') {
    const selectedOptionId = proposal.selectedOptionId ?? undefined
    let payload: unknown
    if (selectedOptionId) {
      payload = selectProposalPayloadOption(proposal.payload, selectedOptionId, proposal.agentId)
    } else if (listProposalOptionIds(proposal.payload).length > 1) {
      // Fail closed on an ambiguous multi-option row missing selectedOptionId so
      // an unapproved options[0] cannot execute on redelivery.
      const source = proposalPayloadSource(proposal.payload)
      payload = source.kind === 'record' ? { ...source.record, options: [] } : { options: [] }
    } else {
      payload = proposal.payload
    }
    return {
      kind: 'auto_approved',
      proposalId: proposal.id,
      ...(selectedOptionId ? { selectedOptionId } : {}),
      payload,
    }
  }
  return { kind: 'user_task', proposalId: proposal.id }
}

function deferredResultOfDisposition(disposed: DispositionOutcome, proposal: AgentProposal): DeferredInvokeAgentResult {
  if (disposed.kind === 'auto_approved') {
    return {
      kind: 'auto_approved',
      proposalId: disposed.proposalId,
      selectedOptionId: disposed.selectedOptionId,
      payload: selectProposalPayloadOption(proposal.payload, disposed.selectedOptionId, proposal.agentId),
    }
  }
  if (disposed.kind === 'none_proposed') return { kind: 'none_proposed', proposalId: disposed.proposalId, payload: proposal.payload }
  return { kind: 'user_task', proposalId: disposed.proposalId }
}

export class AgentExternalRunServiceImpl implements AgentExternalRunService {
  private readonly container: AwilixContainer

  constructor(container: AwilixContainer) {
    this.container = container
  }

  private get commandBus(): CommandBus {
    return this.container.resolve('commandBus') as CommandBus
  }

  private fork(): EntityManager {
    return (this.container.resolve('em') as EntityManager).fork()
  }

  private async loadRun(runId: string): Promise<AgentRun | null> {
    const em = this.fork()
    const head = await em.findOne(AgentRun, { id: runId }, { fields: ['id', 'tenantId', 'organizationId'] })
    if (!head) return null
    const scope = { tenantId: head.tenantId, organizationId: head.organizationId }
    return findOneWithDecryption(this.fork(), AgentRun, { id: runId, ...scope }, undefined, scope)
  }

  /** Claims the run for settlement; returns the claim token, or null when another settler won. */
  private async claim(
    run: AgentRun,
    recovery: Pick<ClaimExternalAgentRunInput, 'interruptedClaimBefore' | 'unclaimedCreatedBefore'> = {},
  ): Promise<string | null> {
    const { result } = await withAuditedCommand(() =>
      this.commandBus.execute<ClaimExternalAgentRunInput, ClaimExternalAgentRunResult>(
        'agent_orchestrator.runs.claim_external',
        {
          input: {
            runId: run.id,
            tenantId: run.tenantId,
            organizationId: run.organizationId,
            ...(recovery.interruptedClaimBefore ? { interruptedClaimBefore: recovery.interruptedClaimBefore } : {}),
            ...(recovery.unclaimedCreatedBefore ? { unclaimedCreatedBefore: recovery.unclaimedCreatedBefore } : {}),
          },
          ctx: commandContextFor(this.container, run, null).commandCtx,
        },
      ),
    )
    return result.claimed ? result.claimToken : null
  }

  /** An external run still `running` and never claimed has not been parked by its starter yet. */
  private assertWaitable(run: AgentRun): void {
    if (isStartingExternalRun(run)) {
      throw new ExternalRunNotWaitingError(run.id)
    }
  }

  private settlementOf(
    run: AgentRun,
    alreadySettled: boolean,
    workflowDelivery: AgentExternalRunWorkflowDelivery,
  ): AgentExternalRunSettlement {
    return {
      runId: run.id,
      status: run.status,
      result: settledResultOf(run),
      errorCode: errorCodeOf(run),
      alreadySettled,
      workflowDelivery,
    }
  }

  private async entryFor(
    run: Pick<AgentRun, 'agentId' | 'tenantId' | 'organizationId'>,
  ): Promise<AgentRegistryEntry | undefined> {
    const agentRegistry = resolveAgentRegistry(this.container)
    return agentRegistry.get(run.agentId, {
      tenantId: run.tenantId,
      organizationId: run.organizationId,
    })
  }

  private async externalRefFor(run: ExternalRunHead): Promise<ExternalRunRef | null> {
    const runner = run.externalRunner ?? (await this.entryFor(run))?.externalRunner
    if (!runner || !run.externalRunId) return null
    return {
      runId: run.id,
      agentId: run.agentId,
      tenantId: run.tenantId,
      organizationId: run.organizationId,
      externalRunner: runner,
      externalRunId: run.externalRunId,
    }
  }

  /**
   * The deferred workflow outcome of a settled run, derived from what is stored —
   * so a redelivery never disposes a proposal twice. Null for a cancelled run:
   * the workflow that waited on it is gone.
   */
  async describeWorkflowResult(run: AgentRun): Promise<DeferredInvokeAgentResult | null> {
    if (run.status === 'cancelled' || run.status === 'running' || run.status === AGENT_RUN_WAITING_EXTERNAL_STATUS) return null
    if (run.status === 'error') {
      const code = errorCodeOf(run) ?? 'agent_run_failed'
      if (code === GUARDRAIL_BLOCKED_CODE) return (await this.storedGuardrailBlock(run)) ?? { kind: 'error', code }
      return { kind: 'error', code }
    }
    const result = settledResultOf(run)
    if (!result) return { kind: 'error', code: 'agent_run_failed' }
    if (result.kind === 'research') return { kind: 'research', data: result.data }
    if (result.kind === 'artifact') {
      return { kind: 'artifact', artifacts: result.artifacts, ...(result.summary ? { summary: result.summary } : {}) }
    }
    const proposal = await findOneWithDecryption(
      this.fork(),
      AgentProposal,
      {
        runId: run.id,
        tenantId: run.tenantId,
        organizationId: run.organizationId,
      },
      undefined,
      { tenantId: run.tenantId, organizationId: run.organizationId },
    )
    if (!proposal) return { kind: 'error', code: 'agent_proposal_missing' }
    return proposalOutcomeFromDisposition(proposal)
  }

  /**
   * Rebuilds the `guardrail_blocked` outcome of an output-guardrail failure from the persisted
   * blocking check, so a redelivery routes the workflow exactly like the first delivery did.
   */
  private async storedGuardrailBlock(run: AgentRun): Promise<DeferredInvokeAgentResult | null> {
    const check = await this.fork().findOne(
      AgentGuardrailCheck,
      { agentRunId: run.id, tenantId: run.tenantId, organizationId: run.organizationId, phase: 'output', result: 'block' },
      { orderBy: { createdAt: 'desc' } },
    )
    if (!check) return null
    return {
      kind: 'guardrail_blocked',
      evidenceRef: {
        phase: check.phase,
        kind: check.kind,
        guardrailSetVersion: check.guardrailSetVersion,
        ruleId: check.ruleId ?? readCheckRuleId(check.evidence),
        agentRunId: run.id,
      },
    }
  }

  /**
   * Resumes the workflow step with `result` and clears the run's
   * `external_delivery_pending` marker once the completion landed, was ignored,
   * or does not apply. A failed delivery leaves the marker for the sweeper.
   */
  private async deliver(run: AgentRun, result: DeferredInvokeAgentResult | null): Promise<AgentExternalRunWorkflowDelivery> {
    const delivery = await this.deliverOnce(run, result)
    if (run.externalDeliveryPending) await this.clearDeliveryPending(run)
    return delivery
  }

  private async clearDeliveryPending(run: AgentRun): Promise<void> {
    try {
      await this.fork().nativeUpdate(AgentRun, { id: run.id, externalDeliveryPending: true }, { externalDeliveryPending: false })
      run.externalDeliveryPending = false
    } catch (error) {
      reportFailure(error, 'agent_orchestrator.external_run_delivery_mark_failed', run.id)
    }
  }

  /** Sends the workflow outcome derived from the stored run, never one computed by a settler whose write did not land. */
  private async deliverStored(run: AgentRun): Promise<AgentExternalRunWorkflowDelivery> {
    return this.deliver(run, await this.describeWorkflowResult(run))
  }

  private async deliverOnce(run: AgentRun, result: DeferredInvokeAgentResult | null): Promise<AgentExternalRunWorkflowDelivery> {
    if (!result || !run.workflowInstanceId || !run.invocationId) return 'not_applicable'
    let completion: WorkflowDeferredAgentCompletion | null = null
    try {
      completion = this.container.resolve<WorkflowDeferredAgentCompletion | null>(
        WORKFLOW_DEFERRED_AGENT_COMPLETION_DI_KEY,
        { allowUnregistered: true },
      ) ?? null
    } catch {
      completion = null
    }
    if (!completion) return 'unavailable'
    const input = {
      tenantId: run.tenantId,
      organizationId: run.organizationId,
      workflowInstanceId: run.workflowInstanceId,
      invocationId: run.invocationId,
      runId: run.id,
      result,
    }
    let lastError: unknown = null
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const outcome = await completion.complete(input)
        return outcome.status === 'ignored' ? 'ignored' : 'delivered'
      } catch (error) {
        lastError = error
        if (!isRetryable(error)) break
      }
    }
    reportFailure(lastError, 'agent_orchestrator.external_run_delivery_failed', run.id)
    throw new ExternalRunDeliveryError(run.id, lastError)
  }

  private async deferredResultAfterSettle(
    run: AgentRun,
    state: ExternalRunState | null,
    outcome: SettleOutcome,
  ): Promise<DeferredInvokeAgentResult | null> {
    if (!run.workflowInstanceId || !run.invocationId) return null
    if (outcome.status === 'superseded') return null
    if (outcome.status === 'error') {
      if (outcome.error instanceof AgentGuardrailBlockedError) {
        return {
          kind: 'guardrail_blocked',
          evidenceRef: {
            phase: outcome.error.phase,
            kind: outcome.error.kind,
            guardrailSetVersion: outcome.error.guardrailSetVersion,
            ruleId: outcome.error.ruleId,
            agentRunId: run.id,
          },
        }
      }
      return { kind: 'error', code: outcome.errorCode }
    }
    const result = outcome.result
    if (result.kind !== 'proposal') return this.describeWorkflowResult(run)
    const disposition = state?.external.disposition
    const proposal = await findOneWithDecryption(
      this.fork(),
      AgentProposal,
      {
        runId: run.id,
        tenantId: run.tenantId,
        organizationId: run.organizationId,
      },
      undefined,
      { tenantId: run.tenantId, organizationId: run.organizationId },
    )
    if (!proposal) return { kind: 'error', code: 'agent_proposal_missing' }
    if (!disposition || !run.stepId) return proposalOutcomeFromDisposition(proposal)
    return this.disposeOrAskHuman(run, proposal, disposition.onResult, {
      tenantId: run.tenantId,
      organizationId: run.organizationId,
      ...(state?.external.userId ? { userId: state.external.userId } : {}),
      workflowInstanceId: run.workflowInstanceId,
      stepId: run.stepId,
      ...(disposition.review ? { review: disposition.review } : {}),
    })
  }

  /**
   * Disposes the settled proposal. The run is already committed `ok` with its proposal, and every
   * redelivery derives the outcome from the stored proposal, so a failed disposition must not leave
   * a `pending` proposal without its review task: it falls back to raising that task for a human.
   */
  private async disposeOrAskHuman(
    run: AgentRun,
    proposal: AgentProposal,
    onResult: Parameters<DispositionService['dispose']>[1],
    ctx: DispositionCtx,
  ): Promise<DeferredInvokeAgentResult> {
    const dispositionService = this.container.resolve('dispositionService') as DispositionService
    try {
      return deferredResultOfDisposition(await dispositionService.dispose(proposal, onResult, ctx), proposal)
    } catch (error) {
      reportFailure(error, 'agent_orchestrator.external_run_disposition_failed', run.id)
      const current = await findOneWithDecryption(
        this.fork(),
        AgentProposal,
        {
          id: proposal.id,
          tenantId: run.tenantId,
          organizationId: run.organizationId,
        },
        undefined,
        { tenantId: run.tenantId, organizationId: run.organizationId },
      )
      if (current && (current.disposition !== 'pending' || current.userTaskId)) return proposalOutcomeFromDisposition(current)
      const target = current ?? proposal
      return deferredResultOfDisposition(await dispositionService.dispose(target, { alwaysAsk: true }, ctx), target)
    }
  }

  private async reload(run: AgentRun): Promise<AgentRun> {
    return (await this.loadRun(run.id)) ?? run
  }

  private async redeliverSettled(run: AgentRun): Promise<AgentExternalRunSettlement> {
    return this.settlementOf(run, true, await this.deliverStored(run))
  }

  async complete(runId: string, payload: AgentExternalRunCompletion): Promise<AgentExternalRunSettlement> {
    if (payload.status === 'error') return this.failWithUsage(runId, safeCode(payload.errorCode, 'external_run_failed'), payload.usage)
    const run = await this.loadRun(runId)
    if (!run) throw new Error(`[internal] agent run not found: ${runId}`)
    this.assertWaitable(run)
    if (run.status !== AGENT_RUN_WAITING_EXTERNAL_STATUS) return this.redeliverSettled(run)
    const state = readExternalRunState(run.output)
    const claimToken = await this.claim(run)
    if (!claimToken) return this.redeliverSettled(await this.reload(run))

    const entry = await this.entryFor(run)
    let outcome: SettleOutcome
    try {
      if (!entry) throw new Error(`[internal] agent "${run.agentId}" is no longer registered`)
      outcome = await settleExternalRunOutput(
        { container: this.container, commandBus: this.commandBus },
        run,
        entry,
        state,
        payload.output,
        payload.usage ?? {},
        claimToken,
      )
    } catch (error) {
      reportFailure(error, 'agent_orchestrator.external_run_settle_failed', run.id)
      await this.settleFailed(run, state, 'external_run_settle_failed', claimToken, payload.usage)
      const failed = await this.reload(run)
      if (!isHeldBy(failed, claimToken)) return this.settlementOf(failed, true, 'not_applicable')
      return this.settlementOf(failed, false, await this.deliverStored(failed))
    }
    const settled = await this.reload(run)
    if (outcome.status === 'superseded') return this.settlementOf(settled, true, 'not_applicable')
    const deferred = await this.deferredResultAfterSettle(settled, state, outcome)
    return this.settlementOf(settled, false, await this.deliver(settled, deferred))
  }

  async fail(runId: string, code: string): Promise<AgentExternalRunSettlement> {
    return this.failWithUsage(runId, safeCode(code, 'external_run_failed'))
  }

  /** `runs.fail` under the caller's claim; false when the write did not apply (the claim was superseded). */
  private async settleFailed(
    run: AgentRun,
    state: ExternalRunState | null,
    code: string,
    claimToken: string | null,
    usage?: RunUsageStamp,
  ): Promise<boolean> {
    const { commandCtx } = commandContextFor(this.container, run, state)
    return failRun(this.commandBus, commandCtx, {
      runId: run.id,
      errorMessage: code,
      externalClaimToken: claimToken,
      ...(usage ?? {}),
    })
  }

  private async failWithUsage(runId: string, code: string, usage?: RunUsageStamp): Promise<AgentExternalRunSettlement> {
    const run = await this.loadRun(runId)
    if (!run) throw new Error(`[internal] agent run not found: ${runId}`)
    this.assertWaitable(run)
    if (run.status !== AGENT_RUN_WAITING_EXTERNAL_STATUS) return this.redeliverSettled(run)
    const state = readExternalRunState(run.output)
    const claimToken = await this.claim(run)
    if (!claimToken) return this.redeliverSettled(await this.reload(run))
    const applied = await this.settleFailed(run, state, code, claimToken, usage)
    const failed = await this.reload(run)
    if (!applied) return this.settlementOf(failed, true, 'not_applicable')
    return this.settlementOf(failed, false, await this.deliverStored(failed))
  }

  /**
   * Cancels a parked run (claim, `runs.cancel`, then `runner.cancel()`) or a run
   * still starting (`running`, never claimed): the latter is cancelled in place
   * by a conditional write, so its starter's later `runs.wait_external` no
   * longer applies and the starter stops the call it opened at the runner.
   */
  async cancel(runId: string, reason: string): Promise<AgentExternalRunSettlement> {
    const run = await this.loadRun(runId)
    if (!run) throw new Error(`[internal] agent run not found: ${runId}`)
    const code = safeCode(reason, 'cancelled')
    if (isStartingExternalRun(run)) {
      if (await this.cancelCommand(run, code, null)) {
        return this.settlementOf(await this.reload(run), false, 'not_applicable')
      }
      return this.cancelWaiting(await this.reload(run), code)
    }
    return this.cancelWaiting(run, code)
  }

  private async cancelWaiting(run: AgentRun, code: string): Promise<AgentExternalRunSettlement> {
    if (run.status !== AGENT_RUN_WAITING_EXTERNAL_STATUS) return this.settlementOf(run, true, 'not_applicable')
    const claimToken = await this.claim(run)
    if (!claimToken) return this.settlementOf(await this.reload(run), true, 'not_applicable')
    if (!(await this.cancelCommand(run, code, claimToken))) {
      return this.settlementOf(await this.reload(run), true, 'not_applicable')
    }
    await this.cancelRemote(run, code)
    return this.settlementOf(await this.reload(run), false, 'not_applicable')
  }

  private async cancelCommand(run: AgentRun, code: string, claimToken: string | null): Promise<boolean> {
    const { result } = await withAuditedCommand(() =>
      this.commandBus.execute<Record<string, unknown>, { runId: string; cancelled: boolean }>(
        'agent_orchestrator.runs.cancel',
        {
          input: { runId: run.id, reason: code, externalClaimToken: claimToken },
          ctx: commandContextFor(this.container, run, readExternalRunState(run.output)).commandCtx,
        },
      ),
    )
    return result?.cancelled === true
  }

  /** Best-effort `runner.cancel()`: the run is already terminal in AO whatever the provider answers. */
  async cancelRemote(run: ExternalRunHead, reason: string): Promise<void> {
    const ref = await this.externalRefFor(run)
    if (!ref) return
    const runner = getAgentRuntimeRunner(ref.externalRunner)
    if (!runner?.cancel) return
    try {
      await runner.cancel(ref, reason)
    } catch (error) {
      reportFailure(error, 'agent_orchestrator.external_run_cancel_failed', run.id)
    }
  }

  async progress(runId: string, data: Record<string, unknown>): Promise<void> {
    const em = this.fork()
    const run = await em.findOne(
      AgentRun,
      { id: runId },
      { fields: ['id', 'agentId', 'tenantId', 'organizationId', 'status'] },
    )
    if (!run || (run.status !== AGENT_RUN_WAITING_EXTERNAL_STATUS && run.status !== 'running')) return
    await emitAgentOrchestratorEvent('agent_orchestrator.run.progress', {
      ...data,
      id: run.id,
      runId: run.id,
      agentId: run.agentId,
      tenantId: run.tenantId,
      organizationId: run.organizationId,
      external: true,
    })
  }

  async findByExternalRunId(
    runtime: string,
    externalRunId: string,
    scope?: { tenantId: string; organizationId: string },
  ): Promise<AgentExternalRunInfo | null> {
    if (!externalRunId) return null
    const em = this.fork()
    const run = await em.findOne(
      AgentRun,
      { runtime: EXTERNAL_RUNTIME_LABEL, externalRunId, ...(scope ?? {}) },
      {
        fields: [
          ...EXTERNAL_RUN_HEAD_FIELDS,
          'status',
          'externalExpiresAt',
          'workflowInstanceId',
          'stepId',
          'invocationId',
        ],
      },
    )
    if (!run) return null
    const ref = await this.externalRefFor(run)
    if (!ref) return null
    if (runtime !== EXTERNAL_RUNTIME_LABEL && runtime !== ref.externalRunner) return null
    return {
      ...ref,
      status: run.status,
      expiresAt: run.externalExpiresAt ? run.externalExpiresAt.toISOString() : null,
      workflowInstanceId: run.workflowInstanceId ?? null,
      stepId: run.stepId ?? null,
      invocationId: run.invocationId ?? null,
    }
  }

  /**
   * Sweep (worker `agent-external-run-expiry`), system-wide, every leg filtered
   * in SQL on plain columns (indexes `agent_runs_external_sweep_idx`,
   * `agent_runs_external_delivery_idx`) and capped at `batchSize` each:
   * - expiry: a `waiting_external` run past `external_expires_at` fails with
   *   `external_timeout`, then its runner is asked to cancel;
   * - interrupted settlement: an external run still `running` longer than
   *   `graceMs` after its settlement claim lost the settling process; it fails
   *   with `external_settlement_interrupted`;
   * - interrupted start: an external run still `running` and never claimed
   *   longer than `startGraceMs` after creation never reached
   *   `waiting_external`; it fails with `external_start_interrupted`;
   * - redelivery: a settled run still marked `external_delivery_pending` (its
   *   workflow delivery failed) is delivered again, oldest attempt first.
   * Each failure settles through the run commands under a claim token and
   * resumes a waiting workflow step.
   */
  async sweepExpired(
    now: Date = new Date(),
    batchSize = 200,
    graceMs = EXTERNAL_SETTLEMENT_GRACE_MS,
    startGraceMs = EXTERNAL_START_GRACE_MS,
  ): Promise<AgentExternalRunSweepResult> {
    const expiredHeads: ExternalRunHead[] = await this.fork().find(
      AgentRun,
      {
        status: AGENT_RUN_WAITING_EXTERNAL_STATUS,
        externalRunner: { $ne: null },
        externalExpiresAt: { $lt: now },
      },
      { fields: [...EXTERNAL_RUN_HEAD_FIELDS], orderBy: { externalExpiresAt: 'asc' }, limit: batchSize },
    )
    let expired = 0
    let failed = 0
    for (const head of expiredHeads) {
      try {
        const settlement = await this.fail(head.id, EXTERNAL_TIMEOUT_CODE).catch((error: unknown) => {
          if (error instanceof ExternalRunDeliveryError) return null
          throw error
        })
        if (settlement && settlement.alreadySettled) continue
        expired += 1
        await this.cancelRemote(head, EXTERNAL_TIMEOUT_CODE)
      } catch (error) {
        failed += 1
        reportFailure(error, 'agent_orchestrator.external_run_expiry_failed', head.id)
      }
    }

    const claimedBefore = new Date(now.getTime() - graceMs)
    const interruptedHeads: ExternalRunHead[] = await this.fork().find(
      AgentRun,
      {
        status: AGENT_RUN_RUNNING_STATUS,
        externalRunner: { $ne: null },
        externalClaimedAt: { $lt: claimedBefore },
      },
      { fields: [...EXTERNAL_RUN_HEAD_FIELDS], orderBy: { externalClaimedAt: 'asc' }, limit: batchSize },
    )
    let interrupted = 0
    for (const head of interruptedHeads) {
      try {
        if (await this.failInterruptedSettlement(head.id, claimedBefore)) interrupted += 1
      } catch (error) {
        failed += 1
        reportFailure(error, 'agent_orchestrator.external_run_recovery_failed', head.id)
      }
    }

    const createdBefore = new Date(now.getTime() - startGraceMs)
    const startHeads: ExternalRunHead[] = await this.fork().find(
      AgentRun,
      {
        status: AGENT_RUN_RUNNING_STATUS,
        externalRunner: { $ne: null },
        externalClaimedAt: null,
        createdAt: { $lt: createdBefore },
      },
      { fields: [...EXTERNAL_RUN_HEAD_FIELDS], orderBy: { createdAt: 'asc' }, limit: batchSize },
    )
    let startInterrupted = 0
    for (const head of startHeads) {
      try {
        if (await this.failInterruptedStart(head.id, createdBefore)) startInterrupted += 1
      } catch (error) {
        failed += 1
        reportFailure(error, 'agent_orchestrator.external_run_start_recovery_failed', head.id)
      }
    }

    const attemptedBefore = new Date(now.getTime() - EXTERNAL_REDELIVERY_DELAY_MS)
    const pendingHeads: Array<Pick<AgentRun, 'id'>> = await this.fork().find(
      AgentRun,
      { externalDeliveryPending: true, updatedAt: { $lt: attemptedBefore } },
      { fields: ['id'], orderBy: { updatedAt: 'asc' }, limit: batchSize },
    )
    let redelivered = 0
    for (const head of pendingHeads) {
      try {
        if (await this.redeliverPending(head.id)) redelivered += 1
      } catch (error) {
        failed += 1
        reportFailure(error, 'agent_orchestrator.external_run_redelivery_failed', head.id)
      }
    }

    return {
      scanned: expiredHeads.length + interruptedHeads.length + startHeads.length + pendingHeads.length,
      expired,
      interrupted,
      startInterrupted,
      redelivered,
      failed,
    }
  }

  /**
   * Retries the workflow delivery of a settled run still marked
   * `external_delivery_pending`. On a repeated failure the attempt time is
   * bumped so the next sweep moves on to older runs first; the marker stays.
   */
  async redeliverPending(runId: string): Promise<boolean> {
    const run = await this.loadRun(runId)
    if (!run || !run.externalDeliveryPending) return false
    if (run.status === AGENT_RUN_RUNNING_STATUS || run.status === AGENT_RUN_WAITING_EXTERNAL_STATUS) return false
    try {
      const delivery = await this.deliverStored(run)
      return delivery === 'delivered' || delivery === 'ignored'
    } catch (error) {
      await this.fork().nativeUpdate(AgentRun, { id: run.id, externalDeliveryPending: true }, { updatedAt: new Date() })
      throw error
    }
  }

  /**
   * Fails an external run whose settlement claim is older than `claimedBefore`
   * and that is still `running` (its settling process died), then resumes the
   * waiting workflow step down its error route. The re-claim is atomic, so
   * concurrent sweepers recover a run once; the stalled settler's own write no
   * longer matches its claim token. False when the run moved on.
   */
  async failInterruptedSettlement(runId: string, claimedBefore: Date): Promise<boolean> {
    return this.recoverStuckRun(runId, { interruptedClaimBefore: claimedBefore }, EXTERNAL_SETTLEMENT_INTERRUPTED_CODE)
  }

  /**
   * Fails an external run that is still `running` and was never claimed (created
   * before `createdBefore` but never parked in `waiting_external`: its starting
   * process died or hung) with `external_start_interrupted`, and resumes the
   * waiting workflow step. A late park/settle by the original process no longer
   * applies. False when the run moved on.
   */
  async failInterruptedStart(runId: string, createdBefore: Date): Promise<boolean> {
    return this.recoverStuckRun(runId, { unclaimedCreatedBefore: createdBefore }, EXTERNAL_START_INTERRUPTED_CODE)
  }

  private async recoverStuckRun(
    runId: string,
    recovery: Pick<ClaimExternalAgentRunInput, 'interruptedClaimBefore' | 'unclaimedCreatedBefore'>,
    code: string,
  ): Promise<boolean> {
    const run = await this.loadRun(runId)
    if (!run || run.status !== AGENT_RUN_RUNNING_STATUS || !run.externalRunner) return false
    const claimToken = await this.claim(run, recovery)
    if (!claimToken) return false
    if (!(await this.settleFailed(run, readExternalRunState(run.output), code, claimToken))) return false
    const failed = await this.reload(run)
    try {
      await this.deliverStored(failed)
    } catch (error) {
      if (!(error instanceof ExternalRunDeliveryError)) throw error
    }
    await this.cancelRemote(run, code)
    return true
  }

  /**
   * Cancels every external run of a cancelled workflow instance that is parked
   * in `waiting_external` or still starting (`running`, never claimed). A run
   * already claimed by a settler finishes its settlement; the workflow ignores
   * the late delivery.
   */
  async cancelForWorkflowInstance(scope: { tenantId: string; organizationId: string; workflowInstanceId: string }): Promise<number> {
    const runs = await this.fork().find(
      AgentRun,
      {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        workflowInstanceId: scope.workflowInstanceId,
        $or: [
          { status: AGENT_RUN_WAITING_EXTERNAL_STATUS },
          { status: AGENT_RUN_RUNNING_STATUS, externalRunner: { $ne: null }, externalClaimedAt: null },
        ],
      },
      { fields: ['id'] },
    )
    let cancelled = 0
    for (const run of runs) {
      const settlement = await this.cancel(run.id, 'workflow_cancelled')
      if (!settlement.alreadySettled && settlement.status === 'cancelled') cancelled += 1
    }
    return cancelled
  }
}

export function createAgentExternalRunService(container: AwilixContainer): AgentExternalRunServiceImpl {
  return new AgentExternalRunServiceImpl(container)
}
