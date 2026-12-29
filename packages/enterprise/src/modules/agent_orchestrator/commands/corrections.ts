import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  enforceCommandOptimisticLock,
  enforceRecordGoneIsConflict,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { AgentRun, AgentEvalCase } from '../data/entities'
import { correctionAction } from '../data/validators'
import { draftEvalCase, recordCorrection } from '../lib/trace/correctionService'
import { canonicalInputKey } from '../lib/eval/canonicalInputKey'
import { reconstructRunInputWithFiles } from '../lib/runtime/fileInput'
import { emitAgentOrchestratorEvent } from '../events'
import {
  AGENT_CORRELATION_KEY,
  PROPOSAL_CORRELATION_KEY,
  RUN_CORRELATION_KEY,
  WORKFLOW_INSTANCE_CORRELATION_KEY,
} from '../lib/identity/runActionCorrelation'

const EVAL_CASE_RESOURCE = 'agent_orchestrator.eval_case'

// ── corrections.create ──────────────────────────────────────────────────────

const createCorrectionCommandSchema = z.object({
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
  proposalId: z.string().uuid(),
  agentRunId: z.string().uuid().nullable().optional(),
  workflowInstanceId: z.string().uuid().nullable().optional(),
  stepId: z.string().nullable().optional(),
  agentDefinitionId: z.string().min(1),
  correctedByUserId: z.string().uuid(),
  action: correctionAction,
  proposedValue: z.unknown(),
  correctedValue: z.unknown().optional(),
  reason: z.string().min(1),
  /** Run input for the auto-drafted eval case; resolved from the run when absent. */
  evalInput: z.unknown().optional(),
})
export type CreateCorrectionCommandInput = z.infer<typeof createCorrectionCommandSchema>
export type CreateCorrectionCommandResult = { correctionId: string; evalCaseId: string }

const createCorrectionCommand: CommandHandler<CreateCorrectionCommandInput, CreateCorrectionCommandResult> = {
  id: 'agent_orchestrator.corrections.create',
  async buildLog({ input, result }) {
    const correlation: Record<string, string> = {
      [PROPOSAL_CORRELATION_KEY]: input.proposalId,
      [AGENT_CORRELATION_KEY]: input.agentDefinitionId,
    }
    if (input.agentRunId) correlation[RUN_CORRELATION_KEY] = input.agentRunId
    if (input.workflowInstanceId) correlation[WORKFLOW_INSTANCE_CORRELATION_KEY] = input.workflowInstanceId
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('agent_orchestrator.audit.corrections.create', 'Record correction'),
      replayable: false,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      actorUserId: input.correctedByUserId,
      resourceKind: 'agent_orchestrator.correction',
      resourceId: result.correctionId,
      relatedResourceKind: EVAL_CASE_RESOURCE,
      relatedResourceId: result.evalCaseId,
      context: { action: input.action, correlation },
    }
  },
  async execute(rawInput, ctx) {
    const input = createCorrectionCommandSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()

    // Resolve the eval-case input from the run when the caller did not supply it.
    let evalInput = input.evalInput
    if (evalInput === undefined && input.agentRunId) {
      const run = await findOneWithDecryption(
        em,
        AgentRun,
        {
          id: input.agentRunId,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
        },
        undefined,
        { tenantId: input.tenantId, organizationId: input.organizationId },
      )
      evalInput = run ? reconstructRunInputWithFiles(run.input, run.inputAttachments) : null
    }

    const result = await recordCorrection(em, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      proposalId: input.proposalId,
      agentRunId: input.agentRunId ?? null,
      workflowInstanceId: input.workflowInstanceId ?? null,
      stepId: input.stepId ?? null,
      agentDefinitionId: input.agentDefinitionId,
      correctedByUserId: input.correctedByUserId,
      action: input.action,
      proposedValue: input.proposedValue,
      correctedValue: input.correctedValue ?? null,
      reason: input.reason,
      evalInput: evalInput ?? null,
    })

    await emitAgentOrchestratorEvent(
      'agent_orchestrator.proposal.corrected',
      {
        id: result.correctionId,
        proposalId: input.proposalId,
        // Additive (process projection spec): corrections joinable to a process.
        workflowInstanceId: input.workflowInstanceId ?? null,
        action: input.action,
        correctedByUserId: input.correctedByUserId,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      },
      { persistent: true, ...organizationEventScope(input) },
    )
    await emitAgentOrchestratorEvent(
      'agent_orchestrator.eval_case.created',
      {
        id: result.evalCaseId,
        sourceType: 'correction',
        sourceId: result.correctionId,
        agentDefinitionId: input.agentDefinitionId,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      },
      { persistent: true, ...organizationEventScope(input) },
    )

    return result
  },
}

