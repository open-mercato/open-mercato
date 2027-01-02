import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { emitAgentOrchestratorEvent } from '../../events'
import type { AgentProposalDisposition } from '../../data/entities'

const logger = createLogger('agent_orchestrator').child({ component: 'disposition-resume' })

export type ResumeWorkflowForProposalInput = {
  proposalId: string
  workflowInstanceId: string
  stepId: string | null
  disposition: AgentProposalDisposition
  selectedOptionId?: string | null
  proposalPayload?: unknown
  reason?: string | null
  tenantId: string
  organizationId: string
  userId?: string | null
}

/**
 * Human-path resume seam (area 03 → area 02).
 *
 * Emits the `agent_orchestrator.proposal.ready { workflowInstanceId, stepId, proposalId }`
 * audit/broadcast event, then delivers the resume signal to the parked workflow
 * instance via the workflows module's `sendSignal`. Area 02's `WAIT_FOR_SIGNAL`
 * keys on `signalName = 'agent_orchestrator.proposal.ready'` and matches the
 * parked instance by `workflowInstanceId`; the merged `disposition`,
 * `selectedOptionId` (when approved/edited), and narrowed `proposalPayload`
 * (carrying only the chosen option at `options[0]`) land in
 * `WorkflowInstance.context` so the downstream effector applies the approved
 * (possibly edited) option. A `rejected` proposal resumes too — the workflow
 * definition's effector transition condition (`disposition ∈ {auto_approved,
 * approved, edited}`) skips the effector.
 *
 * The auto-approve path NEVER reaches here (the executor proceeded inline and
 * never parked). `proposal.ready` is therefore the human-path resume signal only.
 *
 * `workflows` is an optional peer: the resume is best-effort and degrades
 * gracefully (logs) when the module is absent, so the disposition itself is
 * already committed and audited regardless of signal delivery.
 */
export async function resumeWorkflowForProposal(
  container: AwilixContainer,
  em: EntityManager,
  input: ResumeWorkflowForProposalInput,
): Promise<void> {
  await emitAgentOrchestratorEvent(
    'agent_orchestrator.proposal.ready',
    {
      workflowInstanceId: input.workflowInstanceId,
      stepId: input.stepId,
      proposalId: input.proposalId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    },
    { persistent: true },
  )

  try {
    const signalHandler = (await import(
      '@open-mercato/core/modules/workflows/lib/signal-handler'
    )) as typeof import('@open-mercato/core/modules/workflows/lib/signal-handler')
    await signalHandler.sendSignal(em, container, {
      instanceId: input.workflowInstanceId,
      signalName: 'agent_orchestrator.proposal.ready',
      payload: {
        proposalId: input.proposalId,
        stepId: input.stepId,
        disposition: input.disposition,
        ...(input.selectedOptionId ? { selectedOptionId: input.selectedOptionId } : {}),
        proposalPayload: input.proposalPayload,
        ...(input.reason != null ? { reason: input.reason } : {}),
      },
      userId: input.userId ?? undefined,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    })
  } catch (error) {
    logger.warn('proposal.ready resume signal not delivered', {
      workflowInstanceId: input.workflowInstanceId,
      proposalId: input.proposalId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}
