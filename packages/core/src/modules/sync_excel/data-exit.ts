import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the Core `sync_excel` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies,
 * exclusions, denyFields, or tenant-shared opt-in) and leaves operational
 * retention pruning of non-importing `sync_excel_uploads` (and their scoped
 * attachments) untouched.
 *
 * Scoping notes:
 * - `sync_excel_uploads` is strictly scoped by non-null `tenant_id` and
 *   non-null `organization_id`.
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted as the scope root.
 * - `sync_excel:sync_excel_upload.sample_rows`: opaque dynamic-key object array
 *   (`Array<Record<string, string | null>>`) staging raw CSV preview rows that
 *   may carry unreviewed personal data without a fixed scalar leaf projection.
 *   (`headers` is a reviewed primitive `string[]` column-name list and remains
 *   exported.)
 *
 * External files audit:
 * - Uploaded spreadsheet files are persisted as `attachments:attachment` rows
 *   in the private `privateAttachments` partition (`entityId: 'sync_excel:upload'`,
 *   `recordId: upload.id`, referenced by `attachment_id`) and are enumerated by
 *   the `attachments` module's `attachments.files` external object source;
 *   `sync_excel` owns no separate out-of-database file store.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'sync_excel:sync_excel_upload': {
        allowFields: [
          'id',
          'attachment_id',
          'filename',
          'mime_type',
          'file_size',
          'entity_type',
          'delimiter',
          'encoding',
          'headers',
          'total_rows',
          'status',
          'sync_run_id',
          'organization_id',
          'created_at',
          'updated_at',
        ],
      },
    },
  },
}

export default dataExit
