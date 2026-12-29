# Bundle 5 (main-only): Platform, Auth, Encryption, CLI & Vite Security Fixes

## Goal

Bundle 5 still-open maintenance PRs targeting `main` (no backport labels) into one clean, verified, reviewed PR against `main`, then close the superseded PRs and complete 2-3 rounds of `om-auto-review-pr --autofix` + `om-auto-qa-pr`.

## Scope

Included open PRs (5 of 6 listed):
1. `#12688` — `fix(auth): restore the shared fallback quota (#10195)` (Closes `#10195`)
2. `#12935` — `fix(encryption): restore HTTP 503 for post-commit write failures (#12859)` (Closes `#12859`)
3. `#12936` — `fix(security): authorize command recovery (#12858)` (Closes `#12858`)
4. `#12937` — `fix(deps): patch Vite for Dependabot alert 630` (Vite `8.2.4` -> `8.2.6`, GHSA-p4f5-76q4-ffq7 / CVE-2026-140097)
5. `#12941` — `fix(cli): support an explicit production bind address (#10926)` (Closes `#10926`)

Skipped PR (1 of 6 listed):
- `#12967` — `feat(auth): revoke staff and customer sessions in bulk` — already `MERGED` on `main` (linked issue `#12665` is `CLOSED`; design-only spec PR `#12965` left untouched).

Backport check: none of the 5 included PRs or their linked issues (`#10195`, `#12859`, `#12858`, `#10926`) carry a `backport` label.

Non-goals:
- Do not modify design-system governance files.
- Do not touch spec PR `#12965`.
- Do not port scratch run files from superseded PRs.

## Implementation Plan

### Phase 1: Port the 5 open maintenance PRs
- 1.1 Port `#12688` (auth shared fallback quota + CLI fixture readiness + SPEC-030a update)
- 1.2 Port `#12935` (encryption post-commit HTTP 503 mapping)
- 1.3 Port `#12936` (command recovery authorization, reconciling cleanly with `9fc524a3b7` `undoable` parameter on `persistLog`)
- 1.4 Port `#12937` (Vite `8.2.4` -> `8.2.6` in `package.json` & `yarn.lock`, verifying lockfile & age gate)
- 1.5 Port `#12941` (CLI explicit production bind address `OM_SERVER_HOSTNAME`, `turbo.json`, docs & tests)

### Phase 2: Targeted validation and PR finalization
- 2.1 Run targeted builds, `yarn generate`, scoped typechecks, targeted Jest suites, Vite/lockfile checks, and diff hygiene checks
- 2.2 Update PR description (`Closes #...`, `Supersedes #...`), apply normalized labels + rationale comment, and close the 5 superseded PRs

### Phase 3: Review & QA rounds (2-3 full rounds)
- 3.1 Round 1: `om-auto-review-pr --autofix` + `om-auto-qa-pr` on port `3105`
- 3.2 Round 2: Re-review + autofix + re-QA on updated head
- 3.3 Round 3 (if needed): Re-review + re-QA until 0 Critical/High/Medium findings & QA PASS, then mark PR ready

## Risks

- `#12936` conflicts with `origin/main` commit `9fc524a3b7` in `packages/shared/src/lib/commands/command-bus.ts` (`persistLog` signature and `undoable` gating of `__redoInput`). Must preserve both the GDPR non-undoable suppression and the command-recovery metadata/authorization.
- `#12937` bumps `vite` and `rolldown` in `yarn.lock`; must verify `yarn install --immutable`, `yarn why vite`, `npm-minimal-age-gate.test.mjs`, and Storybook/Vite consumers.
- Shared GitHub REST API rate limits may constrain REST endpoints; prefer GraphQL queries where needed.

## Progress
PR: #12999

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Port the 5 open maintenance PRs

- [x] 1.1 Port #12688 (auth shared fallback quota and fixture readiness) — 927fcb12e6
- [x] 1.2 Port #12935 (encryption post-commit HTTP 503 mapping) — dd96156260
- [x] 1.3 Port #12936 (command recovery authorization reconciled with main) — 3543b4e839
- [x] 1.4 Port #12937 (Vite 8.2.6 Dependabot alert 630 patch) — f3929a97c9
- [x] 1.5 Port #12941 (CLI explicit production bind address OM_SERVER_HOSTNAME) — dd4de41097

### Phase 2: Targeted validation and PR finalization

- [x] 2.1 Run targeted builds, generation, typechecks, Jest suites, and Vite checks — c07c855df2
- [x] 2.2 Finalize PR body, apply labels, and close the 5 superseded PRs — 9c0e24b7a7

### Phase 3: Review and QA rounds

- [x] 3.1 Round 1: om-auto-review-pr (--autofix) and om-auto-qa-pr on port 3105 — ed6ed0ba79
- [x] 3.2 Round 2: Re-review (--autofix) and re-QA on updated head — 8e469b5b6d
- [x] 3.3 Round 3 / finalize ready PR and release lock — complete (Round 2 converged with 0 findings and QA PASS)

## Continuation audit — 2026-12-17 (PR #12999)

Owner: run `2c557fec-0dfe-4e75-bf95-2b6d531df471`; original observed head
`b3ea8f975959f5f510784e77d59e56bf3e185431`, target `main` at
`d511691ab8dc06d9d8aa9442a3becb0ba359f75c`.

The earlier Phase 3 checkboxes describe historical reports, not three verified
native passes at this head. Later QA explicitly reported PARTIAL (49 backend
tests, missing CLI prerequisite, unavailable screenshots). Completion remains
pending until the following evidence exists. No native approval or human QA
waiver is implied by any source-review verdict.

### Phase 4: Re-establish evidence and preserve scope

- [x] 4.1 Audit exact-head reviews, hosted failures, and all source author/date/coauthor/source trailers; preserve all five ported changes. — b93d5a7094; all12 original commits and five retained source branches independently verified.
- [x] 4.2 Complete three substantive source review/autofix rounds at the resulting code head, with explicit inherited-finding disposition and raw reports. — root rounds1/2 plus final source applicability and round3 autofix/native/public acceptance at9ec48e290b; same primary reviewer, no native approval.
- [x] 4.3 Prove private dependencies and actual owned CLI/source/app/generated resolver paths before managed service mutation. — actual source and built CLI resolver fences passed before owned service mutation.

### Phase 5: Native QA and handoff

- [x] 5.1 Prepare one managed CLI environment with disposable owned database, local Node24, all build gates on, 12GiB supported build heap and Cez heavy serialization. — 9ec48e290b; owner1190118, Node24.22.3, normal gates and12GiB supported build setting, Cez serialization.
- [x] 5.2 Run three actual native QA rounds with fresh fixtures, exact-head proof, raw reports and screenshots: shared/identifier no-IP auth quota and readiness budget; encryption post-commit HTTP503/Retry-After; command recovery actor/mode/command/replay-source/org and snapshots/undoable gating; Vite/Rolldown smoke; opt-in hostname startup. — 9ec48e290b; three actual rounds,15 required passes/0fail/0flake; four other-profile skips per round excluded.
- [x] 5.3 Publish one honest outcome/evidence, preserve human QA and CI gates, stop only owned resources, release exact owned lease last, and report to parent for acceptance. — terminal completion at5243d46e, root independently accepted; single outcome7818680684 and exact lease release19:52:55 UTC are externally verified in platform-root-terminal-acceptance.json.

