import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import type { ProgressService } from '../../progress/lib/progressService'
import { emitDataSyncEvent } from '../events'
import type { SyncRunService } from './sync-run-service'

export async function finalizeFailedRun(
  syncRunService: SyncRunService,
  progressService: ProgressService | null,
  runId: string,
  scope: { tenantId: string; organizationId: string; userId?: string | null },
  errorMessage: string,
  errorStack?: string,
) {
  const run = await syncRunService.markStatus(runId, 'failed', scope, errorMessage)
  if (run?.status !== 'failed') return null

  try {
    if (run.progressJobId) {
      await progressService?.failJob(run.progressJobId, {
        errorMessage,
        ...(errorStack ? { errorStack } : {}),
      }, scope)
    }
  } finally {
    await emitDataSyncEvent('data_sync.run.failed', {
      runId,
      integrationId: run.integrationId,
      entityType: run.entityType,
      direction: run.direction,
      error: errorMessage,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    }, organizationEventScope(scope))
  }
  return run
}
