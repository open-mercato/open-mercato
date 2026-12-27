/**
 * Workflow Activity Worker
 *
 * Background worker that processes async activities from the workflow queue.
 * Executes activities with timeout, logs events, and triggers workflow resume.
 *
 * This worker is auto-discovered by the queue system and processes jobs from
 * the 'workflow-activities' queue.
 */

import type { QueuedJob, JobContext, WorkerMeta } from '@open-mercato/queue'
import type { WorkflowActivityJob } from '../lib/activity-queue-types'
import type { EntityManager } from '@mikro-orm/core'
import type { AwilixContainer } from 'awilix'
import { createActivityWorkerHandler } from '../lib/activity-worker-handler'

// Worker metadata for auto-discovery.
// NOTE: `queue` MUST be a string literal (or locally-declared const) so the
// generator's AST-based extractor can resolve it when Node cannot import the
// .ts source file directly. Importing `WORKFLOW_ACTIVITIES_QUEUE_NAME` from
// another module breaks auto-discovery and silently drops the worker from
// `modules.generated.ts`.
const WORKFLOW_ACTIVITIES_QUEUE = 'workflow-activities'
const DEFAULT_CONCURRENCY = 1
const envConcurrency = process.env.WORKERS_WORKFLOW_ACTIVITIES_CONCURRENCY

export const metadata: WorkerMeta = {
  queue: WORKFLOW_ACTIVITIES_QUEUE,
  id: 'workflows:workflow-activities',
  concurrency: envConcurrency ? parseInt(envConcurrency, 10) : DEFAULT_CONCURRENCY,
}

type HandlerContext = { resolve: <T = unknown>(name: string) => T; container?: AwilixContainer }

/**
 * Process a workflow activity job.
 *
 * Reuse the CLI worker's full dispatcher so retry, deadline and idempotency
 * semantics stay identical for every job kind.
 *
 * @param job - The queued job containing activity payload
 * @param ctx - Job context with DI container access
 */
export default async function handle(
  job: QueuedJob<WorkflowActivityJob>,
  ctx: JobContext & HandlerContext
): Promise<void> {
  // Resolve services from DI container
  const em = ctx.resolve<EntityManager>('em')

  // Prefer the real per-job DI container when supplied by the worker runner so
  // downstream CommandBus admission sees exact registrations (hasRegistration).
  const container = (ctx.container ?? ctx) as unknown as AwilixContainer

  await createActivityWorkerHandler(em, container)(job, ctx)
}
