import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { RbacService } from '../../auth/services/rbacService'
import type { ProgressService } from '../../progress/lib/progressService'
import { applyInventoryImport } from '../lib/inventoryImportService'
import {
  INVENTORY_IMPORT_JOB_TYPE,
  INVENTORY_IMPORT_QUEUE,
  INVENTORY_IMPORT_WORKER_ID,
  type InventoryImportJobPayload,
} from '../lib/inventoryImportJobs'

const heartbeatIntervalMs = 5_000

export const metadata: WorkerMeta = {
  queue: INVENTORY_IMPORT_QUEUE,
  id: INVENTORY_IMPORT_WORKER_ID,
  concurrency: 1,
}

export default async function handle(job: QueuedJob<InventoryImportJobPayload>, _worker: JobContext): Promise<void> {
  const { progressJobId, input } = job.payload
  const { tenantId, organizationId, performedBy: userId } = input
  const organizationIds = [organizationId]
  const scope = { tenantId, organizationId, organizationIds, userId }
  const container = await createRequestContainer()
  const progress = container.resolve<ProgressService>('progressService')
  const current = await progress.getJob(progressJobId, scope)
  if (current?.jobType !== INVENTORY_IMPORT_JOB_TYPE || current.startedByUserId !== userId) return

  const active = await progress.startJob(progressJobId, scope)
  if (active.status !== 'running') return

  const { translate } = await resolveTranslations()
  const heartbeat = setInterval(() => {
    void progress.touchJobHeartbeat?.(progressJobId, scope).catch(() => undefined)
  }, heartbeatIntervalMs)
  heartbeat.unref()

  try {
    const rbac = container.resolve<RbacService>('rbacService')
    if (!(await rbac.userHasAllFeatures(userId, ['wms.import'], { tenantId, organizationId }))) {
      await progress.failJob(progressJobId, {
        errorMessage: translate('wms.errors.forbidden', 'Forbidden'),
        nonRestartable: true,
      }, scope)
      return
    }

    const ctx: CommandRuntimeContext = {
      container,
      auth: { sub: userId, tenantId, orgId: organizationId },
      organizationScope: null,
      selectedOrganizationId: organizationId,
      organizationIds,
    }
    const result = await applyInventoryImport(ctx, input, async (processedCount) => {
      if (processedCount % 25 === 0 || processedCount === input.rows.length) {
        await progress.updateProgress(progressJobId, { processedCount }, scope)
      }
    })
    await progress.completeJob(progressJobId, { resultSummary: result }, scope)
  } catch (error) {
    const resultSummary = isCrudHttpError(error) ? error.body : undefined
    await progress.failJob(progressJobId, {
      errorMessage: translate('wms.backend.inventory.import.errors.apply', 'Import failed.'),
      ...(resultSummary ? { resultSummary } : {}),
    }, scope)
    if (!resultSummary) throw error
  } finally {
    clearInterval(heartbeat)
  }
}
