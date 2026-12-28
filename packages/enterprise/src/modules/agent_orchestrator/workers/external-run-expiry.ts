import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { AGENT_ORCHESTRATOR_EXTERNAL_RUN_EXPIRY_QUEUE } from '../lib/queue'
import {
  AGENT_EXTERNAL_RUN_SERVICE_DI_KEY,
  type AgentExternalRunServiceImpl,
} from '../lib/runtime/agentExternalRunService'

const logger = createLogger('agent_orchestrator').child({ worker: 'agent-external-run-expiry' })

/**
 * Backstop for hosted runtimes: a run in `waiting_external` past
 * `external_expires_at` fails with `external_timeout` and its runner is asked to
 * cancel; an external run left `running` more than the grace period after its
 * settlement claim fails with `external_settlement_interrupted`; one stuck
 * `running` and never parked fails with `external_start_interrupted`. Either way
 * the workflow step resumes down its error route. Settled runs whose workflow
 * delivery failed (`external_delivery_pending`) are redelivered. System-scoped, filtered in SQL
 * with a batch limit, and idempotent: a run settled meanwhile loses the claim.
 */
export const metadata: WorkerMeta = {
  queue: AGENT_ORCHESTRATOR_EXTERNAL_RUN_EXPIRY_QUEUE,
  id: 'agent_orchestrator:agent-external-run-expiry',
  concurrency: 1,
}

export default async function handle(_job: QueuedJob<Record<string, never>>, _ctx: JobContext): Promise<void> {
  const container = await createRequestContainer()
  try {
    const service = container.resolve<AgentExternalRunServiceImpl>(AGENT_EXTERNAL_RUN_SERVICE_DI_KEY)
    const result = await service.sweepExpired()
    const acted = result.expired + result.interrupted + result.startInterrupted + result.redelivered + result.failed
    if (acted > 0) logger.info('external run expiry sweep finished', result)
  } catch (error) {
    logger.warn('external run expiry sweep failed', { error: error instanceof Error ? error.message : String(error) })
    getTelemetryRuntime()?.reportError(error, { module: 'agent_orchestrator', code: 'agent_orchestrator.external_run_expiry_failed' })
  }
}
