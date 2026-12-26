# Execution plan: WMS zone, location and warehouse dialogs field-level server errors (#13385)

## Goal

Show server-side field validation errors from the WMS zone, location and warehouse dialogs under the matching CrudForm fields, the same way #13295 does for the inventory profile dialog. Errors without a field keep the WMS `flashMutationError` toast.

## Scope

- `packages/core/src/modules/wms/components/backend/WmsConfigurationPage.tsx`: `ZoneSection.handleSubmit` resets `submitting`, then rethrows errors where `hasServerFieldErrors(error)` is true before `flashMutationError` (same order as #13295).
- `packages/core/src/modules/wms/components/backend/LocationEditDialog.tsx` and `WarehouseEditDialog.tsx`: `handleSubmit` rethrows such errors before `flashMutationError`. The existing `finally { setSubmitting(false) }` still runs.
- One focused unit test file per dialog: a 400 with field `details` is rethrown with no toast, and a 403 without a field still toasts and resolves.

## Dependency

- `hasServerFieldErrors` is added by #13295 (not merged). This branch is stacked on #13295's branch head bb63ea85db. The PR stays a draft until #13295 merges, then it is rebased onto `main`.

## Non-goals

- No changes to #13295's files beyond the zone handler in `WmsConfigurationPage.tsx`.
- No server/API changes, no other WMS dialogs.

## Risks

- A server error whose field is not a dialog field: CrudForm falls back to its own toast with the server message, so nothing is silently lost.

## Progress

PR: #13437

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Fix and tests

- [x] 1.1 Rethrow field-level server errors from the zone, location and warehouse dialog submits — 7e7cf5768c
- [x] 1.2 Add unit tests for each dialog's submit error paths — 8f55339f1c
