# Final gate — step 9

**Run at:** 2026-12-12 · **Head at start:** 0d56503422 · **Gate fix:** 262c346777
**Runner:** local (no compose `app` container for this worktree); integration in the ephemeral environment
**Env:** OM_ENABLE_ENTERPRISE_MODULES=true, OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES=true, OM_ENABLE_ENTERPRISE_MODULES_SSO=true, OM_ENABLE_TEST_ACCESS_SCOPES_FIXTURE=1

## Validation commands (`.ai/agentic.config.json`)

| Command | Runner | Result | Summary |
|---|---|---|---|
| yarn build:packages | local | ✅ | 97/97 tasks (turbo cache, input-keyed) |
| yarn generate | local | ✅ | exit 0 |
| yarn build:packages | local | ✅ | 97/97 tasks |
| yarn i18n:check-sync | local | ✅ | 94 modules, all translation files in sync |
| yarn i18n:check-values --baseline | local | ✅ | baseline matches |
| yarn i18n:check-usage | local | ✅ | exit 0; 9236 unused keys (advisory) |
| yarn typecheck | local | ✅ | 97/97; rerun after the fix with `--force` and enterprise/core/shared `*.tsbuildinfo` cleared (1m22s) |
| yarn test | local | ✅ after fix | First run: `@open-mercato/shared` failed the #2932 `$ilike` guard (`escapeLikePattern.test.ts`) on the access-scopes dimension values route → fixed in 262c346777. Rerun with `--continue` so every workspace runs: 95/96 tasks, 87 jest summaries, 6447 suites / 73566 tests passed, 1643 skipped, 0 failed tests. The only failed suite was a jest worker SIGSEGV (`core` `sales/data/__tests__/encryption.test.ts`; earlier `ui` `useMessageComposeOperations.test.tsx`), each passing alone (8/8, 4/4) — flaky worker crash, unrelated |
| yarn build:app | local | ✅ | 1/1, rerun after the fix |

## Integration (ephemeral)

| Run | Result |
|---|---|
| `TC-ACCESS-SCOPES` (`--force-rebuild --no-reuse-env`) | ✅ 34 passed, 1 skipped (rate-limit case gated on OM_TEST_RATE_LIMIT_MODE=enabled), 0 failed |
| Seam modules `modules/(auth\|customers\|sales\|catalog\|audit_logs)/__integration__/` | ❌ 1721 tests: 1644 passed, 25 failed, 2 flaky, 44 skipped, 6 did not run (52.4m) |

Failures were rerun in isolation with access_scopes **on** (17 failed) and **off** (`OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES=false`, fresh env: 4 failed) over the same 75 tests.

| Group | Tests | access_scopes off | Classification |
|---|---|---|---|
| A — interaction/todo writes answer 503 `visit_availability_unavailable` | 21: TC-CAL-013 ×2, TC-CRM-028, TC-CRM-090 ×3, TC-CRM-6068 ×2, TC-CRM-7531 ×2, TC-CRM-7853 ×2, TC-CRM-8469, TC-CRM-8500, TC-CRM-EMAIL-VISIBILITY-005, TC-CRM-WRITE-GUARD-001 ×6 | pass | **Resolved (step 8.2-seam-fix).** Fixed in #12151 by `30f0efb5f9` (`fix(example): read visit availability with a system access subject`), merged here in `f647a719f8`. Original diagnosis: `apps/mercato/src/modules/example/lib/visitAvailabilityGuard.ts` preflights `queryEngine.query('customers:customer_interaction', …)` without `accessSubject`. access_scopes row-governs that entity (deal child in `data/access-scopes.ts`), so the #12151 query seam throws `AccessSubjectRequiredError`. The guard's `catch` turns it into a 503. The example module was not adopted to the #12151 subject contract (core customers callers were) |
| B — TC-CRM-7700 deal-type cache parity (DT-03, DT-06) | 2 | fail | Independent of access_scopes |
| C — TC-AUTH-8678 OSS profile form email step-up (UI timeout) | 2 | fail | Independent of access_scopes (SSO overlay still enabled in both runs) |
| Flaky — TC-CAT-OMNI-002, TC-CRM-8603 | 2 | — | Passed on retry |

