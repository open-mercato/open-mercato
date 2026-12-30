import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import {
  AGENT_ORCHESTRATOR_LLM_JUDGE_QUEUE,
  AGENT_ORCHESTRATOR_OTEL_EXPORT_QUEUE,
  getAgentOrchestratorQueue,
  type LlmJudgeJobPayload,
} from '../lib/queue'
import { createModelJudge, runLlmJudgeForRun } from '../lib/eval/llmJudge'
import { enqueueOtelExportForRunEvent } from '../lib/trace/otel/exportJob'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('agent_orchestrator').child({ worker: 'llm-judge' })

/**
 * Async, sampled, warn-only llm_judge tier (gap-04/08/09). Enqueued from the
 * trace ingest command for a sampled subset of runs; scores each run's output
 * against the tenant's enabled llm_judge assertions and appends warn results.
 * Never on the critical path — a model/provider failure only logs (the run's
 * gate verdict already stands). Judge results usually land after the run's
 * OTel export, so a job whose run has committed judge results (written now or
 * by an earlier delivery of this job) re-enqueues that export. Export ids are
 * deterministic, so a repeated export merges. A failed export enqueue fails the
 * job, so the queue retry re-sends the already-committed results.
 */
export const metadata: WorkerMeta = {
  queue: AGENT_ORCHESTRATOR_LLM_JUDGE_QUEUE,
  id: 'agent_orchestrator:llm-judge',
  concurrency: 1,
}

export default async function handle(job: QueuedJob<LlmJudgeJobPayload>, _ctx: JobContext): Promise<void> {
  const { runId, scope } = job.payload
  if (!runId || !scope?.tenantId || !scope?.organizationId) return

  const container = await createRequestContainer()
  const em = (container.resolve('em') as EntityManager).fork()
  let committedResults = 0
  try {
    const result = await runLlmJudgeForRun(em, scope, runId, createModelJudge(container, scope))
    committedResults = result.judged + result.skipped
  } catch (error) {
    // Warn-only tier: a judge/provider failure must not fail the job loudly or
    // affect the run's gate verdict. Log and report only the error shape (never
    // the raw error object or message, which can carry decrypted prompt/input/output).
    const errorName = error instanceof Error ? error.name : 'unknown'
    logger.warn('llm_judge scoring failed', {
      runId,
      errorName,
    })
    getTelemetryRuntime()?.reportError(new Error(errorName), {
      module: 'agent_orchestrator',
      code: 'llm_judge_scoring_failed',
      attributes: { runId },
    })
  }
  if (committedResults === 0) return
  let exportEnqueueError: unknown = null
  await enqueueOtelExportForRunEvent({ id: runId, tenantId: scope.tenantId }, container, {
    enqueue: async (exportJob, options) => {
      try {
        return await getAgentOrchestratorQueue(AGENT_ORCHESTRATOR_OTEL_EXPORT_QUEUE).enqueue(exportJob, options)
      } catch (error) {
        exportEnqueueError = error
        throw error
      }
    },
  })
  if (exportEnqueueError) {
    throw new Error('[internal] llm_judge could not enqueue the OTel re-export; retrying the job', {
      cause: exportEnqueueError,
    })
  }
}
