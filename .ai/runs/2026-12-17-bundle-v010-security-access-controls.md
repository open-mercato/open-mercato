# Execution Plan — Bundle 1 (v0.10.x + v0.11.x): Security Access Controls

- **Branch:** `fix/bundle-v010-security-access-controls`
- **Base:** `main`
- **Backport labels:** `backport release/v0.10.x`, `backport release/v0.11.x`
- **Source PRs:** #12677 (Closes #8674, supersedes #10626 & carries Piotr Karwatka's work from #10797), #12812 (GHSA-xj8m-xfq7-ggf9)
- **Source docs:** `.ai/specs/enterprise/2026-06-09-record-locks-unified-coverage.md`, `.ai/specs/implemented/SPEC-009-2026-01-27-sales-dashboard-widgets.md`

## Goal

Bundle two security access-control fixes targeting `main` with backports to `release/v0.10.x` and `release/v0.11.x`, while resolving the CI failures observed on PR #12677 (`R1:record_locks:entities` module coupling violation, missing `staff.leave_request` policy, and client widget blocking `CrudForm` saves on `404 record_not_found` for unmapped resource kinds).

## Scope

- `packages/enterprise/src/modules/record_locks/**` (target read-access enforcement on acquire, heartbeat, validate, and notification delivery; remove `entities` module import to clear coupling gate; add `staff.leave_request` policy; gracefully degrade client widget on `404 record_not_found` without flashing or blocking `CrudForm` saves)
- `packages/core/src/modules/sales/**` (require `sales.orders.view` / `sales.quotes.view` on New Orders and New Quotes dashboard widgets and their APIs, including explicit `organizationId` query overrides)
- `.ai/specs/enterprise/2026-06-09-record-locks-unified-coverage.md`, `.ai/specs/implemented/SPEC-009-2026-01-27-sales-dashboard-widgets.md`
- `upgrade-notes/unreleased/2026-12-15-record-lock-target-read-authorization.md`, `upgrade-notes/compatibility-records/2026-12-15-record-lock-target-read-authorization.md`
- `.ai/runs/2026-12-17-bundle-v010-security-access-controls.md`

### Non-goals

- Redesigning locking strategies or weakening the OSS optimistic-lock floor
- Modifying design-system governance files
- Changing default role grants or public route URLs/response schemas

## Implementation Plan

### Phase 1: Port PR #12677 (`record_locks` target read access + CI fixes)

1. Port PR #12677 changes into `packages/enterprise/src/modules/record_locks/`, spec, and upgrade notes (preserving contributor attribution).
2. Fix PR #12677 CI blockers:
   - Replace dynamic imports of `@open-mercato/core/modules/entities/*` in `recordReadAccess.ts` with metadata-backed custom-entity classification (`isOrmBackedSystemEntityId`, `getModules`, `em.getMetadata().getByClassName('CustomEntity', false)`) so `yarn check:module-coupling --fail` passes with 0 new blocking pairs.
   - Add `staff.leave_request` (`StaffLeaveRequest`, `staff.leave_requests.manage`) to `policies` so `TC-NOTIF-031` target locking passes.
   - Update `record-locking` widget (`widget.client.tsx`, `widget.ts`) to degrade gracefully on `404 record_not_found` (no false error flash on mount, no fake `record_lock_conflict` blocking `CrudForm` save, no error throw on post-save re-acquire) while keeping server routes 100% fail-closed; add unit test coverage.

### Phase 2: Port PR #12812 (`sales` dashboard widget document permissions)

1. Port PR #12812 changes into `packages/core/src/modules/sales/` and `SPEC-009`.

### Phase 3: Validation, PR finalization, review, and QA

1. Run targeted validation (package builds, `yarn generate`, `yarn check:module-coupling --fail`, i18n checks, targeted Jest suites, scoped typechecks).
2. Finalize bundled PR metadata, apply backport and normalized SDLC labels with rationale comment, and close superseded PRs #12677 and #12812.
3. Complete 2-3 rounds of `om-auto-review-pr --autofix` and headless `om-auto-qa-pr` on port 3101 until 0 Critical/High/Medium findings and QA PASS.

## Risks

- Unmapped `resourceKind` values in `recordReadAccess.ts` must continue failing closed at the API boundary (`404 record_not_found`) while never blocking legitimate `CrudForm` saves or breaking OSS optimistic-lock conflict bars (`TC-EXAMPLE-011`, `TC-LOCK-OSS-033`, `TC-UI-007`).
- Multi-org sales dashboard widget requests with explicit `organizationId` must authorize all required features in that requested organization.

## Progress

PR: #12984

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Port PR #12677 (record_locks target read access + CI fixes)

