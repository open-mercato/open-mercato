import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Reviewed safe scalar leaf paths inside `document_comments.anchor`, matching
 * the strict union `documentCommentAnchorWriteSchema` in `data/validators.ts`:
 * - legacy v1 numeric offsets: `from`, `to`
 * - v2 Yjs relative anchors: `version`, `relativeFrom`, `relativeTo`
 *
 * Any legacy or unreviewed keys outside these five scalar leaves are stripped
 * by default-deny projection and recorded in `omittedNestedPaths`.
 */
const DOCUMENT_COMMENT_ANCHOR_ALLOWED_PATHS = [
  'from',
  'to',
  'version',
  'relativeFrom',
  'relativeTo',
] as const

/**
 * Data Exit declaration for the `documents` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * table exclusions, no `denyFields` because none of the 11 tables carry
 * credential/token/secret/hash columns, and no tenant-shared opt-in).
 *
 * Scoping notes:
 * - All 11 owned tables (`documents`, `document_contents`, `document_folders`,
 *   `document_shares`, `document_favorites`, `document_watchers`,
 *   `document_comments`, `document_versions`, `document_attachments`,
 *   `document_templates`, `document_entity_links`) carry non-null `tenant_id`
 *   and non-null `organization_id` for strict tenant+organization isolation.
 *
 * Explicit GDPR return omissions requiring separate reviewed designs:
 * - `tenant_id`: omitted across all 11 entities as the scope root.
 * - `documents:document_content.yjs_state`: raw `bytea` Yjs CRDT binary state
 *   (opaque collaborative edit log; materialized `content_html` and
 *   `content_text` remain exported).
 * - `documents:document_version.yjs_snapshot`: raw `bytea` Yjs CRDT binary
 *   snapshot (opaque collaborative snapshot; `content_html` remains exported).
 * - `documents:document_comment.mentions`: object array
 *   (`Array<{ userId: string }>`) not expressible as flat scalar leaf paths
 *   and rejected fail-closed by the GDPR return row projector.
 * - `documents:document_comment.anchor.*`: any unreviewed or legacy keys
 *   outside `{ from, to, version, relativeFrom, relativeTo }`.
 * - `documents:document_template.context_slots`: object array
 *   (`Array<{ slot, entityType, required? }>`) not expressible as flat scalar
 *   leaf paths and rejected fail-closed by the GDPR return row projector.
 *
 * Encryption & external-file ownership notes:
 * - `documents:document_entity_link.label_snapshot` (declared in
 *   `encryption.ts`) is allowlisted so plain-mode Data Exit decrypts it before
 *   projection; `href_snapshot` holds validated internal `/backend/...` paths.
 * - `documents:document_attachment` (`document_attachments`) is a scoped link
 *   table referencing `attachments:attachment` (`attachment_id` is exported).
 *   Document attachment bytes are created via `attachmentService.createScoped`
 *   in partition `privateAttachments` with `entityId = 'documents:document'`
 *   and are owned and enumerated in-scope by the `attachments` module's
 *   `attachments.files` external object source. `documents` owns no separate
 *   out-of-database file store (PDF/DOCX export renders ephemerally in memory).
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'documents:document': {
        allowFields: [
          'id',
          'organization_id',
          'title',
          'folder_id',
          'owner_user_id',
          'created_by_user_id',
          'is_active',
          'archived_at',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'documents:document_content': {
        allowFields: [
          'id',
          'document_id',
          'organization_id',
          'content_html',
          'content_text',
          'collaboration_generation',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'documents:document_folder': {
        allowFields: [
          'id',
          'organization_id',
          'name',
          'parent_folder_id',
          'owner_user_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'documents:document_share': {
        allowFields: [
          'id',
          'organization_id',
          'document_id',
          'principal_type',
          'principal_id',
          'permission',
          'created_by_user_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'documents:document_favorite': {
        allowFields: [
          'id',
          'document_id',
          'user_id',
          'organization_id',
          'created_at',
          'deleted_at',
        ],
      },
      'documents:document_watcher': {
        allowFields: [
          'id',
          'document_id',
          'user_id',
          'organization_id',
          'created_at',
          'deleted_at',
        ],
      },
      'documents:document_comment': {
        allowFields: [
          'id',
          'organization_id',
          'document_id',
          'parent_comment_id',
          'author_user_id',
          'body',
          'resolved_at',
          'resolved_by_user_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          anchor: [...DOCUMENT_COMMENT_ANCHOR_ALLOWED_PATHS],
        },
      },
      'documents:document_version': {
        allowFields: [
          'id',
          'organization_id',
          'document_id',
          'label',
          'content_html',
          'created_by_user_id',
          'created_at',
        ],
      },
      'documents:document_attachment': {
        allowFields: [
          'id',
          'organization_id',
          'document_id',
          'attachment_id',
          'created_by_user_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'documents:document_template': {
        allowFields: [
          'id',
          'organization_id',
          'name',
          'description',
          'body_html',
          'seed_key',
          'created_by_user_id',
          'is_active',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'documents:document_entity_link': {
        allowFields: [
          'id',
          'organization_id',
          'document_id',
          'customer_entity_id',
          'customer_kind',
          'deal_id',
          'product_id',
          'catalog_offer_id',
          'quote_id',
          'sales_order_id',
          'linked_document_id',
          'label_snapshot',
          'href_snapshot',
          'source',
          'created_by_user_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
    },
  },
}

export default dataExit
