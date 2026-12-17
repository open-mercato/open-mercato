# Execution plan — reload backend pages on organization switch, with unsaved-work guards

Source doc: .ai/specs/2026-12-16-organization-switch-page-reset.md

## Goal

Switching the organization in the top bar (without a page reload) never leaves the previous organization's data on screen, and never discards unsaved work or a running bulk operation without asking.

## Background

Daily QA batch `stabilize/qa-2026-12-14` found #12726 (Customers → Calendar) and #12727 (WMS → Putaway) keep the previous organization's data after a switch. Root cause is generic: the switcher only calls `router.refresh()`, which re-runs server components but keeps client state (`useState`, mount-time `useEffect` fetches, the React Query cache). `OrganizationScopeBoundary` already remounts page content on a scope change, but `AppShell` enables it on settings pages only; `DataTable` subscribes to the scope event but only calls `router.refresh()` again. Adoption of per-page `useOrganizationScopeVersion()` is ~20% of React Query files and ~34% of backend pages with `apiCall`.

Decisions agreed with the requester (analysis report, 2026-12-16):

- D3: remount backend page content on every real scope change and drop the React Query cache first.
- U1: before switching, ask when a full-page `CrudForm` has unsaved changes ("Keep editing" / "Discard and switch"), and when a client-side bulk operation is running ("Keep deleting" / "Stop and switch"; the switch is never blocked — it stops the loop before the next row).
- Out of scope: embedded `CrudForm`s (modal dialogs cover the top bar; inline ones are 2–7 fields), short save-sequence loops (catalog product create/edit, staff projects, agent_orchestrator caseload), carry-over of typed values (U2), any per-page opt-out.
- `useCurrencyDictionary`'s module-level cache is keyed by scope in the same change.

## Scope

- `packages/shared/src/lib/frontend/organizationEvents.ts` — additive organization-switch guard registry.
- `packages/ui/src/backend/OrganizationScopeBoundary.tsx`, `AppShell.tsx` — remount everywhere, clear React Query cache.
- `packages/ui/src/backend/DataTable.tsx` — drop the redundant scope subscription.
- `packages/ui/src/backend/CrudForm.tsx` — register a switch guard for dirty forms.
- `packages/ui/src/backend/utils/` — shared client bulk-operation runner with stop support; `runBulkDelete` delegates to it.
- `packages/ui/src/backend/` — shell component that asks before stopping running bulk operations.
- `packages/core/src/modules/warranty_claims/backend/page.tsx` — bulk loop on the shared runner.
- `packages/core/src/modules/customers/components/detail/hooks/useCurrencyDictionary.ts` — scope-keyed cache.
- `apps/mercato/src/components/OrganizationSwitcher.tsx` + create-app template copy — await guards before switching.
- i18n keys in `packages/ui` locales; `packages/ui/AGENTS.md`, `.ai/review-checklist.md`; spec; upgrade note.

## Non-goals

- Per-page fixes for #12726/#12727 (open PRs #12759, #12760 cover them; this change makes them redundant but compatible).
- Embedded/dialog `CrudForm` guards, carry-over of typed values, per-page opt-out, short save-sequence loops.
- Forms not built on `CrudForm` (they reset without a prompt).

## Implementation Plan

### Phase 1: Guard API and data refresh

- 1.1 Organization-switch guard registry in `organizationEvents.ts` (`registerOrganizationSwitchGuard`, `confirmOrganizationSwitch`) with unit tests.
- 1.2 `OrganizationScopeBoundary` cancels and removes React Query queries before remounting; `AppShell` activates it on every backend page; tests.
- 1.3 Remove the redundant scope subscription from `DataTable`.
- 1.4 Key `useCurrencyDictionary`'s cache by organization scope version; test.

### Phase 2: Unsaved-work guards

- 2.1 Both organization switchers await `confirmOrganizationSwitch()` before an org or tenant change.
- 2.2 `CrudForm` registers a switch guard that asks when the form has unsaved changes; i18n; test.
- 2.3 Shared client bulk-operation runner with stop support and a running-operation registry; `runBulkDelete` delegates; tests.
- 2.4 Shell guard component asks before stopping running bulk operations; mounted in `AppShell`; i18n; test.
- 2.5 Warranty claims bulk loop uses the shared runner.

### Phase 3: Rules, spec, integration coverage

- 3.1 Spec `.ai/specs/2026-12-16-organization-switch-page-reset.md`.
- 3.2 Rule in `packages/ui/AGENTS.md`, `.ai/review-checklist.md`, upgrade-notes fragment.
- 3.3 Playwright integration test: switch organization without reload refreshes page data and prompts for a dirty form.

## Risks

- Every backend page now remounts on a switch: in-component state (filters not in the URL, scroll, open dialogs) resets. Accepted product decision.
- A third-party page relying on state surviving a switch loses it; no opt-out by decision.
- Standalone apps keep their own `OrganizationSwitcher` copy; without the upgrade-note change they get the reload but not the prompts.
- Integration test needs a running app; if the environment cannot be provisioned, the blocker is recorded on the PR.

## Progress

PR: #12765

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Guard API and data refresh

- [x] 1.1 Organization-switch guard registry — 5cb017411fa
- [x] 1.2 Boundary clears React Query cache and is active on every backend page — 5756a32a549
- [x] 1.3 Remove redundant DataTable scope subscription — c093f2cf679
- [x] 1.4 Scope-keyed currency dictionary cache — 7cf11e4a936

### Phase 2: Unsaved-work guards

- [x] 2.1 Switchers await organization-switch guards — 543ac1d0216
- [x] 2.2 CrudForm dirty-form switch guard — 16b02abeb85
- [x] 2.3 Shared client bulk-operation runner with stop support — 6aec4a27217
- [x] 2.4 Shell guard for running bulk operations — fc5e741e9e6
- [x] 2.5 Warranty claims bulk loop on the shared runner — a76c517f7da

### Phase 3: Rules, spec, integration coverage

- [x] 3.1 Spec — cfea85dda6b
- [x] 3.2 Agent rule, review checklist, upgrade note — 06cc3d2300c
- [x] 3.3 Integration test — cee1493fee1
