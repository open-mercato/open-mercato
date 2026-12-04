# Fail-Closed Service Read Scope

Status: Approved 2026-12-03 ([sign-off](https://github.com/open-mercato/open-mercato/pull/10631#issuecomment-7389051299)). Phases 1–2 are implemented on the open [PR #11603](https://github.com/open-mercato/open-mercato/pull/11603). Phase 3 requires those changes on its base and must resolve the sales scope characterization in Step 6 before switching that route.

Extends: `.ai/specs/2026-07-28-audit-log-read-tenant-scope-fail-closed.md` (its "Follow-up" asks for a spec for the shared root cause. It suggests hardening `resolveOrganizationScope` for a null tenant; this spec addresses the same root cause at the service boundary instead and leaves that helper unchanged)
Extends: `.ai/specs/implemented/2026-05-29-org-scope-fail-open-authorization-hardening.md` (keeps its route-level deny helpers; adds the service-level counterpart it deferred)

## TLDR

**Key Points:**
- Today, read services such as `ActionLogService.list` and `AccessLogService.list` take `tenantId` / `organizationId` as **optional** filters and treat a missing value as "no restriction". Safety depends on every route remembering to deny an empty scope first; three leaks in one module came from routes that did not.
- Proposed (future behavior): services take a **required, branded `ReadScope`** that says explicitly *all tenants*, *one tenant with all / some / no organizations*, or *nothing*. "Forgot to scope" can no longer look like "superadmin".

**Scope:**
- A `ReadScope` type plus query helpers in `@open-mercato/shared`.
- A `resolveReadScope` resolver in `core/directory` that also applies the `?organizationId=` narrowing, a named `systemScope()` for workers/CLI, and `recordReadScope()` for reads that take their scope from an already-authorized record.
- Pilot in `audit_logs`: `ActionLogService` and `AccessLogService` gain `listScoped` / `countScoped`; their three routes migrate; every in-repo caller of `list` / `count` migrates too; `list` / `count` are deprecated (removal no earlier than 0.13.0). The pilot covers `list` / `count` only; the services' other read methods stay as they are (see Follow-ups).
- One deliberate HTTP behavior change: on the `access` route, an unrestricted caller whose organization scope is explicitly empty (dead home organization, or no home organization plus a malformed organization cookie) gets an empty page instead of rows (see 📝 Delta). Two further cases this spec first listed were closed on `main` by #10503 and #10629. Everything else is behavior-preserving.
- Out of scope, tracked as follow-ups: the cross-repo inventory, removing the deprecated methods, and aligning `access` with the 403 of `actions`.

**Concerns:**
- Public service signatures change, so the deprecation protocol in `BACKWARD_COMPATIBILITY.md` applies.
- TypeScript branding can be bypassed by casts. A repo-wide guard test restricts who may import the low-level constructor and the test constructor; it covers this monorepo only.

## Overview

Open Mercato enforces tenant and organization isolation mostly at the route layer: a route resolves the caller's scope (`resolveFeatureCheckContext`, `resolveOrganizationScopeForRequest`), denies empty or invalid scopes (`requireResolvedTenantScope`, `resolveSingleOrganizationIdOrDeny`), then calls a service with plain optional ids. The service has no way to tell an unrestricted caller from one that forgot to scope, because both arrive as `undefined`.

This spec moves the decision into a value the service requires. Audience: platform and module developers who write custom (non-`makeCrudRoute`) read paths. Benefit: a missing or empty scope fails closed by construction, not by convention.

> **Market Reference**: Django's per-request tenant managers (`django-tenants`, `django-scopes`) make unscoped queries raise unless code explicitly enters `scopes_disabled()`; Rails' `acts_as_tenant` raises `ActsAsTenant::Errors::NoTenantSet` when `require_tenant` is on. **Adopted:** the explicit, named opt-out (`systemScope()` ≈ `scopes_disabled()`) and failing closed when scope is missing. **Rejected:** ambient/thread-local scope (Node request scoping is already handled by DI containers, and implicit global state hides which call sites are unrestricted) and ORM-global filters for now (about 150 non-test files under `packages/` import Kysely, which bypasses them; see Alternatives).

## Problem Statement

`ActionLogService.buildListQuery` (`packages/core/src/modules/audit_logs/services/actionLogService.ts:563-564`) adds predicates only when values are truthy:

```ts
if (parsed.tenantId) query = query.where('action_logs.tenant_id', '=', parsed.tenantId)
if (parsed.organizationId) query = query.where('action_logs.organization_id', '=', parsed.organizationId)
```

`AccessLogService.list` (`accessLogService.ts:440-446`) does the same for tenant. For organization, a truthy `organizationId` silently wins over `organizationIds`, and the service returns an empty page only when a caller passes `organizationIds: []` together with a falsy `organizationId`.

Evidence that the convention "routes deny first" keeps failing:

| Incident | Missing value | What leaked | Fixed by |
|---|---|---|---|
| #3817 / #3818 | `tenantId` (tenant-less principal with `view_tenant`) | Decrypted action logs of **every tenant** | Route guard `requireResolvedTenantScope` (spec 2026-07-28) |
| #10432 | `organizationId` (explicitly empty org scope with `view_tenant`) | Every organization's action logs incl. snapshots, list + CSV export | Route guard `resolveSingleOrganizationIdOrDeny` |
| `record_locks` follow-up | `organizationId` (null passed to `findLatestActionLogWithScopeFallback`) | Latest action log id + conflict data for a known resource id | Route guard, #10448; the service read was later replaced by a required-scope history API (#10592) |

The #6932 hardening (2026-10-07) recorded the intended invariant: "`organizationId: undefined` remains exclusive to unrestricted scope". Nothing enforces it. #10432 slipped through because those routes obtained the fallback indirectly (`resolveFeatureCheckContext().organizationId`), which the pattern-based audit did not match. The `access` route still carries the same gap today for the two empty-scope shapes in 📝 Delta D2.

## Proposed Solution

1. **`ReadScope` (shared).** A branded, discriminated union describing exactly what a caller may read, plus helpers that turn it into Kysely and MikroORM predicates. `none` compiles to a no-row predicate.
2. **One resolver (core/directory).** `resolveReadScope({ container, auth, request, requestedOrganizationId })` derives the scope from the same inputs routes use today. It applies today's "`?organizationId=` narrows only within the caller's visibility set" itself, because the finished `ReadScope` no longer holds that set. It reproduces the routes' current decisions except for the cases listed in 📝 Delta.
3. **Named system scope.** `systemScope({ tenantId })` and `systemScope.allTenants()` for workers, CLI and other code with no request principal: greppable and visible in review.
3a. **Record scope.** `recordReadScope({ tenantId, organizationId })` for a read that follows an already-authorized record (a document's history, a deal's stage log, a command's own scope). It can only produce `tenant T` + one organization, or `tenant T` + `all` when `organizationId` is explicitly `null`; a blank tenant or a blank organization id gives `none`.
4. **Scoped service methods.** New `listScoped(scope, filters)` / `countScoped(scope, filters)` where `filters` no longer accepts `tenantId` / `organizationId`. Old `list` / `count` stay, unchanged and `@deprecated`, for at least one minor version.
5. **Pilot only.** Migrate `audit_logs` (both services, three routes) and every in-repo caller of the deprecated `list` / `count`. The inventory of other services and removal of the deprecated methods are follow-ups.

### Design Decisions

| Decision | Rationale |
|---|---|
| Scope covers **tenant and organization** | Both fail-open paths exist in the same service (#3817 tenant, #10432 org). Covering one leaves the other class open. |
| `orgs` **excludes** tenant-level rows (`organization_id IS NULL`) | Matches today: `organization_id = X` and `$in` never match null, so scoped users already do not see them. Zero visible change. An explicit "tenant-level rows only" mode (asked for by #6337) is deliberately not expressible; the history API from #10592 has it for its own narrow use. |
| Branded type; constructors are `resolveReadScope`, `systemScope`, `recordReadScope`, `testScope` | A hand-written `{ kind: 'allTenants', organizations: { kind: 'all' } }` does not compile. The brand is a type-only `declare const … unique symbol`; `transaction-lifetime.ts` brands with a runtime `Symbol` for a similar purpose, which this type does not need. |
| Low-level constructor `unsafeCreateReadScope` exported from a separate file and allowlisted | `resolveReadScope` lives in `core`, the brand in `shared`, so one constructor must cross the package boundary. A repo-wide guard test restricts its importers. |
| Inside the services, the query builder takes the **unbranded** `ReadScopeData` | The deprecated `list` / `count` must turn their optional ids into `allTenants + some [X]`, `tenant T + some [X]` or `tenant T + all`, which `systemScope` cannot make. The builder is private, so nothing outside the class can pass it an unchecked value; the brand guards the public `listScoped` / `countScoped`. The allowlist stays at three files. |
| New `listScoped` method instead of changing `list` | Additive; existing callers, including third-party modules, keep working through the deprecation window. |
| Actor narrowing (`actorSubject`, `actorUserId`) stays a **filter**, not scope | It is a per-feature visibility rule (`view_self` vs `view_tenant`), not isolation; mixing them would bloat the type. Since #10788 it is evaluated against the organization read (see Resolver). |
| Resolver preserves current single-org narrowing (restricted user with no selection reads `allowedIds[0]`, per `resolveFeatureCheckOrganizationId`) | Widening to all allowed orgs would be a behavior change. It is tracked by #6337 and stays out of this spec. |
| `?organizationId=` narrowing happens **inside** `resolveReadScope`, against `scope.allowedIds` | The routes narrow against the visibility set (`allowedIds`), which can hold more orgs than the effective one. A `narrowReadScope(scope, id)` applied afterwards would see only `some [effectiveOrg]` and silently ignore valid requests (review finding M1). There is no separate `narrowReadScope`. |
| `allTenants` carries an `organizations` part too | A tenant-less superadmin with a selected or requested org is read today as `organization_id = X` with no tenant predicate. Without this, the resolver would widen that caller to every organization of every tenant. |
| The tenant predicate comes from `auth.tenantId`, as today | The routes pass `auth.tenantId`, not `scope.tenantId`. Keeping the same source avoids a second, untested way to pick the tenant. |
| An explicitly empty org scope is `none` on **all three** routes, including `access` | Since #10503 the dispatcher answers 403 for `allowedIds: []` before any route runs. `access` still has no guard for the shapes with `filterIds: []` and `allowedIds: null`, and reads one organization or the whole tenant. Preserving that would need a way to hand an organization scope to a caller whose scope is empty, which is the pattern this spec removes. Accepted as behavior change D2 with a 200 empty page; aligning with the 403 of `actions` is Follow-up 8. |
| Routes keep working when an app replaced or subclassed the audit-log service | An app may register its own `actionLogService` / `accessLogService` (`apps/docs/docs/framework/ioc/container.mdx`) without `listScoped`, or a subclass that overrides `list` (masking, extra filters) and inherits `listScoped`. Calling the inherited `listScoped` would skip that override with no error. Every migrated consumer of the overridable DI services calls through a compatibility bridge that falls back to the deprecated `list` in both cases, mapping the `ReadScope` onto its ids and answering `none` with an empty page itself; it logs one warning per process. The bridge is removed with `list`. |
| In-repo callers of `list` migrate in the pilot; no caller-list guard test | Migrating the callers (customers, warranty_claims, and `listByCorrelationKeys` for agent_orchestrator; sales once its scope decision is settled, Follow-up 5) leaves no in-repo caller except the DI bridge, so a guard that blocks new callers would only add CI time. New callers after that are handled by the `@deprecated` strike-through and the removal in 0.13.0 or later. |
| `recordReadScope` for reads scoped by a loaded record | Those callers take tenant and organization from a record they already authorized, not from the request. `resolveReadScope` would compute the organization differently and change their behavior, and `systemScope` reads every organization and is banned under `api/`. `recordReadScope` keeps each caller's predicates 1:1 and cannot widen to `allTenants`. |
| Type named `ReadScope` | `OrganizationScope` already has two meanings (`shared/lib/auth/principal-service.ts:78`, re-exported by `core/directory`, and `shared/lib/search/availability.ts:4`); a third would confuse. |

### Alternatives Considered

| Alternative | Why Rejected |
|---|---|
| Keep the route-level convention and audit harder | Three incidents show audits miss indirect forms; it keeps safety dependent on memory. |
| Make `tenantId` / `organizationId` required strings on `list` | Cannot express "all organizations" or "all tenants" without a sentinel; superadmin and workers would break or invent magic values. |
| MikroORM global filters | About 150 non-test files under `packages/` import Kysely (count on `main` @ `4a0659af46`), which bypasses ORM filters. |
| Postgres row-level security | Enterprise RLS now exists (#9424, `.ai/specs/enterprise/2026-11-12-row-level-security.md`): opt-in, enterprise-only, enforces the **tenant** boundary per pooled connection and keeps application organization filters. It is defense in depth below this spec, not a replacement: OSS installs do not have it, it does not cover organization isolation (#10432 was an organization leak), and the superadmin / system reads this spec names explicitly would need its separate privileged execution boundary. `ReadScope` stays the application-level contract in both editions. |
| Plain (unbranded) union + review | Anyone can write a literal to silence a 403 — the same convention problem in a new shape. |
| Change `list` in place (breaking) | Violates the deprecation protocol; in-repo and third-party callers break in one release. |
| No DI bridge, `UPGRADE_NOTES.md` note only | An app with its own service implementation breaks at runtime on upgrade. The bridge costs a few lines per route and disappears with `list`. |

## User Stories / Use Cases

- **A module developer** writes a custom list route and **cannot call the audit-log service without a scope**, so they cannot accidentally ship a tenant-wide read.
- **A worker author** needs a tenant-wide read and **writes `systemScope({ tenantId })`**, which reviewers see and can question.
- **A security reviewer** **greps for `systemScope` / `unsafeCreateReadScope`** to list every unrestricted read path, instead of auditing every call site.
- **A restricted employee** with an emptied organization visibility list **gets no rows** (or the 403 a route already documents), whatever route they hit, without each route needing its own guard.

## Architecture

```mermaid
flowchart LR
  R[Route handler] -->|auth, request| RS["resolveReadScope (core/directory, NEW)"]
  RS -->|reuses| FCC["resolveFeatureCheckContext (existing)"]
  RS --> S[ReadScope brand, shared NEW]
  W[Worker / CLI] --> SYS["systemScope() (shared, NEW)"]
  SYS --> S
  S --> BR["listWithReadScope bridge (audit_logs, NEW, temporary)"]
  BR --> LS["ActionLogService.listScoped / AccessLogService.listScoped (NEW)"]
  BR -.service without listScoped.-> OLD
  LS --> AP["applyReadScope* helpers (shared, NEW)"]
  AP --> DB[(Postgres)]
  OLD["list / count (existing, @deprecated)"] --> AP
```

Takeaway: the scope decision is made once (resolver or `systemScope`), carried as a value the compiler requires, and applied by one helper. The deprecated `list` / `count` keep their behavior but run on the same query builder.

### `ReadScope` shape (`packages/shared/src/lib/auth/readScope.ts`)

```ts
declare const readScopeBrand: unique symbol

export type ReadScopeData =
  | { kind: 'allTenants'; organizations: OrganizationReadScope }
  | { kind: 'tenant'; tenantId: string; organizations: OrganizationReadScope }
  | { kind: 'none' }

export type OrganizationReadScope =
  | { kind: 'all' }
  | { kind: 'some'; ids: readonly [string, ...string[]] }

export type ReadScope = ReadScopeData & { readonly [readScopeBrand]: true }
```

- An empty organization set is not representable as `some`; it normalizes to top-level `none`.
- `systemScope` has no production caller in the pilot (the three migrated routes all use the resolver); it ships with unit tests so follow-up migrations of workers and CLI can use it.
- `allTenants` + `some [X]` compiles to the organization predicate alone (no tenant predicate). Organization ids are UUIDs, so this reads one organization; it exists only to reproduce today's tenant-less superadmin read. `systemScope.allTenants()` always returns `allTenants` + `all`.
- Exported helpers: `systemScope({ tenantId })`, `systemScope.allTenants()`, `recordReadScope({ tenantId, organizationId })` (`organizationId: string | null`, a required key: `null` is an explicit tenant-wide read, a blank string gives `none`), `isNoneScope(scope)`, `applyReadScopeToKysely(query, scope, { tenantColumn, organizationColumn })`, `readScopeToMikroFilter(scope, { tenantField, organizationField })`. Both predicate helpers accept `ReadScopeData`, so a branded `ReadScope` and the services' internal unbranded data use the same code.
- `none` → Kysely `where(sql\`false\`)`, MikroORM `{ id: { $in: [] } }`. Callers may also short-circuit with `isNoneScope` to skip the query.
- The helpers always produce the WHERE predicate. The scope passed to `findWithDecryption` is not a filter and must not stand in for it (lesson `decryption-scope-argument-is-not-a-where-filter`).
- `readScope.ts` owns the brand and casts locally inside `systemScope`; it does not import the unsafe file, so there is no import cycle.
- `packages/shared/src/lib/auth/readScopeUnsafe.ts` exports `unsafeCreateReadScope(data)` (it imports the type from `readScope.ts`). It is a sibling file, not a `readScope/` directory: a `readScope/index.ts` would make the build rewriter turn `./readScope` into `./readScope/index.js`. Allowlisted importers: `core/directory/utils/readScope.ts` and `shared/lib/testing/readScope.ts` (`testScope`).
- `testScope` may be imported from test code only and is not re-exported from the `lib/testing/index.ts` barrel; the guard test enforces both (see Phase 1.3).
- Each new cross-package subpath gets an explicit entry in `packages/shared/package.json` `exports` (lesson `new-shared-deep-import-paths-should-get-explicit-export`): `./lib/auth/readScope`, `./lib/auth/readScopeUnsafe`, `./lib/testing/readScope`, `./lib/auth/superAdmin`.
- Malformed in-process data (missing `organizations`, `ids` that is not an array, an unknown `kind`) normalizes to `none` instead of throwing.

### Resolver (`packages/core/src/modules/directory/utils/readScope.ts`)

Code references in this section are to `main` @ `4a0659af46`, which includes #10432, #10503, #10629 and #10788.

```ts
export type ResolvedReadScope = {
  scope: ReadScope
  organizationId: string | null
  featureContext: FeatureCheckContext
}

export function deriveReadScope(input: {
  auth: AuthContext
  featureContext: FeatureCheckContext
  requestedOrganizationId?: string | null
}): ResolvedReadScope

export async function resolveReadScope(input: {
  container: AwilixContainer
  auth: AuthContext
  request: Request
  requestedOrganizationId?: string | null
}): Promise<ResolvedReadScope>
```

- `resolveReadScope` calls the existing `resolveFeatureCheckContext({ container, auth, request })` once, with the same `request` the route received and without `selectedId` or `requiredFeatures`, so it hits the request memo the dispatcher bound and adds no query. `deriveReadScope` is pure and synchronous, so the truth table is tested without a container.
- `organizationId` is the effective single organization (`O` below), or `null`. Routes keep using it where they use `organizationId` today: the `canViewTenant` check and the redaction context. None of the three routes returns it in the response body.
- `featureContext` is returned because the routes still need `scope.allowedIds` (`access` other-actor reads) and `scope` for `resolveSingleOrganizationIdOrDeny` on `actions` / `actions/export`.

**Actor visibility (outside `ReadScope`).** Since #10788 all three routes call `canViewTenantAuditLogs({ rbac, auth, organizationId: O, requestedOrganizationId: Q })` (`audit_logs/api/audit-logs/readScope.ts`) after the narrowing, so the organization checked is the organization read:

| `O` | `audit_logs.view_tenant` is checked against | Routes |
|---|---|---|
| `X` | Tenant `auth.tenantId`, organization `X` | All three, same rule |
| `null`, with a tenant (R7) | Tenant only, and the grant must not be limited to particular organizations (`resolveFeatureOrganizationAccess(...).unrestricted`) | All three, same rule |
| `null`, no tenant (R5) | The plain feature result | All three, same rule |
| `Q` honored but not a UUID | Not checked; `false` | All three, same rule |

The pilot passes `ResolvedReadScope.organizationId` into this helper unchanged. The pairing "check the organization you read" is the intended one (it is what #10788 fixed), and the characterization tests pin it.

**Inputs.** `V` = `featureContext.scope.allowedIds` (the visibility set after any feature narrowing; `null` means unrestricted). `E` = `featureContext.organizationId`. `resolveFeatureCheckOrganizationId` computes it **before** feature narrowing as `scope.selectedId`, else `auth.orgId` when the pre-narrowing `allowedIds` is `null` or contains it, else its first entry, else `null`; after narrowing it is recomputed only when it was `null` (`organizationScope.ts:661`). So `E` can lie outside the final `V`; rule R4b covers that. `Q` = `requestedOrganizationId`.

**Step 1: effective organization `O`.** Same expression as `actions/route.ts:218-223`, `actions/export/route.ts:153-158` and `access/route.ts:104-109`:

```ts
const O = Q && (V === null || V.includes(Q)) ? Q : E
```

| `V` | `E` | `Q` | `O` | Note |
|---|---|---|---|---|
| any | `E` | absent | `E` | No request, default org |
| `null` | `A` | `B` | `B` | Unrestricted caller switches org |
| `null` | `null` | `B` | `B` | Unrestricted caller, no default |
| `[A, B]` | `A` | `B` | `B` | Requested org inside visibility |
| `[A]` | `A` | `B` | `A` | Requested org outside visibility: ignored, no error (as today) |

**Step 2: scope.** Rules are evaluated in order; the first match wins.

| # | Caller state | Today: `actions`, `actions/export` | Today: `access` | `ReadScope` |
|---|---|---|---|---|
| R1 | No auth | 401 | 401 | `none` (routes answer 401 first) |
| R2 | `auth.tenantId` falsy, not superadmin | 403 (`requireResolvedTenantScope`) | 403 (same) | `none` |
| R3a | `scope.allowedIds` is `[]` (restricted caller who can see no organization, or a feature narrowing that approved none) | 403 from the API dispatcher before the route runs (#10503). The routes' own `resolveSingleOrganizationIdOrDeny` guard (#10432) stays as a second line | 403 from the API dispatcher (#10503) | `none` (no change over HTTP; live guard for in-process callers) |
| R3b | `scope.filterIds` is `[]` and `allowedIds` is `null` (D2a: unrestricted caller whose home org no longer exists; D2b: unrestricted caller with no home org and a malformed `om_selected_org` cookie) | 403 (same) | D2a: 200 with `tenant_id = T AND organization_id = O`, where `O` is the dead home org or an honored `Q`. D2b: 200 with `tenant_id = T` and **no organization predicate** | `none` (**changes `access`**, Delta D2) |
| R4a | `V` is an array, `O` is `null` (with or without a tenant) | Not reachable over HTTP since #10629; see note | Same | `tenant T` + `some V`, or `allTenants` + `some V` without a tenant (live guard for in-process callers) |
| R4b | `V` is an array and `O` is not in `V` | Not reachable over HTTP in the shapes tested (dispatcher answers 403) | Same | `none` (live guard for in-process callers) |
| R5 | `auth.tenantId` falsy, superadmin, `O` is `null` | All rows of all tenants | Same | `allTenants` + `all` |
| R6 | `auth.tenantId` falsy, superadmin, `O` = `X` | `organization_id = X`, no tenant predicate | Same | `allTenants` + `some [X]` |
| R7 | Tenant `T`, `V` is `null`, `O` is `null` | `tenant_id = T`, no org predicate | Same | `tenant T` + `all` |
| R8 | Tenant `T`, `O` = `X` | `tenant_id = T AND organization_id = X` | Same | `tenant T` + `some [X]` |

Notes on the rows:

- **R1 in the resolver is "no auth" only.** `actions` and `actions/export` also answer 401 when `resolveCanonicalAuthSubject(auth)` finds no canonical subject; `access` does not check that and proceeds. That 401 stays in the two routes, before the resolver runs; `deriveReadScope` does not apply it, so `access` keeps its behavior for such a principal.
- **R3a and R3b are one check** (`isExplicitlyEmptyOrganizationScope` from `shared/lib/auth/organizationScope.ts`), split here because only R3a is stopped before the route. The helper also returns `true` for `filterIds: []` with a non-empty `allowedIds`; that shape is `none` too (fail closed). #10503 made the dispatcher deny `allowedIds: []`; it does not look at `filterIds`. D2a arises when `resolveOrganizationScope` drops a home org that no longer resolves and the fallback set comes back empty (`organizationScope.ts:364-398`). D2b arises when the selection is malformed and nothing else fills the filter set (`organizationScope.ts:411`); its `E` is `null`, so `access` reads the whole tenant today. Both have `allowedIds: null`, so they reach `access`.
- **A superadmin with a stale organization cookie is not a third shape** (read, not run). A well-formed but dead id is dropped; the superadmin then falls back to the home organization (R8) or, with no home organization, gets `filterIds: null` (R7, which a superadmin already reads). A dead home organization is D2a; a malformed cookie is D2b.
- **"Not reachable" means "not reachable over HTTP".** `shared/lib/ai/api-operation-runner.ts:347` calls route handlers in-process without the dispatcher's empty-scope deny (#10503) or its feature narrowing (#10629). No AI tool targets the audit-log routes today, but R3a, R4a and R4b are live guards for any in-process caller and are tested as behavior.
- **R4 covers a restricted caller without a usable single organization.** `resolveOrganizationScope` only returns a `selectedId` inside the allowed set and `Q` is checked in Step 1, so a scope that comes straight from it has `O` inside `V`. The feature narrowing was the exception: it replaced `allowedIds` after `E` was computed, so an API key with no organization arrived with `V` = `[A]` and `O` = `null` and read the whole tenant. #10629 closed that by recomputing a null `E` from the narrowed scope, so that key now falls under R8. A non-null `E` is not recomputed and can still fall outside a narrowed `V`; the dispatcher stops the shapes tested. R4a returns `some V`, the organizations the caller's feature grant covers (under `allTenants` for a tenant-less superadmin whose grant is organization-restricted; R5 would otherwise give that restricted caller `all`) (what `access` already does for other-actor reads, `access/route.ts:121-123`), R4b returns `none`, and a restricted caller (`V` is an array) can never receive `all`.
- **R7 is narrower than "unrestricted caller with no selection".** `E` falls back to `auth.orgId`, so an unrestricted non-superadmin with a home org lands in R8 with their home org, even after choosing "All organizations". R7 is reached only when `scope.selectedId` and `auth.orgId` are both `null` and no `Q` is honored: a superadmin viewing all organizations (the org cookie override clears `auth.orgId`), or a principal with no home org.
- **R5 / R6**: a superadmin reaches the routes without a tenant as an interactive user whose `users.tenant_id` is null, as an API key with a null tenant, or through a trusted auth envelope; a blank tenant cookie is not applied. The tests cover the interactive user. "All rows" is still subject to the actor filters the routes add (`access` defaults to the caller's own rows).
- **R6**: `Q` is honored for an unrestricted caller without checking which tenant the org belongs to, as today. With a tenant (R8) a foreign org id matches no rows; without one (R6) it reads that org. Only a superadmin reaches R6.
- **R3 and R2 keep their 403 on the routes that return one today.** The services return empty results for `none`.
- **UUID validation stays.** An honored non-UUID organization id (a superadmin's `om_selected_org` cookie or `Q`) reaches the list schema, fails zod, and the routes answer 400. `listScoped` / `countScoped` validate the ids inside the scope with the same `z.string().uuid()` rule and raise a `ZodError` whose `details[].path` is still `tenantId` / `organizationId`, so the 400 body does not change. A non-UUID tenant id is used by the dispatcher's own queries before any route runs, so its 400 is probably not reachable end to end; the unit tests cover it at the service.

**Per-route result after migration.**

| Route | R2 | R3a | R3b (D2a, D2b) | R4a | R4b | R5–R8 |
|---|---|---|---|---|---|---|
| `actions`, `actions/export` | 403, unchanged | 403 from the dispatcher, unchanged | 403, unchanged | Rows of `allowedIds` only (in-process only) | 200 empty (in-process only) | Unchanged |
| `access` | 403, unchanged | 403 from the dispatcher, unchanged | 200 empty page (**changes**, D2) | Rows of `allowedIds` only (in-process only) | 200 empty (in-process only) | Unchanged |

### DI bridge (audit-log service layer)

`listActionLogsWithReadScope(service, scope, filters)` and `listAccessLogsWithReadScope(service, scope, filters)`:

- When the resolved service has `listScoped` and does not override `list` without also overriding `listScoped`, call `listScoped`. The override check compares the instance's methods with `ActionLogService.prototype` / `AccessLogService.prototype`: `service.list !== Base.prototype.list && service.listScoped === Base.prototype.listScoped` means a subclass customized only the deprecated method, and the bridge uses the fallback below so that customization keeps running.
- For action logs, a `count` override with inherited `listScoped` also triggers the legacy fallback, so pagination totals still use the override. An explicit `listScoped` override owns its scoped pagination.
- Otherwise: `none` returns an empty page without calling the service. `tenant T + some [X]` / `allTenants + some [X]` / `tenant T + all` / `allTenants + all` map onto `tenantId` / `organizationId` and call the deprecated `list`. `some` with several ids maps to `organizationIds` on the access log and to an empty page on the action log, whose `list` cannot express it (only R4a produces it, in-process only). The first fallback per process logs one `warn` through `createLogger` naming the service key.
- Removed together with `list` / `count` (Follow-up 6).

### Commands & Events

None. Read-path only.

## Data Models

No schema, entity or migration changes.

## API Contracts

Same routes, query parameters and status codes as on `main` @ `4a0659af46`. One response body changes on the `access` route (📝 Delta D2). The contract changes are TypeScript:

| Surface | Change | BC class |
|---|---|---|
| `ActionLogService.listScoped(scope: ReadScope, filters: ActionLogScopedFilters)` | New | Additive |
| `ActionLogService.countScoped(scope, filters)` | New | Additive |
| `AccessLogService.listScoped(scope, filters: AccessLogScopedFilters)` | New | Additive |
| `ActionLogService.list` / `count`, `AccessLogService.list` | `@deprecated` (removal no earlier than 0.13.0), behavior unchanged | Deprecation |
| `ActionLogScopedFilters` = `Omit<z.input<typeof actionLogListQuerySchema>, 'tenantId' \| 'organizationId'>` (the schema `listScoped` parses; `page` / `pageSize` optional, as in `list` today). `actionLogListQuerySchema` moves from `services/actionLogService.ts` (module-private today) to `data/validators.ts`, which exports both types. `AccessLogScopedFilters` = `Omit<z.input<typeof accessLogListSchema>, 'tenantId' \| 'organizationId' \| 'organizationIds'>` | New exported types | Additive |
| `@open-mercato/shared/lib/auth/readScope` (incl. `recordReadScope`), `/lib/auth/readScopeUnsafe`, `/lib/testing/readScope`, `/lib/auth/superAdmin` | New import paths, each with an explicit `exports` entry | Additive |
| `@open-mercato/core/modules/directory/utils/readScope` (`resolveReadScope`, `deriveReadScope`, `ResolvedReadScope`) | New import path | Additive |
| `isSuperAdminAuth` exported from `@open-mercato/shared/lib/auth/superAdmin` and re-exported from `@open-mercato/shared/lib/auth/server` | Existing private function becomes an export (STABLE import paths from then on). It lives in a dependency-free leaf because several route test suites mock `lib/auth/server` as a whole | Additive |

DI keys `actionLogService` / `accessLogService` are unchanged. `actionLogHistoryService` (added by #10592, the same `ActionLogService` class, consumed by `record_locks` through the `ActionLogHistoryService` pick type) is unchanged too; the new methods appear on it but are not part of its pick type. Apps that replace either service keep working through the DI bridge.

## 📝 Delta

One observable HTTP behavior change, a tightening. Everything else is frozen by characterization tests.

| # | Route | Caller state | Today | After |
|---|---|---|---|---|
| D2a | `GET /api/audit_logs/audit-logs/access` | `filterIds: []` with `allowedIds: null`: unrestricted caller whose home org no longer exists | 200 with rows of the dead home org, or of any org named in `?organizationId=`, for self-reads and other-actor reads | 200 with an empty page (`items: []`, `total: 0`) |
| D2b | Same | `filterIds: []` with `allowedIds: null`: unrestricted caller with no home org and a malformed `om_selected_org` cookie (superadmin or not) | 200 with rows of **every organization of the tenant** (no organization predicate), or of an org named in `?organizationId=` | 200 with an empty page |

Why D2 is accepted instead of preserved: an explicitly empty scope means "this principal can see no organization" (#10432, lesson `empty-collection-scopes-need-an-explicit-semantic-predicate`). `actions` and `actions/export` already answer 403 for both shapes. Preserving it would need the resolver to hand an organization scope to a caller whose scope is empty. The status stays 200 so the route's documented contract does not change; aligning it with the 403 of `actions` is Follow-up 8.

**Compatibility treatment**, following the #10503 precedent (`BACKWARD_COMPATIBILITY.md` → "2026-11-27 — Staff and organization boundaries (#10503, #10543)"): a dated entry at the end of `BACKWARD_COMPATIBILITY.md` records the narrowed response for D2a / D2b, its classification (§7 API Route URLs, STABLE: same URL, parameters and status, fewer rows for a scope that should see none) and the migration path; `UPGRADE_NOTES.md` gets "Action for operators" (repair users whose home organization was deleted, or give them a live organization) and "Action for integrators" (an empty `access` page for such principals is expected) paragraphs.

### Closed on `main` before the pilot

Earlier revisions of this spec listed two more changes. Both were fixed on `main` by security PRs, so the pilot no longer changes anything for these callers. The ids are kept because the PR discussions use them.

| # | Caller state | Closed by | State on `main` now |
|---|---|---|---|
| D1 | `allowedIds: []` reading own rows on `access` (used to return the caller's rows from every organization of the tenant) | #10503, merged 2026-11-26 | The API dispatcher answers 403 for an empty `allowedIds` before any route runs (rule R3a). |
| D3 | API key with no organization whose audit-log features come from an organization-restricted role (used to read every action log of the tenant on `actions` / `actions/export`) | #10629, merged 2026-11-26 | The key arrives with the first approved organization as its effective org and reads that organization only (rule R8). `?organizationId=` selects another approved one. Regression tests: `audit_logs/api/__tests__/null-org-feature-scope.test.ts`. |

Phase 3 begins with characterization tests that freeze current route behavior (status codes and the service predicates for every reachable row of both resolver tables, plus the actor-visibility table) before the routes switch to `listScoped`. The same tests must pass after the switch, except D2a and D2b, which are written as pairs: the pre-switch expectation and the post-switch expectation, with the change made in the same commit as the route migration.

## Internationalization (i18n)

None. No user-facing strings; errors keep their existing messages.

## UI/UX

None.

## Migration & Backward Compatibility

- **Deprecation protocol** (`BACKWARD_COMPATIBILITY.md`): `list` / `count` keep working with identical behavior. Their `@deprecated` JSDoc names `listScoped` / `countScoped` and the target ("removal no earlier than 0.13.0", following the precedent in `UPGRADE_NOTES.md`). `UPGRADE_NOTES.md` lists them with a before/after snippet and the same target. Removal is Follow-up 6, gated on zero in-repo callers apart from the DI bridge, which is removed in the same change.
- **In-repo callers migrate in the pilot (Phase 3.6).** `customers/api/deals/[id]/route.ts:186` and `warranty_claims/lib/replacementOrderUndo.ts:28` read through the DI bridge with `recordReadScope({ tenantId, organizationId })`, passing the same tenant and organization as today. `ActionLogService.listByCorrelationKeys` keeps its signature and its "both ids required" guard: the base service uses the private scoped builder, and it keeps calling `this.list(...)` when `list` or `count` is overridden. `enterprise/agent_orchestrator/api/runs/[id]/actions/route.ts:136` therefore needs no change. `ActionLogService.count` has one caller, `list` itself. No caller-list guard test is added; new callers see the `@deprecated` strike-through.
- **`sales/api/document-history/route.ts` stays on the deprecated `list` (Follow-up 5).** The Phase 3.6 characterization (#11603) showed that `resolveReadScope` does not reproduce its predicates. The route reads `organizationId = scope.selectedId ?? auth.orgId` from the unnarrowed request scope, plus `tenantId = auth.tenantId`. (1) A restricted reader with visible organizations `[A, B]`, no selection and no home organization reads the whole tenant there, including organizations outside `[A, B]`; the resolver gives `some [A, B]`. (2) A reader whose home organization is outside the visible set reads that home organization there; the resolver gives `none`. `recordReadScope` does not fit either, because the route loads no record. Migrating changes behavior, so it needs its own decision. Until then the route and the DI bridge are the only in-repo callers of `list`.
- **Apps that replace the services in DI** keep working through the DI bridge and see one warning in the log; `UPGRADE_NOTES.md` tells them to add `listScoped` / `countScoped` before the removal.
- **Apps that subclass the services and override `list` / `count`** keep their override on migrated consumers: the bridge detects a legacy `list` or action-log `count` override with inherited `listScoped` and calls `list` (one warning per process). `UPGRADE_NOTES.md` tells them to move that logic to `listScoped` / `countScoped` before the removal. `listByCorrelationKeys` retains legacy dispatch for a `list` or `count` override through the compatibility window.
- **Third-party modules** see deprecation warnings only (TypeScript `@deprecated` strike-through), no runtime change.
- **D2** is a tightening with the compatibility treatment described in 📝 Delta.
- **Backports:** none. This is a forward-looking hardening; the route-level fixes (#10432 and earlier) are what release lines receive.

## Implementation Plan

### Phase 1: `ReadScope` primitives in shared — implemented in #11603
1. Add `packages/shared/src/lib/auth/readScope.ts` (types, `systemScope`, `isNoneScope`, `readScopeToMikroFilter`, `applyReadScopeToKysely`) and `readScopeUnsafe.ts`, plus the three explicit `exports` entries in `packages/shared/package.json`. Unit tests: every variant produces the expected predicate; `none` yields no rows; `// @ts-expect-error` on `const scope: ReadScope = { kind: 'allTenants', organizations: { kind: 'all' } }`.
2. Add `packages/shared/src/lib/testing/readScope.ts` with `testScope(data)`. Do not re-export it from `lib/testing/index.ts`.
3. Add the guard test `packages/core/src/__tests__/read-scope-constructors.test.ts` and register it in `REPO_WIDE_GUARDS` in `scripts/repo-wide-guards.mjs` (run unconditionally by CI through `yarn test:repo-wide-guards`; no `ci.yml` or root `package.json` change). It parses imports with the TypeScript AST like `legacy-mutation-guard-imports.test.ts`, scans `{apps,packages}/*/{src,server}/**` and the create-app template, excludes `node_modules`, `dist`, `.mercato`, and fails on any of:
   - `lib/auth/readScopeUnsafe` imported outside the two allowlisted files;
   - `lib/testing/readScope` imported from production code, or re-exported from any barrel. Test code is `__tests__/**`, `__integration__/**`, `__fixtures__/**`, `*.test.*`, `*.spec.*`, `packages/*/src/helpers/integration/**`, `packages/*/src/testing/**` and `jest.setup.*`;
   - `systemScope` imported by any file under an `api/` directory of a module (every route handler, not only `route.ts`). A request handler has a principal and must use the resolver.

   The test includes positive and negative fixtures for each rule. Checking `external/official-modules` is local-only, because CI does not check that submodule out.

### Phase 2: resolver in core/directory — implemented in #11603
1. Export `isSuperAdminAuth` from a new leaf `packages/shared/src/lib/auth/superAdmin.ts` (explicit `exports` entry), re-exported from `packages/shared/src/lib/auth/server.ts` where it was module-private. `audit_logs/api/audit-logs/readScope.ts` drops its private copy and imports it. `core/directory` imports nothing from `audit_logs`. `core/attachments/lib/access.ts:40` keeps its own exported `isSuperAdminAuth` in this pilot; Follow-up 4 merges the two.
2. Add `deriveReadScope` and `resolveReadScope` in `packages/core/src/modules/directory/utils/readScope.ts`, built on `resolveFeatureCheckContext`, `isExplicitlyEmptyOrganizationScope` and `isSuperAdminAuth`.
3. Table-driven unit test of `deriveReadScope`: every row of the Step 1 table (requested org inside and outside visibility, with `allowedIds` both `null` and an array), every rule R1–R8, and both D2 shapes. R3a, R4a and R4b are tested as live guards with hand-built contexts, including an `E` outside a narrowed `V`: `allowedIds: []` → `none`, restricted caller with no effective org → `some allowedIds`, effective org outside `allowedIds` → `none`.

### Phase 3: `audit_logs` pilot

Start after #11603 lands on the implementation base.
1. Characterization tests first: for the `actions`, `actions/export` and `access` routes, assert status, the service query and the `canViewTenant` result for every reachable row of the resolver tables and the actor-visibility table (extending `api/__tests__/{actions,export,access}.route.test.ts` and `view-tenant-read-organization.test.ts`). They must pass on the unchanged code. The `access` tests cover D2a and D2b for a self-read and an other-actor read; the R5/R6 tests use an interactive tenant-less superadmin. The existing `null-org-feature-scope.test.ts` (from #10629) must stay green unchanged through the migration. Exit gate: re-run this characterization suite after every rebase over #10593 or #5715, which touch the same files.
2. `ActionLogService`: move `actionLogListQuerySchema` to `data/validators.ts`. The scoped query builder takes `ReadScopeData` plus filters and applies `applyReadScopeToKysely`. `listScoped` / `countScoped` validate the scope ids, and the same scope reaches the entry and count queries. Deprecated `list` / `count` retain the legacy parsing and predicates. Deprecated `list` keeps calling `this.count(parsed)` so subclasses still control pagination totals. Test a subclass that overrides only `count`. Service unit tests for every scope kind, including `allTenants` + `some` and `none` returning no rows without decrypting anything.
3. `AccessLogService.listScoped`; same approach (`readScopeToMikroFilter`), keeping the `organizationIds` handling of `list` intact. It returns an empty page for `none` (`isNoneScope`) before building any query, so the result never depends on how the ORM treats an empty `$in`.
4. Add `recordReadScope` to `packages/shared/src/lib/auth/readScope.ts` with unit tests (both ids; explicit `null` organization; blank tenant or organization → `none`). Add the DI bridge in the audit-log service layer with unit tests: service with `listScoped`; service without it, each scope kind; a subclass that overrides `list` only (the bridge calls the override); an action-log subclass that overrides only `count` (legacy `list` uses that total); a subclass that overrides both (the bridge calls `listScoped`); one warning per process.
5. Migrate the three routes to `resolveReadScope({ ..., requestedOrganizationId })` + the bridge. Re-check the resolver tables against `main` first. Keep the canonical-subject 401, `requireResolvedTenantScope` and the #10432 403 responses on `actions` / `actions/export`. Characterization tests stay green; the D2 expectations flip in this commit. Non-UUID organization ids still produce 400 with the same body.
6. Migrate `customers/api/deals/[id]` and `warranty_claims/lib/replacementOrderUndo.ts` to `recordReadScope` through the DI bridge. Sales document history checks a feature against the resolved request organization and queries by the supplied resource id. It has no loaded record. Characterize the selected-organization and all-organizations paths, including history for a deleted source document. Use the existing request scope and feature decision to derive the same tenant and organization predicates. Confirm the resolver reproduces those predicates before migration. If it differs, settle how to represent the request scope before switching the route. Sales uses the same DI bridge. `listByCorrelationKeys` may use the private scoped builder for the base service, and preserves `this.list(...)` when `list` or `count` is overridden. Cover legacy-only replacements and subclass overrides through the migrated callers, including correlation history and pagination totals.
7. Extend `packages/core/src/modules/audit_logs/__integration__/TC-AUD-021.spec.ts`, which already creates a temporary home organization and soft-deletes it, with a D2a case (lesson `permission-sensitive-exports-need-live-api-coverage`). Add a user whose role has unrestricted organization visibility and `audit_logs.view_tenant`, with the temporary organization as home. Produce access-log rows in the owner organization with a CRUD list read (the `TC-AUD-020` pattern). Then call `access?organizationId=<owner org>&actorScope=all`: a control principal sees the rows; the D2a principal gets 200 with an empty page; `actions` and `actions/export` return 403. On the old code the D2a principal sees the rows, so the case fails before the change and passes after it. The Phase 3.1 characterization pair uses the same fixture shape. D2b stays covered by the route characterization tests until the fixtures can create a user with no home organization; the test says so.
8. Mark `list` / `count` `@deprecated` with the target version; add the `UPGRADE_NOTES.md` entry (deprecation, D2 with operator and integrator actions, DI replacement note, subclass-override note) and the dated `BACKWARD_COMPATIBILITY.md` entry; add the docs page `apps/docs/docs/framework/api/read-scope.mdx` with the rule "read services take a `ReadScope`", the resolver, `systemScope` and `recordReadScope`, and list it in `apps/docs/sidebars.ts` under `framework/api/*`. `packages/core/AGENTS.md` is not changed: its instruction chain is over budget and the ratchet in `scripts/check-agents-md-budget.mjs` rejects any growth.

**Pilot boundary.** "The pilot services fail closed" applies to `list` / `count` only. These `ActionLogService` reads keep an optional or truthiness-gated scope, or none at all, and are not touched: `latestUndoableForActor`, `latestUndoneForActor`, `latestUndoableForResource`, `findById`, `findByUndoToken`, and the optional tenant / organization filter in `backfillProjections` (`actionLogService.ts:1062-1063`, a CLI read-then-update loop, system-only). They belong to Follow-ups 2 (single-record loads) and 4 (inventory). The resource-history reads added by #10592 (`findLatestResourceHistory`, `findLatestActorHistory`, `findResourceHistoryById`) already require a tenant and an explicit `AuditHistoryOrganizationScope` (`exact` org or null, or `tenant-level-fallback` over listed / all non-null orgs) and return `null` for anything else; they are fail-closed today and stay as they are.

### File Manifest

| File | Action | Purpose |
|---|---|---|
| `packages/shared/src/lib/auth/readScope.ts` | Create | Types, system scope, predicate helpers |
| `packages/shared/src/lib/auth/readScopeUnsafe.ts` | Create | Allowlisted constructor |
| `packages/shared/src/lib/testing/readScope.ts` | Create | `testScope` for tests |
| `packages/shared/package.json` | Modify | Four explicit `exports` entries |
| `packages/shared/src/lib/auth/superAdmin.ts` | Create | `isSuperAdminAuth` leaf |
| `packages/core/src/__tests__/read-scope-constructors.test.ts` | Create | Constructor guard |
| `scripts/repo-wide-guards.mjs` | Modify | Register the constructor guard |
| `packages/core/src/modules/directory/utils/readScope.ts` | Create | `resolveReadScope`, `deriveReadScope` |
| `packages/shared/src/lib/auth/server.ts` | Modify | Re-export `isSuperAdminAuth` |
| `packages/core/src/modules/audit_logs/api/audit-logs/readScope.ts` | Modify | Shared `isSuperAdminAuth` |
| Audit-log service layer | Create | Shared DI compatibility bridge for all migrated consumers |
| `packages/core/src/modules/audit_logs/services/actionLogService.ts` | Modify | `listScoped`, `countScoped`, scope-based builder, deprecate `list`/`count` |
| `packages/core/src/modules/audit_logs/services/accessLogService.ts` | Modify | `listScoped`, deprecate `list` |
| `packages/core/src/modules/audit_logs/data/validators.ts` | Modify | `actionLogListQuerySchema` moved here; scoped filter types |
| `packages/core/src/modules/customers/api/deals/[id]/route.ts`, `packages/core/src/modules/warranty_claims/lib/replacementOrderUndo.ts` | Modify | Read through the DI bridge with `recordReadScope` |
| `packages/core/src/modules/audit_logs/api/audit-logs/{actions,actions/export,access}/route.ts` | Modify | Use resolver + bridge |
| `packages/core/src/modules/audit_logs/__integration__/TC-AUD-021.spec.ts` | Modify | D2a live API coverage |
| `apps/docs/docs/framework/api/read-scope.mdx` | Create | Developer rule and usage |
| `apps/docs/sidebars.ts` | Modify | List the docs page |
| `UPGRADE_NOTES.md` | Modify | Deprecation, D2, DI replacement and subclass-override notes |
| `BACKWARD_COMPATIBILITY.md` | Modify | Dated entry for D2 |
| `packages/shared/src/lib/auth/__tests__/readScope.test.ts` | Create | Predicate and brand tests |
| `packages/core/src/modules/directory/utils/__tests__/readScope.test.ts` | Create | Resolver truth table |
| `packages/core/src/modules/audit_logs/api/__tests__/{actions,export,access}.route.test.ts`, `view-tenant-read-organization.test.ts` | Modify | Characterization tests |
| `packages/core/src/modules/audit_logs/api/__tests__/readScope.bridge.test.ts` | Create | DI bridge |
| `packages/core/src/modules/audit_logs/services/__tests__/` | Modify/Create | `listScoped` / `countScoped` per scope kind |

### Testing Strategy

- Unit: shared helpers (predicates per variant, brand type test, `recordReadScope`), resolver truth table including live guards, service methods per scope kind, the DI bridge including subclass overrides, the constructor guard test with fixtures, and the migrated callers' existing tests.
- Characterization: route-level tests written before the switch and kept green after it, including the actor-visibility table.
- Integration: the D2a case added to `TC-AUD-021`; existing audit-log integration specs (`TC-AUD-002`, `TC-AUD-020`, `TC-AUD-022` and the rest) and the integration specs of the migrated callers stay green. Cross-route empty-scope coverage beyond this module belongs to the manifest-driven test spec (Follow-up 1).
- QA: the implementation PR keeps `needs-qa`; D2 changes API behavior, so it does not qualify for `skip-qa`.

## Risks & Impact Review

### Tenant & Data Isolation Risks

#### Resolver diverges from today's route logic
- **Scenario**: `resolveReadScope` maps a caller state differently than the routes did, widening or narrowing reads. The first draft of this spec did exactly that in three places (narrowing after the visibility set was lost, the `access` empty scope, the tenant-less superadmin with an org).
- **Severity**: High
- **Affected area**: The three audit-log routes, later every migrated route.
- **Mitigation**: Truth-table unit test (Phase 2) plus route characterization tests written before the switch (Phase 3.1), covering the narrowing table, R1–R8, both D2 shapes and the actor-visibility table. A restricted caller can never get `all`. #10503, #10629 and #10788 changed "Today" cells after this spec was first written; the tables were re-checked against `main` @ `4a0659af46`, and the implementer re-checks them again at the start of Phase 3.
- **Residual risk**: A state that is wrong for an unrestricted caller (`allowedIds: null`) cannot be caught by R4, because nothing bounds that caller's organization. Accepted; it equals today's behavior.

#### Other custom read routes may ignore the narrowed scope
- **Scenario**: A custom (non-`makeCrudRoute`) read route scopes by a single organization only when one is set and ignores `scope.filterIds`. #10629 closed the known cases. Three routes were suspected from reading and never proven either way: `sales/document-history`, the count on `search/embeddings`, and customers labels / dictionaries with `?organizationId=`. `makeCrudRoute` reads are not affected: the factory filters by `filterIds`.
- **Severity**: Medium
- **Affected area**: Custom read routes outside `audit_logs`.
- **Mitigation**: Out of scope here. Follow-up 4 (inventory) classifies them and moves the ones that need it to `ReadScope`.
- **Residual risk**: Unknown until the inventory is done.

#### Brand bypass through casts
- **Scenario**: Code writes `{ kind: 'allTenants', organizations: { kind: 'all' } } as unknown as ReadScope`, or imports `unsafeCreateReadScope` outside the allowlist.
- **Severity**: Medium
- **Affected area**: Any migrated service.
- **Mitigation**: Guard test for the unsafe import; `as unknown as ReadScope` is a visible code smell and greppable; reviewers check for it.
- **Residual risk**: A deliberate cast survives review. Accepted; it is no worse than today and far more visible.

#### Constructors reachable outside the guard
- **Scenario**: `@open-mercato/shared` resolves any subpath through its single-star `./*` export key (keys with more than one `*` are ignored by Node and TypeScript), so `lib/testing/readScope` and `lib/auth/readScopeUnsafe` resolve for any importer even with explicit entries. Production code calls `testScope`, a route calls `systemScope`, or a `lib/` helper called by a route calls `systemScope`, and gets an unrestricted scope that passes the type check.
- **Severity**: Medium
- **Affected area**: Any migrated service.
- **Mitigation**: The guard test fails on `testScope` in production code, on `systemScope` under module `api/` directories, and on the unsafe constructor outside the allowlist. `recordReadScope` is not restricted: it can only produce one tenant with one organization (or, with an explicit `null`, the whole tenant), never `allTenants`.
- **Residual risk**: The check is import-based and runs in this monorepo's CI only. A helper outside `api/` that uses `systemScope` on behalf of a route, an `api/` file that gets `systemScope` through a barrel or a `lib/` re-export (the guard checks direct imports only), a third-party module or a standalone app can still reach all three. Accepted; review and the follow-up inventory cover the first, and closing the export map is a contract change for a later spec.

#### `access` returns fewer rows for an empty organization scope (D2)
- **Scenario**: An unrestricted user whose home org was deleted, or who has no home org and a malformed organization cookie, opens the access log and sees nothing, where they used to see rows of the dead org, of an org named in `?organizationId=`, or of the whole tenant.
- **Severity**: Low
- **Affected area**: `GET /api/audit_logs/audit-logs/access`, empty-scope principals only.
- **Mitigation**: Intended; documented in 📝 Delta, `UPGRADE_NOTES.md` and a dated `BACKWARD_COMPATIBILITY.md` entry, covered by characterization pairs and the D2a case in `TC-AUD-021`.
- **Residual risk**: An integration relying on the old rows. Accepted; such a principal already gets 403 on the two action-log routes.

#### Deprecated `list` keeps the fail-open behavior
- **Scenario**: A new or third-party caller uses `list` during the deprecation window and forgets to deny an empty scope.
- **Severity**: Medium
- **Affected area**: Callers of the deprecated methods.
- **Mitigation**: `@deprecated` strike-through with a target version, `UPGRADE_NOTES.md`, no in-repo caller left after the pilot, removal in 0.13.0 or later; the manifest-driven test catches leaks on any path.
- **Residual risk**: Window lasts at least one minor release, and nothing in CI blocks a new in-repo caller before the removal. Accepted as the cost of the deprecation protocol.

#### Subclass override bypass
- **Scenario**: An app subclasses `ActionLogService` / `AccessLogService`, overrides `list` to mask fields or add a filter, and inherits `listScoped`. If the routes called the inherited `listScoped`, the override would stop applying with no error.
- **Severity**: Medium
- **Affected area**: Apps that subclass the audit-log services.
- **Mitigation**: The DI bridge detects a legacy `list` or action-log `count` override with inherited `listScoped` and keeps calling `list`, with one warning per process; a bridge unit test pins it; `UPGRADE_NOTES.md` tells subclass authors to move the logic before the removal. `listByCorrelationKeys` preserves legacy dispatch for overridden methods, with regression coverage.
- **Residual risk**: A subclass that overrides an internal method other than `list` / `count` is not detected. Accepted; those are private.

#### Migrated callers change predicates
- **Scenario**: Moving `sales`, `customers`, `warranty_claims` and `listByCorrelationKeys` to `listScoped` changes the tenant or organization predicate they send.
- **Severity**: Medium
- **Affected area**: Document history, deal stage transitions, warranty replacement-order undo, agent run actions.
- **Mitigation**: `recordReadScope` takes the exact ids each caller passes today, including `sales`' explicit `null` organization; their existing unit and integration tests stay green.
- **Residual risk**: Low.

### Migration & Deployment Risks

#### Public service contract churn
- **Scenario**: Third-party modules depend on `list` signatures, or an app replaced the service in DI.
- **Severity**: Low
- **Affected area**: External modules and apps using `actionLogService` / `accessLogService`.
- **Mitigation**: Additive methods only; the DI bridge keeps replaced services working; the follow-up removal follows the deprecation protocol.
- **Residual risk**: None beyond the planned removal.

#### Overlapping work
- **Scenario**: Open PRs touch the same files: #10593 (all three audit-log routes, canonical actor identity) and #5715 (`shared/lib/auth/server.ts`, `organizationScope.ts`). `.ai/specs/GDPR/2026-11-16-audit-snapshot-redaction.md` plans `actionLogService.stripForResources(scope: PrivacyScope, …)` with an optional `organizationId`, the fail-open shape this spec removes, on the same service.
- **Severity**: Low
- **Affected area**: Merge order and review.
- **Mitigation**: The implementer rebases on whichever merges first and re-runs the characterization tests. The GDPR spec's `PrivacyScope` is listed in Follow-up 4; when that spec is implemented it should take a `ReadScope` or a required organization.
- **Residual risk**: Merge conflicts only.

### Operational Risks

#### Query cost
- **Scenario**: `organization_id IN (...)` with many ids is slightly heavier than `=`.
- **Severity**: Low
- **Affected area**: Tenants with many organizations, once multi-org `some` scopes are used.
- **Mitigation**: The pilot keeps single-org narrowing (one id) everywhere except rule R4a, where the list is the caller's feature-approved organizations; existing indexes on `organization_id` apply. The resolver adds no query (it reuses the request-memoized feature context).
- **Residual risk**: Negligible.

### Data Integrity / Cascading Failures

Not applicable: read-only change, no writes, events or external calls.

## Follow-ups (out of scope, linked)

1. **Manifest-driven empty-scope test** — separate spec: run every `GET` route from the generated API manifest as an empty-scope principal and as an org-A principal; assert no org-B data. Catches leaks on paths this spec does not migrate.
2. **Single-record load scoping** (deferred Q2-b of the 2026-05-29 spec) — separate spec: `findOne({ id })` / `findOneWithDecryption` take a `ReadScope`.
3. **`record_locks`** — closed on `main`. #10448 denies lock routes on an empty organization scope, and #10592 removed `findLatestActionLogWithScopeFallback`: `record_locks` now reads history through `actionLogHistoryService` with a required `AuditHistoryOrganizationScope`, which never runs a query without a tenant and an organization predicate.
4. **Inventory of optional-scope services** — tracking issue, not filed yet: ledger of every service method under `packages/**` (and `external/official-modules/**` when present) whose tenant/organization predicate is optional or truthiness-gated, classified migrate / safe-by-construction / system-only, with one issue per module to migrate. It starts with the `ActionLogService` reads named under "Pilot boundary". It also covers direct readers of `action_logs` that bypass the service (`agent_orchestrator/api/audit/by-instigator/[humanUserId]/route.ts:123`), the planned `PrivacyScope` of the GDPR snapshot-redaction spec, the two `isSuperAdminAuth` helpers (shared and `attachments/lib/access.ts`), and whether `AuditHistoryOrganizationScope` (#10592) and `AiToolScope` (#11231) converge with `ReadScope`.
5. **Migrate `sales/api/document-history` and settle its scope** — not filed yet. The other callers were migrated in the pilot (#11603). Sales needs a decision first. Should a restricted reader with no selected or home organization read only its visible organizations, instead of the whole tenant as today? And should a reader whose home organization is outside its visible set read nothing? Both answers narrow what the route returns, so they need a `BACKWARD_COMPATIBILITY.md` entry. Only after that decision can the route switch to `resolveReadScope` through the DI bridge.
6. **Remove deprecated `list` / `count` and the DI bridge** — issue, not filed yet, milestone 0.13.0 or later, gated on no in-repo caller apart from the DI bridge, which goes in the same change; note it in `UPGRADE_NOTES.md`.
7. **Multi-org reads** (#6337) — once `some` scopes exist, restricted multi-org users could read all allowed orgs instead of `allowedIds[0]`; product decision, separate change. Its "tenant-level rows only" mode needs a decision on the `IS NULL` case first.
8. **Align `access` with `actions` for an empty organization scope** — low priority, not filed yet: answer 403 instead of an empty page for R3b on `access`. A status-code change on a STABLE route, so it needs its own deprecation notice.

Items 4, 6 and 8 have no issue numbers because none exist yet. File them when the pilot PR opens and replace "not filed yet" with the numbers.

## Final Compliance Report — 2026-12-03

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `packages/core/AGENTS.md`
- `packages/shared/AGENTS.md`
- `.ai/specs/AGENTS.md`
- `BACKWARD_COMPATIBILITY.md`: Deprecation Protocol, §2 Type Definitions, §3 Function Signatures, §4 Import Paths, §7 API Route URLs, §9 DI Service Names, and the dated entry "2026-11-27 — Staff and organization boundaries (#10503, #10543)" used as the D2 precedent
- `.ai/lessons.md`: `empty-collection-scopes-need-an-explicit-semantic-predicate`, `decryption-scope-argument-is-not-a-where-filter`, `new-shared-deep-import-paths-should-get-explicit-export`, `permission-sensitive-exports-need-live-api-coverage`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| root AGENTS.md | Never expose cross-tenant data / always filter by `organization_id` | Compliant | The purpose of the spec; `none` is no-row by construction |
| root AGENTS.md | Follow `BACKWARD_COMPATIBILITY.md` before touching contract surfaces | Compliant | §2 new exported types only; §3 `list` / `count` signatures unchanged, `@deprecated` with target version + DI bridge ≥1 minor, `UPGRADE_NOTES.md`; §4 new import paths with explicit `exports` entries and one new export; §7 routes, parameters and status codes unchanged, one narrowed `access` response (D2) with a dated entry; §9 DI names unchanged |
| root AGENTS.md | Preserve behavior unless a spec explicitly asks for a change | Compliant | D2a / D2b stated in 📝 Delta with their reason |
| root AGENTS.md | Integration coverage for every affected API path ships in the same change | Compliant | D2a case in `TC-AUD-021`; existing audit-log specs and the migrated callers' specs stay green |
| packages/core/AGENTS.md | No module depends on another module's internals | Compliant | `isSuperAdminAuth` moves to shared; `directory` does not import from `audit_logs` |
| root AGENTS.md | No `any`; derive types from zod | Compliant | Scoped filter types from `z.input` of the schema each method parses; `ReadScope` is a precise union |
| root AGENTS.md | Ask before changing public contracts / touching multiple modules | Compliant | Approved by the spec owner on 2026-12-03 ([comment](https://github.com/open-mercato/open-mercato/pull/10631#issuecomment-7389051299)), including the caller migrations in `sales`, `customers`, `warranty_claims` and the `listByCorrelationKeys` change |
| root AGENTS.md (instruction budget) | Over-budget `AGENTS.md` chains must not grow | Compliant | The new rule goes to `apps/docs/docs/framework/api/read-scope.mdx`; no `AGENTS.md` change |
| packages/shared/AGENTS.md | Shared has zero domain dependencies | Compliant | `ReadScope` and helpers are infrastructure; the resolver that reads directory scope lives in `core/directory` |
| packages/shared/AGENTS.md | Check for existing utilities before adding helpers | Compliant | Reuses `resolveFeatureCheckContext`, `isExplicitlyEmptyOrganizationScope` semantics; distinct name avoids the existing `OrganizationScope` collisions. Two narrower fail-closed scope types landed on `main` since the first draft and are left in place: `AuditHistoryOrganizationScope` (#10592, single-resource history) and `AiToolScope` with `denyAll` (#11231, `directory/utils/aiToolScope.ts`). Convergence is Follow-up 4 |
| packages/core/AGENTS.md | Use `findWithDecryption` for encrypted entities | Compliant | Unchanged; services keep their decryption paths |
| packages/core/AGENTS.md | API routes export `openApi` | Compliant | No route contract change |
| .ai/specs/AGENTS.md | Required sections and changelog | Compliant | All present |

### Internal Consistency Check

| Check | Status | Notes |
|---|---|---|
| Data models match API contracts | Pass | No data model change |
| API contracts match UI/UX section | Pass | No UI change; one response-body change (D2) listed in API Contracts and 📝 Delta |
| Risks cover all write operations | Pass | No writes |
| Resolver truth table matches Problem Statement incidents | Pass | #3817/#3818 → R2 `none`; #10432 → R3a `none` |
| Resolver tables match the routes on `main` @ `4a0659af46` | Pass | Re-read on 2026-12-03: the scope lines of the three routes and `resolveOrganizationScope` / `resolveFeatureCheckContext` behave as at `03fe07e365` (only line numbers moved; #10629's narrowing was extracted into `resolveFeatureScopedOrganizationIds` without a behavior change). #10788 changed only the actor-visibility check, now tabled separately. D2b and the superadmin stale-cookie case were derived by reading `organizationScope.ts`; the 2026-11-26 audit confirmed D2b with a probe |
| Every phase leaves the app working | Pass | Phases 1–2 (#11603) add code not yet called by routes; Phase 3 is behavior-preserving behind characterization tests, except D2 |
| Scope cohesion | Pass | Inventory, removal and the 403 alignment are Follow-ups; the caller migrations are in the pilot so the deprecated methods have no in-repo caller |

### Non-Compliant Items

None.

### Verdict

- **Phase 3 has prerequisites.** Land #11603 and verify the sales request-scope mapping in Step 6. The spec owner signed off on the earlier revision on 2026-12-03.

## Changelog

### 2026-11-23
- Initial specification. Decisions agreed with the requester: tenant and organization in one scope; `orgs` excludes tenant-level rows; branded type with allowlisted constructor; manifest-driven test and single-record loads as separate linked specs; pilot limited to `ActionLogService` + `AccessLogService`. Architect approved the direction.
- Applied fresh-context scope-cohesion review: moved the cross-repo inventory, other-module migrations and deprecated-method removal to Follow-ups; completed the File Manifest; noted `systemScope` has no production caller in the pilot.

### 2026-11-24
- Revised after a readiness audit of the first draft. Code references re-checked against `main` @ `a433fc7e8d`.
- M1: removed `narrowReadScope`. `resolveReadScope` takes `requestedOrganizationId` and narrows against `scope.allowedIds` before building the scope; added the narrowing table.
- M2: the `access` route never had the #10432 guard. An explicitly empty scope now gives an empty page there; recorded as Delta D1 (`allowedIds: []` self-read) and D2 (`filterIds: []` with unrestricted visibility) with a risk entry, and corrected the claim that all three routes return 403.
- M3: split the "whole tenant" row (it needs `selectedId` and `auth.orgId` both null); `allTenants` now carries an organization part so the tenant-less superadmin read stays `organization_id = X`; added rule R4 (restricted caller with a missing or out-of-visibility org gets `none`) as an implemented, tested rule.
- Fresh-context check of the tables against the code: added R3b / D2, the bound-feature-scope path behind R4 as open gate D3, the canonical-subject 401, and the rule that `listScoped` keeps the UUID validation that yields today's 400.
- m1: the CI check also restricts `testScope` to test files and `systemScope` out of API route files; the wildcard-export limit is a documented residual risk.
- m2: `isSuperAdminAuth` is exported from shared, so `core/directory` does not depend on `audit_logs`.
- m3: stated the pilot boundary and named the `ActionLogService` reads left out.
- n1 / n2: named the CI wiring (own step in the `lint` job); linked PR #10448 for `record_locks`, marked the unfiled follow-up issues as such, and cited the `BACKWARD_COMPATIBILITY.md` sections checked.

### 2026-11-24 (D3 settled)
- D3 is confirmed reachable on `main` @ `a433fc7e8d`, by a unit test that runs the real `RbacService`, the real scope resolution and the real route handlers (database data and log services mocked; not run against a live app). The principal is a regular API key with no organization, one role with unrestricted organization visibility and one organization-restricted role holding the audit-log features.
- Split R4. R4a (restricted caller, no effective org) now resolves to `tenant` + `some allowedIds` instead of `none`: the caller reads exactly the organizations its feature grant covers, which is what the `access` route already does for other-actor reads. R4b (effective org outside `allowedIds`) stays `none`; the shapes tested for it are stopped by the dispatcher with 403.
- D3 is now an accepted change, with the before / after per route. Phase 3.1 keeps the reproduction as a characterization pair.
- Noted that the cause is not specific to audit logs and that this pilot closes only its three routes.
- Linked the separate fix for the D3 principal (#10629) from the risk entry.

### 2026-11-25
- Added "Depends on merge order" to 📝 Delta: #10503 removes D1, #10629 (stacked on #10503) removes D3 as a change made by this pilot. The Delta table itself stays written against `main` @ `a433fc7e8d`, where neither is merged.
- Risk entry for the non-pilot routes now describes #10629 as it was opened upstream.

### 2026-11-26
- #10503 and #10629 are merged. Rewrote the spec for `main` @ `03fe07e365`: 📝 Delta is down to D2; D1 and D3 moved to "Closed on `main` before the pilot"; the "Depends on merge order" section is removed.
- Truth table: R3a is now a 403 from the dispatcher on all three routes; R4a is no longer reachable and stays as a guard; the API key with no organization falls under R8.
- Phase 2.3 and 3.1 updated: unreachable rules are tested with hand-built contexts, and the `null-org-feature-scope.test.ts` suite from #10629 must stay green through the migration.
- Risk entry for other custom read routes rewritten for the post-#10629 state; `record_locks` follow-up updated (#10448 merged). Line references re-checked.

### 2026-12-03
- Re-checked against `main` @ `4a0659af46` (36 commits since `03fe07e365` touched the audit-log, directory-scope, shared-auth or caller files). The resolver tables, R1–R8 and D2 are unchanged; only line references moved (routes, services, `organizationScope.ts`, `server.ts`, `principal-service.ts`).
- #10788 (`security(audit_logs): check view_tenant against the organization being read`): all three routes now evaluate `audit_logs.view_tenant` against the narrowed organization `O` through `canViewTenantAuditLogs`, and a read with no organization needs a grant that is not organization-restricted. Rewrote the Resolver bullet that said `actions` / `actions/export` check the pre-narrowing default; `ResolvedReadScope.organizationId` feeds that helper.
- #10592: `findLatestActionLogWithScopeFallback` is gone; `record_locks` reads through the new `actionLogHistoryService` DI key with a required `AuditHistoryOrganizationScope`. Follow-up 3 marked closed; the history methods are listed under "Pilot boundary" as already fail-closed; the DI note mentions the new key.
- Added `listByCorrelationKeys` (agent_orchestrator caller) to the caller list and Follow-up 5, and replaced the wrong "related-entries query" reference with `backfillProjections`.
- #9424 (enterprise RLS, tenant-only, opt-in) split the RLS row in Alternatives: it is defense in depth below this spec, not a replacement. Kysely file count refreshed.
- Noted the two narrower fail-closed scope types now on `main` (`AuditHistoryOrganizationScope`, `AiToolScope`) in the compliance matrix; convergence goes to Follow-up 4.
- Not addressed in this revision: the open readiness-audit findings on this PR (Phase 3.2 allowlist, `AGENTS.md` budget, D2 integration test and widened shapes, CI wiring, shared exports, DI overrides, filter input types, approvals evidence). Superseded: addressed by the "audit revision" entry below and the 2026-12-03 decision entry.

### 2026-12-03 (audit revision)
- Revised against every finding of the 2026-11-26 readiness audit on this PR. Decisions taken with the requester: the services' private query builder takes unbranded `ReadScopeData`; the developer rule goes to a docs page, not `packages/core/AGENTS.md`; D2 stays a 200 empty page (403 alignment is Follow-up 8); apps that replace the services in DI get a bridge plus an `UPGRADE_NOTES.md` note.
- Blockers: actor-visibility table added (all routes check the organization read since #10788); Phase 3.2 rewritten around the unbranded builder, with `list` routed to a private count so the scope reaches both queries; no `AGENTS.md` edit (docs page instead); D2 split into D2a / D2b (no home org + malformed cookie reads the whole tenant today), with a dated `BACKWARD_COMPATIBILITY.md` entry, operator / integrator notes and integration test `TC-AUD-023`; `listByCorrelationKeys` and its enterprise caller added.
- Should-fix: R1 is "no auth" only; "not reachable" reworded as "not reachable over HTTP" with in-process callers (`shared/lib/ai/api-operation-runner.ts:347`); `E` definition corrected; the CI script became a repo-wide guard test with fixtures, all `api/` handlers, corrected test-code patterns and no `ci.yml` change; explicit `exports` entries and a corrected wildcard-export risk; removal target 0.13.0; DI bridge; filter types from `z.input` of the parsed schema; #6337 `IS NULL` mode left out deliberately; overlapping #10593, #5715 and the GDPR `PrivacyScope` recorded (#10480 has merged).
- Minor: tenant-less interactive superadmin; UUID 400 path and body; no `organizationId` in response bodies; type-only brand and the `@ts-expect-error` literal; `readScopeUnsafe.ts` sibling file instead of a `readScope/` directory; two `OrganizationScope` meanings; the `attachments` `isSuperAdminAuth` duplicate; `AccessLogService` organization precedence; request-memo condition for "no new queries"; relation to the 2026-07-28 follow-up; stale "#10432 → R3", "Delta rows" and §7 row.
- Added a caller-list guard test so no new in-repo caller of the deprecated methods can appear before removal. Section renamed to "Migration & Backward Compatibility".

### 2026-12-03 (readiness audit decisions, Phases 1–2 implemented)
- Approved by the spec owner ([comment](https://github.com/open-mercato/open-mercato/pull/10631#issuecomment-7389051299)). Removed the agent self-review block dated 2026-11-26, which predated two readiness audits.
- Phases 1–2 implemented in #11603. Changes found during implementation: `isSuperAdminAuth` lives in a leaf `lib/auth/superAdmin.ts` (4th `exports` entry); R4a also covers a tenant-less superadmin with an organization-restricted grant (`allTenants` + `some V`), because R5 would otherwise give a restricted caller `all`; `isExplicitlyEmptyOrganizationScope` also covers `filterIds: []` with a non-empty `allowedIds`; malformed in-process scope data normalizes to `none`.
- Subclass overrides: the DI bridge falls back to `list` when a service overrides `list` but not `listScoped`; `UPGRADE_NOTES.md` note, risk entry and bridge tests added.
- Deprecated callers: the caller-list guard test is dropped. Phase 3 migrates every in-repo caller, using the new `recordReadScope`; `listByCorrelationKeys` uses the private scoped builder. Follow-up 5 is folded into the pilot; Follow-up 6's gate reworded.
- D2 integration coverage: the planned `TC-AUD-023` is replaced by a D2a case in `TC-AUD-021` that reads the owner organization through `?organizationId=`, so it fails on the old code.
- Smaller items: `actionLogListQuerySchema` moves to `data/validators.ts`; `AccessLogService.listScoped` short-circuits `none`; `sidebars.ts` entry for the docs page; characterization suite re-run after each rebase over #10593 / #5715; guard limitation for re-exported `systemScope` recorded. The `organizationScope.ts:661` reference was re-checked and is correct.

### Follow-up review of PR #10631
- Clarified the Phase 3 dependency and sales request-scope precondition. Extended the DI compatibility requirement to all migrated consumers and preserved legacy subclass dispatch through the deprecation window.

### 2026-12-03 (Phase 3 outcome, #11603)
- Sales document history did not pass its precondition: the resolver does not reproduce its predicates (it reads the whole tenant for a restricted reader with no selected or home organization). It stays on the deprecated `list`; Migration & BC, the File Manifest and Follow-up 5 now say so.
