# Enterprise Access Scopes

| Field | Value |
|-------|-------|
| **Edition** | Enterprise only — commercial specification and implementation |
| **Status** | Implemented (Phases 2–8 in PR #12281, stacked on the OSS seams PR #12151; not merged yet) |
| **Created** | 2026-11-20 |
| **Updated** | 2026-12-12 (spec aligned with the implementation) |
| **Module** | `access_scopes` (new) in `packages/enterprise/src/modules/access_scopes/` |
| **OSS changes** | Five edition-neutral, inert seams (§ OSS Seams). No commercial behavior in OSS packages. |
| **Supersedes** | `.ai/specs/2026-10-22-feature-scoped-organization-access.md`, `.ai/specs/2026-10-22-data-scope-dimensions.md` (OSS drafts on `feat/feature-scoped-access`, never merged), and closed PR #9608 (*Record Scope Resolver*) |
| **Related** | [Enterprise PostgreSQL RLS](./2026-11-12-row-level-security.md) and the `tenant_boundaries` enterprise module (tenant boundary in the database; leaves own/team/all access out of scope), [Record locks unified coverage](./2026-06-09-record-locks-unified-coverage.md) (precedent for DI overrides of OSS services), issue #5183 (row-aware search) |

## TLDR

**Key Points:**
- One enterprise module answers five access questions that OSS RBAC cannot express today:
  1. **Which companies, per function.** A role assignment can carry its own company list for chosen features, optionally replacing the user's general company list for those features. View and edit can reach different companies. Example: a transport coordinator edits tours in two companies, views them in a third, and sees only the home company everywhere else.
  2. **Which slices of data.** Restrictions narrow records by business attributes: supplier, region, sales territory, customer, warehouse. A purchaser sees every company, but only their suppliers.
  3. **Which records by relationship.** Owner, assignee, team and **reporting line** rules make a record type "open" or restricted to the principal's own records plus, optionally, their team's and their subordinates' records. A broad grant lifts the rule for back-office roles. Reads and writes can use different rules ("view the team's deals, edit only your own").
  4. **Which single records were shared.** An owner or a manager can share one record with a user, a team or a role, at read or edit level.
  5. **Which fields.** A field can be visible, read-only, masked or hidden, and a feature unlocks it. Because features resolve per company, a field can be visible in one company and masked in another (cell level).
- One composition rule serves every read path:
  `visible = tenant ∧ company ∈ orgs(f) ∧ restrictions(f) ∧ (own ∨ team ∨ subordinates ∨ shared ∨ broad grant)`
  Field access is then applied to each visible row. The AND/OR split follows Odoo's global-AND / group-OR record rules and Salesforce's "restriction rules only narrow". The per-feature company and restriction resolution comes from our feature-scope work.
- Enforcement points:
  - **Gate and company lists:** an enterprise `rbacService` override.
  - **Lists, exports and joins:** one OSS query-engine seam.
  - **Search:** one OSS search seam.
  - **Field projection, filters, sorting and aggregates:** one OSS field seam.
  - **Id-addressed routes:** enterprise API interceptors.
  - **Writes:** enterprise command interceptors.
- **Inert by data.** Until an admin creates a scoped grant, a restriction, a non-open visibility policy, a share or a field policy, behavior is byte-identical to OSS. There is no environment flag.

**Scope:**
- Grant model in enterprise-owned tables (no columns added to `auth` tables).
- Per-feature resolution of companies and restrictions, with separate view and edit reach.
- Relationship rules: owner, assignee, team, reporting hierarchy; separate read and write rules.
- Explicit record sharing with read or edit level.
- Field access: visible, read-only, masked, hidden; reveal on demand with audit.
- Enforcement on gates, lists, exports, joins, search, AI tools, id-addressed routes, commands, record history.
- Per-page organization switcher with an acknowledged auto-switch.
- Admin UI, an effective-access checker, and SSO and integration sources for grants and reporting lines.
- Generic record assignments (owner / assignee / team) for record types without owner columns, with "Mine / My team / My reports / Unassigned" views.

**Out of scope:**
- Temporal access ("who owned this in March") and time-limited shares.
- Field policies on outbound webhook and integration payloads (admin-configured system-to-system channels; documented, not filtered).
- Direct `em.find` / `findWithDecryption` reads that bypass the engine, except the id-addressed routes covered in § Enforcement.
- Database RLS, which belongs to the RLS spec and the `tenant_boundaries` module and composes with this one.

## Overview

Open Mercato models a corporate group as one tenant with an organization tree (group → brands → companies). OSS authorizes by **feature × organization**:
- features live on roles (`role_acls.features_json`), with optional per-user overrides (`user_acls`);
- organization visibility lives on the role ACL or the user override (`organizations_json`);
- since PR #5778, "All organizations" requests are narrowed per feature (`RbacService.resolveFeatureOrganizationAccess`).

Recurring customer requirements fall outside that model. Three earlier designs addressed parts of them, and a market review (2026-12-08) added the remaining gaps. This spec merges all of them.

| Source | What it proposed | Kept | Dropped |
|---|---|---|---|
| Feature-scoped organization access (OSS draft, 2026-10-22) | Grants = features × organizations × `replacesGeneral` on the role assignment; one algorithm for gate and list; explicit effective organization; per-page switcher | Grant model, replace rule, single algorithm, fail-closed empty scope, explicit effective org, 409 on adjusted writes, switcher UX (confirmed by the product owner) | Columns on `user_roles` / `role_acls` / `user_acls`, the `OM_FEATURE_SCOPED_ACCESS` flag, OSS placement |
| Data scope dimensions (OSS draft, 2026-10-22) | Dimensions bound to entity columns (including through extension entities); "restrictions narrow"; `__all__`; command-layer write enforcement; record check with coverage test | Restriction semantics, bindings and `via` joins, null policy, write enforcement, coverage tests, caps | `search_scope_attributes` table and binding fingerprints (replaced by predicate push-down), the `data/scopes.ts` OSS convention |
| Record Scope Resolver (PR #9608, closed) | Pluggable row predicate on `QueryOptions`, applied by the engine as its own SQL term; OR-composed providers with `unrestricted`; `system` subject; raise on missing subject; push-down into search; list-cache rule | Engine-level application after `normalizeFilters`, base predicates plus correlated `EXISTS` terms, principal/system subject, raise when a declared entity has no subject, export/fallback coverage test, search push-down with bounded vector over-fetch | OR-only composition (unsafe for restrictions), feature-blind context, OSS `scope.ts` convention and provider registry |
| Market review (2026-12-08) | Field-level security, explicit sharing and manager hierarchy are standard in every large suite; several known failure modes | All three capabilities, plus the lessons in § Lessons from the market | — |

### Market reference

| Product | Object + action | Org unit | Row by attribute | Owner / hierarchy / team | Record sharing | Field | Masking |
|---|---|---|---|---|---|---|---|
| Salesforce | CRUD, View/Modify All | ~ territories | Restriction Rules | OWD, role hierarchy, teams | manual / Apex sharing | FLS | ~ (Shield) |
| Dynamics 365 / Dataverse | privileges with depth | business units | ~ (code) | user / BU / parent BU / org, hierarchy security, teams | share | column security profiles | secured masking rules |
| SAP S/4HANA | authorization objects + `ACTVT` | `BUKRS`, `VKORG`, `WERKS` | field values in authorization objects, CDS DCL | ~ (per process) | — | ~ (UI Data Protection Masking add-on) | add-on |
| NetSuite | permission levels View / Create / Edit / Full | subsidiary | department / class / location | own / subordinates / unassigned | — | custom fields per role | — |
| Odoo | access rights per group | multi-company | record rules | record rules (`user_id = me`) | ~ followers | `groups=` on fields | — |
| ServiceNow | ACL per table | domain separation | Security Data Filters | ACL scripts | ~ | ACL per field with per-record conditions | ~ |
| Workday | domain security policies | constrained security groups | segment-based security | role-based groups in organizations | — | ~ via domains and segments | — |
| HubSpot | per object | ~ business units | ~ partitioning | everything / team / owned | — | view / view only / no access | — |
| **Access Scopes (this spec)** | features + wildcards | companies per feature, replace rule | dimensions | own, team, reporting line, broad grant; separate read and write rules | share to user / team / role, read or edit | visible / read-only / hidden, per company | masking with reveal on demand |

> - **Odoo record rules.** Global rules AND-ed, group rules OR-ed, applied in the ORM. Adopted: restrictions are AND-ed, relationship terms are OR-ed. Rejected: runtime-editable `domain_force` expressions.
> - **Azure RBAC.** An assignment is principal + role + scope. Adopted: scope on the assignment; the role stays a reusable feature set.
> - **SAP authorization objects.** Organizational fields are evaluated per activity. Adopted: companies and restrictions resolve per feature, so view and edit can differ.
> - **Salesforce.** OWD, role hierarchy, sharing, Restriction Rules ("they take access away and never grant it"), FLS. Adopted: visibility modes, hierarchy, shares, narrowing restrictions, field policies. Rejected: materialized share recalculation jobs.
> - **Dataverse.** Hierarchy security with a recommended reach of about 50 users, column security profiles, regex masking rules, unmask on demand. Adopted: capped hierarchy reach, masking with reveal.
> - **Zanzibar / OpenFGA.** Rejected: sorted, paginated lists are the load-bearing operation (see PR #9608 analysis).

### Lessons from the market

| # | Lesson (source) | Design decision here |
|---|---|---|
| L1 | Field restrictions enforced only in the UI leak through the API. HubSpot's own docs say property permissions are not a security measure because the API can still set the property. | Field access is enforced on the server in every path: engine projection, CRUD responses, exports, search, AI tools, commands, record history. The UI only reflects it. |
| L2 | A hidden field can be inferred through filters, for example `ssn STARTSWITH 2` (ServiceNow, fixed with `query_range` / `query_match` ACLs and deny-by-default range queries since 2025). | Filters, sorting, grouping and aggregates on a field the caller cannot read are rejected with `ACCESS_SCOPE_FIELD_QUERY_DENIED`. |
| L3 | Calculated and rollup columns built on a secured column reveal its value (Dataverse). | A binding declares `derivedFrom` for computed fields; a derived field inherits the strictest policy of its sources. The generator fails when a declared computed field omits it. |
| L4 | Restriction Rules do not cascade to child records (Salesforce). Child notes, tasks and addresses expose the parent. | Child entities declare a `parent` binding and inherit the parent's row decision. The coverage test (§ 9, check c) flags indexed children of bound parents without one. |
| L5 | System mode bypasses restriction rules (Salesforce). | The `system` subject is reserved to server-internal workers, always audited with a reason; AI tools and request paths can never produce it. |
| L6 | Hierarchy security degrades with deep or wide trees (Dataverse recommends about 50 users per manager or position). | A materialized closure table, a depth cap (default 5) and a reach cap (default 500 users). Exceeding the cap is reported by the checker and an admin warning; it never silently widens. |
| L7 | View-only versus edit restrictions per segment (NetSuite "allow viewing", HubSpot view vs edit per owned/team). | Companies and restrictions resolve per feature, so `*.view` and `*.edit` can reach different companies; visibility policies carry separate read and write rules. |
| L8 | Unmasking must be explicit and traceable (Dataverse unmask, SAP reveal on demand with masking trace). | `reveal` is a separate feature; each reveal is a persistent audit event. |
| L9 | Sharing cannot exceed object permissions, and restriction rules still apply to shared records (Salesforce). | A share only joins the relationship OR-group. It never grants a feature, a company or a restriction value. |

## Problem Statement

Verified against `origin/main` on 2026-11-20; Phase 0 re-verifies on the implementation baseline.

1. **Company scope is role-bound.**
   - `RbacService.resolveFeatureOrganizationAccess` (`packages/core/src/modules/auth/services/rbacService.ts:1058`) narrows by the organizations of the role ACLs that grant the feature.
   - Every user needing a different company set for one function needs their own role (role explosion).
   - Nothing expresses "for these features this list *replaces* my general list". A general role that also grants `transport.*` keeps its companies in transport.
   - With an explicit organization selected, `resolveFeatureCheckContext` (`packages/core/src/modules/directory/utils/organizationScope.ts:562`) skips feature narrowing (`scope.selectedId === null` guard). The gate then relies on `userHasAllFeatures` with one organization.
2. **No record-level read scoping.**
   - The platform says so itself (`packages/core/src/modules/workflows/lib/task-entity-access.ts:7-9`): "There is no record-level ACL in this platform."
   - Each module re-implements narrowing, as in `workflows/lib/task-visibility.ts`, `customers/lib/visibilityFilter.ts` and `messages/lib/participantScope.ts`.
3. **No sharing, no hierarchy, no field access.**
   - Nothing lets an owner share one record, or a manager see subordinates' records.
   - Fields are all-or-nothing per entity. Sensitive values such as margin, purchase price or commission are visible to anyone who can read the record, including through exports, search snippets and record history.
4. **Route filters are not a safe carrier.**
   - `makeCrudRoute` discards `list.buildFilters` when `exportScope=full` (`packages/shared/src/lib/crud/factory.ts`, list and fallback branches).
   - The only alternative, `QueryOptions.omitAutomaticTenantOrgScope`, bypasses fulltext, the JSONB index path and vector search.
5. **Search.**
   - Search hits come from `searchService`, not `QueryEngine`.
   - Per-entity ACL (`packages/shared/src/lib/search/entityAccess.ts`) is type-level only.
   - Three entity types stay disabled for non-superadmins (#5183). *(Superseded: OSS #10256 enabled them for everyone with row-aware `filterResults`; see Phase 5 step 4.)*
6. **Id-addressed routes and writes bypass list filters.**
   - Detail routes read with `findOneWithDecryption`.
   - Mutations go through commands, which have interceptors (`packages/shared/src/lib/commands/command-interceptor.ts`) but no access-scope concept.
7. **Edition boundary.** These capabilities are commercial. `packages/enterprise/AGENTS.md` forbids commercial behavior in OSS packages. OSS may only gain edition-neutral, inert seams.

## Proposed Solution

### 1. Grants

A **grant** is the unit of access. It is derived from three sources, all stored in enterprise tables:

| Grant source | Subject | Defaults inherited from OSS |
|---|---|---|
| Role assignment scope | One `user_roles` row (user + role) | Features of the role ACL; organizations of the role ACL |
| Role policy | One role | — (adds `replacesGeneral` and restrictions to the role itself) |
| User scoped grant | One user | Features from the grant's own `featurePatterns` |

A grant carries:
- `featurePatterns: string[] | null`. The features this grant covers, matched with `featureMatch`. Only exact ids, `*` and trailing wildcards (`transport.*`) are supported; a mid-pattern wildcard such as `transport.*.view` matches nothing. `null` covers every feature of the subject's role. One assignment may have several grants, for example `transport.*` in two companies and `transport.tours.view` in a third.
- `organizationIds: string[] | null`, plus `includeDescendants`. `null` inherits the role ACL organizations, and `['__all__']` means unrestricted.
- `replacesGeneral: boolean`. For the covered features, this grant's companies replace the companies of non-replacing grants. It never shrinks features the grant does not cover.
- `restrictions: Record<dimensionCode, string[]>`. `['__all__']` means unrestricted for that dimension, and an absent key means "no opinion".
- `source: 'manual' | 'sso' | 'integration'`. SSO and integration sync only touch rows of their own source. As built, SSO only **prunes** `source = 'sso'` grants of role assignments it removes; it never writes grants (mapping IdP claims to scoped grants is an enterprise follow-up).

OSS grants (role ACLs, user ACLs) without an enterprise row stay exactly as today. The enterprise resolver reads them as grants with no replace flag and no restrictions.

**View and edit reach.** Because every step resolves per feature, a grant limited to view features gives read reach without edit reach. The "Limit scope" UI exposes this as an access level per company row: *View and edit* or *View only* (L7). *View only* is stored as the exact `.view` features of the role (for example `transport.tours.view`), because mid-pattern wildcards are not supported.

### 2. Resolution (pure, per feature)

For every required feature `f`, take the grants that cover `f`.

1. **Companies.**
   - If any covering grant has `replacesGeneral`, keep only replacing grants.
   - `orgs(f)` is the union of their organizations, with descendants expanded when requested.
   - `__all__` anywhere means unrestricted.
2. **Restrictions.** For each dimension `d`:
   - if no covering grant mentions `d`, the dimension is unrestricted;
   - otherwise take the union of values from the grants that mention it;
   - `__all__` means unrestricted;
   - grants that do not mention `d` do not widen it.
   - Restrictions are evaluated on the grants that survive step 1.
3. **Multi-feature routes.** `orgs` is intersected across features. Per dimension, values are intersected across features; unrestricted is the identity.
4. **Empty set means deny.** There is no home-organization fallback.
5. **Super admin** is unrestricted. API keys are clamped to their owner's resolution (mirrors `limitDelegatedKeyAcl`).

This is the algorithm already implemented and tested in `packages/shared/src/lib/auth/featureScope.ts` on `feat/feature-scoped-access` (60 tests). It moves to `access_scopes/lib/resolution.ts` and gains the restriction step.

### 3. Relationship rules (owner / assignee / team / reporting line)

A record type bound for relationships declares its relationship sources:
- owner columns (for example `customer_deals.owner_user_id`);
- assignee columns;
- a team source (`staff_team_members`, or the enterprise assignments table);
- a **broad-grant feature pattern** for reads (for example `customers.deals.view_all`) and, optionally, for writes (`customers.deals.modify_all`).

An admin sets a **visibility policy** per record type and tenant. A policy has a read rule and a write rule; the write rule defaults to the read rule and may only be narrower.

| Rule | Rows visible (read) or changeable (write) for a principal without the broad grant |
|---|---|
| `open` (default) | All rows that pass companies and restrictions. Relationship terms are not evaluated. |
| `restricted` | Rows where the principal is owner or assignee, or holds a share, plus the sources the admin switches on: **team** (member of the record's team or of the owner's team) and **subordinates** (owner or assignee is in the principal's reporting line). |

The UI shows the restricted combinations as presets: *Own only*, *Own + team*, *Own + subordinates*, *Own + team + subordinates*.

The relationship terms are OR-ed. The broad grant makes the OR-group true, but it never lifts companies or restrictions (L9).

Record types without owner columns use `access_scope_record_assignments` (entity id, record id, user, relation, optional team). This also feeds "Mine / My team / My reports / Unassigned" list filters and reassignment notifications.

### 4. Reporting hierarchy

- **Sources.** Reporting lines (`user → manager`) come from:
  - manual entry in the admin UI;
  - SSO/SCIM provisioning, which maps the SCIM enterprise extension `manager` attribute (Entra ID supplies it) with `source = 'sso'` and never overwrites a manual or integration line. A `manager` reference that matches no provisioned identity, or a value that cannot be read, keeps the existing line and logs a warning; only an explicitly empty or null `manager` (or a `remove` operation) clears it;
  - integrations through commands with `source = 'integration'`.
- **Closure.** A materialized closure table (`ancestor`, `descendant`, `depth`, with a surrogate `id` and a unique `(tenant, ancestor, descendant)` constraint) is maintained by the commands that change reporting lines, so a query uses one correlated `EXISTS` instead of a recursive CTE.
- **Caps (L6).** Depth cap default 5 (maximum 50), reach cap default 500 users per manager (maximum 100000), both tenant-configurable through `/reporting-caps`. As built, a reporting-line change that would exceed a cap is rejected (422 `ACCESS_SCOPE_REPORTING_DEPTH_EXCEEDED` / `ACCESS_SCOPE_REPORTING_REACH_EXCEEDED`), and the checker reports the caps. Exceeding never widens access.
- **Cycles** are rejected by the command (`ACCESS_SCOPE_REPORTING_CYCLE`).

### 5. Record sharing

- A **share** gives one grantee (user, team or role) `read` or `edit` reach on one record.
- **Who can share:** the record's owner, a principal with the broad grant, or a holder of `access_scopes.record_shares.manage`. A sharer cannot share more than they have: `edit` requires that the sharer can edit the record.
- **What a share does:** it joins the relationship OR-group only (L9). The grantee still needs the feature (`*.view` for read, `*.edit` for edit) in the record's company, and still passes restrictions. The share dialog runs the effective-access check and warns when the grantee lacks base access, explaining which layer blocks it.
- **Delete** is never granted by a share.
- **Open record types:** a share is accepted but has no effect, and the UI says so.
- **Ownership transfer** removes manual shares unless the transferring user ticks "Keep shares". Shares with `source = 'integration'` are kept.
- **Children** with a `parent` binding inherit the parent's decision, so a shared deal also exposes its notes to the grantee.

### 6. Field access

A **field policy** applies to one field of one record type in one tenant:

| Default access | Without the unlocking feature | With the feature |
|---|---|---|
| `visible` (no policy) | Readable; editable when the row is editable | — |
| `read_only` | Readable, never writable | `edit` feature makes it writable (when the row is editable) |
| `masked` | Value replaced by a mask produced by the masking rule (for example the last 4 characters, or `••`) | `reveal` feature returns the plain value |
| `hidden` | Absent from responses; the UI shows a locked placeholder | `reveal` feature returns the plain value |

- **Per company (cell level).** Unlocking features resolve per company like every other feature, so "margin visible in North Retail, masked in South Retail" needs no extra concept.
- **Fields covered:** base columns, custom fields (`cf:*`) and extension-entity fields declared in bindings. Encrypted fields are decrypted first and then filtered.
- **Reveal on demand (L8).** A masked field shows a *Reveal* action for holders of the `reveal` feature; each reveal writes a persistent `access_scopes.field.revealed` audit event. Optional per policy: `revealRequiresAction: true` keeps the value masked even for holders until they click.
- **Query protection (L2).** Filtering, sorting, grouping, full-text matching and aggregation on a field the caller cannot read are rejected with 403 `ACCESS_SCOPE_FIELD_QUERY_DENIED`. DataTable hides such filters and columns.
- **Derived values (L3).** Bindings declare `derivedFrom` for computed fields, totals and rollups; the strictest source policy applies.
- **Writes (L1).** Commands reject a change to a field the caller cannot edit with 403 `ACCESS_SCOPE_FIELD_READ_ONLY`. A payload value equal to the mask, or an omitted field, counts as unchanged, so a form round-trip of masked data never overwrites the real value.
- **Search.** A field with any policy other than `visible` is excluded from search index content and snippets for everyone. Search results never carry it.
- **Record history and audit log.** Record history and audit-log APIs mask or hide changed values of policy fields per the same rules.
- **Not filtered:** outbound webhooks, integration exports and notification templates configured by admins. The admin UI warns when a field policy covers a field used by an active webhook subscription or notification template.

### 7. Composition and decision

```
decision(entity, subject, features) =
  unrestricted                                     if super admin or system subject
  deny(reason)                                     if a required entity has no subject, or a resolved set is empty
  predicate(
    orgs:          organization_id ∈ orgs(f)        (feeds the existing organization scope)
    restrictions:  ⋀ bound dimension d: column_d ∈ V_d   (null rows per binding nullPolicy)
    relationship:  ⋁ own / assignee / share / team / subordinates terms
                                                    (omitted when the rule is open or the broad grant applies)
    parent:        EXISTS parent row passing its own decision   (child bindings only)
  )
fields(entity, subject, row) = per field: editable | read_only | masked | hidden
```

Restriction, relationship and parent terms are base-column predicates or correlated `EXISTS` terms (extension entity via `via`, assignments, shares, team membership, reporting closure, parent row). Values are bound parameters. Restriction values are capped at 1000 per dimension per grant and 5000 per grant.

Writes evaluate the same predicate with the edit feature and the write rule, against the stored row (update, delete) and the resulting row (create, update).

### 8. Declarations: `data/access-scopes.ts` (enterprise convention)

The enterprise module registers a generator plugin, following the precedent of `packages/enterprise/src/modules/security/generators.ts` and `packages/core/src/modules/attachments/generators.ts`. The plugin discovers `data/access-scopes.ts` in any module.

- The `access_scopes` module ships the bindings for core and official entities in its own `data/access-scopes.ts`. Bindings name entities by id and columns by name, so no OSS module imports enterprise code.
- App and partner modules that depend on enterprise ship their own file.

```ts
export const accessScopes: AccessScopeDeclarations = {
  dimensions: [
    defineDimension({ code: 'supplier', labelKey: 'access_scopes.dimension.supplier', valueSource: { kind: 'entity', entityId: 'catalog:supplier', labelField: 'name' }, multiValue: true }),
  ],
  bindings: [
    defineRestrictionBinding({ entityId: 'catalog:catalog_product', dimension: 'supplier', via: { extensionEntityId: 'example_supplier_links:product_supplier', field: 'supplier_id', joinOn: 'product_id' }, nullPolicy: 'deny' }),
    defineRelationshipBinding({ entityId: 'customers:customer_deal', owner: ['owner_user_id'], team: { kind: 'owner_team' }, hierarchy: true, sharing: true, broadGrant: { read: 'customers.deals.view_all', write: 'customers.deals.modify_all' }, mode: 'required' }),
    defineParentBinding({ entityId: 'customers:customer_deal_note', parent: { entityId: 'customers:customer_deal', column: 'deal_id' } }),
    defineFieldBinding({ entityId: 'sales:sales_order', fields: ['margin_amount', 'discount_percent'], derived: { margin_percent: { derivedFrom: ['margin_amount', 'grand_total_net'] } } }), // illustrative: no production binding ships
  ],
  routes: [
    { entityId: 'customers:customer_deal', path: '/api/customers/deals/[id]', idParam: 'id' },
  ],
  commands: [
    { entityId: 'customers:customer_deal', commandIds: ['customers.deals.update', 'customers.deals.delete'], recordId: (input) => readId(input) },
  ],
}
```

- `mode: 'required'` (default) makes a query against the entity without a subject raise. `'advisory'` is not offered: workers use the `system` subject.
- `defineFieldBinding` only makes fields **eligible** for field policies and records derivations; an admin decides which policies apply. No production record type ships a field binding: the module's own `data/access-scopes.ts` binds deals and their children for restrictions and relationships only, and the deal field binding (`value_amount`, `probability`, `description`, derived `weighted_value`) lives in the test-only `access_scope_fixtures` module. *Field access* is therefore empty in a standard install until a module declares a field binding.
- Admin-defined dimensions (`access_scope_dimensions`, codes prefixed `custom.`) are stored and assignable. They are **not** enforced automatically; custom code reads them through `accessScope.valuesOf(code, subject, options)` (the features come from `subject.requiredFeatures` or `options.features`; at least one is required).
- Validation runs in three places:
  - **Generate time** (`yarn generate`, source text): structural errors fail the generator. Examples: malformed or duplicate dimension codes, the reserved `custom.` prefix, a restriction binding on an undeclared dimension or with an incomplete `via`, an invalid `nullPolicy`, a relationship binding without sources or declared twice, an incomplete parent binding, invalid field names, a computed field without `derivedFrom`, malformed or duplicate routes, unknown command actions.
  - **Boot** (registry load): the same structural rules plus derived and parent cycles, duplicate bindings across modules and a command id bound to two record types. A failure stops the app start.
  - **First use** (needs entity metadata): an unknown entity, a missing column and a `via` extension entity not linked in `data/extensions.ts` are **runtime** checks, not generate-time failures. They log an error naming the module and binding, and the affected binding fails closed (its record type is denied, never left open).

### 9. Enforcement points

| Path | Mechanism | Owner |
|---|---|---|
| Feature gate (`userHasAllFeatures`) and company lists (`resolveFeatureOrganizationAccess`, `loadAcl`) | `rbacService` DI override (`EnterpriseRbacService`) using the resolution of § 2. Gate and list share it, so they cannot diverge. | Enterprise |
| Selected-organization requests | The override evaluates the selected organization against `orgs(f)`. Covers the `selectedId !== null` path that OSS does not narrow. | Enterprise |
| Lists, exports (including `exportScope=full`), the CRUD fallback path, joins and subqueries in both query engines | OSS seam S1: the engine asks the `accessScopeQueryHook` DI service for a row decision and applies it as its own SQL term after the caller's filters are normalized | Seam OSS, logic enterprise |
| Field projection, filters, sorting, grouping, aggregates | OSS seam S5: the engine asks `accessScopeFieldHook` to validate the query's field use before execution and to project each row after it | Seam OSS, logic enterprise |
| Search (token, fulltext, vector) and the search AI tools | OSS seam S2: `searchService` passes the subject; strategies push the same terms down before `LIMIT`/`OFFSET`. Vector search over-fetches a bounded multiple and post-filters. The indexer drops policy fields from index content. | Seam OSS, logic enterprise |
| Id-addressed and custom routes declared in `routes` | Enterprise API interceptors (`api/interceptors.ts`): `before` loads the bound columns of the addressed record and returns 404 when it is out of scope; `after` applies field projection to the response | Enterprise |
| Record history and audit-log routes | Enterprise API interceptors mask or drop policy fields in change sets (route list fixed in Phase 0) | Enterprise |
| Writes | Enterprise command interceptors for `commandIds`. Update or delete of a record outside the write rule returns 404 when the record is unreadable and 403 `ACCESS_SCOPE_WRITE_DENIED` when it is readable. Create, or a change of a bound value to an out-of-scope value, returns 403. A change to a non-editable field returns 403. Reassignment to another user requires the write broad grant or `access_scopes.record_assignments.reassign`. | Enterprise |
| Workers, indexer, reindex, export jobs | `system` subject with a logged reason (L5). Jobs enqueued from a request carry `requiredFeatures` and the principal id, and resolve as that principal, fields included. | Enterprise helper, OSS seam S1 type |
| Backend pages and organization switcher | OSS seam S3 (explicit effective organization), plus enterprise component replacement of the switcher | Seam OSS, UI enterprise |
| Forms and tables | Response enricher adds `_access` (`canEdit`, per-field access) to records of bound entities; CrudForm field widgets and DataTable extension widgets render read-only, masked and locked states | Enterprise |
| Coverage | Enterprise tests fail when (a) a route file under `packages/*/src/modules/**/api` reads a bound entity outside the engine and is not listed in `routes` or in an exemption, (b) a command whose id matches a bound entity's module is neither mapped nor exempted, or (c) an indexed child entity of a bound parent has no parent binding | Enterprise |

### 10. Per-page organization switcher (confirmed UX)

- The page computes its effective organization from the page's required features. If the preferred selection is outside `orgs(f)`, the page switches to the first allowed company and shows a dialog that the user acknowledges. There is no silent action.
- The preferred selection (cookie) is kept. Returning to a page where it is valid restores it without a dialog.
- The client sends `x-om-effective-organization` on every request. The server validates it against the route's own scope:
  - outside scope → 403 `ORGANIZATION_OUTSIDE_SCOPE`;
  - a write whose selection was adjusted without the header → 409 `ORGANIZATION_SELECTION_ADJUSTED`;
  - an adjusted read → header `x-om-organization-adjusted`.

### 11. Administration

The admin UI is enterprise widgets injected into OSS pages (spot ids), plus enterprise pages:
- **User edit:** a "Limit scope" collapsed section per role assignment (companies with an access level per row, features, replace general, restrictions), user scoped grants under "Advanced", and the user's manager and direct reports.
- **Role edit:** "Replaces general scope" and default restrictions.
- **Access scopes settings:**
  - dimensions;
  - visibility policies per record type: read rule preset, write rule preset, broad grants;
  - field policies per record type: default access, masking rule, unlocking features, reveal-requires-action;
  - hierarchy caps;
  - an effective-access checker ("Can user X do feature F in company C, on record R, on field P? Why?").
- **Record detail:** owner, assignee and team pickers; a *Share* dialog (grantee, read/edit, with the effective-access check) and a list of current shares.

**Anti-escalation:**
- Managing scopes requires `access_scopes.grants.manage` on top of `auth.users.edit`; field policies require `access_scopes.fields.manage`.
- A grantor cannot grant companies, features, restriction values or unlocking features they do not hold for the same feature.
- Protected roles keep their OSS floor.

## OSS Seams

Every seam is additive, does nothing without an enterprise provider, carries no commercial semantics, and ships as its own OSS PR with BC review. If an OSS reviewer rejects a seam, the matching enterprise capability stops at the previous phase. It is not hidden behind a patch.

| # | Seam | Contract (all additive) | Default without enterprise |
|---|---|---|---|
| S1 | Query access hook | `QueryOptions.accessSubject?: AccessSubject` (`principal` with user, tenant and `requiredFeatures`, or `system` with reason). Optional DI key `accessScopeQueryHook` returning `unrestricted`, `deny(reason)` or `{ terms }` with base predicates and correlated `EXISTS`. Both engines apply it as a separate SQL term after `normalizeFilters`, at every site that applies the organization scope, including alias joins, subqueries, the CRUD fallback and the export branch. `makeCrudRoute` derives the subject from `ctx.auth` and the method's `requireFeatures`. The hook also returns a cache fingerprint appended to the CRUD list cache key. | Hook not registered → byte-identical behavior |
| S2 | Search access hook | `SearchOptions.accessSubject?`. SQL-backed strategies (`tokens` and `pgvector`) compile the hook's terms into `EXISTS` against the base table joined on the indexed record id (`supportsAccessTerms: true`). Non-SQL strategies (Meilisearch fulltext, chromadb, qdrant) declare `supportsAccessTerms: false` and drop scoped types for that subject. The indexer asks the hook for fields to exclude from index content. | No hook → unchanged |
| S3 | Explicit effective organization | `apiFetch` sends `x-om-effective-organization` when a page access context provides one. The dispatcher exposes the parsed header and the selection-adjustment state to `resolveFeatureCheckContext` and to the DI-provided rbac service. Generic `PageAccessContext` provider in `packages/ui`. | No provider → header never sent; dispatcher unchanged |
| S4 | Route feature context | The dispatcher and the backend page renderer attach the route's or page's `requireFeatures` to the request, so services resolving scope deep in a handler can read them (`getRouteFeatureContext(request)`). | Read by nobody in OSS |
| S5 | Field access hook | Optional DI key `accessScopeFieldHook` with `validateQuery(entity, subject, fieldUse)` (filters, sort, group, aggregate, full-text fields; may reject with a typed error) and `projectRows(entity, subject, rows)` (drop, mask or keep each field per row). `BasicQueryEngine` and `HybridQueryEngine` enforce `validateQuery`; `makeCrudRoute` (`crud/factory.ts`, after `transformItem`, including export), `RecordReadGuard` (`projectRows`/`projectRecord`), and declared route `after` interceptors enforce `projectRows`. Direct `queryEngine.query(...)` calls on bound entities under `api/**/route.ts` are enforced in CI by `accessScopeCoverage.test.ts` (must call `projectRows`/`projectRecord`, go through `makeCrudRoute`, or carry an explicit exemption). | Hook not registered → no validation, rows unchanged |

`rbacService`, API interceptors, command interceptors, response enrichers, widget injection and generator plugins are existing extension points and need no seam (verified on `origin/main` @ `99ce3797ad`).

**The full OSS plan lives in [`../2026-12-10-record-access-extension-seams.md`](../2026-12-10-record-access-extension-seams.md).** Verification against `main` showed that S1–S5 alone do not make the module plug-in ready, so the OSS spec adds:
- **S6:** a facade for reads outside the engine, retrofitted in the customers, sales and catalog routes, AI tools, dashboard widget routes and `WidgetDataService`;
- **S7:** request-scope `after` interceptors as a safety net for custom routes;
- **S8:** a component handle for the organization switcher (today an app file with no handle) and generic `_access` rendering in `CrudForm` and `DataTable`;
- **S9:** an access subject for background jobs;
- **activation:** role ACL sync on migrate for existing tenants, and generator plugins that fail loudly.

It also records that S2 reuses the existing `indexDocFilter` and `viewer` search mechanics, and that Meilisearch fulltext, chromadb and qdrant drop governed entity types. Phase 1 below is implemented through that spec's single OSS PR (ten ordered commits).

**Relation to `tenant_boundaries` (database RLS).** RLS isolates tenants at the connection level; Access Scopes narrows inside a tenant. The two compose: every Access Scopes predicate, `EXISTS` term and closure lookup runs inside the tenant session set by `tenant_boundaries`, and every enterprise table here carries `tenant_id` so it can join the RLS manifest. The `system` subject is an application-level concept and is unrelated to the RLS maintenance role. Phase 0 confirms the manifest entries for the new tables.

## Architecture

```mermaid
flowchart LR
    decl["data/access-scopes.ts (enterprise convention, generator plugin)"] --> reg["access scope registry (enterprise)"]
    tables["access_scope_* tables (enterprise)"] --> res["resolution: orgs, restrictions, relationship, shares, hierarchy, fields (enterprise, pure)"]
    oss["role_acls / user_acls / user_roles (OSS, unchanged)"] --> res
    reg --> res
    res --> rbac["EnterpriseRbacService (DI override)"]
    res --> qhook["accessScopeQueryHook (S1 impl)"]
    res --> fhook["accessScopeFieldHook (S5 impl)"]
    res --> shook["search access hook (S2 impl)"]
    res --> api["API interceptors: id routes, history"]
    res --> cmd["command interceptors: writes, fields"]
    rbac --> disp["dispatcher, page renderer, org scope (OSS, S3/S4)"]
    qhook --> engines["query engines + CRUD factory (OSS, S1/S5)"]
    fhook --> engines
    shook --> search["searchService + strategies + indexer (OSS, S2)"]
```

**Caching.**
- Resolved decisions are cached per `(user, tenant, featureFingerprint)` with tags `access_scopes:user:<id>` and `access_scopes:tenant:<id>`.
- Grant, policy, field-policy, dimension and reporting-line commands invalidate those tags and call the OSS `invalidateUserCache` / `invalidateTenantCache`. A reporting-line change invalidates every ancestor in the closure.
- Record-assignment and share changes invalidate the bound entity's CRUD collection tag, so a cached list cannot keep a revoked row.

## Data Models

All tables live in the enterprise module, with `tenant_id`, `created_at`, `updated_at` and `deleted_at` (soft delete), UUID primary keys, and no ORM relations to OSS entities. Every editable entity uses optimistic locking (`updated_at`).

### `access_scope_grants`
- `id`, `tenant_id`.
- `subject_kind`: `role_assignment` | `role` | `user`.
- `subject_id`: a `users.id` (for `role_assignment` and `user`) or a `roles.id` (FK id, linked in `data/extensions.ts`).
- `role_id` uuid null: the role of a `role_assignment` grant, null otherwise. A role assignment grant is keyed on the stable pair `(subject_id = user, role_id)`, not on the `user_roles` row id: OSS undo and redo of a user update delete and recreate the link rows, and the narrowing must survive that. The grant applies while the user holds the role and is pruned only when the user no longer holds it.
- `feature_patterns` jsonb null; `organization_ids` jsonb null; `include_descendants` bool default false; `replaces_general` bool default false.
- `restrictions` jsonb default `{}`.
- `source` text default `manual`; `note` text null.
- Indexes: `(tenant_id, subject_kind, subject_id, role_id) where deleted_at is null`.
- Orphan handling: resolution joins the live `user_roles` / `roles` / `users` rows, so a grant whose subject is gone is ignored. A subscriber on the auth user and role deletion events soft-deletes only the grants of the deleted user or role, and undoing the deletion restores them in the same transaction (a failed restore blocks the undo, and a refused undo leaves them deleted). A role assignment grant whose `user_roles` link was removed is kept: it confers nothing without the link and applies again when the role returns.

### `access_scope_dimensions` (admin-defined)
- `id`, `tenant_id`, `code` (`custom.*`, unique per tenant), `label`, `value_source` (`dictionary` | `text`), `dictionary_id` null, `multi_value` bool.

### `access_scope_visibility_policies`
- `id`, `tenant_id`, `entity_id`, unique `(tenant_id, entity_id)`.
- `read_rule` (`open` | `restricted`), `read_include_team` bool, `read_include_subordinates` bool.
- `write_rule`, `write_include_team`, `write_include_subordinates` (null = same as read; validated to be no wider than read).

### `access_scope_record_assignments`
- `id`, `tenant_id`, `organization_id`, `entity_id`, `record_id`, `user_id` null, `team_id` null, `relation` (`owner` | `assignee`).
- Indexes: `(tenant_id, entity_id, record_id)` and `(tenant_id, entity_id, user_id, relation)`; unique `(tenant_id, entity_id, record_id) where deleted_at is null and relation = 'owner'`, so a record has at most one live owner. A lost concurrent owner assignment answers 409 `ACCESS_SCOPE_OWNER_CONFLICT`, and so does an undo of an owner change or revocation once the record has another owner.

### `access_scope_record_shares`
- `id`, `tenant_id`, `organization_id`, `entity_id`, `record_id`.
- `grantee_kind` (`user` | `team` | `role`), `grantee_id`, `access` (`read` | `edit`).
- `shared_by_user_id`, `source` (`manual` | `integration`), `note` null.
- Indexes: `(tenant_id, entity_id, record_id)`, `(tenant_id, entity_id, grantee_kind, grantee_id)`; unique `(tenant_id, entity_id, record_id, grantee_kind, grantee_id) where deleted_at is null`.

### `access_scope_reporting_lines` and `access_scope_reporting_closure`
- Lines: `id`, `tenant_id`, `user_id` (unique per tenant), `manager_user_id`, `source`.
- Closure (derived, not user-editable, no `updated_at`): `id` (surrogate UUID primary key), `tenant_id`, `ancestor_user_id`, `descendant_user_id`, `depth`; unique `(tenant_id, ancestor_user_id, descendant_user_id)`; index `(tenant_id, descendant_user_id)`. The surrogate `id` exists because the OSS query-index reindexer selects `id` from every registered entity table.
- Hierarchy caps are not a table: they are tenant-scoped module config values (`access_scopes` / `reporting_depth_cap`, `reporting_reach_cap`); an unset value means the default.

### `access_scope_field_policies`
- `id`, `tenant_id`, `entity_id`, `field`, unique `(tenant_id, entity_id, field)`.
- `default_access` (`read_only` | `masked` | `hidden`).
- `mask_rule` jsonb null (`{ kind: 'keep_last', count }`, `{ kind: 'fixed', text }` or `{ kind: 'regex', pattern, replacement }`, validated and length-capped).
- `reveal_features` jsonb (patterns), `edit_features` jsonb (patterns), `reveal_requires_action` bool default false.

No OSS table changes. The schema commits on `feat/feature-scoped-access` (`auth` columns, SSO backfill) are reverted.

## API Contracts

All routes are under `/api/access_scopes/*`, declared with `requireAuth` and `requireFeatures`, with zod validators in `data/validators.ts` and OpenAPI generated. Writes go through commands with audit logging.

| Route | Methods | Features |
|---|---|---|
| `/grants` | GET (by subject), POST, PUT, DELETE | `access_scopes.grants.view` / `.manage` (writes also need `auth.users.edit`) |
| `/subjects` | GET `?userId=` or `?roleId=` (the role assignments or role a grant can attach to, with the role's view features) | `access_scopes.grants.view` |
| `/dimensions` | GET, POST, PUT, DELETE (admin-defined only; code-declared listed read-only) | `access_scopes.dimensions.view` / `.manage` |
| `/dimensions/[code]/values` | GET (search values for pickers, scoped to the caller's own reach) | `access_scopes.grants.manage` |
| `/visibility-policies` | GET, PUT | `access_scopes.visibility.view` / `.manage` |
| `/field-policies` | GET, PUT, DELETE | `access_scopes.fields.view` / `.manage` |
| `/field-policies/warnings` | GET (active webhook subscriptions that carry events of a record type with a masked or hidden field) | `access_scopes.fields.view` |
| `/fields/reveal` | POST `{ entityId, recordId, field }` returns the plain value and writes an audit event; rate limited per user | `requireAuth`; the policy's `reveal` feature checked in the record's company |
| `/record-assignments` | GET (by record or by user; by user, the items, `total` and pages count only records the caller can read), POST, DELETE | `requireAuth`; then the entity feature plus `access_scopes.record_assignments.manage`, or self-assignment |
| `/record-shares` | GET (by record, by grantee or `sharedWithMe`; by grantee and `sharedWithMe`, the items, `total` and pages count only records the caller can read), POST, PUT (access level), DELETE | `access_scopes.record_shares.view` (GET) / `.share` (writes), then record owner, write broad grant, or `access_scopes.record_shares.manage` |
| `/record-shares/grantees` | GET (`kind=user\|team\|role`, `search`, `ids`) — minimal grantee directory for the share dialog (id, label, user email); caller tenant only, browsing/search limited to the caller's reachable organizations, super administrators skipped | `access_scopes.record_shares.share` |
| `/reporting-lines` | GET, PUT, POST (set a line; same body as PUT), DELETE | `access_scopes.hierarchy.view` / `.manage` |
| `/reporting-caps` | GET, PUT `{ depthCap, reachCap, updatedAt }` | `access_scopes.hierarchy.view` / `.manage` |
| `/effective-access` | GET `?userId&feature&organizationId&entityId&recordId&field` | `access_scopes.effective_access.view` |

**Errors** follow the dispatcher convention: `{ error: <translated>, code, ... }`.
- `ORGANIZATION_OUTSIDE_SCOPE` (403).
- `ORGANIZATION_SELECTION_ADJUSTED` (409, with `effectiveId`).
- `ACCESS_SCOPE_ESCALATION` (403): the grantor exceeds their own reach, or an edit share is made by someone who cannot edit the record.
- `ACCESS_SCOPE_UNKNOWN_DIMENSION` (400): a grant restricts by a dimension that does not exist.
- `ACCESS_SCOPE_DIMENSION_CODE_TAKEN` (409): a custom dimension code is already used in the tenant.
- `ACCESS_SCOPE_DIMENSION_IN_USE` (409): deleting a custom dimension that grants still restrict by.
- `ACCESS_SCOPE_VALUE_OUTSIDE_SCOPE` (403): a write sets an out-of-scope value.
- `ACCESS_SCOPE_WRITE_DENIED` (403): the record is readable but the write rule excludes it.
- `ACCESS_SCOPE_REASSIGN_DENIED` (403): an owner change, or displacing an owner assignment, without the reassign feature or the write broad grant.
- `ACCESS_SCOPE_ASSIGNMENT_DENIED` (403): assigning another user or a team without `access_scopes.record_assignments.manage`.
- `ACCESS_SCOPE_ASSIGNMENT_UNSUPPORTED` (400): the record type does not use record assignments.
- `ACCESS_SCOPE_REPORTING_CYCLE` (422).
- `ACCESS_SCOPE_REPORTING_DEPTH_EXCEEDED` / `ACCESS_SCOPE_REPORTING_REACH_EXCEEDED` (422): a reporting line would exceed a cap.
- `ACCESS_SCOPE_SHARE_DENIED` (403): the caller is not the owner, a write broad-grant holder or a share manager.
- `ACCESS_SCOPE_SHARE_UNSUPPORTED` (400): the record type has no relationship binding with sharing.
- `ACCESS_SCOPE_SHARE_EXISTS` (409, with `shareId`): the grantee already has a share at another level.
- `ACCESS_SCOPE_FIELD_READ_ONLY` (403): a write changes a field the caller cannot edit.
- `ACCESS_SCOPE_FIELD_QUERY_DENIED` (403): a filter, sort, group, aggregate, search or audit-log `fieldName` filter uses a field the caller cannot read everywhere.
- `ACCESS_SCOPE_FIELD_REVEAL_DENIED` (403): no reveal feature in the record's company.
- `ACCESS_SCOPE_FIELD_NOT_PROTECTED` (422): reveal of a field without a policy.
- `ACCESS_SCOPE_FIELD_NOT_REVEALABLE` (422): reveal of a derived field.
- Records outside read scope always answer 404, so their existence is never revealed.

**Events:**
- `access_scopes.grant.created|updated|deleted`;
- `access_scopes.visibility_policy.updated`, `access_scopes.field_policy.updated`;
- `access_scopes.record_assignment.created|deleted`, which notifies the new assignee;
- `access_scopes.record_share.created|updated|deleted`; `created` notifies a user grantee;
- `access_scopes.reporting_line.updated`;
- `access_scopes.field.revealed`: persistent audit event (who, record type, record, field, time; never the value), written to the action log by a subscriber.
- Denials emit no event. An `access_scopes.access.denied` event was planned but never given firing points; it was removed before release because an event on every 404/403 would be high-volume noise, and the denial paths already answer with a code. A denial audit, if wanted, is an enterprise follow-up with defined firing points and sampling.

**ACL features** (frozen once released):
- `access_scopes.grants.view`, `access_scopes.grants.manage`;
- `access_scopes.dimensions.view`, `access_scopes.dimensions.manage`;
- `access_scopes.visibility.view`, `access_scopes.visibility.manage`;
- `access_scopes.fields.view`, `access_scopes.fields.manage`;
- `access_scopes.hierarchy.view`, `access_scopes.hierarchy.manage`;
- `access_scopes.record_assignments.manage`, `access_scopes.record_assignments.reassign`;
- `access_scopes.record_shares.view`, `access_scopes.record_shares.share`, `access_scopes.record_shares.manage`;
- `access_scopes.effective_access.view`.

Broad-grant features (for example `customers.deals.view_all`, `customers.deals.modify_all`) and field unlocking features (for example `sales.orders.fields.margin.reveal`) are declared by bindings and field policies. Declared ones are added to the enterprise module's `acl.ts`, because OSS modules do not own them; field unlocking features created by an admin are registered as tenant-scoped features under `access_scopes.fields.<entity>.<field>.reveal|edit`.

## UI/UX

- **Progressive disclosure.** The "Limit scope" section is collapsed. Its summary chip reads "All companies of the role" until the admin edits it. Each company row has an access level: *View and edit* or *View only*.
- **Switcher dialog.** "In *Transport* you work in *South Retail*. Your choice *North Retail* is kept for other areas." The dialog has OK, plus `Cmd/Ctrl+Enter` and `Escape`.
- **Visibility policy.** Read and write presets side by side; the write preset list only offers rules no wider than the read rule.
- **Field states.** Read-only fields render disabled with a lock hint; masked fields show the mask and, for holders, a *Reveal* action; hidden fields show a locked placeholder in forms and are removed from table columns, filters and exports.
- **Share dialog.** Grantee picker, read/edit, the effective-access result for the grantee, `Cmd/Ctrl+Enter` and `Escape`.
- **Effective-access checker.** Shows each layer (feature, companies, restrictions, relationship including team, reporting line and shares, fields) with the grant, policy or share that decided it.
- **Lists.** Record types with a restricted read rule get "Mine / My team / My reports / Shared with me / Unassigned" quick filters, injected as DataTable filters.
- **Copy.** Every string goes through i18n in all app locales.
- **Design system.** Design-system tokens only; checked with the `om-ds-guardian` skill.

## Migration & Backward Compatibility

- **OSS contract surfaces** (S1–S5) are additive: optional fields on `QueryOptions` and `SearchOptions`, two optional DI keys, one request header, and a context provider. They need BC entries in `BACKWARD_COMPATIBILITY.md`.
- **Enterprise surfaces:**
  - the new convention file `data/access-scopes.ts`;
  - new routes, events, ACL features and DI keys;
  - the `rbacService` override keeps the OSS `RbacService` public method signatures. The override `extends RbacService`, so every OSS caller keeps working.
- **Response shape.** `_access` is a new optional key on responses of bound entities, added only when the module is enabled. Hidden fields are omitted from responses; clients must tolerate missing optional fields, which existing clients already do for nullable values.
- **Branch `feat/feature-scoped-access` (unmerged).** Its OSS schema changes are dropped, and nothing was released. See § Implementation Plan, Phase 0.
- **Inert by data.** Enabling the module without creating any configuration changes nothing. Rollback means disabling the module. Configuration stays in enterprise tables and stops applying.

## Implementation Plan

### Phase 0: Re-baseline
1. Rebase `feat/enterprise-access-scopes` on current `main`. Keep `feat/feature-scoped-access` as a reference only.
2. Re-verify every seam location named in this spec against `main`. Record the exact line references in the spec.
3. Confirm composition with `tenant_boundaries`: RLS manifest entries for the new tables, and that `EXISTS` terms over the new tables run under the tenant session.
4. List the record-history and audit-log routes that need field masking.
5. Salvage from the old branch:
   - `featureScope.ts` and its tests become the enterprise `resolution.ts`;
   - `organizationSelection.ts` and the `PageAccessContext` / `effectiveOrganization` UI pieces become seam S3;
   - `routeFeatureContext.ts` becomes seam S4;
   - the per-entity-type organization filter in search becomes part of seam S2.
6. Discard the `auth` and `sso` migrations, the flag, and the OSS `rbacService` edits.

### Phase 1: OSS seams (five small OSS PRs, inert)
1. **S4 route feature context.** Unit tests.
2. **S3 explicit effective organization.**
   - Unit tests for header parsing.
   - Dispatcher test: without a registered rbac extension, there is no behavior change.
3. **S1 query access hook.**
   - Engine tests with a fixture hook:
     - its own SQL term survives `{ $or: [] }`;
     - joins and subqueries are scoped;
     - `exportScope=full` returns the same ids as the list;
     - the fallback path is scoped;
     - a declared required entity without a subject raises;
     - `omitAutomaticTenantOrgScope` plus a required entity raises.
   - Benchmark: no regression on undeclared entities.
4. **S2 search access hook.**
   - Strategy tests with a fixture hook, including page 2 with no holes, a bounded vector over-fetch, and excluded index fields.
5. **S5 field access hook.**
   - Engine and CRUD factory tests with a fixture hook: a rejected filter, sort and aggregate; masked and dropped fields in list, detail and export; no change without a hook.

### Phase 2: Enterprise module and company scope per feature
1. Module skeleton:
   - `access_scopes` with `acl.ts`, `setup.ts`, `di.ts`, `events.ts`;
   - generator plugin for `data/access-scopes.ts`;
   - entities and migration for `access_scope_grants`.
2. `resolution.ts`: the companies part, ported with its 60 tests.
3. `EnterpriseRbacService`: `loadAcl` with grants, `userHasAllFeatures`, `resolveFeatureOrganizationAccess`, and selected-organization evaluation. API-key clamping is mirrored.
4. Implement S3 validation (403/409/adjusted header) through the override.
5. SSO: the role sync prunes only `source = 'sso'` grants of removed assignments. *(As built it writes none; writing SSO-sourced grants from IdP claims is an enterprise follow-up.)*
6. **Integration tests:**
   - transport-coordinator scenario through list, detail, write and "All organizations";
   - edit in two companies and view only in a third;
   - a replacing grant hides the home company in transport only;
   - adjusted write 409, foreign header 403;
   - an API key is clamped.

### Phase 3: Switcher and administration of grants
1. Switcher component replacement with the acknowledgment dialog.
2. Grants API with commands, anti-escalation and audit.
3. "Limit scope" widgets on user and role edit pages, with the per-company access level.
4. Effective-access endpoint and checker, companies layer.
5. **Integration tests:**
   - admin limits an assignment scope;
   - escalation is rejected;
   - the switcher dialog appears once per page.

### Phase 4: Restrictions (data dimensions)
1. Dimension, binding and parent-binding declarations; `via` joins; `nullPolicy`; caps.
2. Implement S1 and S2 for restrictions and parent inheritance.
3. API interceptors for declared `routes`; command interceptors for declared `commands`; coverage tests.
4. Admin-defined dimensions and value pickers; restrictions in the "Limit scope" UI; checker layer.
5. Reference bindings:
   - `catalog:catalog_product` by supplier through an extension entity, using a fixture module in tests;
   - `customers:customer_deal` by territory, with deal notes as a child.
6. **Integration tests:**
   - purchaser sees only own suppliers in the list, export, search, detail (404) and AI tools;
   - a child note of an out-of-scope deal is hidden in search;
   - writing an out-of-scope supplier returns 403;
   - a bulk update skips out-of-scope rows;
   - a worker job resolves as the requesting principal.

### Phase 5: Relationship rules, hierarchy and record assignments
1. Relationship bindings; visibility policies with read and write rules; broad-grant features.
2. Reporting lines, closure maintenance, caps, cycle rejection, SCIM `manager` mapping.
3. `access_scope_record_assignments` with pickers, "Mine / My team / My reports / Unassigned" filters, reassignment notifications and cache invalidation.
4. Re-enable `messages:message`, `sales:sales_note` and `sales:sales_document_address` in search for tenants with the module enabled, through relationship and parent bindings (closes #5183 for enterprise).
   - *Implementation note (2026-12-11):* nothing to re-enable. OSS #10256 already serves the three types with row-aware `filterResults` (message participants, per-context sales features), and seam S2 drops or narrows only types the hook `governs()`. The module declares no binding on `messages:message` (participant-scoped, no governed parent) or on sales documents, so the three types stay ungoverned and keep exactly the OSS behavior. When a module binds `sales:sales_order` or `sales:sales_quote`, coverage check (c) flags both children until they declare a parent binding, after which S2 narrows them by the parent's terms. Unit-tested in `searchChildEntities.test.ts`.
5. **Integration tests:**
   - *Own only* hides colleagues' deals in the list, export, search and detail;
   - *Own + team* shows team members' deals;
   - *Own + subordinates* shows the deals of direct and indirect reports, and stops at the depth cap;
   - read open, write own: a colleague's deal is readable and its update returns 403;
   - the broad grant lifts the rule but keeps companies and restrictions;
   - reassignment by a user without the reassign feature is rejected;
   - a revoked assignment disappears from a cached list;
   - a SCIM `manager` change updates the closure.

### Phase 6: Record sharing
1. `access_scope_record_shares`, share commands, anti-escalation, notifications.
2. Share terms in S1 and S2; ownership-transfer cleanup; parent inheritance for children.
   - *Implementation note (2026-12-11):* a share term is one correlated `EXISTS` on `access_scope_record_shares` inside the relationship OR-group (user grantee by id, team grantee through `staff_team_members`, role grantee through `user_roles`). Read decisions accept any share, write decisions only `edit` shares, and a new delete decision (`decideDelete`) drops share terms, so a share never grants delete. "Keep shares" is the request header `x-om-access-scope-keep-shares` (or `keepShares` on an owner assignment); without it an ownership transfer soft-deletes manual shares after the command succeeds. Sharing an unbound record type answers 400 `ACCESS_SCOPE_SHARE_UNSUPPORTED`, an edit share without edit access 403 `ACCESS_SCOPE_ESCALATION`. The route is guarded by the new `access_scopes.record_shares.view` / `.share` features.
3. Share dialog and "Shared with me" filter; checker layer.
   - *Implementation note (2026-12-11):* the Share action is injected on the deal detail header (`detail:customers.deal:header`, shown with `access_scopes.record_shares.view`; writes need `.share`). The dialog picks a user, team or role through `/api/access_scopes/record-shares/grantees` (guarded by `record_shares.share`, so a sharer needs neither `auth.users.list`, `staff.view` nor `auth.roles.list`), chooses read or edit, lists current shares with change-level and revoke, maps `ACCESS_SCOPE_SHARE_EXISTS` to "change the existing share" and `ACCESS_SCOPE_ESCALATION` to an explanation, notes `effective: false` on open record types and, for a user grantee and a caller with `access_scopes.effective_access.view`, runs the checker and names the blocking layer (feature, company, relationship, or restrictions). "Keep shares" is a CrudForm field widget on `crud-form:customers.deal:fields` next to the owner, shown on deals that have an owner, that sends `x-om-access-scope-keep-shares: true` when ticked and the owner changes. The deals quick filter gains `shared` (a read-level share term for the caller, its teams and roles; matches nothing on record types without sharing). The checker's record result lists the shares that reach the user (direct, through a team, through a role, with level) and says whether a share is what admits read or change; record read/write now include shares.
4. **Integration tests:**
   - an owner shares a deal read-only: the grantee sees it and its notes, and an update returns 403;
   - an edit share allows the update and never the delete;
   - a share to a grantee without the company or restriction has no effect, and the dialog explains why;
   - revoking a share hides the record from a cached list;
   - an ownership transfer removes manual shares unless kept.

### Phase 7: Field access
1. `access_scope_field_policies`, field bindings with `derivedFrom`, mask rules, unlocking features.
   - *Implementation note (2026-12-11, step 7.1):* `defineFieldBinding` takes `fields` (columns or `cf:<key>`), `derived` (`{ field: { derivedFrom } }`, transitive, cycles rejected) and an optional `sensitivity` map (`internal` | `confidential` | `restricted`, for the admin UI). The runtime validator and the generate-time source validator both fail a computed field without `derivedFrom`, invalid field names, unknown sensitivity levels and (runtime) duplicates and derived cycles. Policies live in `access_scope_field_policies` (`default_access` read_only | masked | hidden; no row = visible), are allowed only on eligible (declared or derived) fields, and are written by `access_scopes.field_policies.update|delete` commands (audit, undo, 409 optimistic lock, tenant cache invalidation, and a `query_index.reindex` of the record type when a policy appears or disappears). `/field-policies` offers GET, PUT and DELETE. Mask rules: `keep_last(1..8)` shows a constant `••••` prefix plus the suffix, and nothing when the value is not longer than twice the suffix; `fixed(text ≤ 64)`; `regex(pattern ≤ 200, replacement ≤ 64)`, rejected when it uses backreferences, a quantified group containing a quantifier or an alternation, or a bounded repeat above 32, and evaluated only on inputs up to 256 characters (else the default mask). Unlocking features are the policy's lists plus `access_scopes.fields.<entityId>.<field>.reveal|edit` (entity id kept as one dotted segment, as `entities.records.<entityId>.view`), resolved per company through `rbacService.resolveFeatureOrganizationScope`; a row with no organization is unlocked only by a tenant-wide grant. A derived field takes the strictest level of its sources per row. `validateQuery` rejects filter, sort, group, aggregate and search use of a masked or hidden field unless the reveal scope covers every company of the caller's reach for the route features (no partial oracle; `revealRequiresAction` keeps the field out of queries); the error is the OSS `AccessFieldQueryDeniedError` with `providerCode: 'ACCESS_SCOPE_FIELD_QUERY_DENIED'`, which the CRUD factory returns as the 403 `code`. The hook defines `governs(entityId)` (true only for record types with field bindings, derived fields included), so OSS call sites skip projection, validation and masking for every other record type and need no access subject there. A feature catalog provider lists `access_scopes.fields.<entityId>.<field>.reveal|edit` for each field with a stored policy (reveal only for masked or hidden fields) in the role and user ACL editors. `projectRows` masks or drops values per row and writes `_access.fields` (keys as present in the row: column and/or camelCase; levels editable | read_only | masked | hidden) only for governed fields; `canEdit` is not set in 7.1. Search excludes every governed field (all key forms) through the query hook's `excludedIndexFields`. With no stored policy, or for record types without field bindings, rows, queries and index content are unchanged and no `_access` is added. The reference binding (deal `value_amount`, `probability`, `description`, derived `weighted_value`) ships in the test fixture module.
2. Implement S5: query validation and row projection; CRUD responses and export; `_access` enricher.
3. Search index exclusion through S2; record-history and audit-log masking interceptors; command checks for read-only fields and mask round-trips.
   - *Implementation note (2026-12-11, step 7.2):* a second command interceptor (`access_scopes.declared-commands.field-writes`, after the row-scope one) checks declared create/update commands of field-bound record types against the stored policies, in the record's company (create: the target organization). A value for a field the caller cannot edit is 403 `ACCESS_SCOPE_FIELD_READ_ONLY` (`fields` / `details.fields` / `fieldErrors` name the payload keys). Unchanged = omitted, the mask recomputed server-side from the stored (decrypted) value with the policy rule, or, for visible read-only fields only, the stored value itself; a forged token or a guessed value of a masked or hidden field is a write. Unchanged values are stripped (`undefined` for base keys, the stored value for top-level `cf_*` keys because `modifiedInput` merges shallowly, entries removed from `customFields`/`customValues`). Masked and hidden fields are writable only with the edit feature; derived fields never; a create may leave a non-editable field empty; bulk updates need the edit feature in every addressed company and never strip. `_access` gains `canEdit` (the row write rule with the binding's `recordFeatures.write`; omitted when the record type has no row write rule), and a row the caller cannot change reports its editable fields as `read_only`. Declared id-addressed GET routes get a request-scope `after` that projects the addressed record and its sibling `customFields`/`customValues` (`cf_<key>` levels added to the record's `_access`). Record history and the audit log are served by `GET /api/audit_logs/audit-logs/actions` and `GET /api/audit_logs/audit-logs/actions/export`; both run `actionLogFieldRedactor` (`services/actionLogFieldRedactor.ts`) to mask or drop governed fields anywhere in `snapshotBefore`, `snapshotAfter` and `changesJson` (column, camelCase, `cf_`, dotted and custom-container keys; masked changes show the mask for `from` and `to`), tied to the record type through the entry's declared command or resource kind, in the entry's organization (none = only a tenant-wide reveal). Filtering either endpoint via `?fieldName=` on a masked or hidden field the caller cannot read tenant-wide is refused with 403 `ACCESS_SCOPE_FIELD_QUERY_DENIED` by the request-scope `before` interceptor. Undo/redo return no values; `sales/document-history` and the deal stage-transition fallback read no governed field. With no stored policy nothing changes (no record load, no `_access`, no redaction).
4. Reveal endpoint and audit; CrudForm and DataTable widgets; field policies UI; webhook and notification-template warnings; checker field layer.
   - *Implementation note (2026-12-11, step 7.3):* `POST /api/access_scopes/fields/reveal` (`{ entityId, recordId, field }`, `requireAuth` only, rate limited per user through the shared rate limiter, `RATE_LIMIT_ACCESS_SCOPES_FIELD_REVEAL_*`, default 30 per minute) returns the stored value (decrypted like the write check) when the caller can read the record (row decision with the binding's read feature; otherwise 404) and holds a reveal feature of every policy behind the field in the record's company (otherwise 403 `ACCESS_SCOPE_FIELD_REVEAL_DENIED`; a record without a company needs a tenant-wide grant). `revealRequiresAction` keeps the value masked in responses even for holders; the endpoint is that explicit action and answers them. Derived fields (`ACCESS_SCOPE_FIELD_NOT_REVEALABLE`) and fields without a policy (`ACCESS_SCOPE_FIELD_NOT_PROTECTED`) answer 422. Each reveal of a masked or hidden field emits the persistent `access_scopes.field.revealed` event (tenant, company, user, API key, record type, record, field, time; never the value); the subscriber `access_scopes:field-revealed-audit` writes one action-log entry (`commandId` `access_scopes.field.revealed`, resource kind `access_scopes.field_reveal`, no snapshots). OSS renders masked values through `RecordAccessMaskedValue` (DataTable cells) and `FieldAccessLockIcon` (CrudForm), neither replaceable nor given the record, so the Reveal action is a detail-header injection on the deal (`detail:customers.deal:header`, "Protected fields" when the deal's `_access` reports a masked or hidden field) with a dialog that reveals the chosen field. The settings page *Access scopes → Field access* (`access_scopes.fields.view`, editing with `.manage`) lists every bound field with its level, mask rule, reveal/edit features and reveal-on-demand flag; the policy dialog previews the mask live and validates the rule client-side with the server's guard, and saves with the optimistic lock (PUT, or DELETE for "Visible"). `GET /api/access_scopes/field-policies/warnings` lists active webhook subscriptions whose events (declared events of the record type's module and entity, matched with the webhook pattern rules) carry a record type with a stored policy; the webhooks table is read only when the module is enabled. No module stores admin-configured notification templates (notification types are code-declared), so that source reports `false`. The checker gains a fields layer: for a record type (and optional record, else the chosen company, else tenant-wide grants) each governed field with its level, the reason (`policy`, `reveal_feature`, `edit_feature`, `requires_action`, `derived`, `record_read_only`) and where the user holds the reveal and edit features; `complete` is true once the relationship and field layers are evaluated. `GET /api/customers/deals/timeline` builds items outside the CRUD projector; a request-scope `after` sets masked or hidden values of each item to null in the item's company (adding `_access.fields`) and empties the currency `amounts` unless `value_amount` and `probability` are readable tenant-wide.
5. **Integration tests:**
   - margin masked for a sales rep in the list, detail, export, search and AI tools, and plain for a holder of the reveal feature;
   - margin visible in one company and masked in another for the same user;
   - filtering and sorting by a hidden field returns 403;
   - a computed field derived from a hidden field is hidden;
   - a form save with the masked value keeps the stored value;
   - writing a read-only field returns 403;
   - a reveal writes an audit event;
   - record history masks the field's old and new values.

### Phase 8: Documentation
- Docs pages under `apps/docs/docs/` (enterprise section).
- `UPGRADE_NOTES.md` entries for the seams.
- `AGENTS.md` for the module.
- Router row in the root `AGENTS.md`.
- *Implementation note (2026-12-11, step 8.1):* docs live in `apps/docs/docs/enterprise/access-scopes/` (overview and activation, concepts, administration guide, extending with `data/access-scopes.ts`, API reference with error codes), linked from the Enterprise overview and the docs sidebar under Enterprise Edition → Access Scopes; the two notification types are in the notification-delivery map. Module guide: `packages/enterprise/src/modules/access_scopes/AGENTS.md`; root Task Router row added. Upgrade note: `upgrade-notes/unreleased/2026-12-11-enterprise-access-scopes.md` (the repository now uses fragments instead of editing `UPGRADE_NOTES.md`; the OSS seams already have their own #12151 fragments).

- *Implementation note (2026-12-12, step 8.1-spec-sync):* the spec was aligned with the code: § 8 validation split into generate-time, boot and first-use (runtime, fail-closed per binding) checks; the API table gained `/subjects`, `/reporting-caps`, `/field-policies/warnings` and POST `/reporting-lines`; the error list now names every `ACCESS_SCOPE_*` code; the closure table has a surrogate `id`; caps are config values and over-cap changes are rejected; `accessScope.valuesOf(code, subject, options)`; SSO prunes only; trailing wildcards only; no production field binding. `access_scopes.access.denied` was removed (never emitted). CRUD exports no longer carry `_access` (OSS #12151); TC-ACCESS-SCOPES-015 asserts it. The reveal service keeps its own company check instead of the read guard's `organizationScope` (see NOTIFY 8.1-spec-sync).

**Enterprise follow-ups** (not in this PR): SSO-sourced grants from IdP claims; a denial audit event with defined firing points; production field bindings (for example sales order margin) once product picks the fields.

### Testing strategy
- Pure resolution: matrix tests covering replace rules, view versus edit reach, intersection, restrictions, read and write rules, team, hierarchy caps, shares, field access per company, `__all__`, empty sets, super admin and API keys.
- Seams: OSS unit tests with fixture hooks only. No enterprise import in OSS tests.
- Integration (Playwright, self-contained fixtures created by API and cleaned up in teardown): the scenarios listed in each phase.
- Every new behavior has a test proving that a tenant without configuration behaves exactly as OSS.

## Risks & Impact Review

| # | Failure scenario | Severity | Area | Mitigation | Residual |
|---|---|---|---|---|---|
| 1 | A read path outside the engine (direct `findWithDecryption`, a raw Kysely query in a custom route) returns a restricted record or field | High | Custom routes, reports | Coverage test on route files reading bound entities; declared `routes` interceptors with row check and field projection; documented "bound entities through the engine" guarantee; exemptions require a reason | Medium: new direct-ORM code can slip in when coverage heuristics miss it |
| 2 | Gate and list diverge (a gate passes where the list is empty, or the reverse) | High | All modules | One resolution function used by the rbac override and all hooks; a contract test asserts equality on a matrix | Low |
| 3 | A broad grant, share or relationship rule widens past restrictions | High | Restricted users | Restrictions and companies are AND-ed outside the relationship OR-group; tests "broad grant keeps restrictions" and "share keeps restrictions" | Low |
| 4 | A hidden field is inferred through filters, sorting, aggregates or computed fields (L2, L3) | High | Field access | S5 query validation; `derivedFrom` with strictest policy; generator check; integration tests per path | Medium: custom SQL reports outside the engine |
| 5 | A hidden field leaks through search snippets, record history, notifications or webhooks | High | Field access | Index exclusion; history interceptors; admin warnings for webhooks and templates; documented limit for outbound payloads | Medium for admin-configured outbound channels |
| 6 | A masked value written back by a form overwrites the real value | Medium | Writes | Mask value and omitted field count as unchanged; integration test | Low |
| 7 | A missing subject on a required entity breaks a worker or CLI path | Medium | Jobs, CLI, seeds | Raise loudly in tests; `system` subject for the indexer, reindex and export; jobs carry the principal | Low |
| 8 | Query performance with large value lists, `EXISTS` terms, shares or deep hierarchies | Medium | Lists on large tables | Caps; bound parameters; closure table; indexes on share and closure tables; benchmark per phase (no automated bound-column index check ships) | Medium for tenants with very large restriction sets or wide hierarchies |
| 9 | Vector search returns a short page after post-filtering | Medium | Semantic search | Bounded over-fetch, documented cap, pre-filter where the index stores bound columns | Medium |
| 10 | Stale cached lists after an assignment, share, reporting-line or grant change | Medium | CRUD list cache | Fingerprint in the cache key; tag invalidation on every access command, including closure ancestors | Low |
| 11 | Admin locks users out with a replacing grant or a strict write rule | Medium | Operations | Effective-access checker; separate manage features; protected-role floor; audit log | Low |
| 12 | Overriding `rbacService` conflicts with another enterprise override | Medium | Enterprise composition | Only this module overrides `rbacService`; registration asserts the default class and logs on conflict | Low |
| 13 | An OSS seam is rejected in review | Medium | Delivery | Phases ship independently; a rejected seam stops the dependent phase, never a hidden OSS patch | n/a |
| 14 | Child entities expose parent data (L4) | Medium | Search, detail | Parent bindings; the coverage test flags unbound indexed children | Low |
| 15 | Hierarchy cap silently hides reports from a large-span manager | Low | Relationship rules | Admin notice and checker message; caps configurable; broad grant for such roles | Low |

## Open Questions

Defaults below are applied unless the product owner overrides them.

| # | Question | Default |
|---|---|---|
| Q1 | Do we need an emergency kill switch beyond disabling the module? | No. Disabling the module is the switch. |
| Q2 | Team source for the team term: `staff_team_members`, enterprise assignments, or both? | Both. The binding chooses. |
| Q3 | Are the two OSS draft specs deleted, or kept and marked superseded? | They never reached `main`; they stay only on the reference branch. |
| Q4 | Can a share cross company boundaries for an explicit, audited exception? | No. A share never grants a company; the dialog explains the block. |
| Q5 | Should field policies apply to outbound webhooks? | No in this spec; admins are warned. A follow-up spec can add per-subscription field filtering. |

## Final Compliance Report — 2026-12-08

| Rule | Status |
|---|---|
| Enterprise scope in `.ai/specs/enterprise/` and `packages/enterprise` | ✅ |
| No commercial behavior in OSS; seams inert and edition-neutral | ✅ S1–S5 do nothing without a provider |
| No direct ORM relations between modules | ✅ FK ids, `data/extensions.ts` links, SQL `EXISTS` only |
| Tenant and organization scoping never weakened | ✅ All layers AND with the tenant and organization partition; composes with `tenant_boundaries`; out-of-scope records answer 404 |
| BC: additive only, deprecation not needed | ✅ Additive fields, DI keys, header, convention file, optional `_access` key; `RbacService` signatures preserved |
| Integration coverage listed for every API and key UI path | ✅ Per phase |
| Optimistic locking on new editable entities | ✅ `updated_at` on every editable table; the derived closure table is not user-editable |
| Encryption helpers | ✅ Field projection runs after decryption; no bypass |
| i18n, design system, dialog keyboard rules | ✅ § UI/UX |
| No client-identifying data in the spec | ✅ Fictional examples only |

## Changelog

### 2026-12-12
- Spec aligned with the implementation (§ 8 validation stages, API table, error codes, closure surrogate id, caps storage and rejection, `valuesOf` signature, SSO prune-only, trailing wildcards only, no production field binding); `access_scopes.access.denied` removed; enterprise follow-ups listed under Phase 8.

### 2026-12-11
- Phase 8: documentation pages, module `AGENTS.md`, root Task Router row and the enterprise upgrade-note fragment; status set to Implemented.
- Phase 7 step 3: field reveal endpoint with audit event and subscriber, deal "Protected fields" reveal action, Field access settings page, webhook warnings, checker fields layer, deal timeline masking. Seam adoption: field hook `governs`, `providerCode` on field query denials, field unlock features in the ACL feature catalog.
- Phase 7 step 1: field bindings gain `sensitivity`; `access_scope_field_policies`, `/field-policies` (GET, PUT, DELETE), mask rules with a regex safety guard, per-company unlocking, `accessScopeFieldHook` (query validation, row projection, `_access.fields`) and search exclusion.
- Phase 6 step 2 fix: `/record-shares/grantees` grantee directory guarded by `record_shares.share`; the share dialog searches users, teams and roles through it.
- Phase 6 step 2: share dialog on the deal detail page, "Keep shares" on the deal owner field, "Shared with me" quick filter, checker shares layer (effective-access record result gains `shares` and `sources.sharing`).
- Phase 6 step 1: record shares (`/record-shares` GET/POST/PUT/DELETE, `record_share.updated` event, `record_shares.view` and `.share` features, share terms, delete decision without shares, ownership-transfer cleanup).
- Phase 5 step 4: recorded that the three #5183 search types are already enabled by OSS #10256 and stay outside access-scope governance until a sales document or message parent is bound.

### 2026-12-10
- OSS seam plan moved to `.ai/specs/2026-12-10-record-access-extension-seams.md` after verification against `origin/main`. The switcher needs a new component handle; seams S6–S9 and activation steps added.

### 2026-12-08
- Added reporting hierarchy (closure table, caps, SCIM `manager`), explicit record sharing (read/edit, never crossing companies or restrictions), and field access (read-only, masked, hidden, reveal with audit, per-company cell level).
- Visibility policies now have separate read and write rules; grants document view-only reach per company.
- Added seam S5 (field access hook), parent bindings for child entities, the market comparison and nine lessons (L1–L9) with the design decision each one drove.
- Recorded the relation to the `tenant_boundaries` RLS module; Phases 6–8 added.

### 2026-11-20
- Initial enterprise spec merging the feature-scoped organization access and data scope dimensions drafts with the record-scope design from closed PR #9608. Moves all behavior into the enterprise `access_scopes` module behind four inert OSS seams. Adds relationship rules (owner, assignee, team) with per-record-type visibility modes.
