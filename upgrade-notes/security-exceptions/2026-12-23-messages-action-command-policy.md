---
surface: "Messages actionData commandId input, action ID precedence, object visibility, and sourceEntityId command fallback (FROZEN §1 data/validators.ts, STABLE §7 API routes)"
classification: STABLE
spec: .ai/specs/2026-12-23-messages-action-command-policy.md
---

## Message action command provenance policy (2026-12-23, #13916)

Previously, `POST /api/messages` and `PATCH /api/messages/:id` accepted sender-supplied `commandId` values inside `actionData.actions`, `buildResolvedMessageActions` let sender-supplied actions shadow registered `type_default` actions with the same `id` (such as `messages.confirmation`'s built-in `confirmation` button), and `messages.actions.execute` dispatched any allow-listed `commandId` from stored `actionData` while falling back to `message.sourceEntityId` as `actionInput.id`. This let an employee disguise `staff.leave-requests.accept` behind an arbitrary label (e.g. "Got it") or replace the built-in Confirm button so an approver unknowingly approved the sender's leave request. Retaining a bridge that accepts composer-supplied `commandId`, lets sender actions override type defaults, runs stored sender commands, or falls back to `sourceEntityId` would keep the confused-deputy exploit reachable throughout the deprecation period.

`messageActionSchema` now refuses `commandId` on compose and draft update (`400`), `update_draft` refuses sending or scheduling pre-existing drafts carrying `commandId` (`409`), `type_default` and `object` actions take precedence over `message` actions on equal IDs, `messages.actions.execute` enforces at click time that commands come only from `type_default` or a viewer-visible attached `MessageObject` (`403 Action command is not allowed`), and `sourceEntityId` is no longer used as a fallback for `actionInput.id`. Link-only message actions and registered type/object actions remain supported.

Core-team sign-off on this Emergency Security Exception for deprecation steps 1–3 is required on the PR before merge. See the [upgrade note](../unreleased/2026-12-23-messages-action-command-policy.md) and [spec](../../.ai/specs/2026-12-23-messages-action-command-policy.md).
