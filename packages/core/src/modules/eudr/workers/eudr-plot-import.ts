import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
// Eagerly register EUDR plot command handlers into this worker's module graph.
// Command handlers are lazy-loaded (#3703), so a queue worker must not assume
// the host registry already wired `eudr.plots.create` into its shared instance.
import '../commands/plots'
import {
  EUDR_PLOT_IMPORT_JOB_TYPE,
  EUDR_PLOT_IMPORT_QUEUE,
  importPlotsWithProgress,
  resolveEudrProgressService,
  type PlotImportJobPayload,
} from '../lib/plotImport'

const logger = createLogger('eudr').child({ component: 'workers/eudr-plot-import' })

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

export const metadata: WorkerMeta = {
  queue: EUDR_PLOT_IMPORT_QUEUE,
  id: EUDR_PLOT_IMPORT_JOB_TYPE,
  concurrency: 1,
}

export default async function handle(
  job: QueuedJob<PlotImportJobPayload>,
  _ctx: HandlerContext,
): Promise<void> {
  const container = await createRequestContainer()
  const progressService = resolveEudrProgressService(container)
  if (!progressService) {
    logger.warn('EUDR plot import job acknowledged without running: the progress module is not enabled', {
      worker: metadata.id,
      progressJobId: job.payload.progressJobId,
    })
    return
  }

  try {
    await importPlotsWithProgress({
      container,
      payload: job.payload,
    })
  } catch (error) {
    try {
      await progressService.failJob(
        job.payload.progressJobId,
        {
          errorMessage: error instanceof Error ? error.message : 'Plot import failed',
        },
        {
          tenantId: job.payload.scope.tenantId,
          organizationId: job.payload.scope.organizationId,
          userId: job.payload.scope.userId,
        },
      )
    } catch (failError) {
      logger.error('Could not mark EUDR plot import progress job as failed', {
        progressJobId: job.payload.progressJobId,
        err: failError,
      })
      getTelemetryRuntime()?.reportError(failError, {
        module: 'eudr',
        code: 'eudr.plot_import_fail_job_failed',
        attributes: { progressJobId: job.payload.progressJobId },
      })
    }
    throw error
  }
}
