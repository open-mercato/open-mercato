import { registerCommand } from '@open-mercato/shared/lib/commands'
import type {
  CommandBus,
  CommandHandler,
  CommandRuntimeContext,
} from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import {
  enforceCommandOptimisticLock,
  enforceRecordGoneIsConflict,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { AgentProposal, type AgentProposalDisposition } from '../data/entities'
import { PROPOSAL_OPTION_ID_MAX, disposeProposalSchema } from '../data/validators'
import {
  deriveEnvelopeConfidence,
  listProposalOptionIds,
  selectProposalPayloadOption,
} from '../data/proposalEnvelope'
import { emitAgentOrchestratorEvent } from '../events'
import { resumeWorkflowForProposal } from '../lib/disposition/resume'
import {
  buildProposalAuditCorrelation,
  withProposalAuditCorrelation,
} from '../lib/disposition/proposalAuditCorrelation'
import { WORKFLOW_INSTANCE_CORRELATION_KEY } from '../lib/identity/runActionCorrelation'
import { invalidateAgentProposalCache } from '../lib/crudCache'

const logger = createLogger('agent_orchestrator').child({ command: 'dispose' })

const RESOURCE_KIND = 'agent_orchestrator.proposal'
const RESOURCE_KIND_GUARD = 'agent_orchestrator:proposal'
export const PROPOSAL_DISPOSE_OVERRIDE_FEATURE = 'agent_orchestrator.proposals.dispose_override'

type ReviewerOverrideAuditMetadata = {
  overriddenReviewerUserId: string | null
  overrideFeature: string
  userTaskId: string
  missingReviewTask?: true
}

type OverrideRbacServiceLike = {
  userHasAllFeatures?: (
    userId: string,
    features: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<boolean>
}

function normalizeTaskPrincipalId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

async function hasProposalDisposeOverride(
  container: CommandRuntimeContext['container'],
  principalId: string | null,
  scope: { tenantId: string; organizationId: string },
): Promise<boolean> {
  if (!principalId) return false
  try {
    const rbac = container.resolve('rbacService') as OverrideRbacServiceLike
    if (typeof rbac?.userHasAllFeatures !== 'function') return false
    return await rbac.userHasAllFeatures(principalId, [PROPOSAL_DISPOSE_OVERRIDE_FEATURE], scope)
  } catch (error) {
    logger.warn('failed to evaluate proposal dispose override permission; failing closed', {
      principalId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      error: error instanceof Error ? error.message : String(error),
    })
    getTelemetryRuntime()?.reportError(error, {
      module: 'agent_orchestrator',
      code: 'agent_orchestrator.proposal_dispose_override_acl_failed',
    })
    return false
  }
}

/**
 * Enforce named-reviewer assignment on a proposal's linked workflow `UserTask`.
 *
 * Mirrors `packages/core/src/modules/workflows/lib/task-handler.ts` (`claimedBy ?? assignedTo`):
 * when the linked task names a specific user (or has been claimed by one), only that
 * user may dispose the proposal unless the caller holds `agent_orchestrator.proposals.dispose_override`.
 * Role-assigned and unassigned tasks (`claimedBy === null && assignedTo === null`) stay open
 * to any holder of `agent_orchestrator.proposals.dispose`.
 *
 * Fails closed when the linked task cannot be loaded or is missing from the caller's scope.
 */
async function enforceReviewTaskAssignment(
  container: CommandRuntimeContext['container'],
  em: EntityManager,
  options: {
    proposalId: string
    userTaskId: string
    tenantId: string
    organizationId: string
    reviewerIdentityId: string | null
    featurePrincipalId: string | null
  },
): Promise<ReviewerOverrideAuditMetadata | null> {
  let task: {
    assignedTo?: string | null
    assigneeKind?: string | null
    claimedBy?: string | null
  } | null
  try {
    const { UserTask } = (await import(
      '@open-mercato/core/modules/workflows/data/entities'
    )) as typeof import('@open-mercato/core/modules/workflows/data/entities')
    task = await findOneWithDecryption(
      em,
      UserTask,
      {
        id: options.userTaskId,
        tenantId: options.tenantId,
        organizationId: options.organizationId,
      },
      undefined,
      { tenantId: options.tenantId, organizationId: options.organizationId },
    )
  } catch (error) {
    logger.warn('unable to load linked workflow task to verify proposal reviewer; failing closed', {
      proposalId: options.proposalId,
      userTaskId: options.userTaskId,
      tenantId: options.tenantId,
      organizationId: options.organizationId,
      error: error instanceof Error ? error.message : String(error),
    })
    getTelemetryRuntime()?.reportError(error, {
      module: 'agent_orchestrator',
      code: 'agent_orchestrator.proposal_review_task_load_failed',
    })
    throw new CrudHttpError(503, {
      error: 'Unable to verify proposal reviewer assignment',
      code: 'PROPOSAL_REVIEWER_VERIFICATION_UNAVAILABLE',
    })
  }

  if (!task) {
    const canOverride = await hasProposalDisposeOverride(container, options.featurePrincipalId, {
      tenantId: options.tenantId,
      organizationId: options.organizationId,
    })
    if (canOverride) {
      return {
        overriddenReviewerUserId: null,
        overrideFeature: PROPOSAL_DISPOSE_OVERRIDE_FEATURE,
        userTaskId: options.userTaskId,
        missingReviewTask: true,
      }
    }
    throw new CrudHttpError(403, {
      error: 'Proposal review is assigned to another reviewer',
      code: 'PROPOSAL_ASSIGNED_TO_ANOTHER_REVIEWER',
    })
  }

  const claimedBy = normalizeTaskPrincipalId(task.claimedBy)
  const assignedTo = normalizeTaskPrincipalId(task.assignedTo)
  const assigneeKind = task.assigneeKind ?? 'user'

  let requiredReviewerId: string | null = null
  let isBackofficeReviewer = true
  if (claimedBy !== null) {
    requiredReviewerId = claimedBy
  } else if (assignedTo !== null) {
    requiredReviewerId = assignedTo
    isBackofficeReviewer = assigneeKind !== 'customer'
  }

  // Role-assigned or unassigned tasks stay out of scope and preserve existing behavior.
  if (requiredReviewerId === null) return null

  if (
    isBackofficeReviewer &&
    options.reviewerIdentityId !== null &&
    options.reviewerIdentityId === requiredReviewerId
  ) {
    return null
  }

  const canOverride = await hasProposalDisposeOverride(container, options.featurePrincipalId, {
    tenantId: options.tenantId,
    organizationId: options.organizationId,
  })
  if (canOverride) {
    return {
      overriddenReviewerUserId: requiredReviewerId,
      overrideFeature: PROPOSAL_DISPOSE_OVERRIDE_FEATURE,
      userTaskId: options.userTaskId,
    }
  }

  throw new CrudHttpError(403, {
    error: 'Proposal review is assigned to another reviewer',
    code: 'PROPOSAL_ASSIGNED_TO_ANOTHER_REVIEWER',
  })
}

/**
 * Internal command input. The public dispose endpoint only sends the human
 * verdicts (`approved`/`edited`/`rejected`), validated against
 * `disposeProposalSchema`. The DispositionService passes the internal
 * `auto_approved` verdict (`dispositionRule = 'threshold'`) so the audited
 * Command — not a raw `em.flush` — owns the auto-approve write too.
 */
const disposeCommandInputSchema = z.object({
  proposalId: z.string().uuid(),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
  userId: z.string().uuid().nullable().optional(),
  disposition: z.enum(['auto_approved', 'approved', 'edited', 'rejected']),
  payload: z.record(z.string(), z.unknown()).optional(),
  reason: z.string().min(1).optional(),
  /**
   * Which of the proposal's options this verdict selects. Required for the option-
   * running verdicts (`approved`/`edited`/`auto_approved`), absent for `rejected`.
   */
  selectedOptionId: z.string().min(1).max(PROPOSAL_OPTION_ID_MAX).optional(),
  /** Rule attribution for the internal auto-approve verdict (e.g. 'threshold'). */
  dispositionRule: z.string().min(1).max(64).optional(),
  /**
   * Skip the human-path resume seam. The auto-approve path sets this — the
   * area-02 executor proceeds inline and never parked, so there is nothing to
   * signal (and emitting `proposal.ready` would race a never-parked instance).
   */
  skipResume: z.boolean().optional(),
})
export type DisposeProposalCommandInput = z.infer<typeof disposeCommandInputSchema>

export type DisposeProposalCommandResult = {
  proposalId: string
  disposition: AgentProposalDisposition
  dispositionByUserId: string | null
  dispositionRule: string | null
  /** Which envelope option the verdict selected; null on a reject or a legacy row. */
  selectedOptionId: string | null
  updatedAt: string
}

function isHumanVerdict(
  disposition: DisposeProposalCommandInput['disposition'],
): disposition is z.infer<typeof disposeProposalSchema>['disposition'] {
  return disposition === 'approved' || disposition === 'edited' || disposition === 'rejected'
}

/**
 * Close the workflows review task a disposed proposal no longer needs.
 *
 * `workflows` is an OPTIONAL peer, so the module is reached through a dynamic
 * import inside the try — an installation without it simply has no task to
 * close. Never throws: the verdict is already committed, and a close failure
 * must not turn a completed disposition into a failed request.
 */
async function closeReviewTask(
  container: CommandRuntimeContext['container'],
  em: EntityManager,
  options: {
    userTaskId: string
    disposition: AgentProposalDisposition
    closedBy: string | null
    tenantId: string
    organizationId: string
  },
): Promise<void> {
  try {
    const dispositionTask = (await import(
      '@open-mercato/core/modules/workflows/lib/agent-disposition-task'
    )) as typeof import('@open-mercato/core/modules/workflows/lib/agent-disposition-task')
    await dispositionTask.closeAgentDispositionTask(em, container, options)
  } catch (error) {
    logger.warn('review task not closed for a disposed proposal', {
      userTaskId: options.userTaskId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * The audit-log view of a proposal around a verdict. `payload` is captured only
 * for an `edited` verdict, the one verdict that rewrites it, so the entry's
 * before/after diff records what the operator changed.
 */
type ProposalAuditSnapshot = {
  id: string
  disposition: AgentProposalDisposition
  dispositionByUserId: string | null
  dispositionRule: string | null
  dispositionReason: string | null
  selectedOptionId: string | null
  confidence: number | null
  runId: string | null
  agentId: string | null
  workflowInstanceId: string | null
  stepId: string | null
  payload?: unknown
}

function snapshotProposal(proposal: AgentProposal, includePayload: boolean): ProposalAuditSnapshot {
  const snapshot: ProposalAuditSnapshot = {
    id: proposal.id,
    disposition: proposal.disposition,
    dispositionByUserId: proposal.dispositionByUserId ?? null,
    dispositionRule: proposal.dispositionRule ?? null,
    dispositionReason: proposal.dispositionReason ?? null,
    selectedOptionId: proposal.selectedOptionId ?? null,
    confidence: proposal.confidence ?? null,
    runId: proposal.runId ?? null,
    agentId: proposal.agentId ?? null,
    workflowInstanceId: proposal.workflowInstanceId ?? null,
    stepId: proposal.stepId ?? null,
  }
  if (includePayload) snapshot.payload = proposal.payload
  return snapshot
}

const proposalAuditSnapshots = new WeakMap<
  DisposeProposalCommandResult,
  {
    before: ProposalAuditSnapshot
    after: ProposalAuditSnapshot
    reviewerOverride?: ReviewerOverrideAuditMetadata | null
  }
>()

const DISPOSITION_ACTION_LABELS: Record<DisposeProposalCommandInput['disposition'], { key: string; fallback: string }> = {
  approved: { key: 'agent_orchestrator.audit.proposals.approve', fallback: 'Approve proposal' },
  edited: { key: 'agent_orchestrator.audit.proposals.edit', fallback: 'Edit and approve proposal' },
  rejected: { key: 'agent_orchestrator.audit.proposals.reject', fallback: 'Reject proposal' },
  auto_approved: { key: 'agent_orchestrator.audit.proposals.autoApprove', fallback: 'Auto-approve proposal' },
}

class ProposalAlreadyDisposedError extends Error {
  constructor() {
    super('[internal] proposal already disposed')
    this.name = 'ProposalAlreadyDisposedError'
  }
}

/**
 * The answer for a verdict that arrives after another one already settled the
 * proposal: the same verdict is idempotent and returns the stored outcome (no
 * second event, no audit entry), a different verdict is a 409.
 */
function resolveAlreadyDisposed(
  proposal: AgentProposal,
  requested: DisposeProposalCommandInput['disposition'],
): DisposeProposalCommandResult {
  if (proposal.disposition !== requested) {
    throw new CrudHttpError(409, { error: '[internal] proposal already disposed' })
  }
  return {
    proposalId: proposal.id,
    disposition: proposal.disposition,
    dispositionByUserId: proposal.dispositionByUserId ?? null,
    dispositionRule: proposal.dispositionRule ?? null,
    selectedOptionId: proposal.selectedOptionId ?? null,
    updatedAt: proposal.updatedAt.toISOString(),
  }
}

const disposeProposalCommand: CommandHandler<DisposeProposalCommandInput, DisposeProposalCommandResult> = {
  id: 'agent_orchestrator.proposals.dispose',
  async buildLog({ input, result }) {
    const snapshots = proposalAuditSnapshots.get(result)
    if (!snapshots) return { skipLog: true }
    const { before, after, reviewerOverride } = snapshots
    const correlation = buildProposalAuditCorrelation({
      id: before.id,
      runId: before.runId,
      agentId: before.agentId,
    })
    if (before.workflowInstanceId) correlation[WORKFLOW_INSTANCE_CORRELATION_KEY] = before.workflowInstanceId
    const { translate } = await resolveTranslations()
    const label = DISPOSITION_ACTION_LABELS[input.disposition]
    return {
      actionLabel: translate(label.key, label.fallback),
      replayable: false,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      actorUserId: input.userId ?? null,
      resourceKind: RESOURCE_KIND,
      resourceId: result.proposalId,
      snapshotBefore: before,
      snapshotAfter: after,
      context: {
        disposition: result.disposition,
        dispositionByUserId: result.dispositionByUserId,
        dispositionRule: result.dispositionRule,
        correlation,
        ...(reviewerOverride
          ? {
              reviewerOverride: true,
              overriddenReviewerUserId: reviewerOverride.overriddenReviewerUserId,
              overrideFeature: reviewerOverride.overrideFeature,
              userTaskId: reviewerOverride.userTaskId,
              ...(reviewerOverride.missingReviewTask ? { missingReviewTask: true } : {}),
            }
          : {}),
      },
    }
  },
  async execute(rawInput, ctx) {
    const input = disposeCommandInputSchema.parse(rawInput)
    const isAuto = input.disposition === 'auto_approved'

    // 5. Validate the public verdict input shape for the human path (enforces the
    // edit/reject reason + edit payload superRefine). The internal auto path
    // skips it (it never sends reason/payload).
    if (isHumanVerdict(input.disposition)) {
      disposeProposalSchema.parse({
        disposition: input.disposition,
        payload: input.payload,
        reason: input.reason,
        selectedOptionId: input.selectedOptionId,
      })
    }

    const container = ctx.container
    const actorUserId = input.userId ?? null

    // 1. Mutation guard (before). The auto path runs under a system actor (no end
    // user) — skip the RBAC guard for it; the human path always carries an actor.
    let guardResult: Awaited<ReturnType<typeof runRouteMutationGuards>> | null = null
    if (!isAuto && actorUserId) {
      guardResult = await runRouteMutationGuards({
        container,
        req: ctx.request ?? { method: 'POST', headers: new Headers() },
        auth: {
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          userId: actorUserId,
          featurePrincipalId: ctx.auth?.sub,
        },
        input: { resourceKind: RESOURCE_KIND_GUARD, resourceId: input.proposalId, operation: 'update' },
      })
      if (!guardResult.ok) {
        throw new CrudHttpError(guardResult.errorStatus, guardResult.errorBody)
      }
    }

    const em = (container.resolve('em') as EntityManager).fork()

    // 2. Load org-scoped (never leak a cross-tenant row).
    const proposal = await findOneWithDecryption(
      em,
      AgentProposal,
      { id: input.proposalId, tenantId: input.tenantId, organizationId: input.organizationId, deletedAt: null },
      undefined,
      { tenantId: input.tenantId, organizationId: input.organizationId },
    )
    if (!proposal) {
      enforceRecordGoneIsConflict({
        resourceKind: RESOURCE_KIND,
        resourceId: input.proposalId,
        request: ctx.request ?? null,
      })
      throw new CrudHttpError(404, { error: '[internal] proposal not found' })
    }

    // Only production ('runtime') proposals may be disposed. Eval replays and
    // draft dry-runs are records of what the agent proposed, never work to
    // execute — an `approved` verdict here would run the payload for real.
    if (proposal.source !== 'runtime') {
      const message =
        proposal.source === 'eval'
          ? '[internal] eval-replay proposals cannot be disposed'
          : '[internal] draft proposals cannot be disposed'
      throw new CrudHttpError(422, { error: message })
    }

    // 2b. Named-reviewer authorization (human path only). When this proposal
    // raised a workflows review task naming a specific person (assignedTo or
    // claimedBy), only that reviewer — or a caller holding the explicit
    // `agent_orchestrator.proposals.dispose_override` feature — may dispose it.
    // Runs before option validation, idempotent re-dispose, and optimistic lock
    // checks so an unauthorized colleague always gets 403 without leaking
    // option ids or stored verdicts.
    let reviewerOverride: ReviewerOverrideAuditMetadata | null = null
    if (!isAuto && proposal.userTaskId) {
      const featurePrincipalId = ctx.auth?.sub ?? actorUserId
      reviewerOverride = await enforceReviewTaskAssignment(container, em, {
        proposalId: proposal.id,
        userTaskId: proposal.userTaskId,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        reviewerIdentityId: featurePrincipalId,
        featurePrincipalId,
      })
    }

    // Capture the agent's ORIGINAL proposal payload before an `edited` verdict
    // overwrites it, so the correction flywheel records what the agent proposed.
    const originalProposalPayload = proposal.payload
    const correctionRunId = proposal.runId
    const correctionAgentId = proposal.agentId
    const correctionProcessId = proposal.workflowInstanceId ?? null
    const correctionStepId = proposal.stepId ?? null

    // 3a. The selected option must be one the AGENT actually offered. Checked against
    // the original payload — for `edited` the incoming payload is the operator's
    // amendment, and an option id that only exists there was never proposed.
    if (input.selectedOptionId) {
      const knownOptionIds = listProposalOptionIds(originalProposalPayload)
      if (!knownOptionIds.includes(input.selectedOptionId)) {
        throw new CrudHttpError(400, {
          error: '[internal] unknown selectedOptionId',
          details: { selectedOptionId: input.selectedOptionId, knownOptionIds },
        })
      }
    }

    // 3b. An edit must stay an option envelope that still carries the chosen option,
    // otherwise every downstream reader would see an empty plan.
    if (input.disposition === 'edited') {
      const editedOptionIds = listProposalOptionIds(input.payload)
      if (!input.selectedOptionId || !editedOptionIds.includes(input.selectedOptionId)) {
        throw new CrudHttpError(422, {
          error: '[internal] edited payload must be an options envelope containing the selected option',
          details: { selectedOptionId: input.selectedOptionId ?? null, editedOptionIds },
        })
      }
    }

    // 3. Already-disposed guard. Re-disposing to the same verdict is idempotent;
    // a different verdict on an already-terminal proposal is a genuine conflict.
    if (proposal.disposition !== 'pending') {
      return resolveAlreadyDisposed(proposal, input.disposition)
    }

    // 4. Optimistic lock on updated_at (human path only — the auto path holds no
    // client token and never raced a stale modal).
    if (!isAuto) {
      enforceCommandOptimisticLock({
        resourceKind: RESOURCE_KIND,
        resourceId: proposal.id,
        current: proposal.updatedAt,
        request: ctx.request ?? null,
      })
    }

    const includePayload = input.disposition === 'edited'
    const before = snapshotProposal(proposal, includePayload)
    const nextDispositionByUserId = isAuto ? null : actorUserId
    const nextDispositionRule = isAuto ? (input.dispositionRule ?? 'threshold') : null

    // 6. Transition pending → auto_approved | approved | edited | rejected.
    // The pending check above ran on a row read outside this transaction, so the
    // first phase claims the verdict with a conditional UPDATE: of two concurrent
    // verdicts (auto + human, or two operators holding the same `updatedAt`)
    // exactly one matches `disposition = 'pending'`; the other blocks on the row
    // lock, re-evaluates the predicate after the winner commits, and loses.
    try {
      await withAtomicFlush(
        em,
        [
          async () => {
            const claimed = await em.nativeUpdate(
              AgentProposal,
              {
                id: proposal.id,
                tenantId: input.tenantId,
                organizationId: input.organizationId,
                disposition: 'pending',
                deletedAt: null,
              },
              { disposition: input.disposition },
            )
            if (claimed === 0) throw new ProposalAlreadyDisposedError()
          },
          () => {
            proposal.disposition = input.disposition
            proposal.dispositionByUserId = nextDispositionByUserId
            proposal.dispositionRule = nextDispositionRule
            if (input.selectedOptionId) {
              proposal.selectedOptionId = input.selectedOptionId
              // Envelope confidence is the LEADER option's before a verdict and the
              // CHOSEN option's after; the column is what the traces `low-confidence`
              // facet filters on, so it must follow the choice.
              proposal.confidence = deriveEnvelopeConfidence(
                originalProposalPayload,
                input.selectedOptionId,
              )
            }
            if (input.disposition === 'edited') {
              proposal.payload = input.payload
              proposal.dispositionReason = input.reason ?? null
            } else if (input.disposition === 'rejected') {
              proposal.dispositionReason = input.reason ?? null
            }
          },
        ],
        { transaction: true, label: 'agent_orchestrator.proposals.dispose' },
      )
    } catch (error) {
      if (!(error instanceof ProposalAlreadyDisposedError)) throw error
      const winner = await findOneWithDecryption(
        em.fork(),
        AgentProposal,
        { id: input.proposalId, tenantId: input.tenantId, organizationId: input.organizationId },
        undefined,
        { tenantId: input.tenantId, organizationId: input.organizationId },
      )
      if (!winner) throw new CrudHttpError(409, { error: '[internal] proposal already disposed' })
      return resolveAlreadyDisposed(winner, input.disposition)
    }

    const after = snapshotProposal(proposal, includePayload)

    if (reviewerOverride) {
      logger.info('proposal reviewer assignment overridden', {
        proposalId: proposal.id,
        userTaskId: reviewerOverride.userTaskId,
        actorUserId: nextDispositionByUserId,
        overriddenReviewerUserId: reviewerOverride.overriddenReviewerUserId,
        overrideFeature: reviewerOverride.overrideFeature,
        ...(reviewerOverride.missingReviewTask ? { missingReviewTask: true } : {}),
      })
    }

    // 6b. Flush the cached caseload/detail reads. The verdict is committed, but
    // the list route these are read through is a cached CRUD GET whose tags only
    // this write can clear — without it the operator watches the row they just
    // approved sit in their queue as `pending` until the entry expires.
    await invalidateAgentProposalCache(
      container,
      {
        id: proposal.id,
        tenantId: proposal.tenantId,
        organizationId: proposal.organizationId,
      },
      'agent_orchestrator.proposals.dispose',
    )

    // 7. Mutation guard (after) — fire audit + index side effects.
    if (guardResult?.ok) await guardResult.runAfterSuccess(proposal.id)

    // 8. Emit the audit event for every verdict (rule or human).
    await emitAgentOrchestratorEvent(
      'agent_orchestrator.proposal.disposed',
      {
        proposalId: proposal.id,
        disposition: proposal.disposition,
        dispositionByUserId: nextDispositionByUserId,
        dispositionRule: nextDispositionRule,
        // Which alternative the verdict selected (additive; null on a reject).
        selectedOptionId: proposal.selectedOptionId ?? null,
        workflowInstanceId: proposal.workflowInstanceId,
        stepId: proposal.stepId,
        tenantId: proposal.tenantId,
        organizationId: proposal.organizationId,
      },
      { persistent: true },
    )

    // 8b. Correction flywheel: a human edit/reject is a correction — record it
    // (append-only) and auto-draft an eval case. Best-effort: the verdict is
    // already committed, so a correction-write failure must not fail disposition
    // (the explicit POST /corrections route is the fallback recording surface).
    if (!isAuto && actorUserId && (input.disposition === 'edited' || input.disposition === 'rejected')) {
      try {
        const commandBus = container.resolve('commandBus') as CommandBus
        await commandBus.execute('agent_orchestrator.corrections.create', {
          input: {
            tenantId: input.tenantId,
            organizationId: input.organizationId,
            proposalId: proposal.id,
            agentRunId: correctionRunId,
            workflowInstanceId: correctionProcessId,
            stepId: correctionStepId,
            agentDefinitionId: correctionAgentId,
            correctedByUserId: actorUserId,
            action: input.disposition === 'edited' ? 'edit' : 'reject',
            proposedValue: originalProposalPayload,
            correctedValue: input.disposition === 'edited' ? input.payload : null,
            reason: input.reason ?? '',
          },
          ctx: withProposalAuditCorrelation(ctx, proposal),
        })
      } catch (error) {
        logger.warn('failed to record correction for disposed proposal', {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    // 8c. Close the review task this proposal raised, if it raised one (A7).
    // Runs on EVERY disposition path — including auto-approve, which sets
    // `skipResume` and therefore never reaches step 9 — because the question
    // "is this decision still outstanding?" is answered by the verdict, not by
    // how the run resumes. Best-effort and after the commit: the verdict is
    // already durable, and a stale open task is a worse outcome than a failed
    // close only if the close can also fail the disposition, which it cannot.
    // It does NOT complete the task through the engine (that would advance the
    // run); resuming is step 9's job and nothing else's.
    if (proposal.userTaskId) {
      await closeReviewTask(container, em, {
        userTaskId: proposal.userTaskId,
        disposition: proposal.disposition,
        closedBy: nextDispositionByUserId ?? (nextDispositionRule ? `rule:${nextDispositionRule}` : null),
        tenantId: proposal.tenantId,
        organizationId: proposal.organizationId,
      })
    }

    // 9. Resume (human path only). The auto path set `skipResume` because the
    // area-02 executor proceeded inline without ever parking — no signal to send,
    // and no `proposal.ready` emitted. Human verdicts on a workflow-originated
    // proposal emit `proposal.ready` and deliver the resume signal.
    // Use the already-unsealed payload held prior to flush rather than reading
    // `proposal.payload` back after `withAtomicFlush`, where a transient
    // `afterUpdate` decryption failure would leave sealed ciphertext in memory.
    if (!isAuto && !input.skipResume && proposal.workflowInstanceId) {
      const selectedOptionId = proposal.selectedOptionId ?? null
      const effectivePayload = input.disposition === 'edited' ? input.payload : originalProposalPayload
      const effectiveReason =
        input.disposition === 'edited' || input.disposition === 'rejected'
          ? (input.reason ?? null)
          : (proposal.dispositionReason ?? null)
      await resumeWorkflowForProposal(container, em, {
        proposalId: proposal.id,
        workflowInstanceId: proposal.workflowInstanceId,
        stepId: proposal.stepId ?? null,
        disposition: proposal.disposition,
        selectedOptionId,
        proposalPayload: selectProposalPayloadOption(
          effectivePayload,
          selectedOptionId,
          proposal.agentId,
        ),
        reason: effectiveReason,
        tenantId: proposal.tenantId,
        organizationId: proposal.organizationId,
        userId: actorUserId,
      })
    }

    const result: DisposeProposalCommandResult = {
      proposalId: proposal.id,
      disposition: proposal.disposition,
      dispositionByUserId: nextDispositionByUserId,
      dispositionRule: nextDispositionRule,
      selectedOptionId: proposal.selectedOptionId ?? null,
      updatedAt: proposal.updatedAt.toISOString(),
    }
    proposalAuditSnapshots.set(result, { before, after, reviewerOverride })
    return result
  },
}

registerCommand(disposeProposalCommand)

export { disposeProposalCommand }
