---
pr: 13272
---

## Deprecate unguarded calls to detail adapter factories and CRM detail sections (#11204)

No database migration or configuration changes are required. Existing custom module call sites continue to compile and run without breaking changes during the deprecation window (`earliest-removal=0.14.0`).

- **Detail adapter factories** (`createCustomerNotesAdapter`, `createResourceNotesAdapter`, `createResourceActivitiesAdapter`, `createStaffNotesAdapter`, `createStaffActivitiesAdapter`, `createStaffAddressAdapter`):
  - Calling these factories without `{ runMutation }` is **deprecated** (`earliest-removal=0.14.0`).
  - Omitting `options` or `options.runMutation` no longer bypasses mutation guards — writes automatically route through the shared guard-backed compatibility bridge (`runGuardedMutationDirect` in `@open-mercato/ui/backend/injection/useGuardedMutation`), enforcing global mutation `onBeforeSave`/`onAfterSave` hooks, request-header propagation, mutation error dispatch, and 409 conflict surfacing while logging a one-time deprecation warning.
  - Additive strict factories (`createGuardedCustomerNotesAdapter`, `createGuardedResourceNotesAdapter`, `createGuardedResourceActivitiesAdapter`, `createGuardedStaffNotesAdapter`, `createGuardedStaffActivitiesAdapter`, `createGuardedStaffAddressAdapter`) are exported for callers that want compile-time enforcement of `{ runMutation }`.
- **CRM detail section components** (`TasksSection`, `DealsSection`, `CompanyPeopleSection`, `PersonCompaniesSection`, `ActivitiesSection`, `ActivityLogTab`):
  - Mounting these components without `runGuardedMutation` is **deprecated** (`earliest-removal=0.14.0`).
  - When `runGuardedMutation` is omitted, each component falls back to an internal `useGuardedMutation` instance so writes remain guarded and never execute an unguarded bypass.
- **Migration:** Pass `{ runMutation }` (or switch to the corresponding `createGuarded*Adapter`) and pass `runGuardedMutation` from the parent detail page's `useGuardedMutation` hook before `0.14.0`.
