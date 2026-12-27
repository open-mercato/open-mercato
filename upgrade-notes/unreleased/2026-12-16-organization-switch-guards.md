---
pr: 12765
spec: .ai/specs/2026-12-16-organization-switch-page-reset.md
---

## Backend pages reload on organization switch; switch asks before losing work (#12765)

No database migration.

- **Behaviour change.** On every organization or tenant switch, `AppShell` clears the React Query cache and remounts backend page content, so every page loads its data again for the new scope. Previously only pages that watched `useOrganizationScopeVersion()` refetched. Module-level caches of organization data must be keyed by `useOrganizationScopeVersion()`.
- Before switching, the switcher asks registered guards. A full-page `CrudForm` with unsaved changes asks "Discard unsaved changes?". A running browser-side bulk operation asks whether to stop it; confirming stops it before the next record and switches.
- New exports: `registerOrganizationSwitchGuard` / `confirmOrganizationSwitch` (`@open-mercato/shared/lib/frontend/organizationEvents`), `runClientBulkOperation` / `getRunningClientBulkOperations` / `stopRunningClientBulkOperations` (`@open-mercato/ui/backend/utils/clientBulkOperation`). `BulkDeleteOutcome` gains optional `stopped`.
- Custom browser-side bulk loops should move to `runClientBulkOperation` (or `runBulkDelete`) so they show progress and can be stopped on a switch.

**Action for standalone apps:** your app owns `src/components/OrganizationSwitcher.tsx`. Wrap the organization and tenant change handlers so they persist only when `await confirmOrganizationSwitch()` resolves `true` (skip the call when the value did not change). Without it the page still reloads, but the unsaved-changes and bulk-operation prompts do not appear. Reference: `packages/create-app/template/src/components/OrganizationSwitcher.tsx`.