Non-goals: no new feature, dependency, base push, PR merge, source reopening,
history rewrite, QA/CI waiver or native selfapproval. Excluded files remain auth
RBAC, record-lock/read helpers, privacy routes/tests, CRM, CSV/audit export and
policy/workflow governance. Coordinate any necessary cross-scope repair.

## Verified source provenance — continuation

Fresh GitHub commit records verified on 2026-12-17. Existing port commits and
coauthor trailers remain unchanged; this ledger retains original source SHAs,
author dates, identities and complete messages (including any source trailers).
No source branch is deleted or rewritten. Source metadata is provenance data.

### Source PR #12688

State: closed; source: `open-mercato/open-mercato:fix/issue-10195-shared-auth-quota`; head: `fd7a672f3639abc30f2ad53444cb8288b58ed2bd`.

- Source commit: `22a91b207f0577955354b41ded5e527b85ed3a8c`
- Author: open-mercato-maintenance[bot] <352800588+open-mercato-maintenance[bot]@users.noreply.github.com>
- Original author date: `2026-12-15T17:37:25Z`

```text
fix(auth): restore the shared fallback quota (#10195)

Forward-port release correction 7ae63b8e and preserve trusted IP, signed returning-client isolation, and required shared-store behavior on main.
```

- Source commit: `1a6b2d6cf669af277bb8a20d214c90e5ca8d30e6`
- Author: open-mercato-maintenance[bot] <352800588+open-mercato-maintenance[bot]@users.noreply.github.com>
- Original author date: `2026-12-15T17:59:35Z`

```text
fix(auth): align outage tests with the shared fallback quota
```

- Source commit: `9608556224fe2e955dfaa19e5d873791ad742d03`
- Author: open-mercato-maintenance[bot] <352800588+open-mercato-maintenance[bot]@users.noreply.github.com>
- Original author date: `2026-12-15T19:30:04Z`

```text
Merge remote-tracking branch 'origin/main' into repair/661d2780-12688
```

- Source commit: `fa7cdb9d2992d794731c6a863d09bab4bd98253b`
- Author: open-mercato-maintenance[bot] <352800588+open-mercato-maintenance[bot]@users.noreply.github.com>
- Original author date: `2026-12-15T20:24:12Z`

```text
fix(cli): preserve the auth quota during fixture readiness
```

- Source commit: `fd7a672f3639abc30f2ad53444cb8288b58ed2bd`
- Author: open-mercato-maintenance[bot] <352800588+open-mercato-maintenance[bot]@users.noreply.github.com>
- Original author date: `2026-12-15T20:24:12Z`

```text
docs(runs): record auth quota fixture validation
```

### Source PR #12935

State: closed; source: `open-mercato/open-mercato:fix/issue-12859-encryption-write-http-error`; head: `a231a187daeb678c2dad5e7eb85c6b747dabdac2`.

- Source commit: `a231a187daeb678c2dad5e7eb85c6b747dabdac2`
- Author: open-mercato-maintenance[bot] <352800588+open-mercato-maintenance[bot]@users.noreply.github.com>
- Original author date: `2026-12-17T05:17:36Z`

```text
fix(encryption): restore HTTP 503 for post-commit write failures (#12859)
```

### Source PR #12936

State: closed; source: `open-mercato/open-mercato:fix/issue-12858-command-recovery`; head: `b12982372ee6287dc42af8853560fea92b3d25ef`.

- Source commit: `b12982372ee6287dc42af8853560fea92b3d25ef`
- Author: open-mercato-maintenance[bot] <352800588+open-mercato-maintenance[bot]@users.noreply.github.com>
- Original author date: `2026-12-17T05:17:47Z`

```text
fix(security): authorize command recovery (#12858)
```

### Source PR #12937

State: closed; source: `open-mercato/open-mercato:fix/dependabot-630-vite`; head: `1af5c00e603f89f29129e60f849dde5d52622d3f`.

- Source commit: `bfb92769ceb50a942e82f5ea8e88def3fb2c7641`
- Author: open-mercato-maintenance[bot] <352800588+open-mercato-maintenance[bot]@users.noreply.github.com>
- Original author date: `2026-12-17T06:03:07Z`

```text
docs(runs): add execution plan for dependabot-630-vite
```

- Source commit: `378a2f501f7004a07e34e3d5f7cbf8b39514e498`
- Author: open-mercato-maintenance[bot] <352800588+open-mercato-maintenance[bot]@users.noreply.github.com>
- Original author date: `2026-12-17T06:05:51Z`

```text
fix(deps): upgrade Vite to 8.2.6 for Dependabot alert 630
```

- Source commit: `1af5c00e603f89f29129e60f849dde5d52622d3f`
- Author: open-mercato-maintenance[bot] <352800588+open-mercato-maintenance[bot]@users.noreply.github.com>
- Original author date: `2026-12-17T06:05:53Z`

```text
docs(runs): record Vite resolution evidence
```

### Source PR #12941

State: closed; source: `open-mercato/open-mercato:fix/issue-10926-production-bind-address`; head: `d1128c7e3ef8c5022a6eddc4426d3de4b619453d`.

- Source commit: `2a64dd7227f4b4d955adfec4607c828109dea2ea`
- Author: open-mercato-maintenance[bot] <352800588+open-mercato-maintenance[bot]@users.noreply.github.com>
- Original author date: `2026-12-17T08:13:27Z`

```text
fix(cli): support an explicit production bind address (#10926)
```

- Source commit: `d1128c7e3ef8c5022a6eddc4426d3de4b619453d`
- Author: open-mercato-maintenance[bot] <352800588+open-mercato-maintenance[bot]@users.noreply.github.com>
- Original author date: `2026-12-17T08:20:09Z`

```text
fix(cli): forward the bind address through root start
```

### Authorized native fixture coverage — continuation scope

Root coordination authorizes a bounded test-only native fixture to exercise the
normal CommandBus after a real scoped database commit and its actual HTTP error
adapter. Inspect existing OAuth/channel test-route flags first. If necessary,
use the existing example app module's opt-in testing area, guarded by explicit
integration/test opt-in and canonical authenticated tenant/organization context.
Exact intended paths: `apps/mercato/src/modules/example/api/command-recovery-fixture/route.ts`,
its local guard tests, and `apps/mercato/src/modules/example/__integration__/TC-EXAMPLE-12999-command-recovery.spec.ts`;
add a small sibling testing helper only if the existing command registry requires it.
No default activation, schema, migration, production dependency, arbitrary
command/SQL endpoint, or production contract change is permitted.

