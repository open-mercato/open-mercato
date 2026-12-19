import { createHash } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createModuleQueue, type Queue } from '@open-mercato/queue'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { withAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { ProgressJob } from '../../progress/data/entities'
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

export async function enqueueInventoryImport(ctx: CommandRuntimeContext, input: InventoryImportApplyInput): Promise<string> {
  const { translate } = await resolveTranslations()
  const progress = tryResolve<ProgressService>(ctx.container, 'progressService')
  if (!progress) {
    throw new CrudHttpError(503, { error: translate('wms.backend.inventory.import.errors.apply', 'Import failed.') })
  }

  const { tenantId, organizationId, performedBy: userId, importBatchId } = input
  const scope = { tenantId, organizationId, userId }
  const lockKey = ['wms_inventory_import', tenantId, organizationId, userId, importBatchId].join(':').toLowerCase()
  const payloadHash = createHash('sha256').update(JSON.stringify(input)).digest('hex')
  const em = ctx.container.resolve<EntityManager>('em')
  const afterCommit: Array<() => void | Promise<void>> = []
  const { job, publish } = await withAdvisoryXactLock(em, lockKey, async (transaction) => {
    const matches = await transaction.getKysely<{
      progress_jobs: {
        id: string
        tenant_id: string
        organization_id: string
        started_by_user_id: string
        job_type: string
        status: string
        meta: Record<string, unknown> | null
        result_summary: Record<string, unknown> | null
        created_at: Date
      }
    }>().selectFrom('progress_jobs')
      .select(['id', 'status', 'meta', 'result_summary'])
      .where('tenant_id', '=', tenantId)
      .where('organization_id', '=', organizationId)
      .where('started_by_user_id', '=', userId)
      .where('job_type', '=', INVENTORY_IMPORT_JOB_TYPE)
      .where('status', 'in', ['pending', 'running', 'completed'])
      .where(({ eb, fn, val }) => eb(fn<string>('jsonb_extract_path_text', ['meta', val('importBatchId')]), '=', importBatchId))
      .orderBy('created_at', 'desc')
      .execute()

    const active = matches.find(({ status }) => status === 'pending' || status === 'running')
    if (active && active.meta?.payloadHash !== payloadHash) {
      throw new CrudHttpError(409, {
        error: translate('wms.backend.inventory.import.errors.alreadyApplying', 'This import is already running. Wait for it to finish before changing the rows.'),
      })
    }
    const duplicate = active ?? matches.find(
      ({ meta, result_summary: result }) => meta?.payloadHash === payloadHash && result?.ok === true,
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
    await queue.enqueue({ progressJobId: job.id, input }, {
      jobType: INVENTORY_IMPORT_WORKER_ID,
      timeoutMs: publicationTimeoutMs,
    })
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
): Promise<ProgressJob | null> {
  const { auth, selectedOrganizationId } = ctx
  if (!auth?.tenantId || !auth.sub || auth.isApiKey || !selectedOrganizationId) return null
  const em = ctx.container.resolve<EntityManager>('em')
  return findOneWithDecryption(em, ProgressJob, {
    id: progressJobId,
    tenantId: auth.tenantId,
    organizationId: selectedOrganizationId,
    startedByUserId: auth.sub,
    jobType: INVENTORY_IMPORT_JOB_TYPE,
  }, {}, { tenantId: auth.tenantId, organizationId: selectedOrganizationId })
}