// ── evalCases.createFromRun ─────────────────────────────────────────────────

const createEvalCaseFromRunCommandSchema = z.object({
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
  agentRunId: z.string().uuid(),
})
export type CreateEvalCaseFromRunCommandInput = z.infer<typeof createEvalCaseFromRunCommandSchema>
export type CreateEvalCaseFromRunCommandResult = {
  evalCaseId: string
  status: string
  created: boolean
}

const createEvalCaseFromRunCommand: CommandHandler<
  CreateEvalCaseFromRunCommandInput,
  CreateEvalCaseFromRunCommandResult
> = {
  id: 'agent_orchestrator.evalCases.createFromRun',
  async execute(rawInput, ctx) {
    const input = createEvalCaseFromRunCommandSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()

    const run = await findOneWithDecryption(
      em,
      AgentRun,
      {
        id: input.agentRunId,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        deletedAt: null,
      },
      undefined,
      { tenantId: input.tenantId, organizationId: input.organizationId },
    )
    if (!run) throw new CrudHttpError(404, { error: '[internal] run not found' })

    // Idempotent: one golden-run case per run — re-adding returns the existing draft.
    const existing = await em.findOne(AgentEvalCase, {
      sourceType: 'golden_run',
      sourceId: run.id,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      deletedAt: null,
    })
    if (existing) {
      return { evalCaseId: existing.id, status: existing.status, created: false }
    }

    const evalCase = await draftEvalCase(em, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      sourceType: 'golden_run',
      sourceId: run.id,
      agentDefinitionId: run.agentId,
      input: reconstructRunInputWithFiles(run.input ?? {}, run.inputAttachments),
      expected: run.output ?? null,
    })

    await emitAgentOrchestratorEvent(
      'agent_orchestrator.eval_case.created',
      {
        id: evalCase.id,
        sourceType: 'golden_run',
        sourceId: run.id,
        agentDefinitionId: run.agentId,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      },
      { persistent: true, ...organizationEventScope(input) },
    )

    return { evalCaseId: evalCase.id, status: evalCase.status, created: true }
  },
}

// ── evalCases.approve ───────────────────────────────────────────────────────

const approveEvalCaseCommandSchema = z.object({
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
  evalCaseId: z.string().uuid(),
  approvedByUserId: z.string().uuid(),
})
export type ApproveEvalCaseCommandInput = z.infer<typeof approveEvalCaseCommandSchema>
export type ApproveEvalCaseCommandResult = { evalCaseId: string; status: string; updatedAt: string }