- [x] 5.4 Add inert/404 and no-write guard coverage; whitelist fixture scenarios and disposable fixture IDs. — `ed0122c8eb`, seven guard tests passed.
- [x] 5.5 Prove real scoped commit plus post-commit encryption HTTP503/Retry-After; actor/mode/command/replay-source/org rejection without leakage; snapshots and undoable gating; exact fixture cleanup. — 9ec48e290b; real HTTP/commit/snapshot/ownership/replay and undoability cases passed;18 retained audit rows disposed with own DB.
- [x] 5.6 Re-review the resulting fixture/test head in all three source passes, then rebuild and execute the three native rounds. — fc5a47c806 and9ec48e290b fixed both third-pass findings; root source rereview and three actual native rounds completed.

### First native execution and assertion repair

At `72c4991858`, the real managed app passed actor/org/command/mode and redo
source rejection cases. The post-commit unavailable fault returned HTTP503 with
Retry-After 7, and its committed Todo plus snapshots/undo metadata were read back
over HTTP. The second fault returned HTTP503 without Retry-After, as intended
by KMS decision D69: env-only keys have no remote recovery cooldown. The native
test incorrectly expected a header for both faults; the fixture assertion now
checks preserved 7 for unavailable and deliberate absence for env-only WRONG_KEY.
No production behavior or gate was changed. Dedicated native staff/portal quota
cases both passed (four unrelated default-profile cases intentionally skipped).
This exploratory run is not three full QA passes. Before editing the test, the
owned environment was stopped; SQL counts verified zero fixture Todos/action
logs/active fixture roles, and the exact owned DB container and PIDs were gone.

The dedicated quota cases now invoke the real native CLI warm-readiness probe
immediately before their HTTP sequence and attach its `reused: true` owner proof.
They verify the existing environment URL/owner first, and assert the entire
probe plus quota sequence finishes inside the configured quota window. This
prevents a short fixture window from hiding readiness consumption by expiring
before the assertions. No second app or database is provisioned.

### Accepted hosted-harness repair integration

Root independently accepted `repair/5b7b19a8-harness-ci` at
`23b9eff1a05dc5c4c1cf24b3dfe975270f3d677f`, based on this PR's `72c4991858`.
The five-path patch compacts canonical/fallback instruction bodies without
changing their obligations, restores their complete privacy union, strengthens
privacy parity coverage, and reconciles stale inventory pins with the existing
privacy-example topic. Original byte ceilings, catalog, routing rows, registries,
inventories, rejection checks, runtime and dependencies remain unchanged.
Root independently reran the eight-file Node24 gate: 245 passed, zero failed or
skipped. Own integration will use a non-fast-forward merge on this feature
branch, re-run the exact affected gate and instruction budget, then rebuild the
final managed app and execute three native rounds. No hosted-green, native
approval, packed-preset/certified-lane or human-QA claim follows from that gate.

- [x] 6.1 Integrate accepted harness branch and revalidate the exact eight-file gate. — merge `446ed630b0`; 245 passed, zero failed/skipped; instruction-budget check passed.
- [x] 6.2 Record final head, rebuild the owned native environment, and verify three distinct complete rounds. — 9ec48e290b; actual head proof, same environment and three complete native rounds retained.
- [x] 6.3 Reconcile three source-engine reports at that head, publish evidence, and perform owned cleanup/claim handback. — terminal completion at5243d46e, root independently accepted; single outcome7818680684 and exact lease release19:52:55 UTC are externally verified in platform-root-terminal-acceptance.json.

The original generator LRU fix remains intact at `b3ea8f975959f5f510784e77d59e56bf3e185431`,
authored by Bernard van der Esch <b.vanderesch@gmail.com> on
2026-12-17T16:15:21+01:00, cherry-picked from
`342dde328f7219355f749515d8502c47ac673965`. Own integrated-head Node24
Jest execution of `module-facts.example-fact-coverage.test.ts` with the actual
CI `NODE_OPTIONS=--max-old-space-size=1024` passed 37 tests in 19.7 seconds;
peak process RSS was 786216 KiB. No heap cap or assertion changed.
A nonfatal duplicate fixture package-name warning was observed.

Fresh hosted results at `530fd637a7` remain incomplete: the main test job
failed during native dependency installation (`node-gyp` extraction input),
and timezone shard 1 failed a sales command-registration expectation for
`sales.documents.retire_creation_key`. Logs were read; the latter was referred
to root as outside this task's source scope. Pending jobs are not substituted
by these local checks. The final native qualification and source-engine
rounds will use the next published head, without claiming hosted-green.

### Fresh-base hosted Sales inventory repair

Root independently accepted the single-line test repair
`c4973b612349df88d809dfadf1b1687a5289ee54`. Fresh trusted `main` is
`2bccd51720` and contains `sales.documents.retire_creation_key`; the old
base `d511691ab8` does not. Integrate the fresh base by ordinary non-fast-forward
merge, then cherry-pick only the accepted test commit with its source trailer.
Do not author Sales runtime changes or copy the unrelated CSV branch.
Root independently verified the exact registration target (10 passed) and
generator target (37 passed) under the 1 GiB CI heap cap.

The full three native rounds at `9698b94aa7` passed all five required cases
each, zero unexpected/flaky outcomes. All owned services/database were stopped
and zero fixture rows verified. Preserve these raw results at their original
head; rebuild and repeat qualification after the base integration, then audit
source-review applicability against the resulting head. The five original
production surfaces have no changes in the fresh-base delta.

- [x] 7.1 Merge the verified current base and cherry-pick only the credited registration test repair; run its exact target. — base merge `f7ec1a14b5`, credited cherry-pick `a832be3256`; exact registration 10 passed, generator 37 passed under the CI 1 GiB heap cap.
- [x] 7.2 Rebuild one fenced managed environment and execute three distinct native rounds at the resulting code head. — 9ec48e290b after normal base2bcc integration and accepted Sales inventory repair.
- [x] 7.3 Reconcile source rounds, publish one final evidence outcome, clean owned resources and hand back the exact claim last. — terminal completion at5243d46e, root independently accepted; single outcome7818680684 and exact lease release19:52:55 UTC are externally verified in platform-root-terminal-acceptance.json.

Own fresh-base validation passed: registration 10/10 (5.0 s), generator
37/37 (15.3 s, peak RSS 767948 KiB), both at `a832be3256` with the
unchanged 1024 MiB V8 heap cap. Nine original platform runtime/native-test/lockfile
blobs are identical to the already qualified `9698b94aa7` head. The accepted
Sales test retains `c4973b612349df88d809dfadf1b1687a5289ee54` as a cherry-pick
source trailer; it preserves the complete ordered command assertion.
The full new-head native run remains pending and is not inferred from that
blob proof or the previous three-round reports.

### Third source pass: optional audit module boundary

Root found a major new coupling failure at the fixture's hard runtime import
of the optional `audit_logs` entity (`R1:example:audit_logs`). This is an
actionable fixture defect, not an inherited baseline failure. Stop the owned
bootstrap before editing. Replace the hard dependency with canonical optional
`actionLogService` resolution, fail closed before writes when absent, and
create replay audit rows through the existing service. Preserve exact actor,
tenant, organization and resource boundaries during cleanup. The service
returns detached rows and exposes no delete API; coordinate a legitimate
cleanup seam rather than using a class-name/metadata trick or changing its
production contract. Mirror the template, run missing-service guards and the
unchanged coupling checker, obtain a fresh source rereview, rebuild and execute
three actual new native rounds. Historical `9698b94aa7` reports retain their
original head and do not clear this architecture finding.

