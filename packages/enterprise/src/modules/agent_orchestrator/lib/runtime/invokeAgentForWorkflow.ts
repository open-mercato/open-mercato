import type { AwilixContainer } from 'awilix'
import { z, type ZodTypeAny } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { AgentProposal, AgentRun } from '../../data/entities'
import { selectProposalPayloadOption } from '../../data/proposalEnvelope'
import { listStaticAgents, resolveAgentRegistry } from '../sdk/agentRegistry'
import { ExternalRuntimeNotDeferrableError } from './errors'
import { createAgentExternalRunService, EXTERNAL_START_GRACE_MS } from './agentExternalRunService'
import { resolveAgentOutcomeZod } from '../sdk/agentOutcomeContract'
import { processSubjectSchema, type ProcessSubject } from '../../data/validators'
import type { AgentRuntimeService } from './agentRuntime'
import type { AgentRunAs } from './persistence'
import { resolveRunAsForAgent } from '../identity/resolveRunAsForAgent'
import { withProcessSubject } from '../processes/subjectContext'
import {
  aiAgentHttpCallSettingsSchema,
  type AiAgentHttpCallSettings,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-call-contract'
import type {
  AgentDispositionReview,
  DispositionService,
  DispositionOnResult,
} from '../disposition/dispositionService'

/**
 * DI bridge consumed by the workflows `INVOKE_AGENT` activity executor. It keeps
 * all `AgentProposal` access inside `agent_orchestrator` so the workflows module
 * never imports this module's entities (workflows treats it as an optional peer
 * resolved via `tryResolve('agentWorkflowBridge')`).
 */
export type InvokeAgentForWorkflowArgs = {
  agentId: string
  input: unknown
  onResult: DispositionOnResult
  ctx: {
    tenantId: string
    organizationId: string
    userId?: string
    workflowInstanceId: string
    stepId: string
    /**
     * The step's attempt id. With the instance and the step it IS this
     * invocation's identity, which is what lets the run it produces be found by
     * name instead of by creation time.
     */
    invocationId?: string
    /**
     * The INVOKE_AGENT node's already-interpolated `subject` descriptor (process
     * projection spec, 2026-06-25). Additive + optional: forwarded opaquely into
     * the async-scoped subject binding so `proposals.create` can attach it to
     * the `proposal.created` event payload. Never persisted on run/proposal rows.
     */
    subject?: unknown
    /**
     * The INVOKE_AGENT node's already-resolved Review section (spec §7.5): who
     * reviews the proposal this step raises, and by when. Additive + optional —
     * absent means the unassigned disposition task this service raised before
     * the section existed. Resolution (interpolation, dynamic-assignee fallback)
     * happens in the workflows engine, which owns the run context; this module
     * only carries the answer onto the task it creates.
     */
    review?: AgentDispositionReview
    /**
     * The INVOKE_AGENT node's per-call model settings, merged over the agent's
     * `modelSettings` for this run only. Re-validated here because it crosses
     * the queue boundary; an invalid value fails the step rather than being
     * dropped.
     */
    callSettings?: unknown
    /**
     * Set by the queued INVOKE_AGENT path, which can wait for a deferred outcome
     * (workflows spec 2026-12-11). An external-runtime agent answers `pending`
     * only when this is `true`; otherwise it is refused with
     * `external_runtime_not_deferrable` before its runner starts.
     */
    deferrable?: boolean
  }
}

export type InvokeAgentForWorkflowOutcome =
  | { kind: 'research'; data: unknown }
  | { kind: 'auto_approved'; proposalId: string; payload: unknown; selectedOptionId?: string }
  | { kind: 'user_task'; proposalId: string }
  /**
   * The agent returned an EMPTY option set — it looked and had nothing to propose.
   * Terminal like `research`: the step resumes instead of parking on a decision
   * nobody can make, and routes onto the `outcome:researcher` handle — that
   * routing vocabulary is core-owned and keeps its own spelling.
   */
  | { kind: 'none_proposed'; proposalId: string; payload: unknown }
  /**
   * The agent PRODUCED something — a draft, a report, a generated document.
   * Terminal like `research` and routed onto the same governance handle: it
   * mutates nothing, so there is no decision for anyone to dispose. The workflow
   * decides what the files are for.
   */
  | { kind: 'artifact'; artifacts: unknown[]; summary?: string }
  /**
   * The agent runs on an external hosted runtime and has not finished. The step
   * stays parked; AO hands the final outcome to the workflows
   * `workflowDeferredAgentCompletion` service when the run settles. Returned
   * only for a `deferrable` call.
   */
  | { kind: 'pending'; runId: string; expiresAt?: string }

/**
 * One agent's declared OUTCOME contract, as the workflows context ledger needs
 * it: the result kind decides whether the OUTCOME lands under the envelope's
 * `data` or `proposalPayload` key, and the schema types everything below it.
 */
export type AgentOutcomeContractSnapshot = {
  agentId: string
  resultKind: 'research' | 'proposal'
  schema: ZodTypeAny
}

export type AgentAccessRequirementSnapshot = {
  agentId: string
  requiredFeatures: string[]
}

export type AgentWorkflowBridgeScope = {
  tenantId?: string | null
  organizationId?: string | null
}

export interface AgentWorkflowBridge {
  invokeAgentForWorkflow(
    args: InvokeAgentForWorkflowArgs,
  ): Promise<InvokeAgentForWorkflowOutcome>
  /**
   * OUTCOME contracts of every registered agent, for the workflows INVOKE_AGENT
   * output contract. OPTIONAL on the interface so an older bridge implementation
   * stays valid — core treats its absence as "agents cannot be typed here" and
   * falls back to `unknown` ledger entries.
   * When `scope` carries both `tenantId` and `organizationId`, resolves via DI
   * `agentRegistry.list(scope)`; when omitted or missing an org id, stays
   * static-only.
   */
  listAgentOutcomeContracts?(scope?: AgentWorkflowBridgeScope | null): Promise<AgentOutcomeContractSnapshot[]>
  /**
   * Invoke requirements of every registered agent, so the workflows module can
   * warn at authoring time when a definition grant cannot invoke an agent its
   * INVOKE_AGENT step targets. OPTIONAL for the same reason as above.
   */
  listAgentAccessRequirements?(scope?: AgentWorkflowBridgeScope | null): Promise<AgentAccessRequirementSnapshot[]>
  /**
   * Whether a proposal id read from a (user-writable) workflow context names a
   * proposal raised by that same workflow instance, in the instance's tenant and
   * organization. The workflows module stamps the id on an effector's audit
   * correlation only when this answers true. OPTIONAL for the same reason as above.
   */
  verifyProposalForInstance?(args: ProposalInstanceVerificationArgs): Promise<boolean>
}

export type ProposalInstanceVerificationArgs = {
  proposalId: string
  workflowInstanceId: string
  tenantId: string
  organizationId: string
}

const proposalInstanceVerificationSchema = z.object({
  proposalId: z.string().uuid(),
  workflowInstanceId: z.string().uuid(),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
})

export type AgentWorkflowBridgeDeps = {
  container: AwilixContainer
  agentRuntime: AgentRuntimeService
  dispositionService: DispositionService
}

export class AgentWorkflowBridgeService implements AgentWorkflowBridge {
  private readonly container: AwilixContainer
  private readonly agentRuntime: AgentRuntimeService
  private readonly dispositionService: DispositionService

  constructor(deps: AgentWorkflowBridgeDeps) {
    this.container = deps.container
    this.agentRuntime = deps.agentRuntime
    this.dispositionService = deps.dispositionService
  }

  async invokeAgentForWorkflow(
    args: InvokeAgentForWorkflowArgs,
  ): Promise<InvokeAgentForWorkflowOutcome> {
    const { agentId, input, onResult, ctx } = args

    const entry = await resolveAgentRegistry(this.container).get(agentId, {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
    })
    if (entry?.runtime === 'external') {
      if (ctx.deferrable !== true) throw new ExternalRuntimeNotDeferrableError(agentId)
      const existing = await this.findExternalInvocationOutcome(agentId, ctx)
      if (existing) return existing
    }

    // On-behalf-of attribution (Wave 4 P2): if this agent has a provisioned
    // principal, run as the agent (actor) on behalf of the invoking human, so
    // every ActionLog the run writes is attributed agent→human, sourced 'agent',
    // through the SAME audited Command path. When no principal is provisioned yet
    // the run keeps its prior `userId`-derived attribution (additive, fail-open).
    const runAs = await this.resolveRunAs(agentId, ctx)

    // Subject binding (fail-open): a malformed descriptor is dropped, never a
    // reason to refuse the run — the projection then simply lists the process
    // by workflow name with no business facets.
    const subject = this.parseSubject(ctx.subject)
    const callSettings = this.parseCallSettings(ctx.callSettings)

    // The run this call caused, learned from the run itself rather than guessed
    // afterwards. `onRunPersisted` fires again for each nested sub-agent
    // delegation, so only the FIRST invocation is the top-level run.
    let topLevelRunId: string | null = null

    const result = await withProcessSubject(subject, () =>
      this.agentRuntime.run(agentId, input, {
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
        userId: ctx.userId ?? '',
        workflowInstanceId: ctx.workflowInstanceId,
        stepId: ctx.stepId,
        invocationId: ctx.invocationId,
        ...(ctx.userId ? { invoker: { kind: 'workflow' as const, actingUserId: ctx.userId } } : {}),
        entryPoint: 'workflow',
        onRunPersisted: (runId) => {
          if (!topLevelRunId) topLevelRunId = runId
        },
        ...(runAs ? { runAs } : {}),
        ...(callSettings ? { callSettings } : {}),
        ...(ctx.deferrable === true ? { deferrable: true, deferredDisposition: { onResult, ...(ctx.review ? { review: ctx.review } : {}) } } : {}),
      }),
    )

    if (result.kind === 'pending') {
      return { kind: 'pending', runId: result.runId, expiresAt: result.expiresAt }
    }

    if (result.kind === 'research') {
      return { kind: 'research', data: result.data }
    }

    if (result.kind === 'artifact') {
      return {
        kind: 'artifact',
        artifacts: result.artifacts,
        ...(result.summary ? { summary: result.summary } : {}),
      }
    }

    if (!topLevelRunId) {
      throw new Error('[internal] agent run id was never reported')
    }

    const em = (this.container.resolve('em') as EntityManager).fork()
    // Correlated by the RUN that produced it, never by "the newest pending
    // proposal on this step". Two invocations of the same step — a retry, a
    // parallel branch, a concurrent instance — are indistinguishable to a
    // temporal lookup, and it would dispose the wrong one.
    //
    // `none_proposed` is stamped at creation for an empty option set, so the
    // lookup must accept it too: the run that proposed nothing is not a run whose
    // proposal went missing.
    const proposal = await findOneWithDecryption(
      em,
      AgentProposal,
      {
        runId: topLevelRunId,
        disposition: { $in: ['pending', 'none_proposed'] },
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
      },
      undefined,
      { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
    )
    if (!proposal) {
      throw new Error('[internal] agent proposal not found after run')
    }

    const outcome = await this.dispositionService.dispose(proposal, onResult, {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      userId: ctx.userId,
      workflowInstanceId: ctx.workflowInstanceId,
      stepId: ctx.stepId,
      ...(ctx.review ? { review: ctx.review } : {}),
    })

    if (outcome.kind === 'auto_approved') {
      return {
        kind: 'auto_approved',
        proposalId: outcome.proposalId,
        selectedOptionId: outcome.selectedOptionId,
        payload: selectProposalPayloadOption(proposal.payload, outcome.selectedOptionId, proposal.agentId),
      }
    }
    if (outcome.kind === 'none_proposed') {
      return { kind: 'none_proposed', proposalId: outcome.proposalId, payload: proposal.payload }
    }
    return { kind: 'user_task', proposalId: outcome.proposalId }
  }

  /**
   * Bridge idempotency for external runs (workflows spec: "for a given
   * invocationId, return the existing run's outcome instead of starting a second
   * one"). A retried worker job finds the run its first attempt started: still
   * waiting → `pending`; settled → the outcome derived from the stored run (a
   * proposal is never disposed twice); failed or cancelled → the coded error.
   * A run stuck `running` past the start grace without ever parking is failed
   * here with `external_start_interrupted` (as the sweeper would) instead of
   * reading as pending forever.
   */
  private async findExternalInvocationOutcome(
    agentId: string,
    ctx: InvokeAgentForWorkflowArgs['ctx'],
  ): Promise<InvokeAgentForWorkflowOutcome | null> {
    if (!ctx.invocationId) return null
    const em = (this.container.resolve('em') as EntityManager).fork()
    const scope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId }
    let run = await findOneWithDecryption(
      em,
      AgentRun,
      { workflowInstanceId: ctx.workflowInstanceId, stepId: ctx.stepId, invocationId: ctx.invocationId, agentId, ...scope },
      undefined,
      scope,
    )
    if (!run) return null
    const service = createAgentExternalRunService(this.container)
    const startCutoff = new Date(Date.now() - EXTERNAL_START_GRACE_MS)
    if (
      run.status === 'running' &&
      run.externalRunner &&
      !run.externalClaimedAt &&
      run.createdAt instanceof Date &&
      run.createdAt < startCutoff &&
      (await service.failInterruptedStart(run.id, startCutoff))
    ) {
      run = (await findOneWithDecryption(em.fork(), AgentRun, { id: run.id, ...scope }, undefined, scope)) ?? run
    }
    if (run.status === 'waiting_external' || run.status === 'running') {
      return {
        kind: 'pending',
        runId: run.id,
        ...(run.externalExpiresAt ? { expiresAt: run.externalExpiresAt.toISOString() } : {}),
      }
    }
    const described = await service.describeWorkflowResult(run)
    if (!described || described.kind === 'error' || described.kind === 'guardrail_blocked') {
      const code = described?.kind === 'error' ? described.code : described?.kind === 'guardrail_blocked' ? 'agent_guardrail_blocked' : 'cancelled'
      throw Object.assign(new Error(`[internal] ${code}: external agent run ${run.id} already ended`), { code })
    }
    return described
  }

  /**
   * Projects the agent registry into OUTCOME contracts for the workflows module.
   * Agents load lazily, so this awaits the registry first; an agent whose result
   * schema is not the declared envelope contributes nothing rather than a guess.
   */
  async listAgentOutcomeContracts(
    scope?: AgentWorkflowBridgeScope | null,
  ): Promise<AgentOutcomeContractSnapshot[]> {
    const entries =
      scope?.tenantId && scope?.organizationId
        ? await resolveAgentRegistry(this.container).list({
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
          })
        : await listStaticAgents()
    const contracts: AgentOutcomeContractSnapshot[] = []
    for (const entry of entries) {
      // Stale UI-defined agents (referencing removed tools/skills) are omitted
      // from Workflow Studio contracts so one broken agent never pollutes the picker.
      if (entry.stale) continue
      // An artifact agent has no per-agent OUTCOME to type, so it contributes no
      // contract rather than a fixed one dressed up as its own.
      if (entry.resultKind === 'artifact') continue
      const schema = resolveAgentOutcomeZod(entry)
      if (!schema) continue
      contracts.push({ agentId: entry.id, resultKind: entry.resultKind, schema })
    }
    return contracts
  }

  async listAgentAccessRequirements(
    scope?: AgentWorkflowBridgeScope | null,
  ): Promise<AgentAccessRequirementSnapshot[]> {
    const entries =
      scope?.tenantId && scope?.organizationId
        ? await resolveAgentRegistry(this.container).list({
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
          })
        : await listStaticAgents()
    return entries.map((entry) => ({
      agentId: entry.id,
      requiredFeatures: [...(entry.requiredFeatures ?? [])],
    }))
  }

  async verifyProposalForInstance(args: ProposalInstanceVerificationArgs): Promise<boolean> {
    const parsed = proposalInstanceVerificationSchema.safeParse(args)
    if (!parsed.success) return false
    const { proposalId, workflowInstanceId, tenantId, organizationId } = parsed.data
    const em = (this.container.resolve('em') as EntityManager).fork()
    const proposal = await findOneWithDecryption(
      em,
      AgentProposal,
      { id: proposalId, tenantId, organizationId, workflowInstanceId },
      { fields: ['id'] },
      { tenantId, organizationId },
    )
    return proposal !== null
  }

  private parseSubject(raw: unknown): ProcessSubject | null {
    if (!raw || typeof raw !== 'object') return null
    const parsed = processSubjectSchema.safeParse(raw)
    return parsed.success ? parsed.data : null
  }

  private parseCallSettings(raw: unknown): AiAgentHttpCallSettings | null {
    if (raw === undefined || raw === null) return null
    const parsed = aiAgentHttpCallSettingsSchema.safeParse(raw)
    if (!parsed.success) {
      const issues = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'callSettings'}: ${issue.message}`)
        .join('; ')
      throw new Error(`[internal] INVOKE_AGENT callSettings are invalid: ${issues}`)
    }
    return Object.keys(parsed.data).length > 0 ? parsed.data : null
  }

  /**
   * Resolves the on-behalf-of attribution for an `INVOKE_AGENT` run through the
   * runtime's shared resolver: the agent principal's `auth.User` id (actor) and
   * the invoking human (`onBehalfOfUserId`) when the agent has an enabled
   * principal; null otherwise (fail-open, unless the agent declares
   * `principal.required`, which throws `AgentPrincipalMissingError`).
   */
  private resolveRunAs(
    agentId: string,
    ctx: InvokeAgentForWorkflowArgs['ctx'],
  ): Promise<AgentRunAs | null> {
    return resolveRunAsForAgent(this.container, {
      agentId,
      ctx: {
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
        userId: ctx.userId ?? '',
        ...(ctx.userId ? { invoker: { kind: 'workflow' as const, actingUserId: ctx.userId } } : {}),
      },
    })
  }
}
