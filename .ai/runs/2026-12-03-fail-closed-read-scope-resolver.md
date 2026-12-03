# Fail-closed read scope — Phases 1–3 (primitives, resolver, audit_logs pilot)

Source doc: .ai/specs/2026-11-23-fail-closed-service-read-scope.md (on spec PR #10631, branch `spec/fail-closed-service-read-scope`)

## Goal

Ship the `ReadScope` primitives (spec Phase 1), the `resolveReadScope` / `deriveReadScope` resolver with its truth-table test (spec Phase 2), and the `audit_logs` pilot (spec Phase 3) in one PR, as the spec ships them together. Phase 3 was added to this PR on 2026-12-03 after the spec owner approved the revised spec (spec commit `952bcd8549`).

## Scope

- `packages/shared/src/lib/auth/readScope.ts`, `readScopeUnsafe.ts`, `lib/testing/readScope.ts`, three explicit `exports` entries.
- Repo-wide guard `read-scope-constructors.test.ts`, registered in `scripts/repo-wide-guards.mjs`.
- Export `isSuperAdminAuth` from `shared/lib/auth/server.ts`; `audit_logs/api/audit-logs/readScope.ts` drops its private copy.
- `packages/core/src/modules/directory/utils/readScope.ts` with `deriveReadScope` (pure) and `resolveReadScope`, plus the table-driven unit test (Step 1 table, R1–R8, D2a/D2b, live guards R3a/R4a/R4b).

## Non-goals

- `attachments/lib/access.ts` keeps its own `isSuperAdminAuth` (spec Follow-up 4).

## Why Phase 1 is included

Phase 2 imports the `ReadScope` type and the `unsafeCreateReadScope` constructor, and neither existed on `main`. The spec ships Phases 1–3 as one capability; this PR stops before the pilot so the resolver lands and is reviewed on its own.

## Risks

- New cross-package public type in `@open-mercato/shared` (shared `AGENTS.md` Ask First): covered by the spec PR #10631 design; maintainer sign-off on the spec is still pending.
- Resolver divergence from today's route logic: mitigated by the truth-table test against the spec tables, re-read against current `organizationScope.ts`.

## Deviations from the spec

- `isSuperAdminAuth` lives in a new dependency-free leaf `packages/shared/src/lib/auth/superAdmin.ts` (explicit `exports` entry), re-exported from `lib/auth/server.ts`. Importing it from `server.ts` broke 19 audit-log route tests that mock that whole module, and the leaf keeps `next/headers` out of `directory/utils`.
- R4a also covers a tenant-less superadmin whose `allowedIds` is an array and who has no effective organization: `allTenants` + `some V`, not R5's `allTenants` + `all`. The spec's R4a row only names `tenant T`; read literally, R5 would hand a restricted caller `all`, which contradicts the spec's own invariant. Spec follow-up: R4a should read "tenant T or allTenants".
- `isExplicitlyEmptyOrganizationScope` also treats `filterIds: []` with a non-empty `allowedIds` as empty, which is broader than the R3b row text. That shape fails closed (`none`).
- Phase 3.1: the characterization table lives in `audit_logs/api/__tests__/readScopeCharacterization.ts` and is run from `actions`, `export` and `access` route tests; after 3.5 it runs against a service with `listScoped` and one replaced without it (DI bridge fallback). Besides D2a/D2b, the in-process-only live guards R3a (access self-read), R4a and R4b are before/after pairs too: on the old code those shapes read the whole tenant or an organization outside the visibility set. Three existing `access.route.test.ts` cases that pinned those shapes were rewritten in the 3.5 commit.
- Phase 3.2/3.3: `listScoped` parses its filters together with the scope ids through the list schema, so a non-UUID id fails with the same `ZodError` path; extra ids of a multi-organization scope are validated separately (path `organizationId`). `none` short-circuits after the filters are parsed (bad filters still answer 400), instead of compiling `where false`.
- Phase 3.4/3.6 (spec revision 375c9716e4): the DI bridge lives in `audit_logs/lib/readScopeBridge.ts`, outside `api/`; `api/audit-logs/readScope.ts` keeps only the `isSuperAdminAuth` change. The bridge also falls back to the deprecated `list` when an action-log subclass overrides only `count`. The deprecated `list` keeps calling `this.count(parsed)`, and `listByCorrelationKeys` keeps calling `this.list(...)` when `list` or `count` is overridden (base service: private scoped builder). Customers (deal stage fallback) and warranty_claims (replacement-order undo check) read through the bridge with `recordReadScope` from the loaded record.
- Phase 3.6, sales `document-history` stays on the deprecated `list` (not migrated). Characterized in `sales/api/__tests__/document-history.route.test.ts`: the route reads `organizationId = scope.selectedId ?? auth.orgId` from the unnarrowed `resolveOrganizationScopeForRequest` result (`undefined` under "all organizations" or when both are null), plus `tenantId = auth.tenantId`; it never loads the source document, so history of a deleted order or quote still reads. `resolveReadScope` does not reproduce these predicates: (1) a restricted reader (visible organizations `[A, B]`) with no selection and no home organization reads the whole tenant in sales (`organization_id` unfiltered, including organizations outside `[A, B]` and rows with a null organization), while the resolver gives `tenant` + `some [A, B]` (or `some [A]` when the feature-check context picks a default); (2) a reader whose home organization is outside the visible set reads the home organization in sales, while the resolver gives `none` for it, or the first visible organization when no organization is effective; (3) the resolver may use the dispatcher's feature-narrowed scope, sales uses the raw request scope. `recordReadScope` cannot be used either, because the route does not load the document. A migration needs a decision on (1) and (2), which changes behavior.
- Phase 3.7: the D2a test keeps `test.setTimeout(90_000)`, matching the sibling test in `TC-AUD-021.spec.ts`; the fixture chain (roles, users, organization, polled access rows) does not fit the 10 s default.

## Progress

PR: #11603

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: `ReadScope` primitives in shared

- [x] 1.1 Add readScope.ts, readScopeUnsafe.ts, exports entries and unit tests — 96d17d6f01, 0cf6c7faf6
- [x] 1.2 Add testScope in lib/testing/readScope.ts — 0cf6c7faf6
- [x] 1.3 Add read-scope-constructors guard test and register it in REPO_WIDE_GUARDS — bcbfee1214

### Phase 2: resolver in core/directory

- [x] 2.1 Export isSuperAdminAuth from shared auth server and reuse it in audit_logs — efc78b7d16
- [x] 2.2 Add deriveReadScope and resolveReadScope — 2638eed3ae
- [x] 2.3 Truth-table unit test of deriveReadScope — 2638eed3ae

### Phase 3: `audit_logs` pilot

- [x] 3.1 Characterization tests for actions, actions/export and access on unchanged code — bd6ad479b9
- [x] 3.2 ActionLogService listScoped/countScoped on a ReadScopeData builder; schema moved to validators — 32bc62fcfd
- [x] 3.3 AccessLogService listScoped with none short-circuit — a623d381f5
- [x] 3.4 recordReadScope in shared and the DI bridge with subclass-override detection — 9a38478356, 0136f0503c, e53d0cb848
- [x] 3.5 Migrate the three audit-log routes to resolveReadScope and the bridge (D2 flips) — 1bfcd05a9c
- [x] 3.6 Migrate sales, customers and warranty_claims callers and listByCorrelationKeys — 34701e92e4, 0136f0503c, c355917f10
- [x] 3.7 D2a case in TC-AUD-021 — a885373346
- [x] 3.8 Deprecations, UPGRADE_NOTES, BACKWARD_COMPATIBILITY entry, docs page and sidebar — 606f1e3107