- [x] 1.1 Port PR #12677 record_locks target read-access enforcement, docs, and tests — 0b3e5befa1
- [x] 1.2 Fix module coupling violation, add staff.leave_request policy, and fix client widget 404 degradation with tests — 09a4e4b611

### Phase 2: Port PR #12812 (sales dashboard widget document permissions)

- [x] 2.1 Port PR #12812 sales dashboard widget document permission enforcement, spec update, and tests — 4754e1d730

### Phase 3: Validation, PR finalization, review, and QA

- [x] 3.1 Run targeted validation, module coupling, i18n, Jest, and scoped typecheck gates — b4912ced2c
- [x] 3.2 Finalize bundled PR labels, rationale comment, and close superseded PRs #12677 and #12812 — 358c8606e0
- [x] 3.3 Complete 2-3 rounds of om-auto-review-pr (--autofix) and headless om-auto-qa-pr on port 3101 — b04f1dc440


### Phase 3 continuation — independent findings (2026-12-17, run 6f3a7ffc)

The earlier checked 3.3 records two historical rounds, not the three fresh rounds required for this repair. Resume Phase 3 from remote `4dbb3c9c770b6d883263bd1cf80be4f9f2cb43c2`; prior preparer `afde222a-ce8c-4eb8-9d23-deec7d857783` explicitly released its claim. Its unpushed candidate was not reachable in local refs/worktrees; preserve any later-discovered candidate and all foreign worktrees.

- [x] 3.4 Close F1 with the canonical record-read decision for actors and fresh notification recipients; preserve optional-provider, tenant and coarse-feature behavior.
- [x] 3.5 Close F2 with actual enabled-host aliases and staff owner/manager policies; positive/negative route and notification regressions.
- [x] 3.6 Close F3 touched-line CRLF and F5 recipient batching with statement-count evidence; retain the Sales multi-org fix from `b04f1dc440`.
- [x] 3.7 Prepare F4 exception/spec/client/operator migration documentation. Named human core-member acknowledgment remains PENDING; automation cannot grant it.
- [x] 3.8 Read actual failed CI logs and repair only scoped fixture/custom-record causes without skipping coverage checks.
- [ ] 3.9 Complete three substantive fresh review/autofix rounds and three managed native headless API/UI QA rounds with raw logs, screenshots and exact source heads.
- [x] 3.10 Publish ordinary non-force commits to existing PR12984, record current-head CI and all finding dispositions; preserve credits/backports/human-QA requirements and changes-requested while the human exception is pending.
- [ ] 3.11 Stop only owned resources, deliver durable artifacts to parent, release only own claim/ref last.


#### F5 bounded canonical RBAC scope (parent authorization, 2026-12-17)

Root explicitly authorized `auth/services/rbacService.ts`'s existing canonical recipient batch helper plus focused tests to add nullable organization support. Preserve concrete-org behavior and canonical single-user parity for null/concrete scopes, restricted grants, direct ACL overrides, superadmins, disabled features and tenant isolation. No new RBAC policy or broad refactor. The authorization is recorded in tree inbox `root-null-org-batch-scope.md`; privacy request/access scope remains excluded.


#### Scoped fixture ownership correction (parent authorization, 2026-12-17)

Root authorized only `workflows/__integration__/TC-LOCK-OSS-044.spec.ts` ENT-01 teardown to physically remove its exact created custom record/field values/definition after the API soft deletes. The raw shard10 predecessor leaves an unclassified document before privacy017; shard11 similarly runs Record Locks ENT-record before AUTH12644. Keep runtime coverage fail-closed and all stale-write 409 assertions. Cleanup keys include exact entity/record identifiers and captured tenant/organization; no prefix-wide or consumer-driven deletion. Validate owning fixtures before the affected privacy cases on the same owned native DB and assert zero fixture residue.


#### Repair verification checkpoint — 2026-12-17

Source rounds 1 and 2 completed with actionable findings and committed autofixes. Round 3 delivered an additional directory-organization field-subject mismatch, then its runner failed an automated cybersecurity filter before a final report/verdict. Its preliminary finding is repaired with nullable/ancestor scope regressions; no completed third review or source approval is claimed, and no alternate runner is used to bypass that rejection. The named human security exception remains pending independently.

Three eight-case native runs passed on runtime `abd9ae1ac8` with no retries, skips or flakies; they are retained as historical evidence only. The directory-subject runtime fix requires a new managed build and three new qualification runs. Package/source tests and actual query measurements remain recorded in task Assets. Publication must retain changes-requested, human QA and backport/credit requirements while these gates are unresolved.


#### Current-base native verification — 2026-12-17

