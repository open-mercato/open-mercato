# Database Usage — Maintenance API and MCP Access

Extends: .ai/specs/enterprise/2026-11-30-enterprise-database-usage.md

## 📝 TLDR

Installation operators who automate maintenance (scripts, CI health checks, Claude Code / OpenCode via MCP) cannot read the Enterprise Database Usage data today: every `/api/database_usage/*` route rejects API keys by design, and the module publishes no MCP tools. This spec proposes an opt-in, fail-closed machine-access path: a new `database_usage.automation` feature that, together with the existing `view`/`refresh` features, lets an API key **bound to a live installation superadmin** call the existing three endpoints, plus three read-only MCP tools (`database_usage.get_summary`, `database_usage.list_entities`, `database_usage.get_entity`) that reuse the same snapshot service and authorization helper. Interactive browser behaviour, tenant-admin denial and the no-store/read-only guarantees are unchanged.

Dependency: builds on PR #11260 (module `database_usage`, merged to `main` on 2026-12-02). No code from this spec exists before that merge.

## Resolved assumptions (autonomous defaults)

| Question | Applied default | Why | Confirmation |
| --- | --- | --- | --- |
| Q1. Which principal may use machine access? | Only an API key that resolves to a bound human user (`sessionUserId` for session keys, `createdBy` for regular keys) who passes `isLiveInstallationSuperAdmin`, whose key is not organization-restricted and belongs to that user's tenant. Unbound machine keys, portal and impersonated principals stay denied. | Keeps the parent spec's authority anchor (a live installation superadmin) while enabling automation; revoking the user or demoting them revokes the key. | Reversible |
| Q2. New dedicated feature or reuse `database_usage.view`? | New `database_usage.automation` (dependsOn `view`), required **in addition** to `view`/`refresh` for every non-interactive call (API key and MCP). Granted to no role by default; no `setup.ts`. | Existing superadmin role grants (and `*` wildcards) must not silently open machine access to cross-tenant data. Explicit wildcard grants still match per platform RBAC semantics — documented. | Reversible |
| Q3. May API keys call `POST /refresh`? | Yes, with `database_usage.refresh` + `database_usage.automation`. Existing 60 s cooldown, coalescing and `refresh_disabled` apply unchanged. | Operators need "refresh then read" in scheduled checks; the collector is already bounded and coalesced. | Reversible |
| Q4. Should MCP expose refresh? | No. MCP tools are read-only (`isMutation: false`) and never call `refresh()`; they serve the cached snapshot (a cold cache still performs the normal bounded collection, exactly like the UI). | Read-only tools pass every MCP mutation mode (`deny`/`approval`) without pending-action plumbing; refresh stays an explicit HTTP action. | Reversible |
| Q5. New API parameters (sort/order, compact view)? | None. `metric` already defines ranking order; MCP tools compact responses in-process. | Least new public surface; the overview contract stays as shipped. | Reversible |
| Q6. Dedicated rate limiter for machine callers? | None in this spec. Reads are served from the snapshot cache; refresh is cooldown-limited per installation; MCP calls already pass the ai_assistant agent-tool rate limit. | Avoids new env knobs; revisit with real traffic. | Reversible |
| Q7. Split API-key access and MCP tools into two specs? | One spec, two phases. Phase 1 (API-key authorization) ships alone; Phase 2 (MCP) depends on Phase 1's helper. | MCP tools cannot be authorized without the Phase 1 principal rules; separate specs would duplicate the security design. | Reversible |
| Q8. Should HTTP routes accept an organization-carrying key (incl. a chat session key whose session has a selected organization)? | **No — strict.** Any API key with an organization is denied 403 on `/api/database_usage/*`, so Code Mode `execute` and direct HTTP calls from a chat session with a selected organization are refused. The MCP read tools still ignore the session's selected organization. | Machine access to cross-tenant installation metrics must not be granted through an organization-scoped credential. | **Confirmed by the user (2026-12-02): keep strict.** |

## 📝 Problem Statement

- `lib/authorization.ts → authorizeDatabaseUsagePrincipal` returns 403 for any principal where `isNonInteractiveOrDelegatedPrincipal(auth)` is true (API key, portal, impersonation). Automation therefore has no path to the data short of scraping a browser session.
- The ai_assistant MCP servers expose typed module tools, Code Mode `execute` included; Code Mode calls to `/api/database_usage/*` also fail because they run as an API key. There is no `database_usage` tool pack.
- Parent spec US-4 explicitly listed "API keys … receive no metrics". This spec MODIFIES that requirement for a narrowly bounded key class (see Delta). The data is installation-wide and cross-tenant, so the authority anchor must remain a live installation superadmin.

