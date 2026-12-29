import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { runInboundAttachmentMaintenance } from '../lib/inboundAttachmentMaintenance'
import { reportInboundAttachmentError } from '../lib/inboundAttachments'
import type { InboundAttachmentReleaseService } from '../lib/inboundAttachmentRelease'

export const metadata: WorkerMeta = {
  queue: 'inbox-ops-attachment-maintenance',
  id: 'inbox_ops:attachment-maintenance',
  concurrency: 1,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

function resolveReleaseServiceForSweep(ctx: HandlerContext): InboundAttachmentReleaseService | null {
  try {
    return tryResolve<InboundAttachmentReleaseService>(ctx, 'attachmentService') ?? null
  } catch (resolveError) {
    reportInboundAttachmentError(resolveError, 'inbox_ops.attachment_service_unavailable', { step: 'maintenance' })
    return null
  }
}

export default async function handle(_job: QueuedJob<unknown>, ctx: HandlerContext): Promise<void> {
  const em = ctx.resolve<EntityManager>('em').fork()
  await runInboundAttachmentMaintenance({
    em,
    attachmentService: resolveReleaseServiceForSweep(ctx),
    encryptionService: tryResolve<TenantDataEncryptionService>(ctx, 'tenantEncryptionService') ?? resolveTenantEncryptionService(em),
  })
}
