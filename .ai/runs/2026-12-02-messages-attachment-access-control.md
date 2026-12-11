# Execution Plan: Enforce message participant access on message attachments

Engine: om-auto-create-pr (steps: 6, --loop: no)
Source doc: .ai/specs/2026-10-01-attachment-access-resolvers.md

## Goal

Prevent same-organization non-participants from reading, rendering, listing, modifying, reassigning, or deleting internal message attachments across all attachment endpoints and message attachment linking flows, while preserving legitimate sender, recipient, and public channel-thread operator access.

## Scope

- **Attachments access runner & service (`packages/core/src/modules/attachments/`)**:
  - Forward optional transactional `em` through `AttachmentAccessInput`, `evaluateAttachmentAccess`, and `DefaultAttachmentService.reassignScopedAttachments` so owner resolvers can inspect flushed uncommitted records inside transactions.
  - Add an idempotent SQL backfill migration for existing partitions holding `messages:message` attachments so durable protection remains active if `messages` is later disabled.
- **Messages attachment access & linking (`packages/core/src/modules/messages/`)**:
  - Register `messages.message-attachments` resolver and `protectedAttachmentTargets` in `packages/core/src/modules/messages/data/attachment-access.ts` (and regenerate `apps/mercato/.mercato/generated/attachment-access.generated.ts`).
  - Guard `linkAttachmentsToMessage` against reassigning attachments owned by another user's existing message, keep `messages:message` assignment metadata in sync on link and forward copy, and surface `CrudHttpError` cleanly in message API routes.
- **Tests & compatibility docs**:
  - Unit tests covering the messages resolver (sender, active recipient, soft-deleted recipient, same-org non-participant, API keys, public vs internal channel threads, mutations, malformed targets, request memoization), transactional `em` forwarding, and linking/forwarding metadata & anti-hijack checks.
  - Self-contained Playwright integration test covering end-to-end download/image/library/record/compose-hijack enforcement across sender, recipient, same-org non-participant, and cross-tenant actors.
  - Compatibility/security documentation in `.ai/specs/2026-12-02-messages-attachment-access-control.md`, `BACKWARD_COMPATIBILITY.md`, `UPGRADE_NOTES.md`, and `.ai/docs/qa-risk-checklist.md`.

### Non-goals

- Changing attachment access rules for non-message entities or public partitions without `messages:message` ownership.
- Adding a superadmin or `messages.manage` bypass for private internal messages (aligned with `GET /api/messages/[id]` and `GET /api/messages/[id]/attachments`).
- Modifying enterprise packages (`packages/enterprise`).

## Implementation Plan

### Phase 1: Core attachment access resolver & durable protection

- **1.1** Forward optional transactional `em` through `AttachmentAccessInput`, `evaluateAttachmentAccess`, and `DefaultAttachmentService.reassignScopedAttachments`.
- **1.2** Implement `packages/core/src/modules/messages/data/attachment-access.ts` (`messages.message-attachments` resolver + `protectedAttachmentTargets`) and regenerate `attachment-access.generated.ts`.
- **1.3** Add idempotent partition backfill migration in `packages/core/src/modules/attachments/migrations/` for existing `messages:message` attachments.

### Phase 2: Message attachment linking & forwarding integrity

- **2.1** Guard `linkAttachmentsToMessage` against hijacking attachments belonging to another user's existing message, synchronize `messages:message` assignment metadata on link and forward copy, and ensure 403 error responses propagate cleanly in message routes.

### Phase 3: Tests and compatibility documentation

- **3.1** Add unit tests for the messages attachment access resolver, transactional `em` forwarding, and message link/forward attachment helpers.
- **3.2** Add self-contained integration test for message attachment access control and document the security tightening in `.ai/specs/2026-12-02-messages-attachment-access-control.md`, `BACKWARD_COMPATIBILITY.md`, `UPGRADE_NOTES.md`, and `.ai/docs/qa-risk-checklist.md`.

## Risks

- **Tightening same-org access**: Same-organization callers who previously fetched `/api/attachments/file/:id` or saw message attachments in `/api/attachments/library` without being a message participant (or authorized public channel-thread operator) now receive 404 / omitted rows. This is the intended security fix under `BACKWARD_COMPATIBILITY.md`'s Emergency Security Exception (requiring named human maintainer sign-off before merge).
- **Transaction visibility on compose with connected mailboxes**: Forwarding `em` into `evaluateAttachmentAccess` ensures `reassignScopedAttachments` sees uncommitted newly composed messages inside `em.transactional`.
- **Forwarded & pre-uploaded message attachments**: Rewriting `messages:message` assignment metadata on link and forward prevents stale/source message IDs from denying authorized recipients or senders.

## Progress

PR: #11545

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Core attachment access resolver & durable protection

- [x] 1.1 Forward optional transactional em through attachment access runner and service — bca20a829e
- [x] 1.2 Register messages attachment access resolver and regenerate registry — 7c8dfddf7d
- [x] 1.3 Add partition backfill migration for existing message attachments — 7bfa04d968

### Phase 2: Message attachment linking & forwarding integrity

- [x] 2.1 Guard message attachment linking against hijacking and keep assignment metadata synced — ab864a7142

### Phase 3: Tests and compatibility documentation

- [x] 3.1 Add unit tests for messages attachment access, em forwarding, and link/forward helpers — 0bbeee6159
- [x] 3.2 Add integration test and update security/compatibility documentation — 79ac24d14c
- [x] Post-review fix: use findOneWithDecryption for recipient lookup in attachment access resolver — 50ae492d71
