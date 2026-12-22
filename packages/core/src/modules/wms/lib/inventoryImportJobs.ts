import { createHash } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createModuleQueue, type Queue } from '@open-mercato/queue'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { withAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ProgressService } from '../../progress/lib/progressService'
import type { InventoryImportApplyInput } from '../data/validators'

export const INVENTORY_IMPORT_QUEUE = 'wms-inventory-import'
export const INVENTORY_IMPORT_WORKER_ID = 'wms:inventory-import'
export const INVENTORY_IMPORT_JOB_TYPE = 'wms.inventory.import'

export type InventoryImportJobPayload = {
  progressJobId: string
  input: InventoryImportApplyInput
}

const logger = createLogger('wms')
const publicationTimeoutMs = 10_000
let queue: Queue<InventoryImportJobPayload> | undefined

export async function enqueueInventoryImport(ctx: CommandRuntimeContext, input: InventoryImportApplyInput): Promise<string | null> {
  const progress = ctx.container.resolve<ProgressService | undefined>('progressService', { allowUnregistered: true })
  if (!progress) return null
  const { translate } = await resolveTranslations()

  const { tenantId, organizationId, performedBy: userId, importBatchId } = input
  const scope = { tenantId, organizationId, userId }
  const lockKey = ['wms_inventory_import', tenantId, organizationId, userId, importBatchId].join(':').toLowerCase()
  const payloadHash = createHash('sha256').update(JSON.stringify(input)).digest('hex')
  const em = ctx.container.resolve<EntityManager>('em')
  const afterCommit: Array<() => void | Promise<void>> = []
  const { job, publish } = await withAdvisoryXactLock(em, lockKey, async (transaction) => {
    const visibleScope = {
      ...scope,
      listViewer: { userId, managedOrganizationIds: [], canManageWithoutOrganization: false },
    }
    const activeJobs = await progress.getActiveJobs(visibleScope)
    const matchesBatch = (job: (typeof activeJobs)[number]) =>
      job.jobType === INVENTORY_IMPORT_JOB_TYPE
        && job.startedByUserId === userId
        && job.meta?.importBatchId === importBatchId

    const active = activeJobs.find(matchesBatch)
    if (active && active.meta?.payloadHash !== payloadHash) {
      throw new CrudHttpError(409, {
        error: translate('wms.backend.inventory.import.errors.alreadyApplying', 'This import is already running. Wait for it to finish before changing the rows.'),
      })
    }
    const duplicate = active ?? (await progress.getRecentlyCompletedJobs(visibleScope)).find(
      (job) => matchesBatch(job) && job.meta?.payloadHash === payloadHash && job.resultSummary?.ok === true,
    )
    if (duplicate) return { job: duplicate, publish: false }

    const job = await progress.createJob({
      jobType: INVENTORY_IMPORT_JOB_TYPE,
      name: translate('wms.backend.inventory.import.dialog.title', 'Import CSV'),
      totalCount: input.rows.length,
      cancellable: false,
      meta: { importBatchId, payloadHash },
    }, { ...scope, em: transaction, deferAfterCommit: (callback) => afterCommit.push(callback) })
    return { job, publish: true }
  })

  if (!publish) return job.id

  try {
    for (const callback of afterCommit) await callback()
    queue ??= createModuleQueue<InventoryImportJobPayload>(INVENTORY_IMPORT_QUEUE, { concurrency: 1 })
    const deadline = new AbortController()
    try {
      await Promise.race([
        queue.enqueue({ progressJobId: job.id, input }),
        wait(publicationTimeoutMs, undefined, { signal: deadline.signal, ref: false }).then(() => {
          throw new Error('[internal] Inventory import queue publication timed out')
        }),
      ])
    } finally {
      deadline.abort()
    }
  } catch (error) {
    const message = translate('wms.backend.inventory.import.errors.apply', 'Import failed.')
    const failed = await progress.failJob(job.id, {
      errorMessage: message,
      nonRestartable: true,
      onlyFromPending: true,
    }, scope)
    if (failed.status === 'running' || failed.status === 'completed') return job.id
    logger.error('Failed to queue inventory import', { err: error, progressJobId: job.id })
    getTelemetryRuntime()?.reportError(error, { module: 'wms', code: 'wms.inventory_import_enqueue_failed' })
    throw new CrudHttpError(503, { error: message })
  }

  return job.id
}

export async function getInventoryImportJob(
  ctx: CommandRuntimeContext,
  progressJobId: string,
) {
  const { auth, selectedOrganizationId } = ctx
  if (!auth?.tenantId || !auth.sub || auth.isApiKey || !selectedOrganizationId) return null
  const progress = ctx.container.resolve<ProgressService | undefined>('progressService', { allowUnregistered: true })
  const job = await progress?.getJob(progressJobId, {
    tenantId: auth.tenantId,
    organizationId: selectedOrganizationId,
    userId: auth.sub,
  })
  if (
    job?.jobType !== INVENTORY_IMPORT_JOB_TYPE
    || job.startedByUserId !== auth.sub
    || job.tenantId !== auth.tenantId
    || job.organizationId !== selectedOrganizationId
  ) return null
  return job
}
