# Notify — 2026-12-11-enterprise-access-scopes

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-11T09:08:47Z — run started
- Brief: implement enterprise spec 2026-11-20-enterprise-access-scopes (Phases 2–8) as the `access_scopes` module, stacked on PR #12151.
- External skill URLs: none
- Decision: activation flag `OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES` (default off), following the existing enterprise module flags; remote `origin` confirmed by the user.

## 2026-12-11T09:18:00Z — Step 2.2: declaration validation runs at boot, not at generate time
- #12151 follow-up: the generator plugin contract cannot validate declarations during `yarn generate`. `generators.ts` may use only `import type` (`assertGeneratorPluginUsesTypeOnlyImports`) and `buildOutput` receives only the import/entry strings, never the declared values or entity metadata. A `validate(entries, metadata)` hook on `GeneratorPlugin` would let `required: true` plugins fail generation on bad declarations.
- Workaround (enterprise only): `access_scopes.declarations` is a `required: true` plugin (a broken `generators.ts` fails generation). Structural rules (undeclared/duplicate/reserved dimension, column-or-via, computed field without `derivedFrom`, parent cycle, duplicate relationship/parent binding, malformed routes/commands) throw in `registerAccessScopeDeclarationEntries` during bootstrap registrations. Metadata rules (unknown entity, missing column, `via` not declared in `data/extensions.ts`) run once on first `getAccessScopeRegistry()` after entity ids/fields are registered; failures throw and leave the registry `invalid` (fail closed).

## 2026-12-11T09:31:22Z — Step 2.4: view-only reach uses exact `.view` features
- Decision: OSS feature matching (`matchFeature`) supports only trailing wildcards (`*`, `prefix.*`), so a mid-pattern grant such as `transport.*.view` matches nothing. View-only reach is expressed with exact `.view` features in `featurePatterns` (for example `transport.tours.view`); the Limit scope UI in Step 3.3 expands a "View only" company row into the exact view features of the role. Mid-pattern wildcards would be a #12151 follow-up if wanted.

## 2026-12-11T09:31:22Z — Step 2.4: `resolveEffectiveOrganization` has no "no opinion" answer
- #12151 follow-up: once `rbacService.resolveEffectiveOrganization` exists, `resolveFeatureCheckContext` always takes the delegated path and the override cannot defer to the OSS cookie logic per principal. When nothing is selected ("All organizations"), the OSS path keeps `selectedId: null` but still reports a concrete `organizationId` (account org or first allowed); the delegated path can express that scope only with `organizationId: null`. A `null` return (or `{ defer: true }`) that falls through to the OSS logic would make the override byte-identical for principals without grants.
- Workaround (enterprise only): for principals without grants, `EnterpriseRbacService.resolveEffectiveOrganization` runs the OSS `resolveFeatureCheckContext` against a container whose `rbacService` hides the method, and maps the result (selected org kept as is; with nothing selected it returns `organizationId: null` plus the OSS-narrowed allowed list). The scope is identical; only the reported effective organization differs in the "All organizations" case.

## 2026-12-11T09:35:58Z — #12151 seam fixed instead of the workaround
- Decision: the "no opinion" gap from Step 2.4 broke inert-by-data (with the module enabled and no grants, "All organizations" reported `organizationId: null` instead of the account organization). Fixed in #12151 (`367fbc8859`: `resolveEffectiveOrganization` may return `null` to defer to the built-in logic), merged into this branch, and `EnterpriseRbacService` now returns `null` for principals without grants or with unrestricted scope. The container proxy workaround is removed.

