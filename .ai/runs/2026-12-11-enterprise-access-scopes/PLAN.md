# Plan — Enterprise Access Scopes (`access_scopes` module)

Source spec: .ai/specs/enterprise/2026-11-20-enterprise-access-scopes.md
OSS seams spec: .ai/specs/2026-12-10-record-access-extension-seams.md (PR #12151, the base of this stacked PR)
Branch: feat/enterprise-access-scopes-impl (base: main; #12151 merged and brought in by step 9.1-main-merge)

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 2 | 2.1 | Module skeleton, activation flag and grants entity | dispatch:capable | done | f784b99d96 |
| 2 | 2.2 | Declarations convention and required generator plugin | dispatch:capable | done | 1c8789661b |
| 2 | 2.3 | Pure per-feature company resolution | dispatch | done | 67a0d57f8d |
| 2 | 2.4 | EnterpriseRbacService override and effective organization | dispatch:capable | done | 9708203403 |
| 2 | 2.4-seam-fix | Defer effective organization for principals without grants | inline | done | f6ed63c3f4 |
| 2 | 2.5 | SSO role sync writes sso-sourced grants | dispatch | done | e9e1e0765d |
| 2 | 2.5-review-fix | Satisfy cross-cutting coverage tests and ACL catalog | inline | done | 13628cc9e3 |
| 3 | 3.1 | Grants API, commands, anti-escalation and cache invalidation | dispatch:capable | done | e1180acbc1 |
| 3 | 3.1-review-fix | Lint: rename module loop variable in registry | inline | done | f64af44a70 |
| 3 | 3.2 | Organization switcher replacement with acknowledgment dialog | dispatch | done | 63e45994be |
| 3 | 3.3 | Limit scope widgets on user and role edit pages | dispatch | done | a68e2b5a3c |
| 3 | 3.4 | Effective-access endpoint and checker page (companies layer) | dispatch | done | 55d4aad36f |
| 3 | 3.5 | Integration tests for company scope and grants | dispatch | done | 5d3043e4a1 |
| 4 | 4.1 | Dimensions, restriction and parent bindings, admin dimensions | dispatch:capable | done | 67c2489291 |
| 4 | 4.2 | Query access hook for companies, restrictions and parents | dispatch:capable | done | 68e0e6f6cf |
| 4 | 4.3 | Route and command interceptors with coverage tests | dispatch:capable | done | f19ed85656 |
| 4 | 4.4 | Restrictions in Limit scope UI, value pickers, checker layer | dispatch | done | 3f07a2dbc0 |
| 4 | 4.5 | Reference restriction bindings and integration tests | dispatch | done | 2a41cf8ce6 |
| 4 | 4.6-seam-adopt | Adopt #12151 seam additions and remove workarounds | dispatch | done | 29879390ab |
| 5 | 5.1 | Relationship bindings, visibility policies and relationship terms | dispatch:capable | done | 021a58e096 |
| 5 | 5.2 | Reporting lines, closure, caps and SCIM manager mapping | dispatch:capable | done | 6f1ed06c0c |
| 5 | 5.3 | Record assignments, quick filters and notifications | dispatch | done | 978dbe231a |
| 5 | 5.4 | Visibility policy and hierarchy admin UI | dispatch | done | 21a35bd888 |
| 5 | 5.4-seam-adopt | Adopt #12151 follow-up seams (accessTerms, codes, page title) | dispatch | done | b6550a04e2 |
| 5 | 5.5 | Re-enable governed child entity types in search | dispatch | done | f5a6359519 |
| 5 | 5.6 | Integration tests for relationship rules and hierarchy | dispatch | done | 9a7fe9d6b6 |
| 6 | 6.1 | Record shares: entity, commands, API, share terms | dispatch:capable | done | f4d804b3f3 |
| 6 | 6.2 | Share dialog, Shared with me filter, checker layer | dispatch | done | 025d020b4e |
| 6 | 6.2-fix | Grantee search for sharers | dispatch | done | cb4619f438 |
| 6 | 6.3 | Integration tests for record sharing | dispatch | done | 6a501210b3 |
| 6 | 6.3-fix | Flush child CRUD lists on share and assignment changes | dispatch | done | a4bdd5bde9 |
| 7 | 7.1 | Field policies, mask rules and field access hook | dispatch:capable | done | 7d2cd93cf2 |
| 7 | 7.2 | Field write checks and history/audit masking | dispatch:capable | done | 1046357ee1 |
| 7 | 7.2-seam-adopt | Adopt #12151 field-access seams (governs, providerCode, feature catalog) | dispatch | done | 6c3d1c81f8 |
| 7 | 7.3 | Reveal endpoint, field policy UI, warnings, checker field layer | dispatch | done | 00f5f89430 |
| 7 | 7.3-seam-adopt | Adopt #12151 write and redaction seams (removeInputKeys, stripUnchangedFields, action-log redactor) | dispatch | done | c3ce6a46e3 |
| 7 | 7.3-ui-adopt | Reveal on masked values via replaceable renderers | dispatch | done | 11bf29e6b2 |
| 7 | 7.4-fix | Derived fields are never reported editable in `_access.fields` | dispatch | done | 757f1a4e76 |
| 7 | 7.4-fix-keys | Report `_access.fields` under every key form so camelCase list rows render masked cells | dispatch | done | 378a6b7b2a |
| 7 | 7.4-fix-reveal | Reveal answers 404 for a record outside the caller's read companies | dispatch | done | c58346f9c0 |
| 7 | 7.4 | Integration tests for field access | dispatch | done | a0017ecdfd |
| 8 | 8.1 | Documentation, module AGENTS.md and router row | dispatch | done | 254cb96bd5 |
| 8 | 8.1-spec-sync | Align spec with implementation, access.denied, read-guard scope | inline | done | 535eb3d007 |
| 8 | 8.1-ds-fix | Design-system pass over access-scopes UI | dispatch | done | 1faac213ec |
| 8 | 8.2-gate-fix | Final gate: dimension values search uses shared `escapeLikePattern` (#2932 guard) | inline | done | 262c346777 |
| 8 | 8.2-seam-fix | Final gate Group A: example visit-availability guard reads with a system access subject, fixed in #12151 (`30f0efb5f9`) and merged here | inline | done | f647a719f8 |
| 8 | 8.2-seam-fix-2 | Final gate Group D + remaining subject-less callers, fixed in #12151 (`b158175259` sync runs as trusted system actor, `1466ab58d8` locked visit reads use the seam, `710e10f7aa` customers search callbacks, `5706c949e1` relation options, `d473eb7dc0` search AI tools, `ff05d0d273` visit guard tenant from a trusted system context) and merged here | inline | done | 39bcef2b6f, 18c0fe3149 |
| 8 | 8.3-review-fix-1 | Review: reload grants after a partially applied Limit scope save | inline | done | 4fb6d47d30 |
| 8 | 8.3-review-fix-2 | Review: anti-escalation checks the narrowing a grant delete or update releases | inline | done | e3132354f6 |
| 8 | 8.3-review-fix-3 | Review: claiming an unassigned record needs the record write feature | inline | done | c413bb9d87 |
| 8 | 8.3-review-fix-4 | Review: record assignments reject a team outside the tenant | inline | done | f3ed355cd5 |
| 8 | 8.3-review-fix-5 | Review: mask regex guard rejects adjacent variable-length repeats (ReDoS) | inline | done | 60522a2f19 |
| 8 | 8.3-review-fix-6 | Review: field projection masks customValues and customFields entries of cf fields | inline | done | 6914cdc725 |
| 8 | 8.3-review-fix-7 | Review: audit-log export gets the fieldName filter guard | inline | done | f74fac9c1e |
| 8 | 8.3-review-fix-8 | Review: declared commands fail closed without a target, bulk rows need read, derived lookups need a tenant | inline | done | 3ab2043dfb |
| 8 | 8.3-review-fix-9 | Review: reveal fails closed without a read feature; flat detail bodies are projected | inline | done | fde7220af5 |
| 8 | 8.3-review-fix-10 | Review: report swallowed errors, tenant-filter grant reads, explicit reveal sort, picker load catch | inline | done | 441a9cf770 |
| 8 | 8.3-review-fix-11 | Review: field policy delete undo answers 409 when a newer policy exists | inline | done | 04eb6a6123 |
| 8 | 8.4-review-fix-1 | Review: role assignment grants keyed on (user, role), so undo or redo of a user update cannot orphan the narrowing (`Migration20261212090000`) | inline | done | 083455f1ce |
| 8 | 8.4-review-fix-2 | Review: one live owner assignment per record (partial unique index, `Migration20261212100000`), 409 `ACCESS_SCOPE_OWNER_CONFLICT` on a lost race or an undo that would add a second owner | inline | done | d65b392465 |
| 8 | 8.4-review-fix-3 | Review: an unresolvable or unreadable SCIM `manager` keeps the existing SSO reporting line (warning logged); only an explicitly empty or null manager clears it | inline | done | 19d8696429 |
| 8 | 8.4-review-fix-4 | Review: share and assignment lists by grantee or user count and page only records the caller can read | inline | done | b0d304395f |
| 9 | 9.1-main-merge | Merge `origin/main` after #12151 squash-merged; PR base is now `main`; 4 conflicts resolved, ceiling 15 -> 17 | inline | done | 1538b991cd |

## Goal

Ship the commercial `access_scopes` module in `packages/enterprise/src/modules/access_scopes/` so that enabling it (modules.ts flag + `db migrate`) activates per-feature company scope, data restrictions, relationship rules with reporting hierarchy, record sharing and field access through the inert OSS seams of PR #12151.

## Scope

- Everything in spec Phases 2–8 (Phase 0 re-baseline is done: seams were re-verified and implemented in #12151; Phase 1 = #12151).
- Activation: `OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES` (default off, behind `OM_ENABLE_ENTERPRISE_MODULES`), mirrored in the create-app template and `.env.example`; default role features land through the OSS role-feature ledger on `db migrate`.

## Non-goals

- Any change to OSS packages (shared/core/ui/search/cli/queue). If a seam is insufficient, record it in NOTIFY.md as a required #12151 follow-up and work around it inside the enterprise module or stop the capability.
- Temporal access, time-limited shares, webhook payload filtering (spec Out of scope).
- Database RLS (owned by `tenant_boundaries`); only manifest entries for new tables if that module requires them.

## Constraints (every Step)

- Build only against the public seam contract: `@open-mercato/shared/lib/access` (types, terms, subject, facade, route/aiTool/job helpers), DI keys `accessScopeQueryHook` / `accessScopeFieldHook`, optional `rbacService.resolveEffectiveOrganization`, `_access` response key, component handle `section:backend.organization-switcher`, the module role-feature ledger, `withAccessSubject`/`readAccessSubject`.
- Inert by data: with the module enabled and no configuration, every behavior is identical to OSS. Each Step adds a test proving it.
- Tenant + organization scoping never weakened; out-of-scope records answer 404; values always bound parameters.
- No ORM relations to OSS entities; FK ids + `data/extensions.ts`.
- Optimistic locking (`updated_at`) on every editable entity; commands for writes with audit; zod validators in `data/validators.ts`; i18n in all app locales; DS tokens only; dialogs `Cmd/Ctrl+Enter` + `Escape`.
- `yarn db:generate` for migrations (keep only this module's output); never run `yarn db:migrate` on the shared dev DB.
- No client names in code, docs or fixtures; fictional examples only.

## Implementation Plan

### Phase 2: Module and company scope per feature

#### 2.1 Module skeleton, activation flag and grants entity
- Create `packages/enterprise/src/modules/access_scopes/` modeled on `record_locks`: `index.ts`, `acl.ts` (all features in spec § ACL features), `setup.ts` (`defaultRoleFeatures`: admin gets view/manage features), `di.ts`, `events.ts` (spec § Events), `i18n/*` for every app locale.
- Entity `AccessScopeGrant` (`access_scope_grants`, spec § Data Models) + migration via `yarn db:generate` + snapshot; `data/validators.ts`; `data/extensions.ts` links for `subject_id`.
- Enable in `apps/mercato/src/modules.ts` behind `OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES` (pattern of the SSO/security flags); mirror into create-app template; document in `.env.example` (both).
- RLS: if `tenant_boundaries` keeps a manifest of tenant tables, add the new table.
- Unit tests: module metadata, acl features list, validators.

#### 2.2 Declarations convention and required generator plugin
- `data/access-scopes.ts` convention: types `AccessScopeDeclarations`, helpers `defineDimension`, `defineRestrictionBinding`, `defineRelationshipBinding`, `defineParentBinding`, `defineFieldBinding`, `routes`, `commands` (spec § 8) in `access_scopes/lib/declarations.ts`.
- `generators.ts` plugin marked `required: true` (precedent: `security/generators.ts`, OSS loader from #12151) that discovers `data/access-scopes.ts` in every enabled module and emits a generated registry; validation errors (unknown entity, missing column, undeclared `via`, computed field without `derivedFrom`, parent cycle) fail generation. Column validation may use entity metadata available to generators; document any check that can only run at boot and run it in a boot-time registry assertion instead.
- Runtime registry `lib/registry.ts` loading the generated file.
- Empty `access_scopes/data/access-scopes.ts` (reference bindings arrive in 4.5/5.x/7.x).
- Unit tests for each validation rule.

#### 2.3 Pure per-feature company resolution
- Port `packages/shared/src/lib/auth/featureScope.ts` and its tests from local branch `feat/feature-scoped-access` (`git show feat/feature-scoped-access:<path>` from the main checkout) into `access_scopes/lib/resolution.ts`, adapted to the grant model of spec § 1–2 (featurePatterns via `featureMatch`, replacesGeneral, `__all__`, includeDescendants, multi-feature intersection, empty = deny, super admin unrestricted, API key clamping input).
- Keep restriction resolution as a separate function stub with the spec § 2 step 2 semantics and tests (used from 4.2).
- Pure functions only (no DI, no DB).

#### 2.4 EnterpriseRbacService override and effective organization
- `access_scopes/services/enterpriseRbacService.ts` `extends RbacService`; registered in `di.ts` overriding `rbacService` (assert the current registration is the default class; log on conflict).
- Loads grants (role assignment, role, user) joined to live `user_roles`/`roles`/`users` rows; OSS ACLs without enterprise rows behave as non-replacing grants without restrictions.
- `userHasAllFeatures`, `resolveFeatureOrganizationAccess`, `loadAcl` use 2.3 resolution; selected-organization requests evaluated against `orgs(f)`; API keys clamped to owner (mirror `limitDelegatedKeyAcl`).
- Implement `resolveEffectiveOrganization` (seam S3) → 403 `ORGANIZATION_OUTSIDE_SCOPE`, 409 `ORGANIZATION_SELECTION_ADJUSTED`, adjusted header, per OSS contract.
- Cache per `(user, tenant, featureFingerprint)` with tags `access_scopes:user:<id>` / `access_scopes:tenant:<id>`.
- Unit tests: no grants → identical results to OSS `RbacService` on a matrix; transport-coordinator scenario; view-only company.

#### 2.5 SSO role sync writes sso-sourced grants
- Hook into the enterprise `sso` module role sync without editing OSS: via events/subscriber or a documented sso extension point; write and prune only `source = 'sso'` grants. If `sso` exposes no extension point, add one inside `packages/enterprise/src/modules/sso` (enterprise, allowed) and keep it optional when `access_scopes` is disabled.
- Unit tests.

### Phase 3: Switcher and administration of grants

#### 3.1 Grants API, commands, anti-escalation and cache invalidation
- `/api/access_scopes/grants` GET/POST/PUT/DELETE (spec § API Contracts) with `makeCrudRoute` or explicit handlers, OpenAPI, commands with audit + undo where the pattern supports it, events, optimistic locking.
- Anti-escalation: grantor cannot grant companies, features or restriction values outside their own reach for the same feature (`ACCESS_SCOPE_ESCALATION`); requires `access_scopes.grants.manage` + `auth.users.edit`; protected roles keep their floor.
- Invalidate `access_scopes:*` tags plus OSS `invalidateUserCache`/`invalidateTenantCache`.
- Subscriber: auth user/role deletion soft-deletes orphan grants.
- Unit tests.

#### 3.2 Organization switcher replacement with acknowledgment dialog
- Replace component `section:backend.organization-switcher` via `widgets/components.ts`; compute effective organization from page required features using the OSS `PageAccessContext`/effective-organization helpers; auto-switch with acknowledgment dialog (spec § 10, § UI/UX copy), preferred cookie kept, no dialog when returning to a valid page.
- Mount the OSS `PageAccessProvider` inside the replacement if the backend layout does not mount it (record in NOTIFY as #12151 follow-up if it cannot be done from the replacement).
- Unit tests (React Testing Library).

#### 3.3 Limit scope widgets on user and role edit pages
- Injection widgets into the auth user and role edit pages (find spot ids): collapsed "Limit scope" per role assignment (companies with access level View and edit / View only, feature patterns, replaces general), user scoped grants under Advanced; role edit "Replaces general scope". Uses 3.1 API with `apiCall`, guarded mutations, optimistic locking.
- i18n, DS tokens. Unit tests.

#### 3.4 Effective-access endpoint and checker page (companies layer)
- `GET /api/access_scopes/effective-access` (spec § API Contracts) returning per-layer explanation; companies layer now, later layers extend the same response.
- Backend page under Settings → Access scopes → Effective access. Unit tests.

#### 3.5 Integration tests for company scope and grants
- Playwright in `access_scopes/__integration__/` (self-contained API fixtures, cleanup), gated like other enterprise suites (see `.ai/qa/gated-integration-tests.md`): transport-coordinator scenario (list, detail, write, All organizations); edit in two companies + view in a third; replacing grant hides home company only for covered features; adjusted write 409, foreign header 403; API key clamped; admin limits a scope; escalation rejected; switcher dialog once per page.

### Phase 4: Restrictions (data dimensions)

#### 4.1 Dimensions, restriction and parent bindings, admin dimensions
- Registry support for dimensions, restriction bindings (`via` extension entity, `nullPolicy`, caps 1000/5000) and parent bindings.
- Entity `access_scope_dimensions` + migration; `/api/access_scopes/dimensions` (+ `/[code]/values` scoped to caller reach); `accessScope.valuesOf(code)` DI helper for custom dimensions.
- Grant `restrictions` validated against declared + custom dimensions. Unit tests.

#### 4.2 Query access hook for companies, restrictions and parents
- Register `accessScopeQueryHook` in `di.ts`: build `RowAccessDecision` per spec § 7 from 2.3 resolution + restrictions + parent `exists` terms, using only the `RowAccessTerm` AST; fingerprint for CRUD cache; `deny` for missing subject on required entities is handled by OSS — return decisions only. Search uses the same hook (S2). Excluded index fields API returns none yet.
- Unrestricted for entities without bindings and tenants without configuration (inert by data).
- Unit tests: decision matrix, AST snapshots, fingerprint stability.

#### 4.3 Route and command interceptors with coverage tests
- Enterprise API interceptors for declared `routes` (before: load bound columns of addressed record → 404 when out of scope; after: field projection hook point for 7.x) and command interceptors for declared `commands` (404 unreadable, 403 `ACCESS_SCOPE_WRITE_DENIED`, 403 `ACCESS_SCOPE_VALUE_OUTSIDE_SCOPE`, bulk updates skip out-of-scope rows).
- Coverage tests (spec § 9 Coverage) inside the enterprise module, complementing the OSS coverage test from #12151.

#### 4.4 Restrictions in Limit scope UI, value pickers, checker layer
- Restrictions editor in the 3.3 widgets with value pickers (`/dimensions/[code]/values`); role default restrictions; admin dimensions settings page; checker restrictions layer. Unit tests.

#### 4.5 Reference restriction bindings and integration tests
- Bindings in `access_scopes/data/access-scopes.ts`: `customers:customer_deal` by territory (choose an existing column or an extension entity) with deal notes as child; `catalog:catalog_product` by supplier through a test-only fixture extension module (enabled only in the integration env, like the OSS record-access fixture).
- Integration tests: purchaser sees only own suppliers in list, export, search, detail (404) and AI tools; child note of an out-of-scope deal hidden in search; out-of-scope write 403; bulk update skips rows; worker job resolves as requesting principal.

### Phase 5: Relationship rules, hierarchy and record assignments

#### 5.1 Relationship bindings, visibility policies and relationship terms
- Relationship binding support (owner/assignee columns, team source `owner_team`/assignments, `hierarchy`, `sharing`, broad grants read/write); declare broad-grant features in `acl.ts`.
- Entity `access_scope_visibility_policies` + migration + `/visibility-policies` GET/PUT with write-no-wider-than-read validation.
- Relationship OR-group in the query hook (own, assignee, team, subordinates via closure `exists`, shares placeholder for 6.1); write rule in command interceptors. Unit tests.

#### 5.2 Reporting lines, closure, caps and SCIM manager mapping
- Entities `access_scope_reporting_lines` + `access_scope_reporting_closure` + migration; commands maintain closure, reject cycles (422 `ACCESS_SCOPE_REPORTING_CYCLE`), depth cap 5 / reach cap 500 (tenant-configurable via module config), invalidate ancestors.
- `/reporting-lines` API; SCIM `manager` mapping through the enterprise `sso` module with `source = 'sso'`. Unit tests.

#### 5.3 Record assignments, quick filters and notifications
- Entity `access_scope_record_assignments` + migration + `/record-assignments` API (self-assignment, reassign feature); notifications on assignment; CRUD collection cache invalidation.
- DataTable injected quick filters "Mine / My team / My reports / Unassigned" for restricted record types. Unit tests.

#### 5.4 Visibility policy and hierarchy admin UI
- Settings pages: visibility policies per record type (read/write presets side by side, broad grants), reporting lines editor (manager + direct reports on user edit), hierarchy caps; checker relationship layer. Unit tests.

#### 5.5 Re-enable governed child entity types in search
- For tenants with the module enabled, re-enable `messages:message`, `sales:sales_note`, `sales:sales_document_address` search through relationship/parent bindings, using only the OSS search seams (if not possible without OSS change, record a #12151 follow-up and skip). Unit tests.

#### 5.6 Integration tests for relationship rules and hierarchy
- Spec Phase 5 scenarios: Own only (list, export, search, detail); Own + team; Own + subordinates with depth cap; read open/write own → 403; broad grant keeps companies and restrictions; reassignment without feature rejected; revoked assignment leaves cached list; SCIM manager change updates closure.

### Phase 6: Record sharing

#### 6.1 Record shares: entity, commands, API, share terms
- Entity `access_scope_record_shares` + migration; commands with anti-escalation (edit share needs sharer edit), notifications; `/record-shares` API; share terms in the relationship OR-group (user, team, role grantees) for read and edit; never delete; open record types accept with no effect; ownership-transfer cleanup ("Keep shares"); parent inheritance; cache invalidation. Unit tests.

#### 6.2 Share dialog, Shared with me filter, checker layer
- Share dialog injected on record detail pages of bound entities (grantee picker, read/edit, effective-access result, keyboard rules), current shares list, "Shared with me" quick filter, checker shares layer. Unit tests.

#### 6.3 Integration tests for record sharing
- Spec Phase 6 scenarios.

### Phase 7: Field access

#### 7.1 Field policies, mask rules and field access hook
- Entity `access_scope_field_policies` + migration + `/field-policies` API; field bindings with `derivedFrom` (strictest source); mask rules (keep_last, fixed, regex — validated, length-capped); unlocking features resolved per company; tenant-scoped `access_scopes.fields.<entity>.<field>.reveal|edit` features.
- Register `accessScopeFieldHook` (validateQuery → `ACCESS_SCOPE_FIELD_QUERY_DENIED`, projectRows, `_access` metadata per the OSS contract) and search excluded index fields. Unit tests.

#### 7.2 Field write checks and history/audit masking
- Command interceptor: 403 `ACCESS_SCOPE_FIELD_READ_ONLY`; mask value or omitted field = unchanged.
- API interceptors masking record-history and audit-log change sets (identify routes in `audit_logs` and record history). Unit tests.

#### 7.3 Reveal endpoint, field policy UI, warnings, checker field layer
- `POST /fields/reveal` with persistent `access_scopes.field.revealed` audit event; Reveal action in the OSS `_access` masked-value rendering (component replacement or injection — no OSS edit); field policies settings page; warnings for webhook subscriptions / notification templates using a policy field; checker field layer. Unit tests.

#### 7.4 Integration tests for field access
- Spec Phase 7 scenarios.

### Phase 8: Documentation

#### 8.1 Documentation, module AGENTS.md and router row
- `apps/docs/docs/` enterprise pages (activation, concepts, admin guide, extending with `data/access-scopes.ts`), module `AGENTS.md`, root `AGENTS.md` Task Router row (respect `yarn agents:check-budget`), `UPGRADE_NOTES.md` enterprise entry.

## Risks

- Very large scope (29 Steps); the run may hand off to `om-auto-continue-pr-loop`.
- Stacked on an unmerged PR: changes to #12151 during review require a rebase of this branch.
- OSS seam gaps found during implementation are logged in NOTIFY.md as #12151 follow-ups, never patched here.

## External References

- none