- [x] 8.1 Remove the hard optional-module dependency and prove missing-service no-write behavior and exact fixture cleanup. — fc5a47c806; canonical optional DI,18 guards, exact audit identity checks and owned-environment audit disposal.
- [x] 8.2 Pass the actual module-coupling check and focused guards; re-review the resulting source. — 18 guards pass independently and locally; coupling0new/0stale/0preset breaks; root corrected source clear.
- [x] 8.3 Rebuild the managed environment, qualify three native rounds at the fixed code head, publish evidence and perform terminal cleanup. — 9ec48e290b; native three rounds/public raw evidence/owned environment cleanup complete. Terminal PR summary and claim handback remain5.3.

Root accepted the conservative cleanup seam: canonical shared `tryResolve`
soft-resolves the existing audit service; no runtime entity import remains.
Replay creation uses its actual `log` API with accepted `executionState: undone`.
Cleanup validates known log/source IDs against exact actor, tenant, organization,
command and fixture resource identity, then deletes only the owned Todo. Its
response explicitly declares `auditCleanup: disposable-environment-teardown`.
Native tests assert that response and subsequent Todo absence. Real audit
records remain until exact managed database disposal; report their actual
pre-stop count separately from zero Todos/active fixture roles. Prove the
cache/queue are private and remove owned cache resources after stopping all
own processes. No test SQL, production API addition, name/metadata workaround,
fixture baseline exception or dependency change is needed. Root's later
retention decision supersedes its earlier integration-only SQL authorization.

Root's source rereview also found an integration-policy violation: the new
spec set its own 180-second budget. Remove that override and its template
mirror; the unchanged central configuration owns the 20-second default.
Historical actual test bodies were below 10 seconds, so no timeout/retry
relaxation or production fixture change is justified. The owned `fc5a47c806`
bootstrap was stopped before this test-only edit, with no native QA counted
at that head. The next managed build and all three native rounds will use
the resulting head; its runtime route is identical to `fc5a47c806`.

### Latest-main harness conflict resolution after qualification

Corrected code head `9ec48e290b` passed three actual native rounds: each
3 recovery cases under the unchanged central 20-second budget plus 2 quota
cases; zero failures/flakes. Four cases for the other quota profile were
explicitly skipped per round. Each round also passed actual Vite/Rolldown
bundling and loopback-bind checks. Root independently reran all 18 guards.

Cleanup verified zero fixture Todos/active roles and **18 retained audit rows**
across 15 operations/9 actors before disposal. Audit command IDs are encrypted;
the count used plaintext fixture resource identity. The exact owned database,
six PIDs, private SQLite cache and local queue were removed; 12 owned capture
append rows were restored. Raw results retain their actual code head.

Live `main` advanced to `ec3f86a713571ff709b1664b3cd19914620891d4`, including
independent harness repair #13027. Root authorized a normal base merge and
resolution of the three harness conflicts against current upstream semantics,
retaining all privacy/tableless/classification/posture/test obligations and
strong inventory assertions. Preserve all unrelated upstream work. Re-run the
exact eight-file harness gate and instruction budget. Prove the tested own
production/native/helper/lock/config blobs unchanged; carry explicitly scoped
qualification applicability, never claim new live tests at the merge head.
A relevant runtime delta or failure would require fresh qualification.

- [x] 9.1 Merge the verified current main normally and resolve only the owned harness conflicts, preserving upstream rules and stronger assertions. — e025d1897d; normal mergeec3, stronger accepted harness obligations/tests retained with all unrelated upstream changes.
- [x] 9.2 Revalidate the exact harness/budget targets and prove scoped runtime/native/config identity to the actual live QA head. — e025d1897d;245 harness tests pass, budget pass,18 guards pass, coupling0new;34 owned changed blobs and19 named runtime/native/config blobs equal actualQA9ec.
- [x] 9.3 Publish final source/evidence applicability, update actual progress, and complete the terminal owned claim handback after parent acceptance. — terminal completion at5243d46e, root independently accepted; single outcome7818680684 and exact lease release19:52:55 UTC are externally verified in platform-root-terminal-acceptance.json.

## Scoped completion and remaining delivery gates

Actual live QA code head: `9ec48e290b4c6f097e11b695090fc106b230b07c`.
Published resolved merge: `e025d1897daf1131b6f07c231452e4f17260c9a9`,
containing current main `ec3f86a713571ff709b1664b3cd19914620891d4`.
All34 PR-owned changed blobs except this progress document, plus19 named
production/native/helper/dependency/configuration blobs, are identical to the
actual live QA head. This carries explicitly scoped applicability; it does not
claim live tests executed at the later merge or documentation head. No raw
report head, timeout, retry, case, cap, baseline or human gate was rewritten.

Three substantive source review/autofix rounds and three actual native rounds
are complete. Root's final third-pass report preserves the initial coupling
and timeout findings and their resolution. Own final pre-disposal proof showed
18 retained audit rows/15 operations/9 actors, zero Todos/active fixture roles;
the exact owned database, six PIDs, private SQLite cache and local queue are
removed, and12 own capture append rows were restored. Original source author,
coauthor, date and source-trailer ledger remains intact; allfive source branches
remain retained and original PRs closed.

The full hosted nine-command gate and independent native/human approval are
not claimed. They remain with root/maintainers; this PR remains open and
unmerged. This final change is progress documentation only. Terminal outcome
publication, normalized guarded labels, parent acceptance and exact owned
claim release occur after source publication and are recorded externally.

## Commissioned latest-main CLI cache reconciliation — 2026-12-17

Owner: run `37864397-5939-45f9-8c8c-d549f1c41c4a`. Starting public head
`5243d46e958c18d615672e43c85e195d5319f6ac`; freshly verified actual main
`bff920de6b1f9dc46d4f070ab35c031fa4583bd8`. Prior run `2c557fec` is
terminal and root-accepted, including its external final actions in 5.3/6.3/7.3/9.3;
its exact lease was released at 19:52:55 UTC. This is a new claim and isolated
checkout, not same-login reentry or age-based recovery.

### Phase 10: Resolve only the new actual-main CLI conflict

- [x] 10.1 Commit this bounded continuation plan, then normally merge verified actual main; resolve only `module-extension-facts.ts` to the exact upstream blob and retain its new LRU regression plus all nonconflicting upstream work. — plan0423460470, normal merge3926c5402f; canonical blobbc9a95833e034b525d989632194820630ff0f663.
- [x] 10.2 Run exactly `module-extension-facts.test.ts` and `module-facts.example-fact-coverage.test.ts` on own source with Node24 and the actual1024MiB V8 heap cap; prove all33 other previously owned changed blobs and named native/helper/config/lock blobs unchanged. — merge3926c5402f:58/58 tests (21 extensioninclLRU +37 examplecoverage),0fail/skip;13.94sec,maxRSS882952KiB;33owned and18named blobs exact9ec/5243,4strongharness exact.
- [ ] 10.3 Update the existing single outcome/body/current-head triage through guards, publish ordinary non-force existing-head update, record provenance/current CI/cleanup, and release only this exact owned lease last.

