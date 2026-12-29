# Execution Plan: Remove redundant `resolveDefaultLocaleCopy` in `pending-action-notify.ts`

## Goal

Remove the server-side `resolveDefaultLocaleCopy` pre-translation from `packages/ai-assistant/src/modules/ai_assistant/lib/pending-action-notify.ts` so `ai_assistant.pending_action.awaiting_approval` notifications rely on `titleKey` / `bodyKey` + variables (resolved in the recipient's locale by the UI renderers and delivery pipeline), matching every other caller of `buildNotificationFromType` / `buildFeatureNotificationFromType`.

## Scope

- `packages/ai-assistant/src/modules/ai_assistant/lib/pending-action-notify.ts` — remove `resolveDefaultLocaleCopy` and its `defaultLocale` / `loadDictionary` / `createTranslator` imports; pass `buildNotificationFromType` and `buildFeatureNotificationFromType` directly to `notificationService.create` / `createForFeature`.
- `packages/ai-assistant/src/modules/ai_assistant/lib/__tests__/pending-action-notify.test.ts` — remove the `loadDictionary` mock and assert that `titleKey`, `bodyKey`, `titleVariables`, `bodyVariables`, and key-based fallback `title`/`body` match `buildNotificationFromType` / `buildFeatureNotificationFromType`.
- Verification: full local validation gate (`validation.commands` in `.ai/agentic.config.json`) + `yarn template:sync`, code review (`om-auto-review-pr`), and browser UI QA (`om-auto-qa-pr`) verifying notification rendering in English and Polish with screenshots attached to the PR.

## Non-goals

- Do not add `forbidSelfApproval` or modify pending-action approval checks, settings UI, or env vars (explicitly scoped out by the user).
- Do not modify `PendingActionAwaitingApprovalRenderer.tsx`, `NotificationItem.tsx`, `notifications.ts`, or `i18n/*.json` (all 5 locales already carry `ai_assistant.notifications.pendingActionAwaitingApproval.{title,body,reviewButton}`).

## Implementation Plan

### Phase 1: Remove `resolveDefaultLocaleCopy` and update unit tests

1.1 Remove `resolveDefaultLocaleCopy` and unused i18n imports from `packages/ai-assistant/src/modules/ai_assistant/lib/pending-action-notify.ts` so `buildNotificationFromType` / `buildFeatureNotificationFromType` payloads are sent directly.
1.2 Update `packages/ai-assistant/src/modules/ai_assistant/lib/__tests__/pending-action-notify.test.ts` to assert `titleKey` / `bodyKey` + variables without mocking `loadDictionary`, and verify the `ai-assistant` unit tests pass.

### Phase 2: Validation gate, review, and UI QA

2.1 Run the configured `validation.commands` gate and `yarn template:sync`, fix any issues if found, run `om-auto-review-pr`, and run `om-auto-qa-pr` to attach browser UI evidence showing localized notification rendering.

## Risks

- Raw SQL or non-localized JSON consumers reading `notifications.title` / `notifications.body` will see the i18n key string instead of pre-rendered English, matching all other notifications created via `buildNotificationFromType` across `@open-mercato/core`. Every in-app renderer (`PendingActionAwaitingApprovalRenderer`, `NotificationItem`, `localizeNotificationCopy`) and delivery subscriber (`resolveNotificationCopy`) translates from `titleKey` / `bodyKey` + variables.

## Progress

PR: #12236

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Remove `resolveDefaultLocaleCopy` and update unit tests

- [x] 1.1 Remove `resolveDefaultLocaleCopy` from `pending-action-notify.ts` — ad897ed81a
- [x] 1.2 Update `pending-action-notify.test.ts` and run targeted tests — ad897ed81a

### Phase 2: Validation gate, review, and UI QA

- [x] 2.1 Run full validation gate, code review, and UI QA verification — 8562298014