## 2026-12-11T09:38:56Z — Step 2.5: SSO-sourced grants are pruned, not written, until sso maps scope
- Decision: the enterprise `sso` module maps IdP groups only to role names (`SsoConfig.appRoleMappings`); it carries no organization or feature-scope mapping, so SSO has nothing to write as a grant today. Step 2.5 therefore implements the pruning half: when SSO role sync removes a role assignment (stale SSO role or ghost soft-deleted `UserRole`), `access_scopes` soft-deletes `source = 'sso'` grants whose subject is that `role_assignment` in the same transaction and invalidates the user's access-scope cache. Manual and integration grants are never touched.
- Extension point (enterprise `sso`, optional): `sso/lib/role-assignment-sync-hook.ts` defines `SsoRoleAssignmentSyncHook.syncSsoGrants({ em, tenantId, userId, removedAssignmentIds })`, resolved with `tryResolve` under DI key `accessScopeGrantSync`; without `access_scopes` the hook is absent and role sync is unchanged. `access_scopes` registers `AccessScopeGrantSync` under that key.
- Follow-up (enterprise, not OSS): writing SSO-sourced grants needs an IdP claim → organization/feature mapping in `SsoConfig` (spec § 1 `source`); `syncSsoGrants` is the place to extend with desired grants per assignment. SCIM `manager` mapping stays in Step 5.2.

## 2026-12-11T09:48:56Z — checkpoint 1 (Phase 2)
- Green after 2.4-seam-fix and 2.5-review-fix; details in checkpoint-1-checks.md. Next: Phase 3.

## 2026-12-11T10:05:56Z — Step 3.2: switcher resolves the page organization server-side
- #12151 follow-up: the backend layout does not mount `PageAccessProvider`, and the page's `requireFeatures` (and the effective organization the page renderer already computes) never reach the client. A replacement of `section:backend.organization-switcher` therefore cannot compute the effective organization from page features on its own, and page components calling `usePageAccessContext()` always get `null`. Suggested seam: the backend page renderer publishes `{ requiredFeatures, effectiveOrganizationId, adjusted }` through a layout-mounted `PageAccessProvider` (or a chrome payload field). Also `x-om-organization-adjusted` carries only `1`, not the effective organization id.
- Workaround (enterprise only): `access_scopes` wraps the switcher handle (wrapper mode, original rendered unchanged) and calls `GET /api/access_scopes/page-organization?path=…`, which matches the backend route manifest (globalThis registry, populated by backend page renders) for `requireFeatures` and runs `resolveFeatureCheckContext` with the preferred cookie. When adjusted, the wrapper mounts `PageAccessProvider` around the switcher (its header provider is global, so every `apiFetch` sends `x-om-effective-organization`), shows a compact "On this page" hint and the acknowledgment dialog once per (path, preferred, effective). The cookie is never written. Unadjusted pages publish no header (the server derives the same organization from the cookie), keeping the module inert without grants.

## 2026-12-11T11:00:59Z — checkpoint 2 (Phase 3)
- Green; integration TC-ACCESS-SCOPES-001..005 5/5 in ephemeral env. Two module bugs found by integration tests were fixed in 3.5. Details in checkpoint-2-checks.md.

## 2026-12-11 — Step 4.2: query access hook
- #12151 follow-up: `RowAccessTerm` has no negation (`not exists`), so a `via` restriction with `nullPolicy: 'allow'` cannot admit base rows that have no extension row. The hook compiles it as `exists(ext where field in V or field is null)`: narrower than declared, never wider. Suggested seam: `{ op: 'notExists', ... }` or `negate` on `exists`.
- Decision: the hook adds no `organization_id` term. Companies `orgs(f)` already reach the OSS organization scope through the `EnterpriseRbacService` override (`resolveFeatureOrganizationAccess` / `resolveEffectiveOrganization`, S3), so a second term would double-apply it. The hook returns `deny` when `orgs(f)` is empty (same algorithm as the gate).
- Decision: a principal with grants on a route without `requireFeatures` gets the union of restrictions over all its grants (`__all__` unrestricted), never "no restriction".
- Note: the customers record-access test fixture (`OM_ENABLE_TEST_RECORD_ACCESS_FIXTURE`) registers the same DI key; enabling both in one env lets the later registrar win.