Both generator versions already implement the same bounded256-entry LRU,
hit promotion, oldest-entry eviction, parse and missing-path semantics. The
upstream explicit cache guard replaces the existing optional-chaining guard;
no second cache port or new runtime implementation is needed. Upstream adds
a meaningful257-file eviction/hot-promotion/reparse/fact-equality regression.
Preserve Bernard's original `b3ea8f975959f5f510784e77d59e56bf3e185431`
(342dde provenance, identity/date) and upstream kmrosiek history.

Historical source/autofix rounds and the15 actual native passes remain tied
to `9ec48e290b4c6f097e11b695090fc106b230b07c`, with scoped blob identity
and the generator's semantic equivalence explicitly stated. No live execution
at this new merge head is claimed or required for this bounded cache repair.
The full hosted nine-command gate, independent native approval and human QA
remain pending and unwaived. No install/build/service/full-suite/CLI borrowing,
new feature/dependency/governance/runtime-permission change, history rewrite,
base push or PR merge is authorized. Unexpected relevant deltas or failing
targets stop this repair and go to root without a broader fix or waiver.


### Phase 10 verification and external terminal handback

The normal merge is `3926c5402f1733e27316279491510950c0280b7d`, with
parents `04234604704fc5530727d85588ebd048abec739c` (plan-only) and
`bff920de6b1f9dc46d4f070ab35c031fa4583bd8` (actual main).
The new regression test blob is `56a481b082d6b61e70e92c0cb9cc57362cb82fdf`,
identical to upstream. It exercises257 source files, hits/promotes entry0,
evicts entry1 on overflow, proves entry0 stays hot without another read,
reparses entry1 and checks equal extracted facts. Full old/new generator files
are identical after replacing only the cache-hit guard block; bounded256LRU,
missing-path null, parse and insertion/eviction code are otherwise byte-identical.

Own two-target Jest run on that merge:58passed/0failed/0skipped under
`NODE_OPTIONS=--max-old-space-size=1024`, Node24.22.3, local runner. Own source,
transformer and config paths and own CLI workspace link were fenced before
Jest. Existing third-party dependencies were reused without installing or
building. The cap is1024MiB old-space; V8 reports1216MiB total heap including
young space on this build. An initial missing timing utility and overly strict
preload total-heap assumption both stopped before Jest; no test assertion or
heap flag was changed. The actual run used Python resource timing and passed.

All33 other previously owned changed blobs and18 named native/helper/config/
lock blobs match both9ec and5243, including the4 stronger harness files. The
12-source credit ledger remains byte-identical. Bernard's original b3ea8f9759
commit remains an ancestor with unchanged author/date and342dde source trailer;
342dde itself is not a local object, so no additional ancestor claim is made.
Current main's kmrosiek CLI, Patryk Sales and Rafal WMS commits are ancestors;
all unrelated upstream changes were retained. No duplicate cache implementation
was authored, and no relevant unexpected runtime/config/dependency delta arose.

Historical3source/autofix rounds and3actualNative rounds/15requiredpasses stay
at9ec with scoped applicability plus this sole generator semantic equivalence.
This final update changes only the progress plan after the tested merge.
No native execution at3926 or the later documentation head is claimed.
Full hosted9gate, independent native approval and human QA remain unwaived.
Phase10.3 is deliberately an external final action after this last source
commit: read back the ordinary head push, update existing outcome/body/triage,
record current hosted CI and cleanup, then release only own exact lease last.
Its completion is recorded externally in platform-cli-base-followup-final.md/json
and the single existing PR outcome; no source write follows lease release.


## Commissioned lesson catalog metadata correction — 2026-12-17

Owner: run `ff96d480-7195-45a3-9bcf-6efd04267c76`, starting exact public
head `649adaf353a82a1e95f292e944273b87257d79ff`. Parent completed only
terminal-state bookkeeping for its own prior delegated claim before this fresh
normal create-only acquisition; no force or foreign-owner recovery is used.

### Phase 11: Deduplicate one lesson topic without changing its rules

- [x] 11.1 Reproduce the exact hosted lesson-schema failure with own-source Node24, remove redundant `module-coupling` from the one lesson and its matching index row, retaining six important concepts and every byte of lesson prose. — e7f181beef; actual Node24 red reproduced the sole2..6topics error.
- [x] 11.2 Run the actual targeted Node24 lesson test and catalog validator; prove unchanged validator/caps/tests, runtime/CLI/native/harness blobs, original credit records and source ancestry. — e7f181beef;5/5tests,0failed/skipped, validator green;31/33owned blobs exact and2metadata-only,18native/helper+4harness+canonicalCLI/regression exact, prose/12-source ledger byte-identical.
- [ ] 11.3 Publish ordinary existing-branch update after the fresh head fence, update the existing single outcome/body/current-head triage/rationale, preserve QA/changes-requested, report current hosted CI and cleanup, then release only this exact owned lease last.

Scope is exactly the lesson front matter, its necessary matching catalog row
and this existing plan. The hosted failure is test job154642729908 of
run50147209502; workspace Jest passed but Test scripts rejects seven topics
because the catalog schema accepts two through six. `module-boundaries` retains
the module-ownership concept while `template-sync`, `public-contracts`,
`custom-fields`, `i18n` and `native-fixtures` remain distinct routing topics.

No production, generator, CLI, contract, native fixture, test, timeout, cap,
baseline, dependency, workflow or governance rule changes. No install/build,
service, full-suite, base merge/push, history rewrite, native approval or
human-QA waiver. Historical native evidence remains tied to9ec with scoped
identity; full hosted CI and independent/human acceptance remain unverified
and owned by root. The external final action11.3 is recorded in the existing
PR outcome and root Assets after the last source commit.


### Phase 11 verification and external terminal handback

Actual local Node24.22.3 red run at plan52856dd694 reproduced exactly the
hosted catalog error (one failed catalog assertion, four passed). Actual local
Node24.22.3 green run after implementatione7f181beef passed all5tests with
zero failures/skips; the direct catalog validator also passed. The test and
its sole relative checker import resolve inside this own linked checkout;
remaining imports are Node builtins. No dependency link, install or build was
needed. Validator/test source, two-through-six topic rule and budget caps are
unchanged. `git diff --check` passes.

Only two metadata lines changed outside this plan. Every byte after the
lesson front matter is identical (SHA256
`53e7b2a8ba8819689420e1512b1c8755fdadefd91980befc6608af3ae95a81aa`).
Of the prior33owned files,31retain identical blobs; the other two are precisely
the lesson header and its one matching index row. All18named native/helper/
configuration/lock blobs,4strongerharness files, canonical upstream CLI generator
and its newLRUregression remain exact. All other tree blobs are unchanged.
The12-source provenance ledger is byte-identical and prior ancestry/Bernard
identity/date/342dde provenance remain intact. Historical3native/15passes stay
at9ec; no native execution or full hosted-gate success at this head is claimed.

