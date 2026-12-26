# Organization Switch Page Reset

**Status:** In progress (PR #12765)
**Date:** 2026-12-16
**Related:** #12726 (Customers → Calendar), #12727 (WMS → Putaway), PR #12752 (per-page rule), PR #12759, PR #12760

## TLDR

Switching the organization (or tenant) in the top bar must reload every backend page's data, not only the pages that remembered to watch `useOrganizationScopeVersion()`. The shell now clears the React Query cache and remounts the page content on every real scope change. Before it does, it asks two questions so no work is lost silently: a dirty full-page `CrudForm` asks whether to discard its edits, and a running browser-side bulk operation asks whether to stop it.

## Overview

Client-side reset of backend page state on an organization or tenant switch, with confirmation for unsaved form edits and running browser-side bulk operations. Packages touched: `shared` (guard registry), `ui` (boundary, `CrudForm`, bulk runner, shell guard), `core` (currency dictionary cache, warranty claims bulk loop), the app and create-app template (`OrganizationSwitcher`).

## Problem Statement

`OrganizationSwitcher` persists the new scope, emits `om:organization-scope-changed` and calls `router.refresh()`. `router.refresh()` re-runs server components only. Client state survives: `useState` + `useEffect` loaders whose deps do not include the scope version, module-level caches and the shared `QueryClient` all keep data from the previous organization. Each such page showed stale records until a full reload (#12726, #12727). Per-page fixes (#12752, #12759, #12760) close individual pages; this spec closes the class.

## Proposed Solution

Reset page content centrally in the shell (D3) and ask before the reset discards work (U1). No opt-out; no carry-over of typed values.

## Architecture

### Page reset (D3)

- `OrganizationScopeBoundary` is active on every backend page (`AppShell` passes `active`; it used to be active only under `/backend/settings`).
- On a real scope change it calls `queryClient.resetQueries()` when a `QueryClientProvider` is mounted (in-flight requests are cancelled, cached data is dropped, and queries still in use outside the page content refetch), then bumps its `key`, so page content remounts and every loader runs again with the new scope.
- `DataTable` no longer subscribes to scope changes itself; the remount covers it.
- Module-level caches must be keyed by scope. `useCurrencyDictionary` now keys its cache by `useOrganizationScopeVersion()`.
- Shell chrome outside the boundary (sidebar, top bar, progress bar) is not remounted and keeps using `useOrganizationScopeVersion()`.

### Organization-switch guards (U1)

New in `@open-mercato/shared/lib/frontend/organizationEvents`:

| Export | Purpose |
|---|---|
| `registerOrganizationSwitchGuard(guard, { priority? })` | Registers `() => boolean \| OrganizationSwitchGuardDecision \| Promise<…>`; returns an unregister function. Lower `priority` runs first (default 100). `OrganizationSwitchGuardDecision` is `{ allow, onConfirmed? }`; `onConfirmed` runs only after every guard allowed the switch. |
| `confirmOrganizationSwitch()` | Runs guards in order; resolves `false` as soon as one declines. A guard that throws, or is unregistered while still asking (its host unmounted), allows the switch. Concurrent calls share one pending result. |

The registry lives on `globalThis` so duplicated module instances (app vs package builds) share it.

`OrganizationSwitcher` (app and create-app template) calls `confirmOrganizationSwitch()` before persisting an organization or tenant change. Re-selecting the current value skips the guards.

Registered guards:

| Guard | Priority | Question | Confirm | Cancel |
|---|---|---|---|---|
| `ClientBulkOperationSwitchGuard` (mounted by `AppShell`) | 0 | "Stop deleting and switch organization?" / generic "Stop the running operation…" | "Stop and switch" (warning) | "Keep deleting" / "Keep running" |
| `CrudForm` with unsaved changes | 10 | "Discard unsaved changes?" | "Discard and switch" (destructive) | "Keep editing" |

The bulk guard never blocks the switch on its own: confirming stops every running client bulk operation before the next row, but only once every guard has allowed the switch (a later "Keep editing" leaves the run going). Records already processed stay processed, and the progress job ends as `cancelled`. If the run finished while the prompt was open, "Keep running" lets the switch continue.

`CrudForm` asks only when it tracks dirtiness: full-page forms, and embedded forms that opt in with `trackDirtyWhenEmbedded`. Other embedded or dialog forms are out of scope.

### Shared client bulk runner

New `@open-mercato/ui/backend/utils/clientBulkOperation`:

- `runClientBulkOperation(rows, runOne, { kind, fallbackErrorMessage, logTag, progress })` → `{ succeeded, failures, stopped }`. It emits client-local progress events (`running` → `completed` / `failed` / `cancelled`) and registers itself while running.
- `getRunningClientBulkOperations()` and `stopRunningClientBulkOperations()` back the shell guard.
- `runBulkDelete` delegates to it; `BulkDeleteOutcome` gains optional `stopped`.
- The warranty claims list bulk actions (assign, cancel, start review) moved from a page-local loop to the runner.

Only runs started through the runner can be stopped, so the guard reads the runner registry instead of DOM progress events. Short save sequences inside one form submit are out of scope.

## Data Models

None. No entity, migration or persisted state changes.

## API Contracts

No HTTP routes change. The new contracts are client-side TypeScript exports, listed under Architecture and in Migration & Backward Compatibility.

## Alternatives considered

- Per-page fixes only: leaves every future page exposed.
- Hard reload (`window.location.reload()`): loses shell state and is slower.
- Carrying typed form values over to the new organization: values may reference records from the old organization; rejected.
- Blocking the switch while a bulk operation runs: the user must always be able to switch; rejected in favour of "Stop and switch".

## Integration coverage

- `TC-DIR-025-organization-switch-page-reset.spec.ts` (new): a list page refetches after a switch without a full reload; a dirty full-page form asks before the switch ("Keep editing" keeps the edits and the organization, "Discard and switch" resets the form); switching during a bulk delete asks, stops before the next record and switches.
- Unit: `organizationSwitchGuards.test.ts`, `OrganizationScopeBoundary.test.tsx`, `CrudForm.organizationSwitchGuard.test.tsx`, `clientBulkOperation.test.ts`, `ClientBulkOperationSwitchGuard.test.tsx`, `OrganizationSwitcher.switchGuard.test.tsx`, `useCurrencyDictionary.scope.test.tsx`.

## Migration & Backward Compatibility

- Additive only. New exports in `@open-mercato/shared/lib/frontend/organizationEvents` and `@open-mercato/ui/backend/utils/clientBulkOperation`, new component `@open-mercato/ui/backend/ClientBulkOperationSwitchGuard`, optional `BulkDeleteOutcome.stopped`. No existing signature, event ID, spot ID, route or schema changes.
- Behaviour change: backend page content remounts and the React Query cache is cleared on every organization or tenant switch. Pages that already refetch on `useOrganizationScopeVersion()` keep working; they now load once after the remount.
- Standalone apps own their copy of `OrganizationSwitcher`. Until they call `confirmOrganizationSwitch()` before persisting, the page still resets but the unsaved-form and bulk-operation prompts do not appear. See `upgrade-notes/unreleased/2026-12-16-organization-switch-guards.md`.

## Risks & Impact Review

| Scenario | Severity | Area | Mitigation | Residual risk |
|---|---|---|---|---|
| A page that keeps org data in a module-level cache not keyed by scope still shows old data after the remount | Medium | Any module with its own cache | Rule in `packages/ui/AGENTS.md` and `.ai/review-checklist.md`; `useCurrencyDictionary` fixed | Unknown caches in third-party modules until they follow the rule |
| A page loses unsaved state that `CrudForm` does not track (custom editors, dialogs) | Low | Custom editors, dialog forms | Out of scope by decision; full-page `CrudForm` and opted-in embedded forms ask | Edits in untracked editors are discarded on switch, as before for pages that already refetched |
| A bulk loop outside the shared runner keeps running after the switch | Medium | Page-local loops | Warranty claims migrated; rule requires `runClientBulkOperation` / `runBulkDelete` | Third-party loops are not stopped or asked about |
| A guard hangs (never resolves) | Low | Switcher | Guards are UI confirms the user answers; a throwing guard allows the switch | A buggy custom guard can delay the switch until answered |
| Standalone app keeps its own `OrganizationSwitcher` without `confirmOrganizationSwitch()` | Low | Standalone apps | Upgrade note | No prompts there until updated; page reset still works |
| React Query consumers lose warm cache on every switch | Low | Pages using React Query | Intended: cached data belongs to the old scope | One extra load per switch |

## Final Compliance Report

- Tenant/organization scoping: strengthened; no cross-tenant data can stay rendered after a switch.
- Backward compatibility: additive exports only; behaviour change documented with an upgrade note.
- i18n: every new string uses `ui.forms.organizationSwitch.*` / `ui.bulkOperations.organizationSwitch.*` keys in all locales (app and template).
- UI rules: confirmations use `useConfirmDialog`; progress uses `ProgressTopBar` through client-local progress events.
- Template sync: `OrganizationSwitcher` and i18n mirrored into `packages/create-app/template`.

## Changelog

- 2026-12-16: Initial spec, implemented in PR #12765.
- 2026-12-16: Review fixes: guard decisions with `onConfirmed`, unregistered guards allow the switch, `resetQueries` instead of `removeQueries`.
