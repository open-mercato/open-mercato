# Guarded Detail Adapter & Section Mutations Compatibility

- **Date:** 2026-12-19
- **Tracking:** Issue #11204, PR #13272
- **Status:** Implemented (bridge active, `earliest-removal=0.14.0`)

## Problem

Detail pages in Customers (`people/[id]`, `companies/[id]`), Resources, and Staff compose exported detail adapter factories and CRM section components (`@open-mercato/core/modules/{customers,resources,staff}/components/detail/*`). Previously, omitting `options.runMutation` on those factories or `runGuardedMutation` on those components fell back to executing writes directly without `useGuardedMutation`, bypassing global mutation injection guards, record-lock conflict retry, and unified optimistic-lock 409 conflict surfacing.

## Solution

1. **Wire in-repo detail pages** (`customers/people/[id]`, `customers/companies/[id]`, `staff/team-members/[id]`) to pass their `useGuardedMutation` runner and retry context into every adapter factory and detail section.
2. **Eliminate the unguarded bypass without breaking existing exported signatures:**
   - Export an additive non-hook executor (`runGuardedMutationDirect` and `createFallbackGuardedMutationRunner`) from `@open-mercato/ui/backend/injection/useGuardedMutation` that loads `GLOBAL_MUTATION_INJECTION_SPOT_ID` widgets, runs `onBeforeSave` (with `requestHeaders` propagation and blocking), executes the mutation inside `withScopedApiRequestHeaders`, triggers `onAfterSave`, and dispatches `dispatchBackendMutationError` + `surfaceRecordConflict` on failure.
   - Keep `options?: { runMutation?: ... }` optional on the 6 existing adapter factories (`createCustomerNotesAdapter`, `createResourceNotesAdapter`, `createResourceActivitiesAdapter`, `createStaffNotesAdapter`, `createStaffActivitiesAdapter`, `createStaffAddressAdapter`), routing omitted `runMutation` through `createFallbackGuardedMutationRunner` with a one-time deprecation warning.
   - Add additive strict factories (`createGuardedCustomerNotesAdapter`, `createGuardedResourceNotesAdapter`, `createGuardedResourceActivitiesAdapter`, `createGuardedStaffNotesAdapter`, `createGuardedStaffActivitiesAdapter`, `createGuardedStaffAddressAdapter`) requiring `{ runMutation }`.
   - Keep `runGuardedMutation?: GuardedMutationRunner` optional on the 6 exported CRM detail sections (`TasksSection`, `DealsSection`, `CompanyPeopleSection`, `PersonCompaniesSection`, `ActivitiesSection`, `ActivityLogTab`), routing omitted props through an internal `useGuardedMutation` fallback hook (`useDetailGuardedMutation`) with a one-time deprecation warning.

## Migration & Backward Compatibility

- **Contract surfaces:** `@open-mercato/core/modules/{customers,resources,staff}/components/detail/*` deep exports and additive exports on `@open-mercato/ui/backend/injection/useGuardedMutation`.
- **Backward compatibility:** Existing TypeScript and JavaScript consumers calling `createCustomerNotesAdapter(t)` (or the Resources/Staff factories without `options`) or mounting the 6 CRM detail components without `runGuardedMutation` continue to compile and run without errors, and their writes now pass through the global mutation guard instead of executing unguarded.
- **Deprecation schedule:** Omitting `runMutation` / `runGuardedMutation` is marked `@deprecated` with `earliest-removal=0.14.0` and documented in `upgrade-notes/unreleased/2026-12-19-guarded-detail-adapter-and-section-mutations.md`.
- **Migration path:** Pass `{ runMutation }` (or adopt `createGuarded*Adapter`) and pass `runGuardedMutation` from the host page's `useGuardedMutation` hook before `0.14.0`.

## Test Coverage

- Consuming-app regression tests covering both legacy (no `runMutation` / no `runGuardedMutation`) and strict (`createGuarded*Adapter` / explicit `runGuardedMutation`) signatures, verifying writes pass through global `onBeforeSave`/`onAfterSave` guards, propagate `requestHeaders`, block on guard refusal, and surface 409 conflicts.
- Playwright integration coverage in `packages/core/src/modules/customers/__integration__/TC-CRM-11100-deal-closure-events.spec.ts`.
