# CSV regional export supersession

Status: complete
Engine: om-auto-create-pr (steps: 6, --loop: no)
Claim-Run: 2f627d0c-e4eb-45b2-b1eb-45c8e7a27056
Source: #11951 at 3dda0c1840fe73574b1b3968ff28a0e906664a88
Base: main at 50a0d1f9a195d3d162d103a164d59502fd1f9499

## Goal

Account for the complete corrected CSV source and its regional spreadsheet-opening requirement, preserving current comma exports and formula protection. Deliver a credited replacement only after three substantive review/autofix and three actual native headless API/browser export QA rounds.

## Grounding and scope

The source's net runtime change adds semicolons to quote triggers (87564e582332cbe3b389fcd7b64351c97850e550), with ordinary-value regression tests restored by fdaa5d1c8641bffe0c7161a311fed55e37223032. All source commits are authored by open-mercato-maintenance[bot]; their original identity/date and source SHAs will remain in carried commits. The earlier lossy 9ab36f2f25 implementation must not return.

Fresh main already contains stronger formula neutralization from ad518654ad (#12769) and newer column disambiguation from 1d1cb5ccb4 (#12554). Retain both. The advisory GHSA-2mrw-6pr3-c2p6 describes semicolon-based formula injection, explicitly without an Excel execution. #12491 concerns WMS imports and is not an export replacement. No covering open replacement was found.

Authorized design assumption: leave existing comma-delimited defaults and signatures compatible; add an explicit semicolon option to the shared serializer and audit-log export, using existing UI primitives and translated labels. Preserve current scoping, filters, redaction, and permissions. Do not equate RFC-style dialect round trips with execution in desktop Excel.

Non-goals: changing CSV import, default export dialect, formula-neutralization policy, unrelated modules, CLI/reset behavior, pipeline config/lockfile, dependencies or design-system governance.

## Implementation plan

### Phase 1: Grounding and compatible implementation

1. Record a focused API/compatibility spec and credit the corrected source's semicolon quoting without reversing main security fixes.
2. Add opt-in semicolon serialization, audit export query/UI/locales and focused unit/integration coverage.

### Phase 2: Verification and publication

3. Run scoped unit, strict types and lint checks; use current-head GitHub checks first for review validation.
4. Provision native managed disposable services and execute three actual headless native app/API/browser QA rounds, with fixtures cleaned and screenshots posted.
5. Run three substantive om-auto-review-pr --autofix passes, post evidence, and resolve findings.
6. Mark ready and supersede #11951 only after all intended behavior is verified; publish parent artifacts, stop owned processes and release claims.

## Risks

Quoted semicolons alone cannot preserve a comma table when opened using a semicolon separator. An explicit semicolon export supplies the correct dialect; desktop Excel execution remains a separately named evidence limitation unless actually run. Native environment failures, foreign claims, unavailable review/CI or permissions are reported as exact blockers, never waived. Source ownership was acquired atomically after historical recovery 7575703826 and released successors were verified.

## Progress

PR: #12976

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Grounding and compatible implementation

- [x] 1.1 Record spec and credit corrected source quoting — 2101a7c3fa, 1e4e775c34, 2aa9287ca4
- [x] 1.2 Implement opt-in regional export and regression coverage — 2aa9287ca4

### Phase 2: Verification and publication

- [x] 2.1 Run scoped validation — 943a6d50ae; 133 units, strict types, changed-file lint, native build/generate/build/app gate
- [x] 2.2 Complete three actual native live QA rounds — 943a6d50ae; [round 1](https://github.com/open-mercato/open-mercato/pull/12976#issuecomment-7808190771), [round 2](https://github.com/open-mercato/open-mercato/pull/12976#issuecomment-7808252476), [round 3](https://github.com/open-mercato/open-mercato/pull/12976#issuecomment-7808257008)
- [x] 2.3 Complete three review/autofix passes — [source 1](https://github.com/open-mercato/open-mercato/pull/12976#issuecomment-7806996407), [source 2](https://github.com/open-mercato/open-mercato/pull/12976#issuecomment-7807419388), [source 3](https://github.com/open-mercato/open-mercato/pull/12976#pullrequestreview-6392753859)
- [x] 2.4 Publish completion and clean services/claims — native services stopped and tracker evidence published; final exact-SHA claim release follows publication, with verified release recorded in the parent final artifacts

## Completion evidence and limits

- Runtime/test head: `943a6d50aef090135122cf94fa34f96940a5291e`; final documentation checkpoint does not change runtime.
- Native rounds each execute four real API/browser cases with fresh fixtures, English/Polish desktop and 390px screenshots, actual comma/semicolon downloads, quotes/CR/LF/Unicode, undoable filter and real self-only/denied/anonymous permissions. No static/unit/collection counts as live QA.
- First browser preflight exposed a page-vs-popup request listener in the test. The BrowserContext fix retained all assertions and timeouts. One wrapper SIGTERM after success was excluded and replaced with a clean run.
- Native Next type checking exhausted its default 8 GiB heap; the supported 12 GiB build setting passed without disabling any gate. Native owner-aware teardown removed the owned app/workers/database and restored test capture side effects.
- Actual resolver/source/generated/package paths are inside this isolated worktree. No shared generated artifacts were reverted. No developer data, real secrets, production dependencies, CLI/reset behavior, lockfile, common pipeline config or DS governance changed.
- Fresh main `9fc524a3b7bff2db8a359d0f629793d9a4190f1c` adds export-audit instrumentation. A read-only merge preview retains both it and this regional mode; no base merge was performed. Native execution is pinned to base50a0, so hosted CI must still verify the current combined main.
- This run publishes source COMMENT evidence, not native approval. Human review/QA and desktop Excel execution remain explicit follow-up checks on the replacement. No CI-green or universal spreadsheet autodetection claim is made.
- Tracker closure is credited supersession, preserving the original head branch. Ownership release is the final tracker operation after this checkpoint; the final parent report records the observed terminal comments/refs rather than treating this plan as proof of release.

## Phase 3: Bounded current-base CI follow-up (91b7e812)

Authorized continuation on existing PR #12976 at `3330f47051319a9fb7c23928f062f5157a875c58`; preserve credited commits, released predecessor claims and source #11951 branch. The test-local CSV parser is already fixed in that head and must not be duplicated. Retained pkarw assignment is an acknowledged handoff; this run owns a new atomic claim.

- [x] 3.1 Verify the live head/base, complete claim history/reset and trust, exact failing CI logs, and upstream #13002 changes and passing jobs.
- [x] 3.2 Merge the latest actual PR base into this isolated PR branch without rewriting history, retaining formula/header hardening, default comma, opt-in semicolon/BOM, five locales, permissions, export auditing and every parser assertion.
- [x] 3.3 Review the final combined CSV diff and inherited findings; use exact-head hosted checks first and only scoped local fallback when unavailable. Rerun four current native cases if this continuation changes fixture/parser inputs; historical three QA rounds remain at `943a6d50ae`.
- [x] 3.4 Publish exact-head source review, honest CI/QA limits and parent artifacts; stop owned resources and release only this run's exact claim last. CI follow-up is bounded to configured 40 minutes; pending CI is never a pass or merge authorization.

This continuation does not merge the PR, reopen #11951, change defaults/dependencies/workflows/governance, waive checks, grant independent approval or claim historical QA on a new head. The older completion evidence above remains attributed to its original revisions.

### Follow-up checkpoint and remaining merge gates

- Fresh preflight confirmed exact3330, same-repository MEMBER/core author pkarw, retained assignment and released predecessor candidates; no human claim-reset or competing lock. Own run91b7e812 acquired atomic lock ee2e6152029010c7f18b29a6f91c34499bb3af89 without takeover.
- Plan checkpoint `f650b4ee3d` precedes clean merge `6d38619236363001cf68f63e71b1b5d7c671a8df`; its base parent is `d511691ab8dc06d9d8aa9442a3becb0ba359f75c`. Upstream #13002 merge `718619d069ed70483f4751f5c0a4362741ff9ee1` fixes exactly the sort-comparator and signup-consent assertions from run50085891008. Upstream run [50083714552](https://github.com/open-mercato/open-mercato/actions/runs/50083714552) passed both test and core-timezone1/4 at `fa8270ea5bf35c1815f7807ed9be8abf19819652`.
- The continuation makes no CSV runtime, parser or fixture changes. All existing parser assertions, formula/header protection, five locales, permissions, source credits and `logDataExport` survive the merge. Net feature diff remains16files. Source/contract review found no new actionable defect; independent read-only review was dispatched separately and is not a native approval.
- Narrow local fallback before hosted checks existed: 147unit assertions passed (40shared including export-audit,107core including merged route auditing), six suites, and strict shared-exporter types passed. Test logs retain expected error-path audit-write and mock-redaction warnings. Docker probes were unavailable; runner was local Node24.22.3 using existing dependencies and this worktree's source/config, no installation or build.
- Hosted run50104672094 started for the merged head; a documentation checkpoint gets its own exact-head hosted checks. All unfinished workflows remain pending. No local whole-suite/types/build substitutes are run while usable hosted checks are pending. Full affected API/UI type validation is delegated to hosted CI; only shared strict types ran locally.
- Historical native rounds remain exactly `943a6d50ae`; no current-head native QA, desktop Excel, independent native approval or human-QA waiver is claimed. This continuation changed no parser/fixture inputs and starts no native app/services. The current parser from3330 has source/targeted checks; its native execution on the new combined head remains unproven.
- This is the completed implementation/documentation checkpoint, with publication and exact ownership cleanup performed immediately afterward and verified in parent Assets `csv-ci-followup-final.md/json`. Those artifacts, not this pre-publication checkpoint, establish actual review links, final CI state and claim release. CI follow-up remains bounded to40minutes; real red checks remain findings and pending checks never count as green. Independent approval/human spreadsheet QA remain external merge gates. No PR/base merge or source-branch deletion is authorized or performed.


## Phase 4: Demonstrated generator CI blockers (33ef1919)

Authorized scope: integrate fresh actual main, port only reviewed CLI cache commit `b3ea8f975959f5f510784e77d59e56bf3e185431` via credited cherry-pick, then correct the newly registered Sales creation-key command in the exact ordered test inventory if demonstrated red. Existing CSV runtime, fixtures, parser, 133/147 unit evidence, three reviews and historical native QA at943a remain attributed and unchanged. No full-suite/build/install/native QA, heap-cap changes, workflow edits, waiver or PR/base merge.

- [x] 4.1 Merge validated latest actual main into this uniquely owned CSV branch normally, preserving upstream13002.
- [x] 4.2 Carry the reviewed bounded AST cache patch with exact author/date and both source trailers; prove the scoped37 tests under Node24 and a1024MiB heap in this source-fenced worktree.
- [x] 4.3 Prove the exact Sales registration test red before adding only `sales.documents.retire_creation_key` in actual registration order, then green afterward; publish its standalone test-only commit to root for coordination.
- [x] 4.4 Review current-head diff/checks, prove CSV functional blobs unchanged, publish exact evidence and limits, stop own processes and release only this run's lease last.

Conditional harness repair requires demonstrated same failures, root coordination and only accepted credited commits5d7322/934fb7/23b9. No substitute edits or new certification claims. Current-head CI and root independent acceptance remain external gates.


### Phase 4 repair evidence

- Fresh complete ownership/reset history: no live foreign claim or reset; normalized author `member`, same repository, actual head6f2 and base2bcc. Unique run33ef1919 owns atomic lease5677337a plus its own candidate; retained pkarw assignment acknowledged.
- Plan7fdbdb5e precedes clean merge `b182827ecc038ace05028ba20226f363e252b096` (parents7fdb and actualmain2bcc). Reviewed patch carried as `525141908ddc4fdbacaee22b7348efb400610af6`; Bernard van der Esch author/email/date unchanged, both342dde andb3ea source trailers retained. Original CSV bot name/email/author epoch and credited ancestry remain.
- Actual Node24.22.3 source-fenced scoped generator target:37/37 PASS under `NODE_OPTIONS=--max-old-space-size=1024`,15.4seconds, peakRSS784912KiB (766.52MiB). Exact existing test suite performs full-repository fact extraction; no heap/config/workflow cap was changed.
- Exact Sales registration test reproduced red (9pass/1fail, only received extra `sales.documents.retire_creation_key`), then green10/10 after the single expected-array insertion, preserving equality/assertions/order/runtime. Standalone test-only commit `c4973b612349df88d809dfadf1b1687a5289ee54` sent root for independent review and coordinated ports.
- Scoped strict CLI source typecheck passes; its own1024MiB V8 heap run peakRSS1191704KiB (RSS includes native/compiler overhead). This is separate from the requested37-test memory proof.
- All14 existing CSV functional source/test/locale blobs are byte-identical to6f2. Original133/147 proof counts and three actual native QA rounds remain historical at their recorded heads; no current native/Excel execution claimed. Upstream13002 remains an ancestor.
- No harness port: no same eight failures demonstrated on CSV current head so far; accepted source commits retained as conditional reference only. No full-suite/build/install/generate/devserver/DB/browser. New-head hosted CI, root independent acceptance and human spreadsheet QA remain unwaived.

- Current-head source review finds no actionable source defect within the authorized repair or unchanged CSV feature. All original parser/authorization assertions remain. Public repair headc497 follows6f2 by ordinary fast-forward. This plan-only checkpoint records local delivery; actual exact-head checks, review/outcome links, root acceptance and final owner-aware cleanup are recorded in parent Assets `csv-generator-ci-followup-final.md/json` after publication. Pending hosted gates, independent review and human QA remain outstanding; ready for review does not mean merge-ready. Root owns further CI follow-up; this task runs no optional watcher.


## Phase 5: Demonstrated inherited standalone harness failure (d80f1e05)

Actual CSV CI run50130367746/test job154584520717 demonstrates the same eight inherited harness failures: generated root12337>12288, deterministic catalog budgets, root parity/routing and privacy-example inventory pins. Root accepted the exact four final harness blobs from23b9eff1 after independent245/245 proof; the conditional port guard is now satisfied.

- [x] 5.1 Carry only accepted plan5d7322c3 and harness repairs934fb797/23b9eff1 with original author/date and full source trailers.
- [x] 5.2 Normally merge fresh actual main (initial observation ea0b471364feea056cfdf0c3c7bf9c313a65e3c6); resolve only overlapping harness conflicts with accepted complete privacy/ordered-validation rules and exact inventory assertions. Preserve every nonconflicting upstream change, including module-scaffold compaction.
- [x] 5.3 Run exactly the eight related harness files (245 tests) using existing dependencies and own-source fences; run Sales10 only if merge affects its source/test. Prove all14 CSV functional blobs, protected caps/catalog/registries/inventories/pins and original credits retained.
- [x] 5.4 Diagnose supplied integration shards1/14 read-only against current main; publish one honest outcome/body/current-head triage and root artifacts; release only own exact claim LAST after cleanup.

No CSV/parser/exporter/API/permission/test-oracle runtime change, duplicate CLI patch, dependency/config/workflow/governance edits, broader local CI substitute, service/build/install, native approval, human waiver, new QA attribution, PR/base merge or automatic cezar-fork merge. Historical native3x4/4 remains943a only. Current hosted CI remains an external gate.


### Phase 5 evidence and preserved limits

- Own fresh MEMBER/same-repo d104 preflight, complete candidates/assignees/reset and create-only lease5fb815 verified. Planb1b5407 precedes credited17cfd614/c5bb0ccc/becdcbf9 (sources5d7322c3/934fb797/23b9eff1); all original names/emails/author epochs and full `-x` source trailers retained. Existing CSV bot sources87564/fdaa5 and Bernard CLI b3ea→525141 credit remain exact ancestors. No duplicate CLI port.
- Normal main merge `46a7f09001` has actual base parent `ea0b471364feea056cfdf0c3c7bf9c313a65e3c6`. Same3 overlapping harness files retain accepted full privacy union and exact privacy-example assertions; all4 harness blobs equal accepted23b9eff1. All170 changed nonconflicting upstream paths equal fresh main, including module-scaffold compaction. Root/fallback bodies remain H1-only equivalents, original ordered validation stop preserved; all9 protected caps/catalog/registry/evaluator/inventory assets unchanged.
- Commissioned targeted fix proof: local Node24.22.3, explicit own-source TS aliases/Node resolver fence, read-only existing external tooling. Exactly8 harness files PASS245/245,0fail/0skip,54.46s at46a7. Existing reference extractor creates ignored own prerequisites only:88public sources,30sections,0unresolved,99warnings; no install/build. Sales command sources/tests unchanged by this continuation, so no rerun. No local full gate or pending-CI stand-in.
- All14 CSV functional source/test/locale/integration blobs are identical6f2→d104→46a7. Original source11951 remains CLOSED/unmerged at3dda with branch retained; no source mutation. Historical133/147 units and3native4/4 rounds remain their original943a attribution; no current native/Excel execution, independent approval or human-QA waiver.
- Supplied run50130367746 logs diagnosed read-only: shard1 persistent SCOPE012 own-attachment403, generated bootstrap `next/headers` load failure makes owner registry invalid; fixture has no private-partition prerequisite. Todo navigation and pending-handler failures pass retry and count2flakes. Shard14 initial SSO activation fails before cleanup try/finally, leaking organization config and cascading fixture409; missing activation response prevents identifying its initial trigger. Ledger isolated schema lacks encryption_maps required by reversal findWithDecryption; both reversals reject before contention oracle. Twelve relevant source blobs unchanged on actual main, so no upstream fix demonstrated. No fixture/runtime edits, reruns or waivers. Parent owns coordinated fixes.
- Source review of this bounded port finds exact accepted blobs/credits and no additional authored runtime change. Existing native changes request, human QA, priority/risk/backport and hosted CI gates remain. Current checks are reported honestly in the updated existing outcome/body/current-head triage and root Assets `csv-harness-followup-final.md/json`; no CI-green or merge-ready claim. This tracked checkpoint records scope completion; actual publication and exact-SHA LAST claim release are verified afterward in those artifacts. No optional watcher or further CI follow-up from this child.


## Phase 6: Commissioned common CI fixture repair (9cf09283)

Approved order and SHA256-pinned five-file packet live in root863ec75d Assets. Fresh public head b44a4eee already normally merged bff920de; preserve it and merge actual main6b7f8cc normally. No CSV runtime, public contract, guard, oracle, retry, dependency version, provider flag or governance change.

- [x] 6.1 Preserve current credited ancestry and all14CSV blobs; merge canonical current main, retaining exact upstream CLI implementation and LRU test.
- [x] 6.2 Apply approved shared config/attachment partition/SSO cleanup+safe diagnostics/ledger empty-schema prerequisite patch and declare attachments test dependency.
- [x] 6.3 Qualify exact CLI58 under Node24/1024MiB and scoped types/lint/coupling; run actual managed native ordered Example010/015+SCOPE012, SSO003+followers, GL007 and CSV regional cases with normal build/type gates and owned-source/service fences.
- [x] 6.4 Publish exact evidence and honest external blockers to existing PR and root Assets; stop all owned resources, terminate own candidate and release exact-SHA lease LAST. No fullCI/native-approval/humanQA fabrication. Initial SSO activation trigger remains unknown unless proven.


### Phase 6 qualification checkpoint

Fresh public b44a4eee already merged canonical CLI/bff; own clean main6b7 merge preserves it. Approved packet debc17fa includes honest catalog+attachments metadata. CLI58/58 under Node24/1024MiB, strict CLI and five-file fixture types, changed-file lint and coupling0new/0stale/0preset-breaking pass. All14CSV,9protected and4accepted harness blobs remain exact, credited ancestry intact.

Actual managed native at debc17fa completed normal package/generate/rebuild/init/app build and105s TypeScript gate (supported12GiB). Before collection the prepared static hook import failed because Playwright transforms ESM containing import.meta to CommonJS. Within the approved config intent, load the SAMEexisting hook synchronously through existing tsx/cjs/api scoped require before specs; no hook copy, failure-flag reset or guard/oracle/budget change. Exact SCOPE012 collection now succeeds; collection is not execution evidence. A new immutable native run follows this checkpoint.

Tooling reconciliation only: actual Cezheavy parent lock checked before nested documented pass-through; private Btrfs dependency clones inside own root satisfy Turbopack.40missing installed packages copied from preexisting cache with exact current-lock SHA512 (no install, network, scripts, manifests or versions changed). All earlier owned ephemeral resources stopped before reconciliation. No scenario PASS/new-head QA claim yet; initial SSO trigger remains unknown.


### Phase 6 actual native result and delivery checkpoint

- Immutable tested head `b0479d0d44`:51/51 actual native tests PASS,0unexpected/0flaky/0skipped,78.566s, every result workerIndex0. Example010/015 precede SCOPE012 in that SAMEworker; healthy registry and own200/foreign403/no-write assertions pass without a failure-flag reset. All3regional CSV API/UI/permission cases pass with4actual menu screenshots and4CSV downloads. Real SSO003 activation and every SCIM lifecycle oracle plus all CRUD/domain/token/authority followers pass. Both GL007 financial integrity and migration down/up cases pass unchanged.
- Native normal gates retained: package build1s, generate13s, rebuild1s, owned DB init75s, Next compile65s, TypeScript104s and appbuild175s; readiness8s. Node24, supported12GiB app heap, no build/type/fingerprint/retry/metadata bypass. Local config-loader red/collection-green and actual hosted baseline red are separately retained. CLI58 remains source-identical canonical current-main with its earlier1024MiB proof; strict CLI/five-file types/lint/coupling pass.
- Own disposable DB observer records baseline0 and final sampled0 live SSO configs/active configs/proofs/partitions/ledger schemas. Its57P01 exit is PostgreSQL administrative shutdown during native teardown, not a testcase failure. Final GL cases complete after the last sample; exact owned DB containers AND anonymous volumes are independently absent, proving final schema absence. No app/service/test/observer process remains; platform agent tool processes are preserved.
- Initial hosted SSO activation trigger is still UNKNOWN; this new run succeeded and does not establish that historical cause. No controlled SSO003 setup-failure injection was executed; its cleanup failure path is not certified.51testpass is not a fullCI/native approving review/humanExcel/humanQA waiver. Historical3native4/4 rounds remain943a only.
- Runtime warnings retained for root triage, with no out-of-scope fix:12 QueryIndexScopeError events logged twice (24entries) and30 workflow event-trigger DriverException entries (`Transaction is already committed`). Tests pass but these logs are not presented as a clean full application run.
- This source checkpoint precedes ordinary existingPR publication and final owned local-storage/claim cleanup. Those remaining operations are verified in root Assets csv-common-fixtures-followup-final.md/json; no source or GitHub writes occur after exact-SHA LAST lease release. HostedCI, independent approval and human spreadsheet QA remain external gates.


### Phase 6 publication and ownership boundary

Ordinary public delivery c450c741 and one existingPR outcome/body update published after actual qualification.302owned ignored build/runtime/dependency/cache/storage paths were removed; /tmp ownership root is absent, home free4.8GB and /tmp47GB. Tracked native email capture was restored to its exact committed baseline. No task-started runtime/observer process or owned PG container/anonymousvolume remains; platform agent tools are preserved. This final plan-only checkpoint completes source bookkeeping. Its ordinary push and exact-head triage/outcome refresh precede own candidate termination and exact-SHA b192de lease release LAST. Root final artifacts, written after release, prove those terminal operations; this checkbox is not independent proof of a release that follows this commit. No source or GitHub writes follow that release. HostedCI/humanQA/independent approval remain outside this completed commissioned continuation.

## Phase 7: Commissioned inherited approval concurrency test correction (8f9ea6c7)

Exact commissioned source head: `3c2a4e94c9e42953c1fae179b42fbe712b258572`. Hosted documents-multi-instance run50155544680/job154672711169 demonstrates a successful buyer CAS returning a refreshed rejected view where the inherited test requires pending. Production intentionally reloads after CAS; no statement-time response snapshot contract is introduced.

- [x] 7.1 Prove three deterministic real-PostgreSQL orders: buyer fully returns before rejection, rejection fully completes before buyer CAS, and buyer CAS succeeds before rejection commits before buyer reload. Correlate persisted and returned slots, exact actors, timestamps and the sole merchant-owned rejected event; retain the pending response alias check. — cd4dbbb383399e8f37d6c683e76a3c8c2d6562bc
- [x] 7.2 Retain the uncontrolled concurrent race with correlated successful/failed buyer-slot and merchant-winner assertions; preserve all other CAS/version/expiry/rollback/encryption/Money/scoping/security tests, counts and timeouts. — cd4dbbb383399e8f37d6c683e76a3c8c2d6562bc
- [x] 7.3 Run the actual changed PostgreSQL file with Node24, existing dependencies, own source/compiler fences and disposable test-owned PostgreSQL. Record controlled old-assumption red and corrected green separately; do not hunt for flaky reproduction. — cd4dbbb383399e8f37d6c683e76a3c8c2d6562bc
- [x] 7.4 Publish the bounded test correction to the same PR normally, retain all14CSV functional blobs and original credits, publish exact evidence and CI limits, clean own resources/candidate, and release the expected-SHA lease LAST.

Only this test and this existing plan may change. No production/SQL/event/contract/dependency/harness/workflow/timeout/retry/skip changes, base merge, native approval, security review substitute, CI retry, human-QA waiver or new CSV/browser claim. Existing changes-requested, ci-full and human spreadsheet QA stay intact. Historical native51 atb047 and three4/4 rounds at943a remain attributed to those heads. Full hosted gates and later independent review remain root responsibilities.

### Phase 7 actual qualification and delivery checkpoint

Controlled old-assumption red: actual Node24.22.3/PostgreSQL16 casec3 fails only at expectedpending/receivedrejected, after its wontrue/joinedfalse barrier, fresh committed buyer-approved/merchant-pending midpoint, no-event assertion and normal merchant rejection with sole merchant-owned event pass. Nineteen other cases were unselected for this controlled red; no flaky reproduction search was performed.

Corrected final wholefile:20/20PASS,0fail/0skip,4.223s. All three causal schedules and the uncontrolled race pass. The paused buyer resumes and settles in finally even if an intermediate assertion fails. Returned and stored slots/deciders/timestamps agree; failed buyer leaves the entire selected row including updated_at unchanged; only the merchant owns the single scoped rejection event. The retained first pending view remains pending after later rejection/read. Existing same-slot10-way CAS,20two-side rounds, microsecond/version conflict, expiry5rounds, rollback/drain, encryption, Money and forged-company/org guards remain byte-exact outside the bounded read-helper additions.

Strict scoped native TypeScript7.0.2 compilePASS with530 repository sources all fenced inside this worktree; Jest uses its unchanged own config/resolver/transformer and JS compiler6.0.3. Changedfile ESLintPASS. The first lint preflight could not resolve app-nested eslint-config-next; an owned link to that preexisting exact dependency resolves it without install/version/config changes. Existing third-party tools are read-only; own workspace aliases resolve inside this checkout. Only test-owned PostgreSQL containers run; no developer/shared database or app/browser/native build is used.

All14CSV functional blobs and original source11951/Bernard author/email/date/ancestry remain exact; production service, lockfile, compiler/test configuration and existing security/event/locking/expiry oracles remain unchanged. No timeout/retry/skip/CI/harness/dependency/contract change. Bounded source assessment finds no additional defect in this test correction; this is not a native approving review or fullPR/CI/security certification.

Step7.4 remains pending through this source checkpoint: ordinary existingPR publication, currenthead triage/outcome/body refresh, owned resource cleanup and terminal candidate then exactSHAlease releaseLAST are verified afterward in root Assets csv-approval-test-followup.md/json. No write follows lease deletion. Hosted required CI and existing changes request, human spreadsheet QA and independent approval stay unwaived. Historical native51 atb047 and three4/4 rounds at943a keep their original attribution. Root owns later hostedCI follow-up; this run does not wait on or retry CI.

### Phase 7 publication boundary

Ordinary existingPR push delivered testedcd4dbbb383 and dedicated proof planfb3a625e82. Both green test-owned PostgreSQL containers and the controlled-red container were removed by the unchanged teardown; before/after Docker container+volume inventories show no new retained resource. All2817 owned dependency links and own Jest cache paths were removed; no task-started runtime process remains. No developer services, foreign Ryuk or data were stopped. This final plan-only bookkeeping checkpoint completes source work; final ordinary push, currenthead outcome/body/triage/rationale refresh and terminal own candidate/inprogress cleanup precede exact38b595e6 expectedSHAlease deletionLAST. Actual terminal readbacks, not this pre-release checkpoint, establish claim release in root Assets csv-approval-test-followup.md/json. No source or GitHub write follows lease deletion. FullCI, standing changes-requested, independent approval and human spreadsheet QA remain outstanding and unwaived; no currentCSVbrowser/native/fullbasketQA claim.