The final progress commit changes only this plan after testedimplementation.
Step11.3 runs externally afterward: ordinary existing-head push under fresh
SHA/lease/reset fences, existing outcome/body/current-head triage/rationale
update, currentCI/cleanup evidence and exact owned lease CAS release last.
No source write follows release. Root owns independent acceptance, required
hostedCI follow-up and unwaived independent approval/humanQA. Existing
changes-requested and QA labels are preserved; no selfapproval is submitted.


## Commissioned common CI test correction — 2026-12-18

Owner: run `c63126e9-5d7e-40b3-84a0-aa93467d8732`; exact trusted starting
public head `85282e1a35b61df611bfcc9f3c8c954a42aa9bdc`, fresh normal claim.

### Phase 12: Preserve canonical reconciliation and all existing race oracles

- [x] 12.1 Verify accepted single-test patch/source/provenance identity, then carry only credited test commit0c1b42ea25; retain strict canonical metadata/schema, legacy fields, first/replay nonleakage and every other race oracle. — 89cd98b714 (credited0c1b42ea25); source/patch identity exact.
- [x] 12.2 Run actual own-source Node24 whole-file real PostgreSQL31 cases with unchanged default6x50 stress/parallel10/pool10/timeouts; run exact Node24 docs4 and prove every other tracked blob/credit unchanged. — 89cd98b714; red30/1 then green31/0/0skip,6x50zero violations; unchanged inventory docs4/4; all other blobs/12credits exact.
- [ ] 12.3 Publish ordinary existing-branch update under fresh ownership/head/reset fences, update existing outcome/body/current-head triage/rationale, record exact CI and cleanup, then release only this exact owned lease by atomic expected-SHA compare-and-delete LAST.

Source identity at85282 matches accepted privacy64ca/pre0c1b for the test,
producer, reconciliation helper/schema and operation/public sanitizer. Accepted
commit0c1b42ea25 changes only the test and has verified original author/date.
Only this test and this existing plan may change. The reviewed storefront tree
is exactb5f81aa889f6896e3ab448af7f27f9260c05d170, but the JSON is510af819,
with an existing reasoned storefront-ui entry from85282. Conditional missing-
entry repair is therefore inapplicable; preserve the current JSON exactly.

No production, gate, schema, API, timeout, rounds, skip, provider, dependency,
lockfile, workflow or other PR mutation. Preserve all runtime/quota/CLI/native/
harness/credit records. Historical3native/15passes remain tied to9ec; this
bounded expectation-only correction requires no new native/browser rounds.
Full hosted CI, independent review and human QA remain unverified/unwaived.
Root owns parent acceptance and later CI; this run will not wait for CI or
substitute broad local gates for pending checks. Step12.3 is an external final
action recorded in root Assets and existing outcome after the last source commit.


### Phase 12 verification and external terminal handback

Actual own-checkout Node24.22.3/PostgreSQL16.16 whole-file execution reproduced
30passed/1failed/0skipped on the original85282 test, failing only the missing
canonical persisted metadata expectation. The exact accepted test patch at
89cd98b714 then passed31/31/0skipped in5.737s. All six default50-round stress
categories reported0violations; parallel10/pool10, gateON,30s/120s timeouts,
strict nested result/schema/legacy fields and all existing cases are unchanged.
First/replay canonical nonleakage and captured100/Exact100 are explicit.

Actual unchanged docsfile run:4passed/0failed/0skipped, Node24.22.3.
No inventory gap exists at85282: storefront treeb5f81aa889 is reviewed, but
JSON510af819 already contains a reasoned entry, so the conditional edit was
skipped. No speculative red inventory run or duplicate classification occurred.

Runner: local, no Compose app container running; compose configuration probes
could not interpolate missing OPENCODE_PASSWORD, so read-only actual Docker
container inventory established no app container. Only an owned loopback
throwaway PostgreSQL container/database was used; no credentials/configuration
were read or changed. Existing dependency aliases were local-only symlinks;
own Node/Jest resolver/compiler fences reject foreign workspace source.
Actual commands/raw results/source hashes/fences remain in parent Assets.

All tracked blobs outside test/plan remain85282-identical. Original plan prefix
and12-source credit ledger are byte-identical; prior immutable commit metadata
and Bernard342dde provenance remain exact ancestors. Canonical upstream CLI
256LRU/regression, quota/recovery/encryption/runtime/native/harness/config and
lockfile remain unchanged. No native rerun is claimed: historical15passes remain
at9ec with scoped applicability. Full exact-head hosted CI, independent review
and human QA remain outstanding and unwaived; no approving review is submitted.

Own PostgreSQL container/anonymous volume, aliases and Jest cache are actually
gone, test commands exited and trackedtree clean before this documentation-only
progress commit. Step12.3 runs externally afterward under fresh head/claim/reset
fences: ordinary existingPR push, single outcome/body/current-headtriage/rationale,
currentCI snapshot and original candidate released/in-progress removed; exact
expected-SHA lease compare-and-delete is LAST. Final completion/cleanup evidence
is external in platform-common-test-followup.md/json. No source/PR write follows
lease release. Root owns independent acceptance and later CI; no CI wait.


## Commissioned CRM selector correctness follow-up — 2026-12-18

Owner: run `c19af448-bb50-4d75-992f-2a147c580ab0`; trusted starting public
head `93e058d1aecb3f6405d55d7e801cf0c3d1d889d3`, fresh normal atomic claim.

### Phase 13: Keep linked-person assertions inside the People table

- [x] 13.1 Carry only the exact five canonical TC-CRM-088 corrections from b4391b9b234c51788a828217b82c9c565d22e4b1, preserving original author/date and full source trailer. — 95428c9fb0; exact canonical113c4e blob.
- [x] 13.2 Run the two closest existing unit suites and actual supported managed whole TC-CRM-088 native API/browser qualification with all normal guards, 12GiB build, hosted Enterprise flags and caller CRUD cache=true; retain raw source/dependency/build/runtime fences and all later oracles. — 95428c9fb0; units17/17, native2/2 firstattempt/0skip/0flaky, scoped ESLint passed.
- [ ] 13.3 Ordinary existing-PR branch push after fresh head/reset/ownership checks; update existing outcome/body/current-head triage/rationale; record CI without waiting, clean only own runtime/dependencies, then release original candidate and exact lease by CAS LAST.

The original test blob f33992d, people route, table wrapper/shared section and both
closest unit files exactly match the accepted failure packet. Header/page blobs
1442639/d060397 match that packet's current-main snapshot; differences from the
failed privacy source only wire deal-status vocabulary, leaving the person chip
outside the People table unchanged. No equivalent correction exists at93e.
Canonical b439 also edits hierarchy7700 and a different plan: neither is ported.
Only this test and this existing plan may change. The correction scopes four
list assertions through the existing personRow helper and proves Decoy visible
before filtering. All API/security/tenant/sort/linkedAt/unlink/create/stale-conflict
and cleanup assertions, production/runtime/CLI/quota/harness/lock/configuration
and the12-source credit ledger remain unchanged. No timeout/retry/skip or guard
changes, new dependencies, other PR writes, selfapproval or QA waiver.

