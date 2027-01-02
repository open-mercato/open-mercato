import type { EntityManager } from '@mikro-orm/postgresql'
import { publishWithTimeout } from '@open-mercato/queue/publication'
import { runWithRequestScopeContainer, type RequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { ProcessInstance } from '../../data/entities'
import { emitAgentOrchestratorEvent } from '../../events'
import { AGENT_ORCHESTRATOR_PROCESS_EXECUTION_QUEUE, getAgentOrchestratorQueue } from '../queue'

const logger = createLogger('agent_orchestrator').child({ component: 'process-start-publication' })
const CLAIM_DURATION_MS = 30_000
const ENQUEUE_TIMEOUT_MS = 5_000
const SWEEP_LIMIT = 20

type ExecutionScope = Pick<ProcessInstance, 'id' | 'tenantId' | 'organizationId'>

async function publishProcessStart(container: RequestScopeContainer, execution: ExecutionScope): Promise<void> {
  const em = container.resolve<EntityManager>('em').fork()
  const now = new Date()
  const claimUntil = new Date(now.getTime() + CLAIM_DURATION_MS)
  const live = { ...execution, deletedAt: null, status: 'running' as const }
  const claimed = await em.nativeUpdate(ProcessInstance, {
    ...live,
    startPublishAfter: { $lte: now },
  }, { startPublishAfter: claimUntil })
  if (!claimed) return

  const claim = { ...execution, startPublishAfter: claimUntil }
  const pending = await em.findOne(ProcessInstance, { ...live, ...claim }, {
    fields: ['processDefinitionId', 'workflowId', 'triggeredBy', 'startEventPublishedAt'],
  })
  if (!pending) return

  const jobId = `agent-process-${execution.id}`
  if (!pending.startEventPublishedAt) {
    // The typed emitter treats a missing bus as best-effort. Publication cannot
    // acknowledge an event without a bus bound to this request or worker scope.
    if (!container.resolve('eventBus')) throw new Error('[internal] Process start event bus unavailable')
    await publishWithTimeout(() => runWithRequestScopeContainer(container, () => emitAgentOrchestratorEvent(
      'agent_orchestrator.process.execution.started',
      { ...execution, processDefinitionId: pending.processDefinitionId, workflowId: pending.workflowId, triggeredBy: pending.triggeredBy },
      {
        persistent: true,
        tenantId: execution.tenantId,
        organizationId: execution.organizationId,
        enqueue: { jobId: `${jobId}-started`, timeoutMs: ENQUEUE_TIMEOUT_MS },
      },
    )), ENQUEUE_TIMEOUT_MS)
    const updated = await em.nativeUpdate(ProcessInstance, claim, { startEventPublishedAt: new Date() })
    if (!updated) return
  }

  await getAgentOrchestratorQueue(AGENT_ORCHESTRATOR_PROCESS_EXECUTION_QUEUE).enqueue(
    { executionId: execution.id },
    { jobId: `${jobId}-starter`, timeoutMs: ENQUEUE_TIMEOUT_MS },
  )
  await em.nativeUpdate(ProcessInstance, claim, { starterEnqueuedAt: new Date(), startPublishAfter: null })
}

export async function tryPublishProcessStart(container: RequestScopeContainer, execution: ExecutionScope): Promise<void> {
  try {
    await publishProcessStart(container, execution)
  } catch (error) {
    logger.warn('Process start publication will be retried', { executionId: execution.id, err: error })
    getTelemetryRuntime()?.reportError(error, {
      module: 'agent_orchestrator',
      code: 'agent_orchestrator.process_start_publication_failed',
    })
  }
}

export async function sweepProcessStarts(container: RequestScopeContainer, signal: AbortSignal): Promise<void> {
  const em = container.resolve<EntityManager>('em').fork()
  const due = await em.find(ProcessInstance, {
    status: 'running',
    deletedAt: null,
    startPublishAfter: { $lte: new Date() },
  }, {
    fields: ['id', 'tenantId', 'organizationId'],
    orderBy: { startPublishAfter: 'asc', id: 'asc' },
    limit: SWEEP_LIMIT,
  })
  for (const { id, tenantId, organizationId } of due) {
    if (signal.aborted) return
    await tryPublishProcessStart(container, { id, tenantId, organizationId })
  }
}
