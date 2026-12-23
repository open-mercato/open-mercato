---
pr: 12151
spec: .ai/specs/2026-12-10-record-access-extension-seams.md
---

## Module role features granted once on migrate; background access subject (#12151)

**Behavior change, no database migration.** Spec: [record access extension seams](../../.ai/specs/2026-12-10-record-access-extension-seams.md) §S9, §Activation.

- **Role features on `yarn mercato db migrate`:** after migrations apply, every tenant receives the `setup.defaultRoleFeatures` of modules it has not received them from yet (built-in and existing custom roles). A per-tenant ledger in `module_configs` (`module_id = 'auth'`, `name = 'default_role_features_applied'`) records what was granted per module and role. Features recorded there are never granted again, so a feature an administrator removed stays removed; a feature a module adds to its defaults later is granted once on the next migrate. RBAC and navigation caches of a tenant that gained features are invalidated, and each grant is logged with module, role and features.
- **Baseline on the first run:** a tenant without a ledger row records every enabled module whose default features any role already holds, without granting anything. Only modules none of whose default features is held anywhere are granted — so a module enabled in the same deploy still gets its defaults.
- **Opt out:** set `OM_AUTO_GRANT_MODULE_ROLE_FEATURES=false`. The step is also skipped when there are no tenants or the `auth`, `configs` or `directory` module is disabled, and it never fails the migration. `yarn mercato auth sync-role-acls` keeps its full-merge behavior.
- **Background jobs:** jobs enqueued from a request may carry `accessSubject` (`withAccessSubject` / `readAccessSubject` from `@open-mercato/shared/lib/access/job`). Search reindex reads as the system subject `search-reindex`; data sync export as the run owner or the system subject `data-sync-export`; bulk deal updates skip deals the requesting user cannot read (`failedItems[].message = 'access_denied'`) when a record access provider is registered. Custom workers that read governed entities through `queryEngine` should pass `accessSubject`, or they fail with `AccessSubjectRequiredError` once a provider is registered.
- **Generator plugins:** a module `generators.ts` that fails to load now prints a warning instead of being skipped silently. Plugins declaring `required: true` fail `yarn generate` with the load error.
