---
pr: 12788
spec: .ai/specs/2026-10-01-attachment-access-resolvers.md
---

## Message attachment source authorization and live email delivery auth (#9017)

Messages now link only the acting principal's server-authenticated library staging uploads, copies of attachments from messages that principal may read, or copies of foreign-owned attachments authorized by both `attachments.manage` and a positive registered row-level owner policy (`assertAttachmentOwnersAccess` with `requireProtected: true`). Foreign library staging, legacy unowned staging without server upload provenance, and resolver-less foreign owners (such as `sales:sales_order`, `sales:sales_channel`, or `catalog:catalog_product`) are rejected with `403` without mutating the source row.

Copied draft and forwarded message attachments now receive fresh attachment IDs and download URLs (`buildAttachmentFileUrl(newId)`) so they remain downloadable if the original source row is deleted, while draft unlink/update still removes and purges only the draft's own attachment rows without touching copied source records. Undo relinking is constrained to attachments currently owned by that exact message. Email delivery workers (`send-email.worker.ts`) now skip drafts, recheck live sender existence and `messages.email` permission before dispatching email, and read attachment bytes strictly through `attachmentService.readScoped` with `expectedOwner: { entityId: 'messages:message', recordId: message.id }`.

**Users.** Re-upload transient library staging created before upgrading if the message composer reports attachment access denied. Already-sent message attachments remain accessible through the message-read rule. Queued email jobs whose sender lost `messages.email` now fail delivery instead of sending unauthorized email; restoring permission is required before retrying.

**Module authors.** Pass `{ container, auth }` (`resolveAttachmentLinkAccess(ctx)`) as the optional final argument to `linkAttachmentsToMessage`, `linkLibraryAttachmentsToMessage`, `copyAttachmentsForForward`, and `copyAttachmentsForForwardMessages`. Direct callers of `sendMessageEmailToRecipient` and `sendMessageEmailToExternal` with non-empty `attachments` must provide `attachmentId` on each descriptor plus `attachmentAccess: { auth, service }`, where `service` is the DI-resolved `attachmentService` and `auth` matches the message sender and scope. Omitted contexts fail closed with `403`.

**Operators.** No database migration, startup flag, or configuration change is required. Communicate the transient composer staging re-upload requirement if users have long-lived open drafts with pre-upgrade staged uploads.

See the [security exception](../security-exceptions/2026-12-16-messages-email-and-attachment-source-auth.md).
