import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveStorageProvider } from '@open-mercato/shared/lib/storage/storage-host'
import type { AttachmentQuotaService } from '../lib/quota-service'
import type { StorageDriverFactory } from '../lib/drivers'
import { scheduleAttachmentQuotaRecovery, type AttachmentQuotaRecoveryJob } from '../lib/quota-recovery-queue'

export const metadata: WorkerMeta = {
  queue: 'attachments-quota-recovery',
  id: 'attachments:quota-recovery',
  concurrency: 2,
}

type HandlerContext = JobContext & { resolve: <T = unknown>(name: string) => T }

type AttachmentLookupDatabase = {
  attachments: {
    id: string
    tenant_id: string
    storage_driver: string
    storage_path: string
  }
}

export default async function handle(
  job: QueuedJob<AttachmentQuotaRecoveryJob>,
  ctx: HandlerContext,
): Promise<void> {
  const quotaService = ctx.resolve<AttachmentQuotaService>('attachmentQuotaService')
  const scope = {
    tenantId: job.payload.tenantId,
    organizationId: job.payload.organizationId,
  }
  const record = await quotaService.getReservation(job.payload.reservationId, scope)
  if (!record || record.status === 'committed') return
  if (record.expiresAt && record.expiresAt.getTime() > Date.now()) {
    await scheduleAttachmentQuotaRecovery(job.payload, record.expiresAt.getTime() - Date.now())
    return
  }

  const claimed = await quotaService.claimExpired(record.id, scope)
  if (!claimed) return
  try {
    const em = ctx.resolve<EntityManager>('em')
    const existingAttachment = await em.getKysely<AttachmentLookupDatabase>()
      .selectFrom('attachments')
      .select('id')
      .where('tenant_id', '=', claimed.tenantId)
      .where('storage_driver', '=', claimed.storageDriver)
      .where('storage_path', '=', claimed.storagePath)
      .executeTakeFirst()
    if (!existingAttachment) {
      const driverScope = {
        tenantId: claimed.tenantId,
        organizationId: claimed.organizationId,
      }
      if (!claimed.partitionCode) {
        if (claimed.source === 'storage_service') {
          const driver = await resolveStorageProvider(claimed.storageDriver, {
            scope: driverScope,
            skipSecretKeyCheck: true,
          })
          await (driver.deletePendingUpload?.('', claimed.storagePath)
            ?? driver.deleteStrict?.('', claimed.storagePath)
            ?? driver.delete('', claimed.storagePath))
        } else {
          throw new Error('Attachment quota recovery is missing its partition code.')
        }
      } else {
        const factory = ctx.resolve<StorageDriverFactory>('storageDriverFactory')
        const driver = (typeof factory.resolveForAttachmentRecord === 'function'
          ? await factory.resolveForAttachmentRecord(
              { partitionCode: claimed.partitionCode, storageDriver: claimed.storageDriver },
              driverScope,
            )
          : await factory.resolveForPartition(claimed.partitionCode, driverScope)) as Awaited<
            ReturnType<StorageDriverFactory['resolveForPartition']>
          > & {
            deletePendingUpload?: (partitionCode: string, storagePath: string) => Promise<void>
          }
        await (driver.deletePendingUpload?.(claimed.partitionCode, claimed.storagePath)
          ?? driver.deleteStrict?.(claimed.partitionCode, claimed.storagePath)
          ?? driver.delete(claimed.partitionCode, claimed.storagePath))
      }
    }
    await quotaService.release(claimed.id, claimed.leaseToken)
  } catch (error) {
    if (claimed.expiresAt) {
      await scheduleAttachmentQuotaRecovery(job.payload, claimed.expiresAt.getTime() - Date.now())
    }
    throw error
  }
}
