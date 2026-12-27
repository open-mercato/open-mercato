import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  matchesRetentionPruneModule,
  RETENTION_PRUNE_QUEUE,
  type RetentionContinuationQueue,
  type RetentionPruneLogger,
  type RetentionPrunePayload,
  type RunRetentionModulePruneResult,
} from '@open-mercato/shared/lib/retention/prune'
import type { ReadRetentionWindowOptions } from '@open-mercato/shared/lib/retention/windows'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  AI_CHAT_ATTACHMENT_REFERENCES_DI_KEY,
  ATTACHMENTS_MODULE_ID,
  ATTACHMENTS_RETENTION_WORKER_ID,
  getAttachmentsRetentionContinuationQueue,
  pruneAttachmentsOperationalData,
  readAiChatDraftsRetentionDays,
  type AiChatAttachmentReferencesLike,
  type AttachmentReleaseServiceLike,
} from '../lib/retention'

export type { RetentionPrunePayload as AttachmentsRetentionPrunePayload }

const logger = createLogger(ATTACHMENTS_MODULE_ID).child({ component: 'retention-worker' })

export const metadata: WorkerMeta = {
  queue: RETENTION_PRUNE_QUEUE,
  id: ATTACHMENTS_RETENTION_WORKER_ID,
  concurrency: 1,
}

type OptionalRegistrationContainer = {
  hasRegistration?: (name: string) => boolean
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
  hasRegistration?: (name: string) => boolean
  container?: OptionalRegistrationContainer
}

export interface HandleAttachmentsRetentionPruneOptions {
  now?: Date
  batchSize?: number
  budgetMs?: number
  maxBatches?: number
  clock?: () => number
  env?: ReadRetentionWindowOptions['env']
  continuationQueue?: RetentionContinuationQueue<RetentionPrunePayload> | null
  attachmentService?: AttachmentReleaseServiceLike | null
  aiChatAttachmentReferences?: AiChatAttachmentReferencesLike | null
  logger?: RetentionPruneLogger
  logReport?: boolean
}

const lazyContinuationQueue: RetentionContinuationQueue<RetentionPrunePayload> = {
  enqueue: (payload, enqueueOptions) =>
    getAttachmentsRetentionContinuationQueue().enqueue(payload, enqueueOptions),
}

function resolveOptionalAiChatAttachmentReferences(
  ctx: HandlerContext,
): AiChatAttachmentReferencesLike | null {
  const hasRegistration =
    typeof ctx.hasRegistration === 'function'
      ? ctx.hasRegistration.bind(ctx)
      : typeof ctx.container?.hasRegistration === 'function'
        ? ctx.container.hasRegistration.bind(ctx.container)
        : null

  if (hasRegistration) {
    if (!hasRegistration(AI_CHAT_ATTACHMENT_REFERENCES_DI_KEY)) {
      return null
    }
    const resolved = ctx.resolve<AiChatAttachmentReferencesLike | null | undefined>(
      AI_CHAT_ATTACHMENT_REFERENCES_DI_KEY,
    )
    return resolved && typeof resolved.filterUnreferenced === 'function' ? resolved : null
  }

  try {
    const resolved = ctx.resolve<AiChatAttachmentReferencesLike | null | undefined>(
      AI_CHAT_ATTACHMENT_REFERENCES_DI_KEY,
    )
    return resolved && typeof resolved.filterUnreferenced === 'function' ? resolved : null
  } catch {
    return null
  }
}

export async function handleAttachmentsRetentionPruneJob(
  job: QueuedJob<RetentionPrunePayload>,
  ctx: HandlerContext,
  options?: HandleAttachmentsRetentionPruneOptions,
): Promise<RunRetentionModulePruneResult | null> {
  if (!matchesRetentionPruneModule(job.payload, ATTACHMENTS_MODULE_ID)) {
    return null
  }

  const rawEm = ctx.resolve<EntityManager>('em')
  const em = typeof rawEm.fork === 'function' ? rawEm.fork() : rawEm

  const activeLogger = options?.logger ?? logger
  const windowDays = readAiChatDraftsRetentionDays({
    env: options?.env,
    logger: activeLogger,
  })

  const aiChatAttachmentReferences =
    options?.aiChatAttachmentReferences !== undefined
      ? options.aiChatAttachmentReferences
      : windowDays === null
        ? null
        : resolveOptionalAiChatAttachmentReferences(ctx)

  const attachmentService =
    options?.attachmentService !== undefined
      ? options.attachmentService
      : windowDays !== null && aiChatAttachmentReferences
        ? ctx.resolve<AttachmentReleaseServiceLike>('attachmentService')
        : null

  const continuationQueue =
    options?.continuationQueue !== undefined
      ? options.continuationQueue
      : lazyContinuationQueue

  return pruneAttachmentsOperationalData({
    em,
    attachmentService,
    aiChatAttachmentReferences,
    now: options?.now,
    batchSize: options?.batchSize,
    budgetMs: options?.budgetMs,
    maxBatches: options?.maxBatches,
    clock: options?.clock,
    env: options?.env,
    continuationQueue,
    logger: activeLogger,
    logReport: options?.logReport,
  })
}

export default async function handle(
  job: QueuedJob<RetentionPrunePayload>,
  ctx: HandlerContext,
): Promise<void> {
  if (!matchesRetentionPruneModule(job.payload, ATTACHMENTS_MODULE_ID)) {
    return
  }

  try {
    await handleAttachmentsRetentionPruneJob(job, ctx)
  } catch (error) {
    logger.error('Attachments operational retention prune handler failed', {
      moduleId: ATTACHMENTS_MODULE_ID,
      err: error,
    })
    reportTelemetryError(error, {
      module: ATTACHMENTS_MODULE_ID,
      code: 'attachments.retention_prune_failed',
    })
  }
}