Historical3native/15passes remain tied to9ec with scoped applicability. This
follow-up qualifies only the whole TC088 file; it is not another full-bundle
review/QA round. Full exact-head hosted CI, independent review and human QA remain
outstanding/unwaived. Step13.3 is external terminal work after the final source
commit, recorded in root Assets platform-crm-selector-followup.md/json.


### Phase 13 verification and external terminal handback

Actual private own-source Node24.22.3/Yarn4.17.1 immutable original-lock bootstrap
succeeded. Existing better-sqlite3/cpu-features compile warnings from node-gyp's
header downloader were resolved using exact24.22.3 headers and rebuilding only
those locked native packages; no manifest/lock/dependency changes. Private
checkout/dependencies/build/Yarn/Jest/header caches live under/tmp to protect
home free space. Existing cached Playwright1228 browser binaries are read only.

Actual unchanged DealPeopleSection.test.tsx and deals/[id]/people/__tests__/route.test.ts:
17passed/0failed/0skipped in4.639s; scoped TC088 ESLint passed. Authoritative
`yarn mercato test:integration TC-CRM-088.spec.ts --no-reuse-env --verbose --screenshots`
ran the committed entire file through the normal managed CLI, under Cezheavy,
normal12GiB and all guards: package134 build, generation/rebuild, app production
compile/TypeScript, ownPG16.16 initialization and real readiness all passed.
Whole TC088:2passed/0failed/0skipped/0flaky, both firstattempt,17.291s;
API1.064s and UI9.641s. The UI reached prefilter Decoy, matching/nonmatching
rows, name/recency sorting, unlink/surviving linkedAt equality, create-and-link,
server linkage and stale conflict. Recency screenshot and final screenshot
are retained with raw JSON/logs; trace/retry/config remain unchanged.

Own resolver/appDir/generated/builtCLI/dependency fences were verified before
services/run/stop. Built CLI sourcemap contents exactly match own committed
source. Actual generation/build/init/runtime/Playwright environments carry all
six hosted Enterprise flags true, caller CRUD cache=true, optimistic-lock=all,
12GiB and no typecheck/prebuilt bypass. Native source/environment fingerprint
is retained. All committed manifests and lock remain byte-identical.

Supported CLI finally stopped own runtime/PG; explicit supported stop reports
already-stopped. Own PG was bound only to127.0.0.1. No foreign service/database,
credential/configuration or source was touched. Raw proof and actual cleanup
are in root Assets platform-crm-selector-followup.md/json and this run's Assets.

Bounded author-side exact-diff review finds no issues; no independent approval
or human-QA waiver is claimed. Only TC088 and this existing plan change; all
other tracked blobs/runtime/CLI/quota/harness/credits are exact93e. Original
plan prefix/12-source ledger and immutable ancestry remain intact. Historical
3native/15passes stay9ec with scoped applicability; this2case follow-up is not
another full-bundle review/QA round. Full exact-head hosted CI, independent
review and human QA remain outstanding and unwaived.

Step13.3 is external work after this last source commit: fresh normal
head/reset/owner fences, ordinary existingPRbranch push, existing single
outcome/body/current-headtriage/rationale update, exactCI snapshot without
waiting, own scratch/dependency cleanup, original candidate released and
owninprogress removal; exact expected-SHA lease CAS release is LAST. Final
publication/cleanup proof is external, and no source/PR write follows release.
Root independently accepts and owns subsequent CI. No other PR mutation,
base push/merge, force push, new dependency or guard/budget change occurred.

## Commissioned hosted template parity follow-up — 2026-12-18

Owner: run `8cfbf32b-a56d-4e02-bfca-f15b237cac5d`; starting public head
`12766542ba842f4fe4f07ca3e1ef960e58e617f3`, fresh exact atomic lease.

### Phase 14: Integrate actual base and mirror canonical TC-EXAMPLE-015

- [x] 14.1 Normally merge actual main a920f64619f30fec071c95d4f672f1126deb03e9, preserving every upstream change and original ancestry. — 905d0c576c2bb54179fed5260a6f223ff99dd281; clean non-fast-forward merge, no conflict resolution.
- [x] 14.2 Reproduce the actual base-merged parity failure under Node24, repair via canonical template tooling, retain only the canonical two-line mirror and verify unchanged assertions. — 2a181ed95e; red3/1 then green4/4, zero skips; full template-sync check and diff hygiene passed.
- [ ] 14.3 Ordinary existing-PR push after fresh head/reset/ownership fences; one author COMMENT re-review after current-head triage; update existing outcome/body/rationale; clean owned links/processes, mark original candidate released and remove only own in-progress, then exact lease CAS delete LAST.

Causal distinction: the standalone12766542 app/template pair was IDENTICAL at
c43d97c0fc3710f160424ce432bbd54985af2b0b. Hosted synthetic merge
eeb6f1b56f949fe59c9aaeb857e4ebc343fc9b27 into main22cf5d2ec inherited
the app-only Next-subpath hook. Actual maina920f646 and own merge905d0c57
have app3378122780e417747b9b61cc63cc22825e613338 vs templatec43d97c.
The real unchanged parity test at112 fails only this file with exact hosted
SHA256 prefixesc36259914101/d73021840fa2. Canonical scripts/template-sync.ts
--fix changes one file and no package template; no unrelated edits need revert.
Own diff adds only the existing installNextSubpathResolveHook import and its
call immediately before bootstrapFromAppRoot. Every assertion, selector,
timeout, retry, guard and other byte of the fixture and parity test is intact.

Runner: local isolated linked checkout, actual Node24.22.3, existing read-only
third-party tsx4.23.12/glob14.0.6 via two owned links. ESM/CJS resolution fence
rejects foreign source; own parity test and own template-sync script execute.
No install/build/generate/app/DB/browser/native run or broad local gate.
The borrowed dependency checkout has a different lock blob (44616691 vs own
03c50b5b); exact resolution/version/lock identities are in raw evidence. No
manifest/lock change or foreign workspace source execution occurs.

Base integration is separately inventoried, not attributed to the mirror fix.
Of45 named retained blobs,43 remain12766542-identical. Two upstream changes
are explicit: Playwright config adds only currency/sales test-specific60s
entries (exact main); payment-gateway PG test strengthens detectedAt to an ISO
regex from main while retaining the branch's explicit replay nonleakage check.
Neither is an own runner/budget/assertion edit. All upstream paths and raw
merge delta are inventoried. Original commit authors/dates/coauthors,12-source
credit ledger, Bernard342dde provenance, quota/recovery/encryption/CLI/native
and four stronger harness blobs remain intact. All five originals stay closed
with exact source branches retained; no source-PR write occurs.

Historical3native/15passes remain tied to9ec with scoped applicability. No new
native qualification, full exact-head hosted success, independent approval or
human-QA waiver is claimed. Full configured nine-command hosted gates remain
unverified at the new head; pending checks are not replaced locally. Existing
changes-requested, priority-high/risk-high, QA and CI scopes remain. Default-main
critical Dependabot630 remains outside this repair. Root owns later CI and
independent acceptance; this task will not wait for CI.

