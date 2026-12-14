import type { EntityManager } from '@mikro-orm/postgresql'
import { AgentProposal, AgentRun } from '../../../data/entities'
import { AGENT_ORCHESTRATOR_OTEL_EXPORT_QUEUE, getAgentOrchestratorQueue } from '../../queue'
import { enqueueOtelExportForDisposedProposal, type DisposedProposalRun, type DisposedProposalScope } from './exportJob'
import type { OtelExportContainer } from './exportSettings'

/** The run a proposal belongs to (its agent and completion time); scoped to the tenant and organization. */
export async function findDisposedProposalRun(
  em: EntityManager,
  scope: DisposedProposalScope,
): Promise<DisposedProposalRun | null> {
  const proposal = await em.findOne(
    AgentProposal,
    { id: scope.proposalId, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
    { fields: ['id', 'runId', 'agentId'] },
  )
  if (!proposal) return null
  const run = await em.findOne(
    AgentRun,
    { id: proposal.runId, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
    { fields: ['id', 'status', 'createdAt', 'completedAt'] },
  )
  if (!run) return null
  return {
    runId: run.id,
    agentId: proposal.agentId,
    runStatus: run.status,
    runCreatedAt: run.createdAt,
    runCompletedAt: run.completedAt ?? null,
  }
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
