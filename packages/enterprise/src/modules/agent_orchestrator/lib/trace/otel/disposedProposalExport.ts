import type { EntityManager } from '@mikro-orm/postgresql'
import { AgentProposal } from '../../../data/entities'
import { AGENT_ORCHESTRATOR_OTEL_EXPORT_QUEUE, getAgentOrchestratorQueue } from '../../queue'
import { enqueueOtelExportForDisposedProposal, type DisposedProposalScope } from './exportJob'
import type { OtelExportContainer } from './exportSettings'

/** The run (and its agent) a proposal belongs to; scoped to the tenant and organization. */
export async function findDisposedProposalRun(
  em: EntityManager,
  scope: DisposedProposalScope,
): Promise<{ runId: string; agentId: string } | null> {
  const proposal = await em.findOne(
    AgentProposal,
    { id: scope.proposalId, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
    { fields: ['id', 'runId', 'agentId'] },
  )
  return proposal ? { runId: proposal.runId, agentId: proposal.agentId } : null
}

/** Called by the `proposal.disposed` subscriber so the run's export carries the decision. */
export async function enqueueOtelExportForDisposedProposalEvent(
  em: EntityManager,
  container: OtelExportContainer,
  payload: unknown,
): Promise<boolean> {
  return enqueueOtelExportForDisposedProposal(payload, container, {
    enqueue: (job, options) => getAgentOrchestratorQueue(AGENT_ORCHESTRATOR_OTEL_EXPORT_QUEUE).enqueue(job, options),
    findProposalRun: (scope) => findDisposedProposalRun(em, scope),
  })
}
