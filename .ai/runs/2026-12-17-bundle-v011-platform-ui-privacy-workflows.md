# Execution Plan — Bundle 4 (v0.11.x): Platform, Privacy, Workflows, Content & UI

## Goal

Bundle 8 open `backport release/v0.11.x` maintenance-bot PRs (#12740, #12881, #12884, #12888, #12909, #12918, #12919, #12925) into one verified, review-clean, QA-verified PR against `main`, fixing all remaining review findings before closing the superseded PRs.

## Scope

- **#12740** (`packages/enterprise/src/modules/privacy`): Scope privacy requests inbox reads and intake to active organization / effective tenant; preserve explicitly authorized nullable `organizationId` or `tenantScopeWide: true` for tenant-wide intake (`Closes #12732`).
- **#12881** (`packages/core/src/modules/communication_channels`, `packages/upgrade-actions`, app/template i18n): Protect queued system email diagnostics, add historical terminal cleanup upgrade action, and fix `@haxiorz` Blocker by requiring unrestricted tenant-wide `configs.manage` authority at the shared HTTP upgrade-actions boundary (`GET`/`POST /api/upgrade_actions/actions`) with unit + real-PostgreSQL/RBAC integration coverage (`Closes #11501`).
- **#12884** (`packages/core/src/modules/customers`, `entities`, `query_index`): Honor mutation guard payloads in custom write routes, lock purge target identity, preserve optional `accessRestricted` on batch metadata updates (`Closes #11490`).
- **#12888** (`packages/core/src/modules/workflows`): Assign checkout demo Customer Information task to `{{workflow.initiatedBy}}`, exclude `trigger:` and `api_key:` machine initiators from direct human assignment, enforce workflow definition override guard coverage (`Closes #10999`, `Closes #11502`).
- **#12909** (`packages/ui/src/backend/inputs`, `packages/core/src/modules/currencies`): Preserve typed time segments at either caret position and fix `@haxiorz` Major finding by coalescing/serializing `CurrencyFetchingConfig` `syncTime` PUT saves against the latest returned `updatedAt` while preserving in-flight user drafts (`Closes #11804`).
- **#12918** (`packages/content`): Show staff account actions on public legal pages (`/privacy`, `/terms`) without altering host-scoped legal document selection (`Closes #12915`).
- **#12919** (`apps/mercato/src/components`, `packages/create-app/template/src/components`): Close cookie settings popover when following the Privacy Policy link, mirrored across app and template (`Closes #12913`).
- **#12925** (`packages/core/src/modules/directory`): Repair sidebar logo PNG fixture and await `decode()` in `TC-DIR-015`.

## Non-goals

- Do not touch design-system governance files (`.ai/ds-rules.md`, `globals.css`, etc.).
- Do not push to `main` or `release/*`, force-push, or merge any PR.

## Implementation Plan

### Phase 1: Privacy & System Email Diagnostics (#12740, #12881)
- 1.1 Port #12740 (privacy requests inbox scope & explicit tenant-wide intake) and run targeted unit tests.
- 1.2 Port #12881 (queued system email diagnostics redaction + cleanup action) and fix the shared HTTP tenant-wide upgrade-action authorization blocker with unit & integration tests.

### Phase 2: Mutation Guards & Workflows (#12884, #12888)
- 2.1 Port #12884 (custom write route mutation guard payload handling & revalidation) and run targeted unit tests.
- 2.2 Port #12888 (workflow checkout ownership, machine-initiator exclusion, override guard coverage) and run targeted unit tests.

### Phase 3: Time Input, Legal Pages, Cookie Popover & Logo Fixture (#12909, #12918, #12919, #12925)
- 3.1 Port #12909 (`TimeInput` segment editing) and fix `CurrencyFetchingConfig` in-flight save coalescing & deferred-PUT regression test.
- 3.2 Port #12918 (staff account menu on legal pages), #12919 (close cookie settings popover on privacy link, app + template parity), and #12925 (directory sidebar logo PNG fixture).

### Phase 4: Generation, Validation, Labeling & Superseded PR Closure
- 4.1 Run `yarn generate`, rebuild affected packages, run targeted Jest suites, i18n checks, `yarn template:sync`, and scoped typechecks.
- 4.2 Finalize PR body (`Closes #...`, `Supersedes #...`, SQL statement counts), apply normalized labels + `backport release/v0.11.x` + label-rationale comment, and close superseded PRs #12740, #12881, #12884, #12888, #12909, #12918, #12919, #12925.

### Phase 5: Review + QA Rounds (Port 3104) & Ready Promotion
- 5.1 Round 1: full `om-auto-review-pr --autofix` + headless `om-auto-qa-pr` on port 3104 with inline screenshot evidence.
- 5.2 Round 2 (+ Round 3 if any code changes): re-review + re-QA until 0 Critical/High/Medium findings & QA PASS.
- 5.3 Stop all started processes, promote PR to ready, release `in-progress`, and report completion.

## Risks

- Shared spec `.ai/specs/implemented/SPEC-041m1-mutation-guard-registry.md` is edited by both #12884 and #12888; merge both sections cleanly.
- Adding `packages/core/src/modules/communication_channels/upgrades.ts` requires `yarn generate` and package rebuild.
- `apps/mercato/src/i18n/*.json` and `apps/mercato/src/components/GlobalNoticeBars.tsx` must stay in parity with `packages/create-app/template/` (`yarn template:sync`).

## Progress

PR: #12983

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Privacy & System Email Diagnostics (#12740, #12881)

- [x] 1.1 Port #12740 (privacy requests inbox scope & explicit tenant-wide intake) — 0926950fbf
- [x] 1.2 Port #12881 (queued system email diagnostics) and fix HTTP tenant-wide upgrade-action authorization — 8ac6d7aed2

### Phase 2: Mutation Guards & Workflows (#12884, #12888)

- [x] 2.1 Port #12884 (mutation guard payloads in custom write routes) — 4ad2704d9f
- [x] 2.2 Port #12888 (workflow checkout ownership & guard coverage) — aee900db4e

### Phase 3: Time Input, Legal Pages, Cookie Popover & Logo Fixture (#12909, #12918, #12919, #12925)

- [x] 3.1 Port #12909 (`TimeInput`) and fix `CurrencyFetchingConfig` save coalescing — 93bafb1112, a09413712d
- [x] 3.2 Port #12918, #12919, and #12925 — 92a7b3551b, 1b8269daa5, c5457b0cbb

### Phase 4: Generation, Validation, Labeling & Superseded PR Closure

- [x] 4.1 Run generation, targeted tests, i18n, template sync, and typechecks — 175b80e205
- [x] 4.2 Finalize PR description, apply labels, and close superseded PRs — PR #12983 (`backport release/v0.11.x`), closed #12740, #12881, #12884, #12888, #12909, #12918, #12919, #12925

### Phase 5: Review + QA Rounds (Port 3104) & Ready Promotion

- [x] 5.1 Round 1 review (`om-auto-review-pr --autofix`) + headless QA (`om-auto-qa-pr`, port 3104) — decaffe626, f05b5dcf38
- [x] 5.2 Round 2 (+ Round 3 if needed) re-review + re-QA until clean — APPROVE (0 Critical/High/Medium), QA PASS (11/11)
- [x] 5.3 Promote PR to ready, release claim, and report completion


### Phase 6: Explicit-null privacy compatibility continuation (deb8d120)

- [x] 6.1 Preserve authorized explicit `organizationId: null` (including `tenantScopeWide: false`), implicit All refusal, current access helpers, and the seven other bundled fixes; extend route/HTTP regression and compatibility specification.
- [x] 6.2 Record failing-before/passing-after route boundaries and three substantive source review passes on the resulting privacy source tree; no self-approval.
- [x] 6.3 Execute three actual managed native TC-PRIVACY-003 API/headless UI runs with owned disposable fixtures and screenshots on the resulting head.
- [ ] 6.4 Publish narrow evidence, current CI findings and remaining independent review/human QA limits; stop owned resources and release only this run's claim last.

This continuation starts at `7c3a9334f2e1945cf36d1c60db3d65c9ce02b112`. The earlier phases and author credits are preserved. Source-branch `2f13ae68cc` evidence is historical and does not qualify this successor or the full eight-feature bundle. Only the privacy route/tests/spec and this plan may change; `access.ts`, security privacy-013/017 fixtures, CSV and CRM are excluded. Existing human QA and independent native approval are unwaived. Full validation remains hosted; local fallback is narrow when new-head check data is unusable, and native QA uses the repository CLI with every build check enabled and the supported 12 GiB heap.


#### Phase 6 evidence and remaining gate

- Repair: `a8da73e3fb74bc04afc2095f3264ac57edf6db9d`; current-main merge and verified source head: `c726356cb492bdc81bf066e2f945c01018149a26` (base `d511691ab8dc06d9d8aa9442a3becb0ba359f75c`). `access.ts`, validators, request service and command helpers retain the successor fixes. The comparator conflict uses the exact upstream blob; no workflow port was made.
- Regression: before fix, three route cases fail (18 pass), and actual native HTTP has three passing cases plus explicit-null expected201/received403 on both attempts. After fix, 52 focused route/service/UI tests pass; changed-file TypeScript7/lint pass.
- Three substantive source engine passes by root863ec75d at c726: [round 1](https://github.com/open-mercato/open-mercato/pull/12983#pullrequestreview-6397097960), [round 2](https://github.com/open-mercato/open-mercato/pull/12983#pullrequestreview-6397098221), [round 3](https://github.com/open-mercato/open-mercato/pull/12983#pullrequestreview-6397098436). Zero actionable source findings or autofixes. These are three distinct passes by one continuation reviewer, not three fresh reviewers or native GitHub/human approvals. All seven unavailable-provider attempts remain zero completed reviews.
- Three actual resulting-source managed CLI HTTP/PostgreSQL/headless TC-PRIVACY-003 runs each pass4/4, no skipped/flaky/unexpected/errors/retries:19.3s,24.0s,23.4s. [Reports, native results and screenshots](https://github.com/open-mercato/open-mercato/pull/12983#issuecomment-7814638375). Source2f13 historical runs are not counted. Selected/all list samples21/29 SQL statements, two containers, zero schema probes; no new caps. The selected-scope shot captures a dialog close transition; the native test separately asserts receipt visibility and persisted selected scope.
- Hosted source-head CI: package builds/generation/app build, i18n checks, type checking, Test and Test scripts steps passed. The [test job](https://github.com/open-mercato/open-mercato/actions/runs/50108203879/job/154505356516) fails create-app template parity: eight standalone harness/router/context/inventory tests, including a generated Codex root12337bytes against12288. This is outside the permitted privacy paths. Full integration/workflow completion remains independently gated. No budget/baseline exemption, unrequested harness fix or local whole-suite substitute is used.
- Phase6.4 remains open for the blocked overall workflow handoff: privacy evidence is published and owned native resources are stopped, but this run cannot mark the eight-feature bundle complete. The final public outcome and run-specific claim record audit the subsequent claim release. Full CI, native independent approval and human QA remain unwaived. No new PR, source reopening or old-branch replay occurred.


### Phase 7: Accepted common harness repair propagation (a987cdee)

- [x] 7.1 Pin actual PR12983 head, record/commit/push this propagation plan before implementation; preserve all existing evidence and source credits.
- [x] 7.2 Cherry-pick only accepted source commits `5d7322c3af8be8d40f856b0c977320ccb9ca28c1`, `934fb797dad53ab9706e98ec2adea2b727144088`, `23b9eff1a05dc5c4c1cf24b3dfe975270f3d677f` with `-x`; four harness paths plus historical repair plan only. Never merge platform history.
- [x] 7.3 Run exact eight-file Node24 scoped gate with own-source resolution/facts; prove final four-file identity to accepted repair and unchanged privacy/native/runtime and other bundle sources.
- [x] 7.4 Publish exact-head scoped evidence and current hosted CI limits; preserve human QA/backport/independent approval obligations; clean owned resources and release own claim/atomic lease last.

Starting head `b927eeb6b5c7ece8ca1392a1417d61cde239c497`, base `main` / `d511691ab8dc06d9d8aa9442a3becb0ba359f75c`. Independent root accepted repair at `23b9eff1a05dc5c4c1cf24b3dfe975270f3d677f`; that branch starts on platform PR12999 and must not be merged. Pre-port blobs match its original four harness preimages; no no-op integration is present. Exact editable scope is canonical/fallback roots, root parity/inventory tests, historical HARNESS-CI-REPAIR-PLAN, and this plan. No runtime, other feature, caps/catalog, generated tracked asset, config, pipeline, dependency or governance change is authorized.

Validation runner: local Node24.22.3, explicit task-order scoped gate (not a pending-CI substitute), existing selective tool dependencies, own checkout source aliases/fence and directly generated ignored own reference facts. No installs/builds/full suites/typecheck/DB/browser. Existing c726 privacy three source passes and three actual native4/4 rounds stay historical source-qualified; no new native run, full bundle QA, independent approval or hosted CI-green is claimed. Provider retries remain excluded. Status remains in-progress until full current-head CI and independent native/human gates are fulfilled.


#### Phase 7 scoped verification

- Tested source `c6c76a7b366e057e05f2eea5b8e079e88e5ee5b6`: exact eight-file Node24.22.3 gate **245/245 PASS**, zero failures/cancelled/skips/todos, 55.1s, including full 256-case deterministic catalog and rejection tests. Own selective tool links, own shared/CLI aliases, own core fence; direct own reference extractor:88 package sources,30 sections,0 unresolved,99 warnings (no runtime registry). No install/build/full-suite/typecheck/DB/browser.
- Root: canonical11403 bytes, fallback11399 bytes, generated Codex12087 / unchanged12288 cap (66 modules). Fallback H1-only parity; all35 table rows, prior backticked contracts/links retained. Union privacy/data-exit/tableless/extensions/yarn-test obligation covered by strengthened tests. Caps, catalog, evaluator and inventory generated assets/registries remain byte-identical to starting privacy head.
- Inventory `--check`:177 records,151 source-required,36 owners,153 rendered links. Source-link validation:8 pinned assets,136/136 dispositions,177 topics. All existing bidirectional, unique, exact-target, pack-membership and stale inventory/projection guards remain. `git diff --check` passes.
- Four harness blobs equal accepted repair23b9 exactly; own credited commits `cdfab0aa74` (source5d7322c3), `a931804537` (source934fb797), `c0d2a4a8b6` (source23b9eff1). Original authors/source-SHA trailers and all eight bot source credits preserved. Platform72c is not an ancestor; no platform runtime import.
- Every other tracked blob equals both startingb927 and native-qualifiedc726, including all109 privacy/GDPR files. No native run or whole eight-feature QA was performed; c726's existing three source passes and three native4/4 rounds remain attributed only to c726. Current exact-head hosted checks, independent native approval and human QA remain mandatory. No provider retry/waiver.


Phase7 scoped propagation is complete; [single idempotent verification/outcome](https://github.com/open-mercato/open-mercato/pull/12983#issuecomment-7816652217) records the tested source, final plan-only head relation, exact current-head CI and claim/resource cleanup. Final claim release is audited in that outcome and the run-specific candidate, with atomic lease deletion last. No long-running resources were started; completed bounded test/generator processes only. Original pkarw assignment and all existing human-QA/backport/priority/risk/source credits remain. Phase6.4 and Status in-progress continue to reflect outstanding whole-bundle current-head hostedCI, independent native approval and humanQA, not an incomplete scoped harness port. Root independently accepts the final diff. Never merge automatic Cez fork or platform history as this delivery.

### Phase 8: Bounded inherited payment race expectation repair (5872e65e)

- [x] 8.1 Reproduce the inherited PostgreSQL failure at exact head `64ca2c0a6fa12451cc761389b167c4f1d3355659` with owned disposable PostgreSQL, Node24 and own-source/dependency/compiler fences; confirm canonical producer and public sanitizer contract.
- [x] 8.2 Extend only the strict persisted-result expectation with versioned canonical reconciliation metadata and valid ISO detection time, retaining all legacy, money, idempotency, provider-effect and exact-event assertions; assert public canonical-key nonleakage.
- [x] 8.3 Run the unchanged whole-file real-PostgreSQL gate, including all six 50-round stress categories; publish bounded red/green and identity evidence on existing PR12983, preserve privacy/source credits/QA/backport, clean owned resources and release the exact own claim last.

This explicit commission permits only `packages/core/src/modules/payment_gateways/lib/__tests__/gateway-service.status-race.pg.test.ts` and this existing plan. No production, schema, gate, timeout, retry, round-count, dependency, workflow or governance changes. Fresh same-repository pkarw REST `MEMBER` / normalized `member`, head64ca, all claim/reset pages and absent lease verified before create-only acquisition. Preexisting pkarw assignment retained. Whole-bundle status remains in-progress: current hosted CI, current-head triage, independent native approval and human QA remain unwaived. Existing privacy source/native evidence stays qualified only to c726; no new native run, all-eight-feature qualification, CSV12976 mutation or denied12984 review retry.


#### Phase 8 bounded verification and handback

- Source correction `0c1b42ea25` changes only the test expectation: strict canonical version1/required/observed failed/resolution null plus ISO `detectedAt` validation through the unchanged schema; both legacy flags and strict public payload retained. Public first/replay reject the canonical internal key, retain equality, numeric/exact100, one capture effect, failed persisted transaction/captured100 and exact `[failed]` events.
- Actual unchanged-file real PostgreSQL red:30 passed/1 failed/0 skipped,7.608s; only unexpected canonical metadata. Corrected whole-file green:31/31,0 failed/skipped,5.711s. All six default50-round stress categories report0 violations; default parallel10/pool10 and existing timeouts/gate unchanged. Local Node24.22.3, PostgreSQL16.16, owned disposable loopback database, own checkout/Jest/Node/compiler fences and existing read-only dependencies. Raw JSON/logs/config/source hashes retained in root cockpit Assets `privacy-payment-race-test-evidence/`. One pre-test source-fence refusal of own artifact config was corrected by allowing only that exact artifact directory; no test ran under the refused configuration.
- No production/schema/money/idempotency/event/locking/public-contract/dependency/gate/timeout change. Every tracked blob except the test and this plan equals starting64ca, including all privacy/GDPR source and original author/coauthor history. Separate hosted privacy test failure job154717647398 was reported to root and remains outside this payment-only scope. Earlier c726 native privacy evidence remains historical; no new native QA or whole-eight-feature qualification.
- Owned PostgreSQL stopped and absence verified; own dependency links/cache removed, shared dependencies/developer services untouched. `git diff --check` passes. This plan records completed bounded source/test delivery; the following ordinary existingPR push, outcome/body/rationale update and final exact-SHA claim release are audited in the run-specific public candidate/outcome and root followup artifact. Do not infer a released claim from this pre-release commit alone.
- Overall PR remains in-progress/not merge-ready. Current-head full hostedCI/triage, independent native approval and humanQA remain unwaived; no selfapproval, denied12984 provider retry, CSV mutation or new PR. No CI wait or follow-up promised.


### Phase 9: Bounded privacy unit request-scope mock repair (8dee2e3a)

- [x] 9.1 Reproduce the unchanged whole privacy request-service unit file at actual head81f238 using Node24, own-source/dependency/compiler fences and the existing enterprise Jest configuration.
- [x] 9.2 Preserve real request-scope exports with typed `jest.requireActual`, overriding only the existing `getRequestScopeContainer` fixture; run the whole file green with every security/intake oracle retained.

### Phase 10: Accepted storefront inventory classification (8dee2e3a)

- [x] 10.1 Verify storefront package tree `b5f81aa889f6896e3ab448af7f27f9260c05d170` and inventory preimage `20ec61be5bbc050c97c85b5b208733fa85c180a6`; add only the accepted three-line storefront-ui reason, or skip if exact accepted result already exists.
- [x] 10.2 Run the actual-tree Node24 GDPR docs file (all four checks); publish bounded evidence on existing PR12983, preserve original payment/privacy/security/credits and whole-bundle gates, then clean owned resources and release the exact own claim last.

This commission starts from trusted same-repository head `81f2384718af8c1587602b967b510d9afd5f163b`, with a fresh normal claim after the previous run released ownership. Only `packages/enterprise/src/modules/privacy/__tests__/request-service.test.ts`, `apps/docs/__tests__/gdpr-no-outbound-packages.json` and this existing plan may change. The real AsyncLocalStorage helper, mutation guards, permissions, denial/foreign-scope/API-key/intake assertions and production files remain intact. The inventory reason describes package-owned generic React/Radix/CSS source; caller-selected links, callbacks and composed storefront behavior remain deployment-specific. This is no runtime/legal zero-egress guarantee.

Validation runner: explicitly commissioned local Node24 scoped reproduction and verification, not a substitute for pending hostedCI. Existing read-only dependencies only; no install, app/build, database, browser or broad gate. Current hostedCI, independent native approval and humanQA remain unwaived; overall Status in-progress and Phase6.4 stay open. No CSV12976 mutation, denied12984 review retry, selfapproval, new PR, base-chasing merge or waiver.


#### Phase 9 bounded unit verification

- Source correction `b9b448b15e`: typed partial mock retains every actual request-scope export and overrides only the original fixture getter. Every original test name and assertion is byte-identical; no permission grant, guard bypass, swallowed error, fake scope helper, production or contract change.
- Actual unchanged whole file:21 passed/1 failed/0 skipped, intake-only selected-org POST throws `runWithRequestScopeContainer is not a function` through real shared route guards. Corrected whole file:22/22 passed,0 skipped. Native V8 coverage of a second22/22 run proves the actual own `runWithRequestScopeContainer` implementation executed; its unchanged body calls the real AsyncLocalStorage.run with container/owner and inherited disposal state.
- Node24.22.3, existing enterprise Jest configuration/mocks/transformer, JS TypeScript6.0.3 and read-only installed dependencies. Own workspace links and Jest/Node source fences reject foreign sources. Two initial setup runs lacked queue/provider workspace links and executed0 tests; logs retained, own source links supplied, no test or production workaround. Raw red/green/coverage, all original security oracle names and source/compiler proofs are in root cockpit Assets `privacy-unit-inventory-evidence/`.
- All tenant/organization, real ACL denial/API-key/foreign-scope and intake201/persisted-selected-scope assertions remain intact. Existing payment test blob12a118 and other privacy/runtime/credits unchanged. No new native QA, fullCI, independent approval or whole-eight-feature qualification. Phase6.4 and overall in-progress remain.


#### Phase 10 bounded inventory verification and handback

- Inventory correction `f38eb23c40`: exact accepted three-line storefront-ui entry; package treeb5f81aa889f6896e3ab448af7f27f9260c05d170 and old JSON20ec61be5bbc050c97c85b5b208733fa85c180a6 verified before applying, result9e2875874a681a593a32a0d82293e63a285ab92a. All other JSON entries, schema/test/MDX, storefront source and dependencies unchanged. The accepted29-file runtime source assessment covers generic React/Radix/CSS with no package-owned outbound client or fixed vendor; consumer navigation/callback/composition qualifications remain. No runtime/legal zero-egress certification.
- Actual own-tree Node24.22.3 `timeout 60 node --test apps/docs/__tests__/gdpr-subprocessors.test.mjs`:4/4 PASS,0 failures/cancelled/skips/todos. Covers inventory plus negative fixtures, GDPR pages/notices/sidebar/anchor and broken-links configuration; does not build the site or validate generated HTML absent from this checkout.
- Exact allowed delta from81f238: one test partialmock, this three-line JSON classification and this existing plan. All other tracked blobs unchanged, including real ALS/guards/RBAC/intake implementation, payment test12a118, all other privacy/GDPR and eight-feature content. All original author/coauthor history retained; no dependency/config/gov/production change. Raw logs/JSON, V8 actual-helper execution, compiler/source fences, exact patch and full tree/credit identity evidence are in root cockpit Assets `privacy-unit-inventory-evidence/`.
- The bounded source verification is complete. The subsequent ordinary existingPR push, single outcome/body/current-head triage/rationale and actual run-specific candidate/label/atomic lease release are audited in root followup artifacts/public records; this pre-release commit is not itself proof of publication or released ownership. No long-running app/DB/browser resources started; bounded tests exited, own dependency links/cache removed before final claim release.
- Overall PR remains in-progress/not merge-ready; first overall open item Phase6.4 and hostedCI, independent native approval/humanQA remain. No new native QA, eight-feature qualification, selfapproval, denied12984 retry, CSV12976 mutation, waiver or CI monitoring. Root owns subsequent exact-head CI/acceptance.

#### Phase 11 — CRM shard follow-up

- [x] Reproduce the mobile interception and narrow the People filter assertions to actual rows. Preserve pointer navigation, the child URL check, and stale unlink coverage.
- [x] Verify both failing scenarios in headless Chromium against disposable PostgreSQL. TC-CRM-088 and HIER-UI-003 passed together without retries. The isolated TimeInput harness passed 14/14.
- [ ] Confirm hosted CI on the follow-up commit and obtain independent review. Human QA remains outstanding.

### Phase 12: Bounded inherited purge error wording correction (76ab1638)

- [x] 12.1 Add a numeric42 guard-rewrite regression first; record actual whole custom-route-guard-payloads Jest wrong-key failure, preserving every existing oracle.
- [x] 12.2 Distinguish missing/null/empty guarded entityType from provided-invalid values with localized400 copy and five locale keys; pass the whole regression file and scoped type/lint/locale checks.
- [ ] 12.3 Re-review the bounded fix under the same claim, publish ordinary existing-PR commits and honest evidence, preserve remaining CI/independent approval/humanQA gates, then clean owned resources and release the exact owned claim last.

This correction addresses @haxiorz's inherited Medium feedback from PR12884 review6391957689, confirmed in PR12983 review6403597192 on source1b7e. Only purge.ts, the five existing query_index locale JSONs, the existing custom-route guard regression file and this plan may change. Schema/OpenAPI, initial request handling, guards, targets, scopes and effects remain unchanged. Historical1b7e hosted nine-command and34-owned-case evidence remains attributed to1b7e; focused local commissioned proof does not replace new-head CI or independent native approval/humanQA. Phases6.4 and11 remain pending for their actual outstanding obligations.


#### Phase 12 focused correction evidence

- Source correction `8c2c3660ed`: only failed guard-payload parse error selection plus en/pl/es/de/ko invalidEntityType keys and the existing regression file. Numeric42 now returns localized Invalid entityType; undefined/null/empty keep Missing entityType. Same400/error envelope, no coercion, schema/OpenAPI, retarget rejection, guards, scoped event/log/callback identity and all valid paths unchanged.
- Actual Node24.22.3 normal core Jest whole-file red:20passed/1failed/0skipped, numeric42 expected invalidEntityType/received missingEntityType. Green:21/21/0skipped, including no log/event/afterSuccess assertions and every original compose/share/visibility/retarget/batch/scope oracle. Final repeat after type-fixture correction21/21/0skipped.
- Scoped actual-file semantic diagnostics for purge.ts and the whole test file:JS TypeScript6.0.3,2738 own-source/dependency files loaded,0 target syntax/semantic/option errors. Initial check found unchanged test forwarder TS2556; minimal mockEmit unknown[] signature now matches its existing rest forwarder, with unchanged runtime and every original assertion byte-identical. This is scoped diagnostics, not the package/full-repo TS7 gate.
- Changed-file ESLint9.39.4 passes with its existing missing-pages advisory. Five locale dictionaries are flat/sorted/nonempty/key-identical; only one meaningful new translated key each, every old key/value unchanged and en fallback exact. Module-only value coverage has no missing keys/no new English-copy debt; existing significant-identical counts pl4/es3/de6/ko2 remain historical debt. Route hardcoded-string scanner0findings.
- Own private checkout/source aliases and normal repository core Jest resolver/transformer plus Node/compiler/source fences; read-only existing third-party dependencies only. Node24.22.3/Jest30.4.2/ts-jest29.4.12/JS TS6.0.3; donor and own lock hashes differ and are disclosed, no install or dependency changes. Initial lint fence correctly rejected nested third-party eslint-config-next; exact nested third-party directory admitted without permitting foreign workspace source.
- Review credit belongs to @haxiorz review6391957689; reviewer08c5 identified the surviving inherited wording issue at1b7e in COMMENT6403597192. Original authors/email/date/coauthors/source history and all tracked paths outside the eight allowed files remain unchanged. No fake coauthor, new spec/feature/schema/migration/generator/app/browser/DB/full local gate.
- Same-owner source re-review and ordinary existingPR publication are recorded in the root followup/public outcome. This pre-publication progress commit is not itself proof of a later push/review/CAS. Historical1b7e nine-command CI and34-owned-case once-per-case hosted evidence remain1b7e; they do not prove the new correction head, three fresh rounds, native approval or humanQA.

- Checkpoint convention for12.3: its box remains open in this pre-finalization source snapshot because it explicitly includes later public metadata and final CAS release. Actual subsequent completion is recorded in the original run candidate and hash-pinned root followup, rather than ticking future work or writing source after lease release. This does not reduce or waive Phase6.4/11's independent approval/humanQA obligations.
