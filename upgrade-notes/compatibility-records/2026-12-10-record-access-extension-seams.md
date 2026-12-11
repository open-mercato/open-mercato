---
kind: compatibility-record
---

## Record access extension seams (2026-12-10)

Spec: `.ai/specs/2026-12-10-record-access-extension-seams.md` (PR `#12151`). No database migration. Upgrade note: `upgrade-notes/unreleased/2026-12-10-record-access-extension-seams.md`.

|Surface|Change|Classification|
|---|---|---|
|DI keys (§9)|New optional `accessScopeQueryHook` and `accessScopeFieldHook` registrations, resolved softly; a non-null registration that does not match its interface throws `AccessHookContractError` (`ACCESS_HOOK_CONTRACT`). `rbacService.resolveEffectiveOrganization?` is a new optional method|✓ ADDITIVE (STABLE)|
|Types (§2)|`AccessScopeQueryHook`, `AccessScopeFieldHook`, `AccessSubject`, `RowAccessDecision`, `RowAccessTerm`, `FieldUse`, `FieldAccessLevel`, `RecordAccessMeta`, `ResolveEffectiveOrganizationInput`, `EffectiveOrganizationResolution` in `@open-mercato/shared/lib/access`; unions additive-only, new interface members optional|✓ ADDITIVE (STABLE)|
|Function signatures (§3)|Optional `QueryOptions.accessSubject`; optional trailing hook resolvers on `BasicQueryEngine` / `HybridQueryEngine` constructors; optional `method` on `resolveFeatureCheckContext`; optional fourth `original` argument on UMES `reapplyScopeGuards`; optional `scope` on `runApiInterceptorsAfter`; optional search, vector, job-payload and generator-plugin (`required?`) members|✓ ADDITIVE (STABLE)|
|UI contracts (§2, §6)|`_access` record rendering in `CrudForm` / `DataTable`, `useRecordAccess`, `withRecordAccessMeta`, `RowActionItem.disabled`, `PageAccessProvider`, `registerApiRequestHeaderProvider`, `section:backend.organization-switcher`, `section:record-access.masked-value` and `section:record-access.field-lock` component handles|✓ ADDITIVE (STABLE)|
|API routes (§7)|Request header `x-om-effective-organization`, response header `x-om-organization-adjusted`, error codes 409 `ORGANIZATION_SELECTION_ADJUSTED`, 403 `ORGANIZATION_OUTSIDE_SCOPE`, 403 `ACCESS_FIELD_QUERY_DENIED`; emitted only when a registered hook or override acts. Request-scope `after` interceptors now run on 2xx responses|✓ ADDITIVE (STABLE)|
|CLI (§12)|`yarn mercato db migrate` grants default role features of newly enabled modules once per tenant (ledger `module_configs` `auth` / `default_role_features_applied`; opt out with `OM_AUTO_GRANT_MODULE_ROLE_FEATURES=false`)|⚠ Behavior change, opt-out available|
|Database schema, event IDs, ACL features, notification IDs|No change|✓ n/a|

**Migration**: none required. With no record access hook registered every read path, response and SQL statement is unchanged. Custom workers that read governed entities through `queryEngine` should pass `accessSubject` once a provider is registered.
