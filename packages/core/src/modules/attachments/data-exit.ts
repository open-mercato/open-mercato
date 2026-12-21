import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'
import type { AttachmentService } from './lib/attachment-service'

export const dataExit: DataExitModuleDeclaration = {
  exclude: {
    'attachments:attachment_quota_reservation': { reason: 'Short-lived upload quota reservations.' },
  },
  gdprReturn: {
    entities: {
      'attachments:attachment': {
        allowFields: [
          'id',
          'organization_id',
          'entity_id',
          'record_id',
          'file_name',
          'mime_type',
          'file_size',
          'content',
          'created_at',
        ],
        allowNestedPaths: {
          storage_metadata: ['tags'],
        },
      },
      'attachments:attachment_partition': {
        allowFields: [
          'id',
          'organization_id',
          'code',
          'title',
          'description',
          'is_public',
          'requires_ocr',
          'extract_document_structure',
          'index_document_sections',
          'created_at',
          'updated_at',
        ],
      },
      'attachments:attachment_privacy_cleanup': {
        allowFields: [
          'id',
          'organization_id',
        ],
      },
      'attachments:attachment_document_extraction': {
        allowFields: [
          'id',
          'organization_id',
          'attachment_id',
          'content_sha256',
          'engine',
          'engine_version',
          'status',
          'skip_reason',
          'page_count',
          'section_count',
          'char_count',
          'ocr_page_count',
          'normalized_text',
          'failure_reason',
          'requested_by_user_id',
          'created_at',
          'updated_at',
          'completed_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          stats: ['searchIndexed'],
        },
      },
      'attachments:attachment_document_section': {
        allowFields: [
          'id',
          'organization_id',
          'extraction_id',
          'attachment_id',
          'parent_id',
          'ordinal',
          'depth',
          'kind',
          'number_label',
          'heading',
          'heading_path',
          'text',
          'page_start',
          'page_end',
          'char_start',
          'char_end',
          'anchor_key',
          'text_sha256',
          'token_estimate',
          'source',
          'created_at',
        ],
      },
    },
    externalObjects: [
      {
        id: 'attachments.files',
        kind: 'attachment',
        async enumerate(ctx) {
          const service = tryResolve<AttachmentService>(ctx.container, 'attachmentService')
          if (!service || typeof service.enumerateForDataExit !== 'function') {
            throw new Error('[internal] attachments_data_exit_service_unavailable')
          }
          return service.enumerateForDataExit(ctx.scope, { signal: ctx.signal })
        },
      },
    ],
  },
}

export default dataExit