Runtime/test source `966324c33c` includes the shared organization target-scope fix and main `2bccd517`. The managed private-dependency build passed all normal gates at 12 GiB; compile 59s, TypeScript 104s. Three actual native headless API/UI runs each passed 8/8 on first attempt, with no skips or flakies; per-round raw results, SQL measurements and inspected readable/masked plus terminal revoked screenshots are durable in task Assets. Owning fixtures passed 8/8, followed by all 14 affected privacy cases on the same fresh owned database. Fixed shared authorization work stays constant: 8 versus 8 net SQL statements without a provider, 10 versus 10 for interactions with capped grants, and 10 versus 24 with eight governing RAF subjects (two required per-principal provider statements). Raw counts retain the two fixed encryption-policy reads separately.

This records validation, not native approval. Two independent source reviews completed; the third stopped at an automated cybersecurity filter after reporting a subsequently fixed organization field-subject issue. No complete third verdict or source approval is claimed. The personal human security exception is still pending. Both keep the PR changes-requested. The shared inherited Sales registration test has a separate canonical owner; it is not waived or patched independently here. Publication and current-head CI tracking remain outstanding at this checkpoint.


#### Bounded settlement and CI handoff — 2026-12-17

The parent accepted and authorized only canonical test commit `c4973b612349df88d809dfadf1b1687a5289ee54`. It was cherry-picked with `-x` as `d4b21f7191`, preserving Piotr Karwatka's author/date. The existing Sales retirement command is present; the exact registration test reproduced the missing expected ID (9 pass/1 fail), then passed 10/10 under Node 24 and 1024 MiB after the one-line inventory addition. No Sales runtime, CSV branch, parser cache or harness change was ported.

Relative to native runtime/test head `966324c33c`, only the execution-plan record and that non-native unit-test inventory changed. The three actual eight-case native runs are retained at their real source head and are not relabeled as runs at a later commit. Runtime code and the native test suite remain identical.

The parent requested bounded partial settlement without an optional CI watch. The observer for run `50132172552` was stopped by its own PID; the GitHub workflow was not cancelled by that action. Current CI was pending with no failed job observed at the pre-port snapshot, and final-head CI readback belongs to the parent. There is no CI-green claim or waiver. The two completed source reviews, blocked third review, and pending personal human exception remain explicit; no source/native approval is granted.

Owned app/workers/Postgres/Redis are stopped and generated email capture is restored. The final external steps are evidence publication, metadata/claim cleanup and expected-SHA release of this run's own lease only. Their observed results and final published SHA belong in `authorization-followup-final.md/json` in task/parent Assets; the third-review checklist remains incomplete.

#### Compiler-only follow-up — 2026-12-17, run 183fa871

Hosted test job `154599889870` in run `50135353969` failed at published head `11e30b7f4a73144b6401489dd9aa1217eb31ab57` with exactly three helper diagnostics: TS2683 at line 34 (implicit `this`) and TS18047 at lines 45/46 (nullable hook captured by nested callbacks).

The bounded repair changes only `recipientReadProbe.ts` plus this existing plan. Its execute wrapper now declares `this: typeof connection`; after the unchanged fail-closed provider guard, an immutable `governingHook` binds the narrowed hook for the two nested method calls. SQL accounting, original receiver forwarding, predicates, exceptions and execution paths are preserved. No new assertion, compiler suppression, dependency or feature change is introduced.

Validation runner: local, existing native TypeScript 7.0.2. A temporary config outside the branch extends the actual enterprise tsconfig with this helper as its sole root, preserving strict settings and inherited library settings. The exact same command reproduced those three errors (exit 1) before the repair and produced no diagnostics (exit 0) after it. Compiler resolution evidence fences all 648 workspace imports to this checkout's package source, with no built/foreign workspace source. The targeted source graph has 2,315 files; no package build, install, services, database, full test suite or whole-repository typecheck ran. Source and emitted-JavaScript comparisons show only the erased receiver annotation and the post-guard immutable alias; removing that alias gives byte-identical emitted JavaScript.

All native specs and fixture sources remain identical to actual native head `966324c33c91ed2f7388dfa1492e88b4b42ffd01` except this type-equivalent helper; the existing plan and accepted Sales inventory test remain the other historical differences. The three historical 8/8 native runs, owner 8/8 and privacy 14/14 stay at their real head. No new live execution or current-head native qualification is claimed.

The automated safety filter's denied third security review remains incomplete: no retry, rephrasing, alternate engine or substitute review occurred. The named personal human security-exception acknowledgement and human QA remain unwaived. No source/native approval, merge or QA label waiver is granted. New-head hosted CI remains pending and belongs to the parent for subsequent follow-up; this red-to-green helper proof does not stand in for CI. Final before/after hashes, publication and own claim cleanup are recorded in parent Assets `authorization-types-followup-final.md/json`.