## 📝 Proposed Solution

1. **ACL** — add `database_usage.automation` to `acl.ts` (`dependsOn: ['database_usage.view']`). No `setup.ts`, no `defaultRoleFeatures`.
2. **Authorization** — extend `authorizeDatabaseUsagePrincipal` (no fork) with a delegated-key branch:
   - interactive principals: unchanged path (`isLiveInstallationSuperAdmin` + `rbac.userHasAllFeatures(user, required)`), `automation` NOT required;
   - API-key principals (`auth.isApiKey` / `keyId`): reject portal/impersonation markers; require `auth.userId` (bound user), `auth.orgId == null` (no org restriction), `auth.tenantId` equal to the bound user's tenant; synthesize an interactive principal `{ sub: userId, tenantId }` for `isLiveInstallationSuperAdmin`; then require `required ∪ ['database_usage.automation']` on **both** `rbac.userHasAllFeatures('api_key:<keyId>', …, { tenantId, organizationId: null })` and `rbac.userHasAllFeatures(userId, …)`;
   - everything else (unbound key, customer, impersonated session, missing tenant) → 403.
   - Result gains `principalKind: 'interactive' | 'api_key'` (additive) for logging.
3. **MCP tools** — `ai-tools.ts` with three `defineAiTool` read tools. Each handler builds an `AuthContext`-equivalent from `McpToolContext` (`apiKeyId`, `requesterUserId ?? userId`, `tenantId`, `organizationId`) and calls a new exported `authorizeDatabaseUsageToolContext(ctx, features)` that delegates to `authorizeDatabaseUsagePrincipal`. A context without `apiKeyId` and without a resolvable user is denied (fail closed) — this covers `mcp:dev` (single key, key context), `mcp:serve-http` (session-bound key per call; `sessionUserId` is the chatting user) and stdio (`OPEN_MERCATO_API_KEY` or `--tenant/--user`; the latter is an interactive-style user context and is checked via the interactive branch plus `automation`).
4. **Audit** — MCP calls are already audited by `recordMcpToolCall` (argument names only). API-key HTTP calls log `logger.info('database_usage machine access', { keyId, route, status })` — never the secret, never tenant data.

Alternatives rejected: (a) granting machine access through `database_usage.view` alone — silently widens existing superadmin keys; (b) unbound machine keys with a superadmin role — no live human authority anchor, contradicts the parent spec's "do not infer authority from role name"; (c) MCP via Code Mode only — Code Mode `execute` requires an explicit direct mutation mode and gives no typed, bounded output.

## 📝 Delta

### Capability: enterprise-database-usage

#### MODIFIED Requirement: Access and failure states (parent US-4)

Tenant admins, portal users, impersonated sessions and **unbound or organization-restricted API keys** receive no metrics. An API key bound to a live installation superadmin MAY read metrics when both the key and the bound user hold the required features plus `database_usage.automation`.

- WHEN an API key created by a live installation superadmin, holding `database_usage.view` + `database_usage.automation`, calls `GET /api/database_usage/overview` THEN the response is 200 with `Cache-Control: private, no-store`.
- WHEN the same key lacks `database_usage.automation` THEN the response is 403.
- WHEN the key's bound user is a tenant admin (not an installation superadmin) THEN the response is 403 regardless of key features.
- WHEN the key is organization-restricted or has no bound user THEN the response is 403. This includes a chat session key whose session has a selected organization (user decision Q8: strict).
- WHEN the bound user is suspended, deleted or demoted after key creation THEN the next call is 403.

Frozen by: `packages/enterprise/src/modules/database_usage/lib/__tests__/authorization.test.ts` (existing API-key-denied cases become the "without automation" cases), `__integration__/TC-DBUSAGE-001.spec.ts`.

#### ADDED Requirement: Machine refresh

- WHEN a qualifying API key with `database_usage.refresh` + `database_usage.automation` calls `POST /api/database_usage/refresh` twice within the cooldown THEN the second call returns 429 with `Retry-After`.

#### ADDED Requirement: Read-only MCP tools

