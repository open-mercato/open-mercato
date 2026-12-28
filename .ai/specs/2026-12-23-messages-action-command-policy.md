# Message Action Command Provenance Policy

Extends: `.ai/specs/implemented/SPEC-002-2026-01-23-messages-module.md`, `.ai/specs/2026-11-26-message-action-link-policy.md`

## TLDR

Message composers can no longer attach `commandId` to `actionData.actions`. Command-backed message actions come only from the message type's registered `defaultActions` or from an attached, viewer-visible `MessageObject`. Type default actions and object actions take precedence over sender-supplied actions with equal IDs, the `sourceEntityId` fallback for command input `id` is removed, and click-time execution enforces the same rules so pre-existing stored messages are covered. Tracked as #13916.

## Overview

Message actions support relative link actions supplied by a composer as well as command-backed actions declared in code by registered message types (`message-types.ts`) and message object types (`message-objects.ts`).

## Problem Statement

After #3488 introduced a global command allow-list (`getMessageSafeCommandIds`), composers could still supply any allow-listed `commandId` (such as `staff.leave-requests.accept`) inside `actionData.actions` over HTTP, choose arbitrary button labels and confirmation settings, point `sourceEntityId` at a target record without attaching a visible object, and shadow built-in actions such as `messages.confirmation`'s `confirmation` button because sender actions were evaluated before `defaultActions`.

An employee could send a manager an innocuous message (e.g. "Lunch menu") with a "Got it" button wired to `staff.leave-requests.accept` and `sourceEntityId` set to their own leave request, or replace the built-in Confirm button on a `messages.confirmation` message, causing an approver to approve the leave request unwittingly.

## Proposed Solution

1. **Refuse `commandId` in message action payloads (`data/validators.ts`, `commands/messages.ts`)**: `messageActionSchema` rejects any defined `commandId` in `POST /api/messages`, `PATCH /api/messages/:id`, `messages.messages.compose`, and `messages.messages.update_draft`. Sending or scheduling a pre-existing draft whose stored `actionData` contains a `commandId` fails with HTTP 409 (`messages.errors.actionCommandNotAllowed`) until the offending action is replaced.
2. **Type defaults and attached objects win on equal IDs (`lib/actions.ts`, `api/token/[token]/route.ts`, `frontend/messages/view/[token]/page.tsx`)**: `buildResolvedMessageActions` resolves `type_default` actions first, attached `object` actions second (only for object types allowed for the message type and not on `messages.defaultWithObjects`, using registered `actionDef.id`/`labelKey` rather than sender `object.actionLabel` for command actions), and sender-supplied `message` actions last. Token detail endpoints and the token view page apply the same precedence and strip stored sender `commandId` entries.
3. **Require an attached, visible object for object commands (`lib/objectPresentation.ts`, `api/[id]/route.ts`, `commands/actions.ts`)**: `resolveMessageObjectPresentationWithVisibility` reports whether the viewer is authorized to see each attached object. `GET /api/messages/:id` omits disallowed stored message commands and command actions for invisible objects; `messages.actions.execute` enforces at click time that `source === 'message'` commands are always rejected with 403 (`Action command is not allowed`), that object commands come from a visible attached object, and that command input `id` for object actions is bound strictly to `action.objectRef.entityId`.
4. **Remove `sourceEntityId` fallback (`commands/actions.ts`)**: `messages.actions.execute` no longer falls back to `message.sourceEntityId` to populate `actionInput.id`.

## API Contracts

| Existing endpoint | Expected behavior |
| --- | --- |
| `POST /api/messages` | Rejects `actionData.actions[].commandId` with HTTP 400 (`Invalid message payload`). Relative link actions remain accepted. |
| `PATCH /api/messages/:id` | Rejects `actionData.actions[].commandId` with HTTP 400. Sending or scheduling an older stored draft containing a `commandId` returns HTTP 409 while leaving the draft editable. |
| `GET /api/messages/:id` | Places `type_default` and `object` actions before `message` actions; omits stored `source: 'message'` command actions and command actions for objects not visible to the viewer. |
| `GET /api/messages/token/:token` | Omits stored `commandId` actions and stored actions whose ID collides with `type_default` actions. |
| `POST /api/messages/:id/actions/:actionId` | Rejects stored `source: 'message'` commands and commands on invisible attached objects with HTTP 403 (`Action command is not allowed`) before reserving any terminal claim. Binds object action `id` to `action.objectRef.entityId` and never falls back to `message.sourceEntityId`. |

## Migration & Backward Compatibility

**Classification.** Two STABLE/FROZEN surfaces narrow: `messageActionSchema` / compose & draft request payloads (§1 `data/validators.ts`, §7 API routes) now refuse `commandId`, and `POST /api/messages/:id/actions/:actionId` (§7) refuses stored `source: 'message'` command actions, enforces attached-object visibility, prioritizes `type_default` / `object` IDs over sender IDs, and removes the `sourceEntityId` fallback for `actionInput.id`. Response schemas (`messageActionDataResponseSchema`), route URLs, HTTP methods, event IDs, ACL features, and database schema are unchanged.

**Emergency Security Exception qualification.** Steps 1–3 of the deprecation protocol are waived because retaining acceptance of caller-supplied `commandId`, executing stored sender `commandId` actions, allowing sender actions to override `defaultActions`, or falling back to `sourceEntityId` would keep the confused-deputy button spoofing vulnerability exploitable throughout the deprecation window. No bridge, flag, or config toggle preserves the vulnerable path.

**Client migration.** Remove `commandId` from `actionData.actions` sent to `POST /api/messages` and `PATCH /api/messages/:id`. For built-in workflows, use a registered message type with `defaultActions` (for example `messages.confirmation`) or attach a registered `MessageObject` with `actionRequired: true` and `actionType` matching one of the object type's declared actions (for example `staff:leave_request` with `actionType: 'approve'` or `'reject'`). Relative link actions (`href`) remain supported.

**Operator migration.** No database migration or deployment config change is required. Pre-existing messages stored with composer-supplied `commandId` actions stop exposing and executing those commands automatically after upgrade. Pre-existing drafts carrying `commandId` remain editable so authors can remove the disallowed action before sending.

Core-team Emergency Security Exception sign-off is required on the PR before merge. See [upgrade note](../../upgrade-notes/unreleased/2026-12-23-messages-action-command-policy.md) and [security exception record](../../upgrade-notes/security-exceptions/2026-12-23-messages-action-command-policy.md).

## Verification

- Unit tests: `validators.test.ts`, `lib/__tests__/actions.test.ts`, `commands/__tests__/actions.test.ts`, `commands/__tests__/actions.concurrency.test.ts`, `commands/__tests__/messages.update-draft.test.ts`, `api/__tests__/compose-channel-type.test.ts`, `api/[id]/__tests__/route.test.ts`, `api/token/[token]/__tests__/route.test.ts`, `frontend/messages/view/[token]/__tests__/page.test.tsx`.
- Integration tests: `TC-API-MSG-13916.spec.ts` (exploit refusal on compose/draft/stored click, `messages.confirmation` non-shadowing, removed `sourceEntityId` fallback, attached visible `staff:leave_request` manager approval vs employee 403 and hidden-object 403, link-only control), `TC-MSG-016.spec.ts`, and `TC-API-STAFF-8884.spec.ts`.
- Browser QA: headless Chromium verification of message detail, confirmation message, attached leave request card, and token view.
