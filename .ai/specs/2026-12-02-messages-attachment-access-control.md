# Message Attachment Participant Access Control

**Status**: Implemented
**Created**: 2026-12-02
**Modules**: `messages`, `attachments`
**Builds on**: `2026-10-01-attachment-access-resolvers.md`, `2026-11-03-attachment-direct-reader-owner-access.md`

## Overview

Internal message attachments (`entityId = 'messages:message'`) previously lacked an owner attachment access resolver (`data/attachment-access.ts`). Consequently, any authenticated user within the same tenant and organization who possessed an attachment UUID (or queried `/api/attachments/library`, `/api/attachments`, or `/api/attachments/file/:id`) could download, inspect, delete, or re-link another user's private internal message attachment.

## Solution

1. **Messages attachment access resolver (`packages/core/src/modules/messages/data/attachment-access.ts`)**:
   - Registers `messages.message-attachments` and durable `protectedAttachmentTargets` for `messages:message` across all partitions (`*`).
   - Enforces the same visibility rules as `GET /api/messages/[id]` and `GET /api/messages/[id]/attachments`:
     - `read` / `render` / `metadata` / `export`: allowed for the message sender, an active (non-deleted) recipient, or — solely for explicitly `public` messages on an external channel thread — an operator holding `messages.view` (wildcard-aware) with channel thread access.
     - `delete` / `reassign`: restricted to the message sender only.
     - Missing, soft-deleted, cross-organization, or malformed targets fail closed with `404` (`message_not_found`). No `attachments.manage`, `messages.manage`, or `superadmin` bypass is granted on private internal messages.
2. **Transactional `em` forwarding (`packages/core/src/modules/attachments/lib/access-{types,runner,rows}.ts`, `attachment-service.ts`)**:
   - Adds optional `em?: EntityManager` to `AttachmentAccessInput` and `evaluateAttachmentAccess`, forwarded by `evaluateAttachmentRowAccess` and `DefaultAttachmentService.reassignScopedAttachments`, so resolvers can inspect uncommitted newly flushed messages during compose/reply transactions.
3. **Durable partition backfill (`packages/core/src/modules/attachments/migrations/Migration20261202120000_attachments.ts`)**:
   - Backfills `{ resolverId: "messages.message-attachments", targetEntity: "messages:message" }` onto existing partitions holding `messages:message` rows so protection persists even if `messages` is disabled later.
4. **Assignment metadata sync on link/forward (`packages/core/src/modules/messages/lib/attachments.ts`)**:
   - Rewrites source `messages:message` assignment entries to the target message ID when copying attachments for forwarding or moving an authorized message attachment, preventing stale source message IDs from denying legitimate forward recipients or senders.

## Migration & Backward Compatibility

| Surface | Change | Classification |
| --- | --- | --- |
| `AttachmentAccessInput.em?`, `evaluateAttachmentAccess({ em? })` | Optional transactional `EntityManager` passed to resolvers | ADDITIVE |
| `attachment_partitions.access_resolver_requirements` backfill | Repeat-safe SQL data migration adding `messages.message-attachments` to partitions containing `messages:message` rows | ADDITIVE |
| `GET /api/attachments/file/:id`, `/image/:id`, `/library`, `/library/:id`, `/api/attachments`, `/structure/:id`, `PATCH`/`DELETE`/`POST /transfer`, direct readers (`ai_assistant`, `messages` link) for `messages:message` rows | Restrict access to message participants (and authorized public channel-thread operators for reads) | BREAKING tightening of STABLE behavior under `BACKWARD_COMPATIBILITY.md` Emergency Security Exception |

### Qualifying Argument (Emergency Security Exception)

Retaining same-organization access to `messages:message` attachments through a deprecation bridge, toggle, or opt-in flag would preserve the IDOR disclosure vulnerability across internal messages. Therefore steps 1–3 of the deprecation protocol are waived subject to named human maintainer sign-off before merge.

### Upgrade & Rollback

- **Operators**: Run migrations (`yarn db:migrate`) and regenerate/build registrations (`yarn build:packages && yarn generate`) before serving traffic so `messages.message-attachments` is registered and existing partitions are backfilled.
- **Clients/Integrators**: Pre-compose uploads should target `entityId: 'attachments:library'` (matching the UI message composer) before calling `POST /api/messages` with `attachmentIds`, rather than uploading under a synthetic nonexistent `messages:message` record ID. Non-participants now receive `404` on direct file/detail requests and no longer see others' private message attachments in library/record listings.
- **Rollback**: Rolling back binaries restores the previous organization-wide exposure; if emergency rollback is required, block `/api/attachments/*` access to message partitions at the deployment boundary.
