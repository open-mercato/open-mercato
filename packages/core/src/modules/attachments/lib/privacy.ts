import { tryGetModules } from '@open-mercato/shared/lib/modules/registry'
import { getPrivacyDeclarations } from '@open-mercato/shared/modules/privacy'
import type {
  PrivacyCountResult,
  PrivacyEraseOptions,
  PrivacyEraseResult,
  PrivacyExportResult,
  PrivacyHandler,
  PrivacyPostEraseContext,
  PrivacyPostEraseHandler,
  PrivacyRequest,
} from '@open-mercato/shared/modules/privacy'
import type { AttachmentService } from './attachment-service'

function isDeclaredSubjectKind(kind: string): boolean {
  return getPrivacyDeclarations(tryGetModules() ?? []).some((declaration) =>
    declaration.dataClasses.some((dataClass) => dataClass.subjectKinds.includes(kind)),
  )
}

export function createAttachmentsPrivacyHandler(
  attachmentService: AttachmentService,
): PrivacyHandler & PrivacyPostEraseHandler {
  const resolveDirectOwnerAttachments = async (request: PrivacyRequest) => {
    if (!request.subject || !attachmentService.listByRecordRefs) return []
    if (!isDeclaredSubjectKind(request.subject.kind)) return []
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

    async postErase(context: PrivacyPostEraseContext, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const fileIds =
        opts.previousPending?.fileIds && opts.previousPending.fileIds.length > 0
          ? opts.previousPending.fileIds
          : context.filesToDelete

      if (fileIds.length === 0 || !attachmentService.deleteByIds) {
        return {
          deleted: 0,
          anonymized: 0,
          retained: [],
          touched: [],
          filesToDelete: [],
          tableBreakdown: [],
          pending: null,
        }
      }

      const touchedRefs = context.attachmentOwnerRefs?.length
        ? [...context.touchedRefs, ...context.attachmentOwnerRefs]
        : context.touchedRefs
      const result = await attachmentService.deleteByIds(context.scope, fileIds, {
        dryRun: opts.dryRun,
        touchedRefs,
        requirePrimaryOwnerInTouchedRefs: true,
      })

      const tableBreakdown: NonNullable<PrivacyEraseResult['tableBreakdown']> = []
      if (result.deleted > 0) {
        tableBreakdown.push({ table: 'attachments', action: 'delete', count: result.deleted })
      }
      if (result.skippedShared.length > 0) {
        tableBreakdown.push({
          table: 'attachments',
          action: 'retain',
          count: result.skippedShared.length,
          reason: 'other_party',
        })
      }

      return {
        deleted: result.deleted,
        anonymized: 0,
        retained: result.skippedShared.length > 0
          ? [
              {
                table: 'attachments',
                count: result.skippedShared.length,
                reason: 'other_party',
                retainedUntil: null,
              },
            ]
          : [],
        touched: [],
        filesToDelete: [],
        tableBreakdown,
        pending: result.failedIds.length > 0 ? { fileIds: result.failedIds } : null,
      }
    },
  }
}
