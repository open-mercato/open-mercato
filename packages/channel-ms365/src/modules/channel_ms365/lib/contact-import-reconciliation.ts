import type { EntityManager } from '@mikro-orm/postgresql'
import type { ProgressService } from '@open-mercato/core/modules/progress/lib/progressService'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { Ms365ContactImportStatus } from '../data/entities'
import {
  CONTACT_IMPORT_QUEUED_ABANDON_SECONDS,
  CONTACT_IMPORT_RUNNING_ABANDON_SECONDS,
  abandonContactImport,
  cancelQueuedContactImport,
  listContactImportsForReconciliation,
  purgeExpiredContactImportData,
  type ContactImportReconcileCandidate,
  type ContactImportScope,
} from './contact-import-store'
import { translateContactsImportError } from './contacts-import-messages'

export const CONTACT_IMPORT_ABANDONED_CODE = 'abandoned'
export const CONTACT_IMPORT_IN_WORKER_PURGE_MAX_BATCHES = 2
export const CONTACT_IMPORT_RETENTION_MAX_BATCHES = 20

export type ContactImportProgressPort = Pick<ProgressService, 'getJob' | 'failJob' | 'markCancelled'>

export type ContactImportJobSignal = {
  status?: string | null
  cancelRequestedAt?: Date | null
}

export type ContactImportReconciliationResult = {
  failed: string[]
  cancelled: string[]
}

export type ContactImportRetentionResult = ContactImportReconciliationResult & {
  importsDeleted: number
  linksDeleted: number
}

const logger = createLogger('channel_ms365').child({ component: 'contacts-import-reconciliation' })

function progressContext(scope: ContactImportScope, userId: string) {
  return { tenantId: scope.tenantId, organizationId: scope.organizationId, userId }
}

function reportProgressFailure(error: unknown, code: string, importId: string): void {
  logger.warn('Contacts import progress job update failed', { err: error, importId })
  getTelemetryRuntime()?.reportError(error, {
    module: 'channel_ms365',
    code,
    attributes: { importId },
  })
}

async function loadJobSignal(
  progressService: ContactImportProgressPort | null | undefined,
  scope: ContactImportScope,
  candidate: ContactImportReconcileCandidate,
): Promise<ContactImportJobSignal | null> {
  if (!progressService || !candidate.progressJobId) return null
  try {
    const job = await progressService.getJob(candidate.progressJobId, progressContext(scope, candidate.userId))
    return job ? { status: job.status, cancelRequestedAt: job.cancelRequestedAt ?? null } : null
  } catch (error) {
    reportProgressFailure(error, 'channel_ms365.contacts_progress_read_failed', candidate.id)
    return null
  }
}

async function closeProgressJob(
  progressService: ContactImportProgressPort | null | undefined,
  scope: ContactImportScope,
  input: { importId: string; userId: string; progressJobId: string | null; status: 'failed' | 'cancelled' },
): Promise<void> {
  if (!progressService || !input.progressJobId) return
  const ctx = progressContext(scope, input.userId)
  try {
    if (input.status === 'cancelled') {
      await progressService.markCancelled(input.progressJobId, ctx)
    } else {
      await progressService.failJob(input.progressJobId, { errorMessage: await translateContactsImportError(CONTACT_IMPORT_ABANDONED_CODE) }, ctx)
    }
  } catch (error) {
    reportProgressFailure(error, 'channel_ms365.contacts_progress_close_failed', input.importId)
  }
}

export async function reconcileContactImports(
  em: EntityManager,
  input: {
    scope: ContactImportScope
    userId?: string | null
    progressService?: ContactImportProgressPort | null
  },
): Promise<ContactImportReconciliationResult> {
  const result: ContactImportReconciliationResult = { failed: [], cancelled: [] }
  const candidates = await listContactImportsForReconciliation(em, {
    ...input.scope,
    userId: input.userId ?? null,
  })
  for (const candidate of candidates) {
    const job = await loadJobSignal(input.progressService, input.scope, candidate)
    const ref = { ...input.scope, importId: candidate.id }
    if (candidate.status === 'queued' && job?.status === 'cancelled') {
      const cancelled = await cancelQueuedContactImport(em, ref)
      if (cancelled.cancelled) result.cancelled.push(candidate.id)
      continue
    }
    if (!candidate.stale) continue
    const abandoned = await abandonContactImport(em, {
      ...ref,
      seenStatus: candidate.status,
      jobCancelRequested: Boolean(job?.cancelRequestedAt),
    })
    if (!abandoned) continue
    if (abandoned.status === 'cancelled') result.cancelled.push(candidate.id)
    else result.failed.push(candidate.id)
    await closeProgressJob(input.progressService, input.scope, {
      importId: candidate.id,
      userId: candidate.userId,
      progressJobId: abandoned.progressJobId,
      status: abandoned.status,
    })
  }
  return result
}

export async function runContactImportRetention(
  em: EntityManager,
  input: {
    scope: ContactImportScope
    progressService?: ContactImportProgressPort | null
    maxBatches: number
  },
): Promise<ContactImportRetentionResult> {
  const reconciled = await reconcileContactImports(em, {
    scope: input.scope,
    progressService: input.progressService,
  })
  const purged = await purgeExpiredContactImportData(em, input.scope, { maxBatches: input.maxBatches })
  return { ...reconciled, ...purged }
}

export function resolveContactImportEffectiveStatus(
  row: { status: Ms365ContactImportStatus; updatedAt: Date; cancelRequestedAt?: Date | null },
  job: ContactImportJobSignal | null,
  now: Date = new Date(),
): Ms365ContactImportStatus {
  if (row.status !== 'queued' && row.status !== 'running') return row.status
  if (row.status === 'queued' && job?.status === 'cancelled') return 'cancelled'
  const boundSeconds = row.status === 'running'
    ? CONTACT_IMPORT_RUNNING_ABANDON_SECONDS
    : CONTACT_IMPORT_QUEUED_ABANDON_SECONDS
  const stale = now.getTime() - row.updatedAt.getTime() > boundSeconds * 1000
  if (!stale) return row.status
  return row.cancelRequestedAt || job?.cancelRequestedAt ? 'cancelled' : 'failed'
}
