import type {
  PrivacyCountResult,
  PrivacyExportResult,
  PrivacyHandler,
  PrivacyRequest,
} from '@open-mercato/shared/modules/privacy'
import type { AttachmentService } from './attachment-service'

export function createAttachmentsPrivacyHandler(attachmentService: AttachmentService): PrivacyHandler {
  const resolveDirectOwnerAttachments = async (request: PrivacyRequest) => {
    if (!request.subject || !attachmentService.listByRecordRefs) return []
    return attachmentService.listByRecordRefs(request.scope, [
      { entityType: request.subject.kind, recordId: request.subject.id },
    ])
  }

  return {
    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const files = await resolveDirectOwnerAttachments(request)
      const bytes = files.reduce((sum, item) => sum + item.fileSize, 0)
      return {
        sections: files.length > 0 ? [{ key: 'attachments', records: files.length }] : [],
        files: files.length,
        bytes,
      }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const files = await resolveDirectOwnerAttachments(request)
      return {
        sections: files.length > 0
          ? [
              {
                key: 'attachments',
                records: files.map((file) => ({
                  id: file.attachmentId,
                  fileName: file.fileName,
                  mimeType: file.mimeType,
                  fileSize: file.fileSize,
                  entityId: file.entityId,
                  recordId: file.recordId,
                  partitionCode: file.partitionCode,
                  createdAt: file.createdAt,
                })),
              },
            ]
          : [],
        files: files.map((file) => ({
          attachmentId: file.attachmentId,
          fileName: file.fileName,
        })),
      }
    },
  }
}