`.ai/qa/email-capture.jsonl` changes discarded.

### Re-verify after 8.2-seam-fix (2026-12-12, head `fcca3af42d`)

`yarn generate`, then `yarn test:integration:ephemeral --force-rebuild --no-reuse-env 'TC-(ACCESS-SCOPES|CAL-013|CRM-028|CRM-090|CRM-6068|CRM-7531|CRM-7853|CRM-8469|CRM-8500|CRM-EMAIL-VISIBILITY-005|CRM-WRITE-GUARD-001)[-.]'` with the env above: **98 tests — 89 passed, 1 failed, 2 skipped, 6 did not run (5.7m)**.

| Spec | Before (access_scopes on) | After |
|---|---|---|
| TC-ACCESS-SCOPES | 34 passed, 1 skipped | 34 passed, 1 skipped |
| Group A without TC-CRM-028 (TC-CAL-013, TC-CRM-090, -6068, -7531, -7853, -8469, -8500, -EMAIL-VISIBILITY-005, -WRITE-GUARD-001) | failing with 503 `visit_availability_unavailable` | 52 passed, 0 failed |
| TC-CRM-028 | failing with 503 | 3 passed, 1 failed, 6 did not run (serial suite stops after the failure) |

No test answers 503 `visit_availability_unavailable` any more. The remaining TC-CRM-028 failure is a different cause. `routes inbound todo completion through the canonical complete command` (line 835) waits for the interaction status `done` and still sees `planned`. The test failed on its retry too.
- **Probable cause (hypothesis, not verified):** the inbound sync worker runs `customers.interactions.update`/`complete` with `buildExampleCustomersSyncCommandContext` (`apps/mercato/src/modules/example_customers_sync/lib/runtime.ts`). That context carries a synthetic principal, `auth.userId = 'system:example_customers_sync'`, not a system actor. The access_scopes declared-command interceptor (`lib/recordInterceptors.ts` `commandSubject`) builds a principal subject from it. That principal has no grants, so the read and write guard rejects the target interaction, and the sync marks the mapping as errored.
- Masked earlier because the 503 stopped the suite first. Tracked as **Group D**; resolved in step 8.2-seam-fix-2 below.

`.ai/qa/email-capture.jsonl` changes discarded.

### 8.2-seam-fix-2 — Group D and the remaining subject-less callers (2026-12-12)

**Group D resolved.** The hypothesis above was confirmed: the sync context's synthetic `system:<origin>` user became a grant-less principal subject. Fixed in #12151, merged here in `39bcef2b6f`. access_scopes was not taught to trust a `system:` userId prefix.

| #12151 commit | Caller | Subject used | Why |
|---|---|---|---|
| `b158175259` | `example_customers_sync/lib/runtime.ts` sync command context | none on the command; `auth: null`, `systemActor: true` via `buildTrustedCommandContext({ actorType: 'system' })` → the interceptor maps it to `systemAccessSubject` | Automated work with no end-user actor. Tenant/org travel on an explicit `organizationScope`; `syncOrigin` stays its own field (echo-loop detection unchanged); trusted audit metadata (`reason = syncOrigin`) is passed with every command. Example todo commands now accept the tenant of a trusted system context |
| `1466ab58d8` | `example/lib/visitBookingSerialization.ts` locked interaction reads | system, `visitAvailabilityAccessSubject` (`example-visit-availability`) | Same write-time integrity check as the guard. The engine stays bound to the locking transaction's EM but now gets the container's query/field hooks (`getRecordAccess`), so the seam is no longer bypassed |
| `710e10f7aa` | `customers/search.ts` `loadRecord` (todo link → interaction) and `loadCustomerEntityBundle` (customer entity) | system, `customers-search` | Building a search document or presenter is system work; result visibility stays with the search access plan and presenter projection |
| `5706c949e1` | `entities/api/relations/options.ts` | principal, `resolveRouteAccessSubject` (route features, scoped auth, effective org) | User-facing lookup. Tenant/org scope unchanged; the owner-policy path keeps `omitAutomaticTenantOrgScope` with explicit tenant/org filters, so a provider governing attachments/staff time targets would fail closed there |
| `d473eb7dc0` | `search/ai-tools.ts` `search_get`, `search_aggregate` | principal, `buildAiToolAccessSubject` (`search.view`) | User-invoked tools. Without a derivable subject they answer like an out-of-scope caller instead of reading as system |
| `ff05d0d273` | `example/lib/visitAvailabilityGuard.ts` + `visitBookingSerialization.ts` tenant resolution | n/a (scope fix) | Follow-up found by the re-verify below: with the sync on a system actor (no `auth`), the visit guard read the tenant from `auth.tenantId` only and blocked every inbound status/schedule update with 403 `visitAvailability.missingScope` (TC-CRM-028 "propagates inbound field clears", failing with access_scopes on **and** off). Both now use the trusted `organizationScope` tenant when there is no actor; an authless context without a trusted scope is still rejected. A system-actor Visit write still fails closed (no actor for the availability permission checks) |

