import type { DescribeScopedAttachmentInput } from '@open-mercato/core/modules/attachments'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { SyncExcelUpload } from '../data/entities'

export const SYNC_EXCEL_UPLOAD_OWNER = 'sync_excel:upload'
export const SYNC_EXCEL_UPLOAD_PARTITION = 'privateAttachments'

export function scopedSyncExcelUpload(
  upload: Pick<SyncExcelUpload, 'id' | 'attachmentId'>,
  auth: NonNullable<AuthContext>,
): DescribeScopedAttachmentInput {
  return {
    attachmentId: upload.attachmentId,
    auth,
    expectedOwner: { entityId: SYNC_EXCEL_UPLOAD_OWNER, recordId: upload.id },
    expectedPartitionCode: SYNC_EXCEL_UPLOAD_PARTITION,
    requirePrivatePartition: true,
  }
}

export function createCursor(uploadId: string, offset: number): string {
  return JSON.stringify({
    uploadId,
    offset,
  })
}

export function uploadRowMappingType(uploadId: string): string {
  return `sync_excel.upload_row:${uploadId}`
}
