---
spec: .ai/specs/2026-12-23-messages-action-command-policy.md
---

## Message action command provenance policy (#13916)

**STABLE API and validator behavior change; Emergency Security Exception pending core-team sign-off on the PR.**

Message composers can no longer supply `commandId` in `actionData.actions`. Command-backed message buttons are resolved exclusively from the registered message type's `defaultActions` or from an attached, viewer-visible `MessageObject`. Message-type default actions and attached-object actions now take precedence over sender-supplied actions with the same `id`, and command execution no longer falls back to `message.sourceEntityId` for `actionInput.id`.

**Client migration.** Stop sending `commandId` in `actionData.actions` on `POST /api/messages` and `PATCH /api/messages/:id` (requests carrying it now return HTTP `400`). Keep relative link actions (`href`) in `actionData.actions`, and trigger command-backed actions either by composing a registered message type with `defaultActions` (such as `messages.confirmation`) or by attaching a registered `MessageObject` with `actionRequired: true` and a declared `actionType` (such as `staff:leave_request` with `approve`/`reject`).

**Operator migration.** No database migration or configuration change is required. Pre-existing stored messages containing composer-supplied `commandId` actions automatically stop rendering and executing those commands (`403 Action command is not allowed` on direct execution). Pre-existing drafts carrying `commandId` return `409` if sent or scheduled unchanged and remain editable so the author can remove the disallowed action first.

**Compatibility.** Route URLs, HTTP methods, response schemas, ACL features, and database schema are unchanged. Deprecation steps 1–3 are waived under the Emergency Security Exception because keeping composer-supplied `commandId` or `sourceEntityId` fallback reachable during a deprecation window would leave the confused-deputy button spoofing flaw exploitable. See the [security exception record](../security-exceptions/2026-12-23-messages-action-command-policy.md) and [spec](../../.ai/specs/2026-12-23-messages-action-command-policy.md).