- WHEN an MCP caller whose ACL lacks `database_usage.automation` lists tools THEN no `database_usage.*` tool is listed.
- WHEN a listed `database_usage.*` tool is called by a principal that fails installation-superadmin authorization THEN it returns `{ error, code: 'FORBIDDEN' }` and reads no snapshot.
- WHEN `database_usage.list_entities` is called with `pageSize > 100` THEN input validation rejects it.
- WHEN any `database_usage.*` tool runs THEN it never calls `databaseUsageService.refresh()`.

## 📝 Architecture

```mermaid
flowchart LR
  K[API key / MCP session key<br/>existing] --> A[authorizeDatabaseUsagePrincipal<br/>extended]
  B[Browser session<br/>existing] --> A
  T[ai-tools.ts tools<br/>new] --> A
  R[/api/database_usage/* routes<br/>existing/] --> A
  A --> S[databaseUsageService<br/>existing]
```

Takeaway: every entry point converges on one authorization helper and one snapshot service; no query logic is duplicated.

- Module: `packages/enterprise/src/modules/database_usage` only. Cross-package imports: `@open-mercato/ai-assistant` (`defineAiTool`, `McpToolContext` types) — already a dependency of `@open-mercato/enterprise` (`agent_orchestrator/ai-tools.ts`).
- Generated: `yarn generate` picks up `ai-tools.ts` into `ai-tools.generated.ts`.
- No DB schema, no events, no UI changes.

## 📝 API Contracts

Existing routes keep their paths, query/body schemas and response shapes. Changes:

| Route | Interactive | API key (new) |
| --- | --- | --- |
| `GET /api/database_usage/overview` | `view` | `view` + `automation` |
| `GET /api/database_usage/entities/{id}` | `view` | `view` + `automation` |
| `POST /api/database_usage/refresh` | `refresh` | `refresh` + `automation` |

Route `metadata.requireFeatures` stays as-is (the extra `automation` check lives in the helper because it applies only to non-interactive principals). OpenAPI descriptions gain one sentence on machine access and the 403 conditions.

### MCP tools

| Tool | Input (zod) | Output (bounded) |
| --- | --- | --- |
| `database_usage.get_summary` | `{}` | `collectedAt, freshness, ageSeconds, databaseBytes, trackedBytes, trackedEstimatedRows, trackedEstimateQuality, coverage, modules[]` (no treemap) |
| `database_usage.list_entities` | `{ metric?: 'size'\|'records', q?: string≤120, module?: string≤80, page?: 1..10000, pageSize?: 1..100 (default 25) }` | `collectedAt, freshness, pagination, items[]: { id, moduleId, entityName, displayLabel, qualifiedName, totalBytes, tableBytes, indexBytes, estimatedRows, estimateQuality, sharePercent, missingRelation }` |
| `database_usage.get_entity` | `{ id: ent_<24hex> }` | the existing entity-detail DTO (`entity`, `retention`, `coverage`, freshness) or `{ error, code: 'NOT_FOUND' }` |

All: `moduleId: 'database_usage'`, `requiredFeatures: ['database_usage.view', 'database_usage.automation']`, `isMutation: false`. Service errors map to `{ error, code: 'UNAVAILABLE' }` (sanitized, mirrors HTTP 503 copy). Byte counts stay decimal strings (bigint-safe).

## 📝 UI/UX

None. The settings page is unchanged. API-key creation uses the existing Settings → Auth → API Keys flow with a role that carries the features; documented in the docs page.

## 📝 Edge Cases & Failure Scenarios

- **Wildcard roles** — a key role with `*` or `database_usage.*` satisfies `automation` (platform wildcard semantics). Documented as a warning: prefer explicit grants on a dedicated maintenance role.
- **`mcp:dev` startup filtering** — tools are filtered by the key ACL once at startup; per-call handler authorization still runs, so a later revocation denies calls even if the tool is listed.
- **Session-bound keys** (`mcp:serve-http`) — `sessionUserId` = chatting user; non-superadmin chat users are denied by the handler even if a wildcard role lists the tool.
- **Stdio `--tenant/--user` without key** — context has `userId` and no `apiKeyId`; treated as interactive user + `automation` required (tool `requiredFeatures` already enforce it).
- **Cold cache from MCP** — first call may run the bounded collector (2 s statement timeout, 2,000 relation cap); failure → `UNAVAILABLE`, no retry loop.
- **Flag off** (`OM_ENABLE_ENTERPRISE_MODULES` false) — HTTP 404 as today; MCP tools return `{ code: 'NOT_FOUND' }` (module disabled), and the generated registry only includes enabled modules anyway.
- **Transient DB errors in authorization** — existing behaviour: logged, telemetry reported, 403.

