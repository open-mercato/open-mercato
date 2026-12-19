# Execution plan: WMS inventory profile dialog field-level server errors (#13246)

## Goal

Show server-side field validation errors from the WMS inventory profile dialog inline on the matching CrudForm fields, keeping the toast only for errors that carry no field.

## Scope

- `packages/core/src/modules/wms/lib/flashMutationError.ts`: add `hasServerFieldErrors(error)` built on `normalizeCrudServerError`.
- `packages/core/src/modules/wms/components/backend/WmsConfigurationPage.tsx`: `InventoryProfilesSection.handleSubmit` rethrows errors that carry field errors so CrudForm maps them onto fields (CrudForm then skips its toast when a field error lands); other errors keep the WMS-specific `flashMutationError` toast.
- Unit tests for the helper and for the dialog submit behavior.

## Non-goals

- Zone, location and warehouse dialogs share the same catch-and-toast pattern; they are reported as a follow-up, not changed here (issue scope is the profile dialog).
- No server/API changes.

## Risks

- A server error whose field is not a dialog field: CrudForm falls back to its own toast with the server message (`appliedFieldErrorCount === 0`), so nothing is silently lost.

## Progress

PR: #13295

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Fix and tests

- [x] 1.1 Rethrow field-level server errors from the inventory profile dialog submit — 0fd2e8d9d4
- [x] 1.2 Add unit tests for the helper and the dialog submit behavior — 3647036274