### Re-verify after 8.2-seam-fix-2 (2026-12-12, merge `18c0fe3149`)

Env as above, `yarn generate` (exit 0), then:

| Check | Result |
|---|---|
| enterprise `tsc --noEmit -p .` | ✅ exit 0 |
| enterprise jest `access_scopes`, `access_scope_fixtures`, `sso`, `lib/rls` | ✅ 101 suites, 1342 tests passed |
| #12151 (seams-defer) jest: app `example` + `example_customers_sync` | ✅ 80 suites, 610 tests |
| #12151 jest: `search` package | ✅ 82 suites passed (5 skipped), 1037 tests passed, 35 skipped |
| #12151 jest: core `src/__tests__` + `customers` + `entities` | ✅ 677 suites, 7068 passed, 159 skipped (one earlier run lost a suite to a jest worker crash; reruns clean) |
| #12151 `tsc` core / search / app, `escapeLikePattern` guard, eslint on changed files | ✅ |

`yarn test:integration:ephemeral --force-rebuild --no-reuse-env 'TC-(ACCESS-SCOPES|CAL-013|CRM-028|CRM-090|CRM-6068|CRM-7531|CRM-7853|CRM-8469|CRM-8500|CRM-EMAIL-VISIBILITY-005|CRM-WRITE-GUARD-001|SEARCH|ENTITIES-9106)[-.]'`: **135 tests — 125 passed, 0 failed, 10 skipped (5.7m)**.

| Spec | Result |
|---|---|
| TC-ACCESS-SCOPES | 34 passed, 1 skipped (rate-limit case, gated) |
| TC-CRM-028 (Group D) | 10 passed, 1 skipped (standalone smoke, gated); `routes inbound todo completion…` and `…propagates inbound field clears` pass |
| Group A (TC-CAL-013, TC-CRM-090, -6068, -7531, -7853, -8469, -8500, -EMAIL-VISIBILITY-005, -WRITE-GUARD-001) | 52 passed |
| TC-SEARCH-* | 25 passed, 8 skipped (env-gated) |
| TC-ENTITIES-9106 (relation options) | 4 passed |

An intermediate run at `39bcef2b6f` (before `ff05d0d273`) had 122 passed, 1 failed (TC-CRM-028 field clears), 2 did not run; the failure reproduced with access_scopes off, which led to `ff05d0d273`.

`.ai/qa/email-capture.jsonl` changes discarded.

## Design system

DS pass done in 1faac213ec (step 8.1-ds-fix): 2 violations fixed, the rest of the access-scopes UI clean.

## Skipped