## 📝 Risks & Impact Review

- **Security (High impact, low likelihood)**: this widens the principal set for cross-tenant aggregates. Mitigations: fail-closed new feature not granted anywhere, dual ACL check (key + bound user), live superadmin check per call, org-restricted keys rejected, no-store headers, audit logging. Rollback: remove `automation` grants (immediate) or revert the helper branch.
- **Backward compatibility**: additive feature id (`BACKWARD_COMPATIBILITY.md` ACL feature ids — additive), additive MCP tool names, unchanged routes/response schemas. Behaviour change only for API keys that are explicitly granted the new feature. Existing tests asserting "API key → 403" are updated to "API key without automation → 403".
- **Cost**: no new catalog queries; reads use the snapshot (5 min fresh / 30 min stale).

## 📋 Phasing

- **Phase 1 — Machine access over HTTP**: feature + authorization branch + route docs + tests + docs.
- **Phase 2 — MCP tools**: `ai-tools.ts`, tool authorization adapter, tests, MCP docs.

## 📋 Implementation Plan

### Phase 1

1. Characterization: extend `lib/__tests__/authorization.test.ts` to pin current API-key/portal/impersonation denials and interactive success (before changing logic).
2. Add `database_usage.automation` to `acl.ts`; export a constant `DATABASE_USAGE_AUTOMATION_FEATURE`.
3. Extend `authorizeDatabaseUsagePrincipal` with the API-key branch (bound user, org restriction, tenant match, live superadmin, dual feature check incl. automation), add `principalKind` to the success result, structured log for machine access. Unit matrix: bound superadmin key ± automation, key lacking view, unbound key, org-restricted key, tenant-admin-bound key, tenant mismatch, demoted user, customer, impersonated.
4. Update OpenAPI descriptions/403 text on the three routes; route tests for API-key 200/403.
5. Integration `__integration__/TC-DBUSAGE-003.spec.ts`: create (via API) a role with `view`+`automation`(+`refresh`), an API key as superadmin with that role, a second key without `automation`, and a tenant-admin-created key; assert 200 / 403 / 403 on overview + entity detail; refresh 200 then 429 (or `refresh_disabled` 429) with `Retry-After`; tenant admin session 403; cleanup keys/roles in `finally`.
6. Docs: `apps/docs/docs/enterprise/database-usage.mdx` → "Maintenance API & automation" (features table, key setup, curl examples, 403 matrix); module `AGENTS.md` pointer.

### Phase 2

7. `lib/toolAuthorization.ts` (`authorizeDatabaseUsageToolContext`) mapping `McpToolContext` → principal; unit tests.
8. `ai-tools.ts` with the three tools (compact projections in `lib/toolProjection.ts`), `yarn generate`.
9. Unit tests: registration (names, `moduleId`, `requiredFeatures`, `isMutation: false`), input bounds, handler denial reads nothing (service mock not called), no `refresh` call, error mapping.
10. Docs: MCP section in `database-usage.mdx` (tool table, `.mcp.json` key setup, example calls); add `database_usage.*` to the module tool examples in `apps/docs/docs/framework/ai-assistant/mcp.mdx`.
11. Archive: mark the parent spec US-4 as modified by this spec (one-line `Extended by` note is not required — this spec carries `Extends:`).

## Integration coverage

| Path | Cases |
| --- | --- |
| `GET /api/database_usage/overview` | superadmin session 200; tenant admin 403; key+automation 200; key−automation 403; tenant-admin key 403 |
| `GET /api/database_usage/entities/{id}` | key+automation 200 for an id from overview; unknown id 404 |
| `POST /api/database_usage/refresh` | key+refresh+automation 200/429 with Retry-After; key without refresh 403 |
| MCP tools | unit-level (registry + handler auth); end-to-end MCP is out of integration scope (requires MCP server process) |

## Changelog

- 2026-12-02 — Initial spec (autonomous).
- 2026-12-02 — User decision recorded (Q8): HTTP routes stay strict; organization-carrying keys, including chat session keys with a selected organization, get 403. Other defaults (Q1–Q7) remain the posted defaults; the user has not overridden them.