Phase14.3 is external terminal work after this plan commit, with final proof in
root Assets platform-template-parity-followup.md/json and raw evidence. No
source/PR write follows exact lease release; pre-existing pkarw assignment and
root ci-monitoring marker remain. No base push, PR merge, force/history rewrite,
new PR/dependency/provider/tool/credential or protected12984 action.

## Commissioned mobile push-status wrapping follow-up — 2026-12-18

Owner: run `c061e01a-5b2d-4062-b4cf-72696a68f1a1`; observed head
`8e6525c6df24938944f44dd60a18d117202e4f2f`. The root qualified the
fixed-height Tag's multiline child overflow from both actual hosted failure
screenshots (run `50211652649`, shard15/15). Limit this correction to the five
local `pushStatus` Tags, reusing this page's existing
`h-auto min-h-6 max-w-60 whitespace-normal py-1` pattern. Keep text, variants,
dots, titles, capability/expiry/permission predicates and actions unchanged.

### Phase 15: Qualify the bounded mobile layout correction

- [x] 15.1 Verify fresh ownership/trust/head and preserve the original three-case spec, guards and source credits; run the exact preimage through the managed native runner. — exact8e6525; local3PASS/0fail/0flake/0skip, not a local red reproduction. Hosted native red remains separate evidence.
- [x] 15.2 Apply only the five qualified Tag classNames and prove unchanged native3case green plus genuine touch, full-label/menu ratio1, no document overflow and measured row containment. — d41ebe256e; final unchanged3PASS/0flake/0skip, stable temporary native probe1PASS/0flake/0skip.
- [x] 15.3 Re-review the tiny delta, deliver to this existing PR, preserve original provenance/QA requirements, and clean all owned resources before exact lease CAS deletion LAST. — ordinaryf5413443c0delivery,8safe immutable evidencefiles; owned runtime/PG/volumes/ports/processes/private checkout/deps/build/cache/probe removed. Terminal metadata/candidate/label handback precedes CASLAST; actual CAS readback belongs to the final root report.

The local preimage result must remain visible alongside the hosted red; it is
not permission to weaken an assertion, timeout, retry, viewport, runner,
shared primitive or provider. The temporary native probe is disposable and
will not ship. Historical15native passes still belong to9ec48e290b; this
follow-up does not establish another whole-bundle QA round, current independent
approval, full hosted CI or human batch QA.

### Phase 15 verification

Runner: own-source private checkout, Node24.22.3/Yarn4.17.1, exact immutable
lockfile, repository-managed disposable PostgreSQL and headless Chromium.
All six Enterprise flags and CRUD caching stay true. Package build, generate,
rebuild, initialization, production app compilation, normal Next TypeScript
(102s), readiness, encryption and credential guards passed; no bypass flag.
Scoped ESLint:0errors,2pre-existing untouched Hook-dependency warnings.

The original native watch spec is byte-identical (SHA25632989abc95df37f8b698fb0ceb4ecd25be9ea0bdafd0dde8155b27560183a02f).
The first candidate run had2passes+1mobile flake (badge ratio0.5 for5000ms,
retry passed); retain that failure and screenshot. A justified unchanged
repeat then passed all3cases/0retry/0flake/0skip with fresh fixtures, including
the API matrix, exact full Polish label, menu, overflow and401/403/404/privacy.
Do not conflate these runs or claim stable hosted CI from the clean repeat.

The paired temporary native probe SHA25631dd056f1d22eb9407d1f50c0b1dd08808f721abdae3424185ebe0cd80ac22b2
failed containment on both preimage attempts and passed once after the fix.
Its earlier fixture setup error (5rows versus required6) is retained separately.
All6labels/5branches now fit Tag/row geometry: expired child96px/Tag106px
(previously96px/24px), active32/42, failed64/74, push-driven32/42 and
push-driven-failed48/58. Each label and the menu has intersection ratio1;
document overflow0. Actual390x844 isMobile/hasTouch context recorded trusted
touch pointerdown/up, touchstart/end and click from one trigger.tap(), no
keyboard event or fallback/force. Actual screenshots were inspected.

This remains a five-class correction, with predicates, full translations,
variants, dots, titles, permissions, actions, all other source and all12credit
records preserved. No public contract, provider runtime, shared primitive,
original test/config/oracle/timeout/retry or dependency change. Full hosted CI,
current independent approval and human batch QA remain unverified/unwaived;
no CI wait, base merge, source closure or other PR action belongs to this run.

### Phase 15 external terminal handback

The existing PR received the ordinary non-force update; screenshots, safe
geometry, all run distinctions and the scoped author-side source review were
published to its existing evidence branch. No independent approval is implied.
Both managed runtimes stopped through the supported own-checkout CLI. Their
app/worker/browser PIDs, PostgreSQL containers, anonymous volumes, Ryuk and
four app/database ports are gone. Owner-fenced private checkout, dependencies,
generated/build outputs, headers, native probe and task caches are removed.
Four long-lived developer services and shared browser/package caches remain.
A pre-existing foreign transient was already absent during red runtime;
this run never stopped/deleted it. Cleanup evidence discloses that distinction.

The original candidate and only this run's in-progress label are released
before exact expected-SHA lease deletion LAST. Root
platform-mobile-watch-fix.md/json and hash-pinned raw evidence record the actual
terminal readback. No source/PR mutation follows that final lease release.

### Phase 16: Current-main equivalent factoring conflict

- [x] 16.1 Normal merge actual remote main `d41a21b1436c7646d11c68561a3c5081dd236bad` into public `6d83f49e1a12b15a5c66ebfda9116d2b37011cf5` — `af4a58b0f38a6fedda0b90d059e903c276f75abb`.
- [x] 16.2 Sole conflict: communication_channels profile page; exact upstream blob `a1cb391666c3fc348d02a0540c076f5520c31205`, five identical effective `h-auto min-h-6 max-w-60 whitespace-normal py-1` values.
- [x] 16.3 Static local TypeScript6.0.3 parser: zero syntax diagnostics, all15Tags free of duplicate className, all5pushTags have exactly one; whole-page AST equal after only constant expansion/attribute ordering; diff hygiene passed.
Normal upstream integration changes86paths:85exact-main blobs and the automatic lesson-index union; full inventory retained in root follow-up. No unrelated repair or security re-review.
Original plan prefix/12-source ledger, immutable authors/dates/coauthor/source trailers and retained source branches remain preserved. Historical f413 native3PASS/touch1, preimage3PASS and first-candidate mobile flake remain distinct; no native rerun is claimed.
Delivery: ordinary existing-PR update, current-head triage and author COMMENT; historical6d83approval/checks do not approve this merge. Full new-head hosted CI, independent review and human batch QA remain outstanding/unwaived; root owns CI, no waiting/reruns here.
Original claim-candidate release and owned in-progress removal precede exact owned lease CAS deletion LAST; actual terminal readback is in root `platform-current-base-conflict-followup.md/json`.