- None of the gate commands were skipped. Groups B and C were not bisected against `main` (outside this branch's module; access_scopes-off reproduction is the evidence).

### Re-verify after the 8.3 review fixes (2026-12-12, head `04eb6a6123`)

Env as above. `yarn generate` ✅; enterprise `tsc --noEmit -p .` ✅; enterprise jest `access_scopes`, `access_scope_fixtures`, `sso`, `lib/rls` ✅ 103 suites / 1369 tests; core `src/__tests__` ✅ 51 suites; `yarn i18n:check-sync` ✅; `yarn i18n:check-values --baseline` ✅; `yarn check:client-boundaries` ✅. `yarn test:integration:ephemeral --force-rebuild --no-reuse-env TC-ACCESS-SCOPES`: ✅ 34 passed, 1 skipped (rate-limit case, gated). `.ai/qa/email-capture.jsonl` changes discarded.

### Re-verify after the 8.4 review fixes (2026-12-12, head `b0d304395f`)

Fixes: `083455f1ce` role assignment grants keyed on (user, role) (`Migration20261212090000`), `d65b392465` one live owner assignment per record (`Migration20261212100000`), `19d8696429` an unresolvable SCIM manager keeps the SSO line, `b0d304395f` share and assignment list totals count only readable records.

Env as above. Runner: local mode (no compose `app` container).

| Check | Result |
|---|---|
| `yarn generate` | ✅ exit 0 |
| `yarn build:packages` | ✅ 97 tasks |
| `yarn db:generate` (probe only) | ✅ `access_scopes: no changes` (snapshot matches the entities); unrelated output for forms, query_index, wms, encryption_keys and sso deleted |
| enterprise `tsc --noEmit -p .` | ✅ exit 0 |
| enterprise jest `access_scopes`, `access_scope_fixtures`, `sso`, `lib/rls` | ✅ 104 suites, 1387 tests |
| core `npx jest src/__tests__` | ✅ 51 suites, 834 passed, 7 skipped |
| `yarn i18n:check-sync` / `yarn i18n:check-values --baseline` | ✅ / ✅ |
| `yarn check:client-boundaries` | ✅ report only, no access_scopes entries |

`yarn test:integration:ephemeral --force-rebuild --no-reuse-env TC-ACCESS-SCOPES` (applies both new migrations in the ephemeral DB): ✅ 35 passed, 1 skipped (rate-limit case, gated). New cases: TC-ACCESS-SCOPES-010 "concurrent owner assignments leave exactly one live owner" and the unresolvable-manager step of TC-ACCESS-SCOPES-009 pass. `.ai/qa/email-capture.jsonl` changes discarded.

## 2026-12-13T13:06:30Z — Re-verify after merging `origin/main` (step 9.1-main-merge, merge `1538b991cd`)

#12151 was squash-merged into `main` (`f85835ac85`) and the PR base is now `main`. All seven seam fixes from this run (30f0efb5f9, b158175259, 1466ab58d8, 710e10f7aa, 5706c949e1, d473eb7dc0, ff05d0d273) are on `main`. Their files are byte-identical between the pre-merge branch head and `main`, so no seam change had to be carried.

Conflicts: `feature-policy-authorization-coverage.test.ts` (main's 15 entries plus the two access_scopes entries, ceiling 15 -> 17), `query_index/di.ts` (main's privacy import), `sso/di.ts` (our sync hooks plus main's privacy handlers), `.ai/qa/gated-integration-tests.md` (union). The RLS inventory, notification doc map and module snapshots merged cleanly. No main migrations touch `access_scopes`.

Env: enterprise, access-scopes, SSO and fixture flags. Runner: local mode (no compose `app` container).

| Check | Result |
|---|---|
| `yarn generate` | ✅ exit 0, no generated-file drift |
| `yarn build:packages` | ✅ 104 tasks |
| `yarn typecheck` (enterprise/core/shared tsbuildinfo cleared) | ✅ 104 tasks |
| enterprise jest `access_scopes`, `access_scope_fixtures`, `sso`, `lib/rls` | ✅ 107 suites, 1410 tests |
| core `npx jest src/__tests__` | ✅ 52 suites, 840 passed, 7 skipped |
| shared jest | ✅ 427 suites passed (16 skipped), 5930 passed, 141 skipped |
| `yarn i18n:check-sync` | ✅ |
| `yarn test:integration:ephemeral --force-rebuild --no-reuse-env TC-ACCESS-SCOPES` | ✅ 35 passed, 1 skipped (rate-limit case, gated), 3.8 min |

Environment notes, not caused by the merge: the worktree needed a second `yarn install` after the merge, because `main` added the `scheduler-provider-*` workspace packages. The app's Next type-check step ran out of memory at the default 8 GB heap with every enterprise flag on, so the run used `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384`. `.ai/qa/email-capture.jsonl` changes discarded.
