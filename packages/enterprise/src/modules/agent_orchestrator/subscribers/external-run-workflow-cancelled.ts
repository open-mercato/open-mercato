import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  AGENT_EXTERNAL_RUN_SERVICE_DI_KEY,
  type AgentExternalRunServiceImpl,
} from '../lib/runtime/agentExternalRunService'

const logger = createLogger('agent_orchestrator').child({ subscriber: 'external-run-workflow-cancelled' })

/**
 * A cancelled workflow instance no longer waits for its external agent runs:
 * each run still in `waiting_external` for that instance is cancelled in AO and
 * its runner is asked to stop the hosted conversation. A run whose runner is
 * still starting is cancelled too; its starter then cannot park it and stops
 * the call it opened.
 */
export const metadata = {
  event: 'workflows.instance.cancelled',
  persistent: true,
  id: 'agent_orchestrator:external-run-workflow-cancelled',
}

function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

export default async function handle(
  payload: unknown,
  ctx: { resolve: <T = unknown>(name: string) => T },
): Promise<void> {
  const record = (payload ?? {}) as Record<string, unknown>
  const workflowInstanceId = readString(record, 'id')
  const tenantId = readString(record, 'tenantId')
  const organizationId = readString(record, 'organizationId')
  if (!workflowInstanceId || !tenantId || !organizationId) return
  try {
    const service = ctx.resolve<AgentExternalRunServiceImpl>(AGENT_EXTERNAL_RUN_SERVICE_DI_KEY)
    const cancelled = await service.cancelForWorkflowInstance({ tenantId, organizationId, workflowInstanceId })
    if (cancelled > 0) logger.info('cancelled external agent runs of a cancelled workflow', { workflowInstanceId, cancelled })
  } catch (error) {
    logger.warn('could not cancel external agent runs of a cancelled workflow', {
      workflowInstanceId,
      error: error instanceof Error ? error.message : String(error),
    })
    getTelemetryRuntime()?.reportError(error, {
      module: 'agent_orchestrator',
      code: 'agent_orchestrator.external_run_workflow_cancel_failed',
      attributes: { workflowInstanceId },
    })
    throw error
  }
}
