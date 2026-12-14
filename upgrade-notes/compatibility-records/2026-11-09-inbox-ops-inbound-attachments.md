---
kind: compatibility-record
---

## InboxOps Inbound Attachments (2026-11-09)

[#6282](https://github.com/open-mercato/open-mercato/issues/6282) stores the attachments of Resend inbound mail before InboxOps extracts the email.

|Surface|Change|Classification|
|---|---|---|
|API routes (§7): Resend inbound webhook|A duplicate delivery answers 200 (was 500); an enqueue failure or an attachment service that cannot be constructed answers 500|STABLE behaviour change|
|API routes (§7): `POST /api/inbox_ops/emails/{id}/reprocess`|Requeues a pending attachment ingest (was 409) and runs registered mutation guards; a non-UUID email id answers 404 (was 500)|STABLE behaviour change|
|Event IDs (§5): `inbox_ops.email.received`|For Resend mail with attachments it is emitted after the attachments are stored|STABLE, timing change only|
|Types (§2): attachments `AttachmentService`, `CreateScopedAttachmentInput`, `CreatedScopedAttachment`, `ProtectedAttachmentTarget`|Optional `releaseOwnedScoped`, `textExtraction`, `content`, `listInLibrary`; `persistLink` receives an optional third argument; new exported types `AttachmentPersistLink`, `AttachmentPersistLinkExtras`, `AttachmentTextExtractionMode`|✓ ADDITIVE|
|Database schema|New `inbox_email_attachments` table, nullable columns and `attachment_partitions.library_excluded_entities`; the `attachments_storage_metadata_gin_idx` index is rebuilt with `jsonb_path_ops`; nothing is dropped|✓ ADDITIVE|
|ACL features|No change|✓ n/a|

**Migration:** see the upgrade note `upgrade-notes/unreleased/2026-11-09-inbox-ops-inbound-attachments.md` (PR [#9066](https://github.com/open-mercato/open-mercato/pull/9066)).
