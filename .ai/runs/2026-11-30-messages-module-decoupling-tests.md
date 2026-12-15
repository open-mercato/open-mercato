# Execution plan — messages module decoupling tests

Refs #10144 (Phase 0 follow-up), Refs #9201

## Goal

Cover `messages` running without the optional `attachments` and `notifications` modules in the central `packages/core/src/__tests__/module-decoupling.test.ts` suite, so regressions of #9201 surface in the module-coupling gate, not only in module-local tests added by #10129.

## Scope

- Add a `7. messages works without optional attachments / notifications modules` section to `module-decoupling.test.ts`.
- Reuse `isAttachmentsModuleAvailable` / `isNotificationsModuleAvailable` from `messages/lib/optionalModules.ts`, the `messages/lib/attachments.ts` helpers and the `messages.message.sent` subscriber.
- Register only the modules needed (`registerModules`) and simulate disabled modules through ORM metadata that does not know `Attachment` / `Notification`.

## Non-goals

- No production code change (stop and report if a test exposes a defect).
- No change to the existing sections or to the module-local #9201 tests.

## Risks

- File-level `jest.mock` calls (queue, notification service) are shared by the whole suite; they are only consumed by the new section.

## Progress

PR: #11299

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Decoupling tests

- [x] 1.1 Add messages-without-attachments and messages-without-notifications cases to module-decoupling.test.ts — ccda5c50b3

### Phase 2: Review fixes

- [x] 2.1 Apply om-auto-review-pr minor findings — b20274262d
