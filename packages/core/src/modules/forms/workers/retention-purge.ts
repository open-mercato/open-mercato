/**
 * Forms operational retention worker (WP7 Phase 5).
 *
 * Accepts either:
 *  - `{}` (system tick scheduled daily on `forms-retention-purge`):
 *      1. Finds every distinct `(tenant_id, organization_id)` pair in `forms_form`
 *         where `retention_days > 0` (soft-deleted forms included) and erases
 *         expired submissions via `AnonymizeService.anonymize(id, scope, { mode: 'erasure' })`
 *         unless `OM_FORMS_SUBMISSION_RETENTION_ENABLED=false`.
 *      2. Prunes `forms_form_access_audit` installation-wide past
 *         `OM_FORMS_FORMS_FORM_ACCESS_AUDIT_RETENTION_DAYS` (default 365 days; `0` disables).
 *  - `{ scope: { organizationId, tenantId }, batchSize? }` (scoped tick):
 *      Runs submission retention for that single tenant/organization scope only.
 *
 * Partial or malformed scopes are rejected via strict zod validation.
 */

import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import type {
  RetentionContinuationQueue,
  RetentionPruneLogger,
} from '@open-mercato/shared/lib/retention/prune'
import type { ReadRetentionWindowOptions } from '@open-mercato/shared/lib/retention/windows'
import type { AnonymizeService } from '../services/anonymize-service'
import {
  FORMS_RETENTION_PURGE_QUEUE,
  FORMS_RETENTION_PURGE_WORKER_ID,
  getFormsRetentionPurgeContinuationQueue,
  parseFormsRetentionPurgePayload,
  runFormsRetentionPurge,
  type FormsRetentionPurgePayload,
  type OptionalFormsAttachmentDeleter,
  type RunFormsRetentionPurgeResult,
} from '../lib/retention'

export type RetentionPurgePayload = FormsRetentionPurgePayload

export const metadata: WorkerMeta = {
  queue: FORMS_RETENTION_PURGE_QUEUE,
  id: FORMS_RETENTION_PURGE_WORKER_ID,
  concurrency: 1,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
  hasRegistration?: (name: string) => boolean
}

export interface HandleFormsRetentionPurgeOptions {
  now?: Date
  batchSize?: number
  accessAuditBatchSize?: number
  budgetMs?: number
  maxBatches?: number
  clock?: () => number
  env?: ReadRetentionWindowOptions['env']
  continuationQueue?: RetentionContinuationQueue<FormsRetentionPurgePayload> | null
  logger?: RetentionPruneLogger
  logReport?: boolean
  attachmentService?: OptionalFormsAttachmentDeleter | null
}

const lazyContinuationQueue: RetentionContinuationQueue<FormsRetentionPurgePayload> = {
  enqueue: (payload, enqueueOptions) =>
    getFormsRetentionPurgeContinuationQueue().enqueue(payload, enqueueOptions),
}

function resolveOptionalAttachmentService(ctx: HandlerContext): OptionalFormsAttachmentDeleter | null {
  if (typeof ctx.hasRegistration === 'function' && !ctx.hasRegistration('attachmentService')) {
    return null
  }
  try {
    const resolved = ctx.resolve<OptionalFormsAttachmentDeleter | null | undefined>('attachmentService')
    return resolved && typeof resolved.deleteByIds === 'function' ? resolved : null
  } catch {
    return null
  }
}

export async function handleFormsRetentionPurgeJob(
  job: QueuedJob<FormsRetentionPurgePayload>,
  ctx: HandlerContext,
  options?: HandleFormsRetentionPurgeOptions,
): Promise<RunFormsRetentionPurgeResult> {
  const rawPayload =
    job.payload !== undefined
      ? job.payload
      : (job as unknown as { data?: unknown }).data
  const parsed = parseFormsRetentionPurgePayload(rawPayload)

  const rawEm = ctx.resolve<EntityManager>('em')
  const em = typeof rawEm.fork === 'function' ? rawEm.fork() : rawEm
  const anonymizeService = ctx.resolve<AnonymizeService>('formsAnonymizeService')
  const attachmentService =
    options?.attachmentService !== undefined
      ? options.attachmentService
      : resolveOptionalAttachmentService(ctx)
  const continuationQueue =
    options?.continuationQueue !== undefined
      ? options.continuationQueue
      : lazyContinuationQueue

  return runFormsRetentionPurge({
    em,
    anonymizeService,
    ...(parsed.kind === 'scoped' ? { scope: parsed.scope } : {}),
    now: options?.now,
    batchSize: options?.batchSize ?? parsed.batchSize,
    accessAuditBatchSize: options?.accessAuditBatchSize,
    budgetMs: options?.budgetMs,
    maxBatches: options?.maxBatches,
    clock: options?.clock,
    env: options?.env,
    continuationQueue,
    logger: options?.logger,
    logReport: options?.logReport,
    attachmentService,
  })
}

export default async function handle(
  job: QueuedJob<FormsRetentionPurgePayload>,
  ctx: HandlerContext,
): Promise<void> {
  await handleFormsRetentionPurgeJob(job, ctx)
}