const approveEvalCaseCommand: CommandHandler<ApproveEvalCaseCommandInput, ApproveEvalCaseCommandResult> = {
  id: 'agent_orchestrator.evalCases.approve',
  async execute(rawInput, ctx) {
    const input = approveEvalCaseCommandSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()

    // Decrypt the input so the match key is recomputed over PLAINTEXT — the same
    // basis `evaluateRun` uses to golden-match a live run. Every write path now
    // stamps `input_key`, but rows written before it did carry a null key that no
    // migration can compute (the input is encrypted), so approve still recomputes
    // it to guarantee an approved case is always match-eligible against its input.
    const evalCase = await findOneWithDecryption(
      em,
      AgentEvalCase,
      {
        id: input.evalCaseId,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        deletedAt: null,
      },
      undefined,
      { tenantId: input.tenantId, organizationId: input.organizationId },
    )
    if (!evalCase) {
      enforceRecordGoneIsConflict({
        resourceKind: EVAL_CASE_RESOURCE,
        resourceId: input.evalCaseId,
        request: ctx.request ?? null,
      })
      throw new CrudHttpError(404, { error: '[internal] eval case not found' })
    }

    const freshInputKey = canonicalInputKey(evalCase.input ?? {})

    // Idempotent, but still self-heal a missing/stale match key on an
    // already-approved case (the legacy-null-key row this fix targets).
    if (evalCase.status === 'approved') {
      if (evalCase.inputKey !== freshInputKey) {
        await withAtomicFlush(
          em,
          [() => { evalCase.inputKey = freshInputKey }],
          { transaction: true, label: 'agent_orchestrator.evalCases.approve.healKey' },
        )
      }
      return { evalCaseId: evalCase.id, status: evalCase.status, updatedAt: evalCase.updatedAt.toISOString() }
    }
    if (evalCase.status !== 'draft') {
      throw new CrudHttpError(409, { error: '[internal] only draft eval cases can be approved' })
    }

    enforceCommandOptimisticLock({
      resourceKind: EVAL_CASE_RESOURCE,
      resourceId: evalCase.id,
      current: evalCase.updatedAt,
      request: ctx.request ?? null,
    })

    await withAtomicFlush(
      em,
      [
        () => {
          evalCase.status = 'approved'
          evalCase.approvedByUserId = input.approvedByUserId
          evalCase.inputKey = freshInputKey
        },
      ],
      { transaction: true, label: 'agent_orchestrator.evalCases.approve' },
    )

    await emitAgentOrchestratorEvent(
      'agent_orchestrator.eval_case.approved',
      {
        id: evalCase.id,
        agentDefinitionId: evalCase.agentDefinitionId,
        approvedByUserId: input.approvedByUserId,
        tenantId: evalCase.tenantId,
        organizationId: evalCase.organizationId,
      },
      { persistent: true, ...organizationEventScope(evalCase) },
    )

    return { evalCaseId: evalCase.id, status: evalCase.status, updatedAt: evalCase.updatedAt.toISOString() }
  },
}

// ── evalCases.archive ───────────────────────────────────────────────────────

const archiveEvalCaseCommandSchema = z.object({
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
  evalCaseId: z.string().uuid(),
})
export type ArchiveEvalCaseCommandInput = z.infer<typeof archiveEvalCaseCommandSchema>
export type ArchiveEvalCaseCommandResult = { evalCaseId: string; status: string; updatedAt: string }

/**
 * Retires a case from the replayable set. NOT a delete: an eval case is an
 * append-only >=6yr record, and a suite run that already referenced it must stay
 * interpretable. `approve` is the inverse.
 */
const archiveEvalCaseCommand: CommandHandler<ArchiveEvalCaseCommandInput, ArchiveEvalCaseCommandResult> = {
  id: 'agent_orchestrator.evalCases.archive',
  async execute(rawInput, ctx) {
    const input = archiveEvalCaseCommandSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()

    const evalCase = await em.findOne(AgentEvalCase, {
      id: input.evalCaseId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      deletedAt: null,
    })
    if (!evalCase) {
      enforceRecordGoneIsConflict({
        resourceKind: EVAL_CASE_RESOURCE,
        resourceId: input.evalCaseId,
        request: ctx.request ?? null,
      })
      throw new CrudHttpError(404, { error: '[internal] eval case not found' })
    }

    if (evalCase.status === 'archived') {
      return { evalCaseId: evalCase.id, status: evalCase.status, updatedAt: evalCase.updatedAt.toISOString() }
    }

    enforceCommandOptimisticLock({
      resourceKind: EVAL_CASE_RESOURCE,
      resourceId: evalCase.id,
      current: evalCase.updatedAt,
      request: ctx.request ?? null,
    })

    await withAtomicFlush(
      em,
      [() => { evalCase.status = 'archived' }],
      { transaction: true, label: 'agent_orchestrator.evalCases.archive' },
    )

    return { evalCaseId: evalCase.id, status: evalCase.status, updatedAt: evalCase.updatedAt.toISOString() }
  },
}

registerCommand(createCorrectionCommand)
registerCommand(createEvalCaseFromRunCommand)
registerCommand(approveEvalCaseCommand)
registerCommand(archiveEvalCaseCommand)

export { createCorrectionCommand, createEvalCaseFromRunCommand, approveEvalCaseCommand, archiveEvalCaseCommand }
