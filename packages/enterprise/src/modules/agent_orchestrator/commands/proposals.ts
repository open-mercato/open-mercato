import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { AgentProposal } from '../data/entities'
import { agentProposalSchema, guardResultsSchema } from '../data/validators'
import { getProcessSubject } from '../lib/processes/subjectContext'
import { emitAgentOrchestratorEvent } from '../events'
import { invalidateAgentProposalCache } from '../lib/crudCache'

export const createAgentProposalSchema = z.object({
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
  agentId: z.string().min(1),
  runId: z.string().uuid(),
  payload: agentProposalSchema,
  confidence: z.number().nullable().optional(),
  workflowInstanceId: z.string().uuid().nullable().optional(),
  stepId: z.string().nullable().optional(),
  /** Output-phase guardrail verdict checks (Phase 1). Null when guardrails are off. */
  guardResults: guardResultsSchema.nullable().optional(),
  /** `eval` and `draft` keep replay/dry-run proposals out of the operator caseload; they are never disposed. */
  source: z.enum(['runtime', 'eval', 'draft']).optional(),
})
export type CreateAgentProposalInput = z.infer<typeof createAgentProposalSchema>

/**
 * Persists (without flushing) the proposal row on `em`, so a caller can commit
 * it in the same unit of work as another write (`runs.complete` settling an
 * external run). Follow a successful flush with `announceAgentProposalCreated`.
 */
export function persistAgentProposal(em: EntityManager, input: CreateAgentProposalInput): AgentProposal {
  // An empty option set is the agent saying it has nothing to propose. It gets its
  // own terminus at creation: queueing it for review would park the WAIT_FOR_SIGNAL
  // step on a decision no operator can make.
  const proposesNothing = input.payload.options.length === 0
  const proposal = em.create(AgentProposal, {
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    agentId: input.agentId,
    runId: input.runId,
    payload: input.payload,
    confidence: input.confidence ?? null,
    workflowInstanceId: input.workflowInstanceId ?? null,
    stepId: input.stepId ?? null,
    guardResults: input.guardResults ?? null,
    source: input.source ?? 'runtime',
    disposition: proposesNothing ? 'none_proposed' : 'pending',
  })
  em.persist(proposal)
  return proposal
}

/** Cache invalidation + `agent_orchestrator.proposal.created`, after the proposal row committed. */
export async function announceAgentProposalCreated(
  container: Parameters<typeof invalidateAgentProposalCache>[0],
  proposal: AgentProposal,
  optionCount: number,
): Promise<void> {
  await invalidateAgentProposalCache(
    container,
    { id: proposal.id, tenantId: proposal.tenantId, organizationId: proposal.organizationId },
    'agent_orchestrator.proposals.create',
  )

  // `subject` (process projection spec, 2026-06-25): the INVOKE_AGENT node's
  // business-record descriptor, read from the async-scoped binding the workflow
  // bridge established. Additive optional payload field, never a column — the
  // projection subscriber persists it onto `agent_processes` only.
  await emitAgentOrchestratorEvent('agent_orchestrator.proposal.created', {
    id: proposal.id,
    runId: proposal.runId,
    agentId: proposal.agentId,
    // Carried on the event so subscribers and the caseload can tell a replay
    // from production work WITHOUT re-reading the row.
    source: proposal.source,
    // How many mutually-exclusive alternatives the agent offered (additive).
    optionCount,
    workflowInstanceId: proposal.workflowInstanceId,
    stepId: proposal.stepId,
    subject: getProcessSubject() ?? null,
    tenantId: proposal.tenantId,
    organizationId: proposal.organizationId,
  }, {
    persistent: true,
    tenantId: proposal.tenantId,
    organizationId: proposal.organizationId,
  })
}

// dispose lives in area 03.
const createAgentProposalCommand: CommandHandler<CreateAgentProposalInput, { proposalId: string }> = {
  id: 'agent_orchestrator.proposals.create',
  async execute(rawInput, ctx) {
    const input = createAgentProposalSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const proposal = persistAgentProposal(em, input)
    await em.flush()
    await announceAgentProposalCreated(ctx.container, proposal, input.payload.options.length)
    return { proposalId: proposal.id }
  },
}

registerCommand(createAgentProposalCommand)
