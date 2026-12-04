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

export async function loadContactImportJobSignal(
  progressService: ContactImportProgressPort | null | undefined,
  scope: ContactImportScope,
  candidate: Pick<ContactImportReconcileCandidate, 'id' | 'userId' | 'progressJobId'>,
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

export async function closeContactImportProgressJob(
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

/**
 * Reconcile one non-terminal row by the lifecycle rules: a queued row whose job
 * was cancelled ends `cancelled` at once; a row past its bound (`stale`) is
 * abandoned, or cancelled when a cancel was requested, and its job is closed
 * best-effort. Returns the status written, or `null` when nothing changed.
 */
export async function reconcileContactImport(
  em: EntityManager,
  input: {
    scope: ContactImportScope
    candidate: ContactImportReconcileCandidate
    progressService?: ContactImportProgressPort | null
  },
): Promise<'failed' | 'cancelled' | null> {
  const { candidate, scope } = input
  const job = await loadContactImportJobSignal(input.progressService, scope, candidate)
  const ref = { ...scope, importId: candidate.id }
  if (candidate.status === 'queued' && job?.status === 'cancelled') {
    const cancelled = await cancelQueuedContactImport(em, ref)
    return cancelled.cancelled ? 'cancelled' : null
  }
  if (!candidate.stale) return null
  const abandoned = await abandonContactImport(em, {
    ...ref,
    seenStatus: candidate.status,
    jobCancelRequested: Boolean(job?.cancelRequestedAt),
  })
  if (!abandoned) return null
  await closeContactImportProgressJob(input.progressService, scope, {
    importId: candidate.id,
    userId: candidate.userId,
    progressJobId: abandoned.progressJobId,
    status: abandoned.status,
  })
  return abandoned.status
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
    const outcome = await reconcileContactImport(em, {
      scope: input.scope,
      candidate,
      progressService: input.progressService,
    })
    if (outcome === 'cancelled') result.cancelled.push(candidate.id)
    else if (outcome === 'failed') result.failed.push(candidate.id)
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

export const CONTACT_IMPORT_RECHECK_MARGIN_MS = 5_000

type ContactImportBoundRow = { status: Ms365ContactImportStatus; createdAt: Date; updatedAt: Date }

/**
 * When a non-terminal row counts as dead by the reconciliation rules: a running
 * row 5 minutes after its last keepalive (`updated_at`), a queued row 24 hours
 * after it was created (`created_at`); `null` for a terminal row.
 */
export function contactImportAbandonDeadline(row: ContactImportBoundRow): Date | null {
  if (row.status === 'running') {
    return new Date(row.updatedAt.getTime() + CONTACT_IMPORT_RUNNING_ABANDON_SECONDS * 1000)
  }
  if (row.status === 'queued') {
    return new Date(row.createdAt.getTime() + CONTACT_IMPORT_QUEUED_ABANDON_SECONDS * 1000)
  }
  return null
}

export function resolveContactImportEffectiveStatus(
  row: ContactImportBoundRow & { cancelRequestedAt?: Date | null },
  job: ContactImportJobSignal | null,
  now: Date = new Date(),
): Ms365ContactImportStatus {
  const deadline = contactImportAbandonDeadline(row)
  if (!deadline) return row.status
  if (row.status === 'queued' && job?.status === 'cancelled') return 'cancelled'
  if (now.getTime() <= deadline.getTime()) return row.status
  return row.cancelRequestedAt || job?.cancelRequestedAt ? 'cancelled' : 'failed'
}

/**
 * The job-level code a reader shows: `abandoned` when the read-only
 * reconciliation marks a non-terminal row dead, `null` when it resolves it to
 * `cancelled`, otherwise the stored `error_code`.
 */
export function resolveContactImportEffectiveErrorCode(
  row: { status: Ms365ContactImportStatus; errorCode?: string | null },
  effectiveStatus: Ms365ContactImportStatus,
): string | null {
  if (row.status === 'queued' || row.status === 'running') {
    if (effectiveStatus === 'failed') return CONTACT_IMPORT_ABANDONED_CODE
    if (effectiveStatus === 'cancelled') return null
  }
  return row.errorCode ?? null
}

/**
 * Milliseconds until a non-terminal row reaches its abandonment bound, plus a
 * margin, so the page's one-shot re-read never depends on the client clock.
 */
export function resolveContactImportRecheckAfterMs(row: ContactImportBoundRow, now: Date = new Date()): number | null {
  const deadline = contactImportAbandonDeadline(row)
  if (!deadline) return null
  return Math.max(0, deadline.getTime() - now.getTime()) + CONTACT_IMPORT_RECHECK_MARGIN_MS
}
