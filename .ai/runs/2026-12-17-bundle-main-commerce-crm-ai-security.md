# Execution Plan — Bundle 6 (main-only): CRM, Customer Groups, WMS & Enterprise AI

## Goal

Bundle 4 open maintenance PRs targeting `main` (no backport labels) into one verified, reviewed, QA-tested PR, fixing all existing review findings and CI failures while porting:

1. **#12715** — `fix(agent_orchestrator): identify deals in proposal facts` (Closes #12059)
   - Fix `@haxiorz` blocker (`ProposalFacts.tsx:48`): add real-path integration coverage verifying same-scope allowed, permission-denied (no `customers.deals.view`), and wrong-organization cases.
   - Fix `@haxiorz` minor (`ProposalFacts.tsx:70`): expose both full deal title and full ID in tooltip (`"<title> (<id>)"`) and stabilize React element key.
2. **#12825** — `fix(customers): reject unavailable organization selections on label writes` (Closes #12791)
   - Port shared `resolveWriteOrganizationIdOrDeny` helper and label write route enforcement; audit edge cases and verify tests.
3. **#12901** — `fix(wms): synchronize catalog deletes with stock writes (#12070)` (Closes #12070)
   - Port transactional catalog deletion stock guard + `FOR KEY SHARE` variant row locks across WMS inventory actions and reservations; verify unit and PostgreSQL concurrency tests (note: `CI-CRM-DISCONNECT-DEFAULT` is an unrelated preset blocker tracked in #12968).
4. **#12924** — `fix(customer-groups): reconcile order credit on delete and restore` (Closes #8406)
   - Port order credit lifecycle subscribers, reinstatement refusal notifications, and concurrency tests; resolve `i18n/*.json` conflicts against `origin/main` and fix the unsorted-key CI failure in `i18n:check-sync`.

## Scope

- `packages/enterprise/src/modules/agent_orchestrator/**`
- `packages/core/src/modules/customers/api/labels/**`
- `packages/shared/src/lib/auth/**`
- `packages/core/src/modules/catalog/**`
- `packages/core/src/modules/wms/**`
- `packages/core/src/modules/wms_sales/**`
- `packages/customer-groups/src/modules/customer_groups/**`
- `.ai/specs/2026-06-13-wms-ledger-integrity.md`
- `.ai/runs/2026-12-17-bundle-main-commerce-crm-ai-security.md`

### Non-goals

- Do not touch design-system governance files.
- Do not add backport labels (all 4 source PRs and linked issues target `main` only).
- Do not modify unrelated modules or fix unrelated baseline CI issues (e.g. #12968).

## Implementation Plan

### Phase 1: Agent Orchestrator deal facts (#12715 / Closes #12059)
- 1.1 Port #12715 changes and fix `@haxiorz` minor tooltip/key finding in `ProposalFacts.tsx` and `proposalFactsData.ts`.
- 1.2 Add real-path integration test covering same-scope allowed, permission-denied, and wrong-organization deal lookup (`TC-AGENT-12059-proposal-deal-facts-scope.spec.ts`), and verify unit tests.

### Phase 2: Customers label write scope (#12825 / Closes #12791)
- 2.1 Port #12825 changes (`resolveWriteOrganizationIdOrDeny` + label write routes) and verify targeted unit/route tests.

### Phase 3: Catalog-WMS delete/stock synchronization (#12901 / Closes #12070)
- 3.1 Port #12901 changes (catalog delete guard, WMS `FOR KEY SHARE` locks, reservation guard, spec changelog, tests) and verify targeted unit + PostgreSQL concurrency tests.

### Phase 4: Customer Groups order credit lifecycle (#12924 / Closes #8406)
- 4.1 Port #12924 changes, resolve `i18n/*.json` conflicts and key ordering cleanly against `origin/main`, verify module-coupling, i18n sync, and PostgreSQL concurrency tests.

### Phase 5: Bundle validation, PR lifecycle, review & QA rounds
- 5.1 Run targeted validation (typecheck, lint, i18n sync, module coupling, jest suites) and finalize bundled PR body/labels; close superseded PRs #12715, #12825, #12901, #12924.
- 5.2 Complete 2-3 full rounds of `om-auto-review-pr --autofix` and `om-auto-qa-pr` (headless on port `3106`) until 0 Critical/High/Medium findings and QA PASS; mark PR ready and release `in-progress`.

## Risks

- High risk (`risk-high`) across tenant/org scoping, financial credit ledger reconciliation, and cross-module database row locks.
- PR #12924 introduces `customer_groups` subscribers and notification definitions; verify generated registries and module coupling remain clean.
- Preserve contributor credits (`Co-authored-by`) from original PR commits.

### Phase 6: Bounded WMS live-variant fixture follow-up

- 6.1 Reproduce the actual reserve-demand race against disposable PostgreSQL at trusted cb34d1a1; seed only the missing live scoped catalog variant and preserve every existing race/tenant/quantity oracle.
- 6.2 Record corrected committed-source PostgreSQL execution, immutable credit/source parity and cleanup; update the existing PR by ordinary push. Whole hosted CI, Kafka diagnosis and human monetary QA remain separate uncompleted gates.

## Progress

PR: #13000

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 7: Bounded proposal scenario split (first pending work)

- [x] 7.1 Split the overlong proposal scope case into three self-contained default20s cases; preserve every API/UI/security/locale/mobile/cleanup assertion and obtain root assessment of the exact staged diff and assertion map before managed native boot. — b7e14505420c5a5748bcc4229d2f6083ce74a63a
- [x] 7.2 Run three actual supported managed native rounds of all three cases at unchanged committed source (9 required passes, no skip/retry/flaky); publish exact-head evidence by ordinary existing-PR update and clean only owned resources/claim. Hosted CI, independent review and human monetary QA remain separate gates. — 18aa2c3ccf05d6ae69636f55aa6520ef0a3d6b70 (actual native source; ordinary publication and final exact-lease release follow this evidence commit)

### Phase 6: Bounded WMS live-variant fixture follow-up

- [x] 6.1 Reproduce and correct only the missing live scoped catalog variant fixture; pass the actual unchanged race assertions against disposable PostgreSQL. — 9ab4e34a358e34d2d6b55330624df4410a4a58b3
- [x] 6.2 Publish existing-PR update and bounded evidence; release own resources and claim without changing standing hosted CI or human QA gates. — d22bc0b6c30f2eaea69b2cf257c2cd4d4c56ec66 (ordinary fixture publication; exact lease release is the final tracker action)

### Phase 1: Agent Orchestrator deal facts (#12715 / Closes #12059)

- [x] 1.1 Port #12715 changes and fix tooltip/key review finding — 44579b117a
- [x] 1.2 Add real-path scoped deal-lookup integration test and verify unit tests — 44579b117a

### Phase 2: Customers label write scope (#12825 / Closes #12791)

- [x] 2.1 Port #12825 changes and verify unit and route tests — 8cbec91a7c

### Phase 3: Catalog-WMS delete/stock synchronization (#12901 / Closes #12070)

- [x] 3.1 Port #12901 changes and verify catalog/WMS unit and concurrency tests — 04ad546eb5

### Phase 4: Customer Groups order credit lifecycle (#12924 / Closes #8406)

- [x] 4.1 Port #12924 changes, resolve i18n conflicts/sorting, and verify coupling/concurrency tests — dbdc574ac8

### Phase 5: Bundle validation, PR lifecycle, review & QA rounds

- [x] 5.1 Run validation gate, finalize PR metadata/labels, and close superseded PRs — 63109eca45
- [x] 5.2 Complete 2-3 rounds of om-auto-review-pr --autofix and om-auto-qa-pr on port 3106 — ecf1b6f0b6 (managed allocated ports; exact evidence below)


## Continuation 2026-12-17 — PR13000 current-head qualification

- Continuation run: `7ed23759-a370-4fef-8c9f-73c89ef23b9e`.
- Public starting head: `1a682e41fe374721f482065c623bbb7d2d48478c`.
- Pinned base: `b93d5dd9381c2382cddf2fcfbdb24d9dbf7bfcc1` (`main`).
- Isolated feature branch: `work/commerce13000-7ed23759`; the administrative Cez fork is not an implementation source.
- Preserve the four capabilities and the WMS cycle-count resolution from #13009.
- Three substantive source/autofix rounds and three actual managed native QA rounds are required. The earlier self-authored source reports at `5e84e071` and `f404dbfd`, and QA reports at `dfc182d2` and `f404dbfd`, are historical evidence. Their raw managed CLI results and current runtime parity were not independently established, so step 5.2 is reopened. Collection, unit-only results, skipped cases and failed boots do not count as actual native QA.
- The inherited external review at `f404dbfd` requested notification discovery, translated headings, locale bridges and a comparator fix. `44b59650` and its integration of main address those source findings; current hosted CI and independent review remain required.
- This continuation adds a native label selection regression with a valid-write control, rejected body/cookie selections on all three write paths, and persisted-state assertions. The proposal integration scenario captures actual inbox/detail/denied/other-organization screenshots and verifies Polish and a 390px viewport.
- Keep `needs-human-qa` for monetary credit lifecycle behavior. This run cannot supply native self-approval or waive hosted checks.

### Original source provenance (immutable audit record)

The existing basket ports source changes into four commits with the original bot credited by `Co-authored-by`. Original source commits are not ancestors of this branch; their original author dates are preserved below rather than misrepresented as the port commit dates. No history is rewritten, and original branches remain intact. Human review credit: `haxiorz` identified the missing real-path permission/scope coverage and the tooltip/key requirements on #12715.

| Original PR | Source commit | Original author date | Port commit |
|---|---|---|---|
| #12715 | `87759dfbc1bb4626372fa50dde632d8d522e2fe2` | `2026-12-15T23:41:15Z` | `44579b117ac50c8b39cfca49adf65b0cb8b016a6` |
| #12825 | `a842b8e70b40d70fa72ef9d4d9fcf3261f3665c7` | `2026-12-16T17:21:38Z` | `8cbec91a7c6998e24eb734d7a4fcce27e9255da1` |
| #12901 | `9fc824953fe2a4153a242e39cec78a851f3532a1` | `2026-12-16T20:40:38Z` | `04ad546eb56f396f89697a8f025eea593c6e2820` |
| #12901 | `a8ecfa0f57c13910b856252412509a7d39b8d6ff` | `2026-12-17T11:35:13Z` | `04ad546eb56f396f89697a8f025eea593c6e2820` |
| #12901 | `f9104335928d020850db50719fdbec8262cb5a5d` | `2026-12-17T12:01:22Z` | `04ad546eb56f396f89697a8f025eea593c6e2820` |
| #12924 | `bf741ddb2312db7bc1cc76be6a7c225c7053c384` | `2026-12-17T00:01:29Z` | `dbdc574ac87060996e098ce16b868b5b21a860a3` |
| #12924 | `edb8669ac9de83352dfa8341453d27803f1f8b88` | `2026-12-17T01:14:05Z` | `dbdc574ac87060996e098ce16b868b5b21a860a3` |

All seven source commits have original author `open-mercato-maintenance[bot] <352800588+open-mercato-maintenance[bot]@users.noreply.github.com>`. Full original messages follow, including the WMS merge-resolution commit.

#### #12715 — `87759dfbc1bb4626372fa50dde632d8d522e2fe2`

```text
fix(agent_orchestrator): identify deals in proposal facts (#12059)
```

#### #12825 — `a842b8e70b40d70fa72ef9d4d9fcf3261f3665c7`

```text
fix(customers): reject unavailable organization selections on label writes
```

#### #12901 — `9fc824953fe2a4153a242e39cec78a851f3532a1`

```text
fix(wms): synchronize catalog deletes with stock writes (#12070)
```

#### #12901 — `a8ecfa0f57c13910b856252412509a7d39b8d6ff`

```text
Merge main and preserve catalog stock locks in cycle counts
```

#### #12901 — `f9104335928d020850db50719fdbec8262cb5a5d`

```text
test(wms_sales): seed scoped catalog variants for order hold lifecycle
```

#### #12924 — `bf741ddb2312db7bc1cc76be6a7c225c7053c384`

```text
fix(customer-groups): reconcile order credit on delete and restore (#8406)
```

#### #12924 — `edb8669ac9de83352dfa8341453d27803f1f8b88`

```text
fix(customer-groups): declare optional notification service boundary
```

### Continuation autofix checkpoint

- Fresh main `2bccd517200e0e034ec9ea3377e5b4e9db319c40` integrated by ordinary merge `5a435be806bb222713cf628a9dd0d6375e766e06`.
- Root-approved standalone Sales inventory test fix `c4973b612349df88d809dfadf1b1687a5289ee54` ported with `-x` as `0ce5fefc4905a3f6bf0ad1054494174b4d4f39ca`; original author/date retained. Exact registration suite passes10/10 under Node24 and1024MiB. No Sales runtime edit.
- Preliminary review found one query per historical released reservation during credit reinstatement replay. Batch reinstatement identities and required accounts under unchanged tenant/organization/order scope; retain the advisory transaction lock, serial Money writes, existing keys and notification behavior.
- Read-bound regression fails2/2 on the earlier implementation and passes2/2 with batching; existing notification tests4/4, scoped customer-groups types, exact-file lint and real-PostgreSQL credit concurrency23/23 pass.
- The first managed native production environment at `5a435be806` booted with all gates. Its exploration was stopped during discovery before any test completed, and its owned processes/database were torn down through the resolver-fenced native stop before source changes. It is not a QA pass. All three final source/actual native rounds remain pending after this runtime autofix.

### Native QA mobile regression (2026-12-17 continuation)

- Actual managed native round at test head `a3a23c8223ad427dfdf600961223d4d7e329f8ff` / production build `cc52cf5316d2ee1f272ae83e2133e17f3a61b1ea`: six of seven cases passed, no skips or flaky passes. The Polish 390px proposal page failed the document-wide overflow assertion twice. This is a failed historical round, not one of the three required final rounds.
- Root authorized only the standalone proposal header layout extension. Stack the heading/actions below `sm` and wrap the existing action group, preserving all conditional actions, labels, routes and handlers. Keep the overflow assertion and additionally require both fixture action buttons to fit completely in the mobile viewport. No timeout/retry change.
- Before editing, resolver-fenced native teardown stopped the owned application/worker/database. Exact two-file ESLint passed (existing Next pages-directory advisory); closest existing proposal/caseload component suites: 3 suites, 27 tests passed. Fresh managed build retains normal TypeScript/all standard gates. Three new actual all-four-capability rounds remain pending.

### Actual main integration (2026-12-17 continuation)

- GitHub PR REST still reported base `2bccd517` while `git ls-remote origin refs/heads/main` returned `ec3f86a713571ff709b1664b3cd19914620891d4`. The newer main includes WMS reservation/tracking fixes, customer-group approval routes, cart/promotions fixes and the canonical harness correction. This explains the hosted conflict state; no force or base push is used.
- Stopped the fabad native run during discovery after learning its WMS production base was outdated. It is cancelled, not a QA pass. Resolver-fenced teardown stopped the owned application, worker and disposable DB before integration.
- Normal main merge retains upstream effective profile fallback, tracking-before-new-bucket checks, reservation remaining-demand limits, replay order and catalog `FOR KEY SHARE` admission guards. New positive reservations lock the live scoped variant after the upstream zero-demand no-op check. Both locale key sets are retained, and optional requirements now include scheduler, notifications and customer_accounts. The PostgreSQL catalog fixture retains upstream product_id plus existing scoped catalog rows.
- Combined-source focused WMS validation initially found26 failures in3 suites: an automatically combined duplicate execute mock overrode the catalog row fixture, and upstream-only fixture builders lacked the catalog lock query response. Preserved all behavioral assertions and supplied the scoped live-variant mock response separately from profile query mocks. Focused10 suites146 tests then pass; exact source and fixture lint pass. Lessons checker passes. Native build TypeScript/all standard gates and three actual all-four-capability rounds are pending at the merged production head.

- Independent current-base source review caught one further automatically combined PostgreSQL fixture defect: two consecutive catalog_product_variants CREATE statements in the Sales hold lifecycle suite. Remove only the older duplicate declaration, retain the upstream product_id-bearing schema and all scoped catalog seed rows/scenarios. Exact fixture lint passes. This test-only correction does not change the managed production build at0dbcc; native and real-PG execution must still qualify the corrected test head, with explicit production parity rather than rewriting the build head.

- Independent review also found two inherited low-stock negative SQL assertions supplied two arguments while the real profile helper passes four. Restored the original no-query assertions against the separate profile-query mock; the catalog admission lock has its own EntityManager.execute mock. Focused low-stock7/7 pass. Added one indexed fixture/negative-control lesson. These unit/docs-only changes preserve production and all native scenarios/helpers; actual raw native heads and build0dbcc identity remain explicit.


### Final source and managed QA qualification

- Three substantive independent whole-basket source lenses approve25bb9092af against ec3f86a7. Root verified all69 file hashes, then independently cleared the sole follow-up policy change: ecf1b6f0b6 removes only inherited proposal test.slow(). No remaining actionable Critical/High/Medium source finding is reported. This is source evidence, without an approving GitHub review or human QA sign-off.
- All three actual full managed runs at25bb passed7 native cases,21 WMS/Sales PostgreSQL tests and23 credit PostgreSQL tests each, with0failed/skipped/flaky. Their proposal60s budget remains historical. After owned teardown, three new actual native proposal executions at ecf1 each passed with the central20000ms budget, one attempt,0retry/skip/flaky (case durations11267/9555/9552ms).
- Root explicitly authorized retaining the other six native cases and21/23 PG results from25bb after proving the whole25bb→ecf1 delta is only that proposal budget line. Each final round pairs those unchanged cases with one fresh20s proposal execution. No new-head execution is claimed for the carried cases. The untouched main-baseline WMS UI spec retains its existing60s budget; other five carried cases use20s.
- Node24.22.3, actual managed native CLI/headless Chromium, private existing dependencies,12GiB native builds and normal native gates were used. Actual source, built CLI, application and generated roots were fenced into this checkout before boot/stop. Managed ports34601 and41735 replace the historical3106 wording. Both owned environments/PIDs/DBs/volumes were stopped; runtime state is absent. No developer data/environment or base branch was changed.
- Current main bff920de is integrated by normal merge7643272943. Canonical upstream CLI AST-cache eviction and unrelated WMS putaway layout/test are inherited unchanged; Sales expected-ID addition was already present via credited0ce5fefc49. All69 reviewed file blobs remain identical except the root-reviewed proposal budget line, before this final plan-only update. No live QA is claimed at the unrelated-upstream merge or plan-only commit.
- Current-head hosted CI remains a separate gate; no local substitute for pending checks or QA waiver is supplied. Human monetary QA remains requested. Original PRs12715/12825/12901/12924 were freshly confirmed closed/unmerged with all four branches still at their original heads; full original authors/dates/messages and existing coauthor/human-review credit above are retained.
- Earlier6/7 mobile failure, cancelled discovery, diagnostic7/7 plus collector error, and failed reuse startup are excluded from final qualification. Proposal mobile/desktop screenshots now show both actions within the viewport. The WMS automatic screenshot captures the refusal toast after fixture cleanup; row retention is proven by the passing pre-cleanup assertion/API check.

Final managed evidence (each report links full raw native/PG JSON, logs, budget assertions, scope parity and PNGs):
- [Round1](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-13000/pr-13000-7ed23759-0dbcc883bc/qa/round-1/report.md) — six native cases+21/23 PG at25bb; proposal20s at ecf1.
- [Round2](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-13000/pr-13000-7ed23759-0dbcc883bc/qa/round-2/report.md) — six native cases+21/23 PG at25bb; proposal20s at ecf1.
- [Round3](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-13000/pr-13000-7ed23759-0dbcc883bc/qa/round-3/report.md) — six native cases+21/23 PG at25bb; proposal20s at ecf1.

Source reports and the exact one-line policy clearance are published under the same dedicated evidence branch; final PR verification links them. Native/human approval and merge authority remain independent.

### Bounded WMS race fixture qualification (2026-12-17)

- Trusted public starting head: `cb34d1a12709d5919ed3edc310812cf07ec91ea4`. Fresh ownership check found no atomic lease or active foreign claim; this maintainer-commissioned run acquired its own create-only lease without force and retained the pre-existing assignee.
- Actual unchanged test at plan-only commit `c57a309af4` reproduced the hosted red against its own disposable PostgreSQL16: 1 failed test, both top-ups rejected `insufficient_stock`, after the exact two-waiter assertion passed. An earlier source-resolution setup failure is retained separately and is not counted as reproduction.
- Correction `9ab4e34a358e34d2d6b55330624df4410a4a58b3` adds only four lines: parameterized insertion of `(variantId, organizationId, tenantId, deleted_at=null)` into the existing catalog fixture; nullable product_id remains null. All original test lines, case identity, two balances10, two requests5, demand8, exact advisory-lock key, two observed waiters, both fulfilled outcomes, total8/two reservations and timeouts remain unchanged.
- Actual committed corrected test at that SHA passes: 1 test / 4 assertions, one invocation, 0 failed/pending/skipped/retries. Local Node24.22.3, explicit TypeScript JS6.0.3 compiler, inherited strict settings, own core Jest config and Node/Jest source fences resolved180 own source files. Third-party dependencies were reused read-only; internal workspace imports were redirected to this checkout's source with foreign-worktree/dist fallback refused. No dependency, lockfile, generated, production or Kafka change.
- Raw `red.log`/`red-results.json`, `green.log`/`green-results.json`, exact harness/command/source maps, minimal diff, immutable provenance and Docker cleanup are retained in cezar Assets for task `3c7271fb-2ce9-4402-a7a7-656228b94c6c` and delivered to the parent as `commerce-wms-fixture-followup.md/json` plus the `commerce-wms-fixture-evidence/` folder. This race fixture is outside the earlier69-file qualification manifest; all68 nonplan reviewed blobs, including all original native case identities, are unchanged from cb34. Earlier QA remains attributed to its actual historical heads.
- Both test-owned PostgreSQL containers and both Ryuk containers were removed by normal teardown; their two exact anonymous PG volumes are absent. No developer container/database/environment or serving/browser process was started or modified. Own claim release follows the existing-PR publication, with the exact atomic lease and no successor deletion.
- Bounded source assessment: no additional actionable finding in this four-line fixture change. This is not an independent approving review or QA self-signoff. Existing `changes-requested`, priority-high/risk-high and human monetary QA remain. The full hosted gate is red/incomplete (Kafka, documents and ephemeral failures at cb34); parent owns subsequent current-head CI and Kafka diagnosis. No local full-gate substitute, native re-execution, skip or waiver is claimed.

### Outstanding whole-basket gates (parent follow-up)

- [ ] Current-head hosted configured validation gate must pass; Kafka failure and unfinished/failing ephemeral integration remain independently owned by the parent.
- [ ] Independent GitHub review and protected human monetary QA remain requested; this bounded fixture repair supplies neither approval.

- Bounded follow-up publication: ordinary push `d22bc0b6c30f2eaea69b2cf257c2cd4d4c56ec66` and [single outcome](https://github.com/open-mercato/open-mercato/pull/13000#issuecomment-7821374617); parent Assets `commerce-wms-fixture-followup.md/json` delivered. Parent additionally confirms proposal20s timeout on both hosted ephemeral13 attempts. No proposal timeout or production change is included. Final plan-only head carries the identical tested fixture blob; resource cleanup is verified, and exact claim release is the final tracker action. Whole-gate status remains in-progress.

### Bounded proposal scenario qualification (2026-12-17)

- Trusted public starting head8a2177bf88fc9a7a68091b6eccf7a9a9142b6bea; fresh normal create-only claim, no foreign/reset ownership, own lease090bf46b4a1614ab7117c2e4448ad1510cf7aaf3. Parent independently accepted the complete staged diff before any native services: all27 full-file original assertions and all6 screenshot identities preserved. Three independent callback-scoped fixtures remain under the default20s per-case budget; each creates only two necessary actors and one proposal/run. Only cross-org creates two organizations. Every recorded fixture receives cleanup even if setup fails; API cleanup errors fail visibly.
- Test commitb7e1450542 plus dedicated source-clearance plan commit18aa2c3ccf supply the immutable execution head18aa2c3ccf05d6ae69636f55aa6520ef0a3d6b70. Three fresh actual supported yarn mercato test:integration TC-AGENT-12059-proposal-deal-facts-scope --screenshots runs each pass3/3:9required passes, timeout20000ms each, one actual attempt, no native error/retry/skip/flaky. Allowed/denied/cross-org durations are5549/3717/3396ms,5325/3175/3482ms and6089/3065/3381ms. All18 explicit screenshots were decoded from the raw inline JSON, SHA256-checked and retained; Polish desktop/mobile and denied/wrong-org views were visually inspected.
- Actual Node24.22.3 managed native production build passed normal package/generate/init/production-TypeScript/readiness/source-fingerprint gates using supported12GiB builds and Cez heavy serialization. Source and built CLI, app, generated paths, module roots and private existing dependencies were fenced into this checkout before services; exact inherited lockfile, no installation/version changes, no developer .env or shared database/container/cache edits. Native application port34803 and disposable PostgreSQL16 port32826 were owned by this run.
- All67 other previously reviewed file hashes are exact; corrected WMS race fixture, production code, native runner config, original source author/email/date/messages, coauthor trailers and haxiorz review credit remain unchanged. Other6 native/132PG results are historical and are not newly executed here. No whole-basket re-review, approving GitHub review, native/human QA sign-off, fullCI pass, timeout/retry/skip/guard, production or Kafka change is claimed.
- Diagnostic limits: the initial actual3PASS execution was followed by an artifact collector KeyError:path because screenshots are inline base64. It was recovered and retained separately, excluded from the final9. A subsequent collector preflight stopped before tests on the runner's appended tracked email-capture output; only verified own qa-tc-12059 rows were privately retained and removed, restoring the exact committed fixture. All existing source/config/native guards remain unchanged. Each final native command returned0; the enclosing series command wrapper returned143 after the final successful validator, output cleanup and handoff log. Its cause is not established and the wrapper is not reported as green. Raw native results remain independently9PASS/error0.
- Supported resolver-fenced native stop completed. Both exact owned PostgreSQL/Ryuk containers, the anonymous volume, runtime state and owner locks are absent;694 observed PIDs were checked with no own live process remaining. Native CLI's inherited temporary-superadmin-password policy fallback and standard Playwright Ubuntu24.04 fallback on Arch are disclosed in the logs. No credential values are published.
- Immutable public evidence: [summary](https://raw.githubusercontent.com/open-mercato/open-mercato/66439812a769b5370f7db3856c6695ef82492f24/pr-13000-4b09b33f-18aa2c3ccf/summary.md), [source/assertion preservation](https://raw.githubusercontent.com/open-mercato/open-mercato/66439812a769b5370f7db3856c6695ef82492f24/pr-13000-4b09b33f-18aa2c3ccf/source/assertion-map.md), [parent source assessment](https://raw.githubusercontent.com/open-mercato/open-mercato/66439812a769b5370f7db3856c6695ef82492f24/pr-13000-4b09b33f-18aa2c3ccf/source/root-source-acceptance.json), [round1](https://raw.githubusercontent.com/open-mercato/open-mercato/66439812a769b5370f7db3856c6695ef82492f24/pr-13000-4b09b33f-18aa2c3ccf/round-1/report.md), [round2](https://raw.githubusercontent.com/open-mercato/open-mercato/66439812a769b5370f7db3856c6695ef82492f24/pr-13000-4b09b33f-18aa2c3ccf/round-2/report.md), [round3](https://raw.githubusercontent.com/open-mercato/open-mercato/66439812a769b5370f7db3856c6695ef82492f24/pr-13000-4b09b33f-18aa2c3ccf/round-3/report.md), [owned cleanup](https://raw.githubusercontent.com/open-mercato/open-mercato/66439812a769b5370f7db3856c6695ef82492f24/pr-13000-4b09b33f-18aa2c3ccf/runtime/cleanup.json). Every report links raw native JSON/logs, exact source/config/fences and screenshots.
- Publication uses the existing PR13000 by ordinary push only. This plan-only publication head carries the identical tested spec and production blobs; no execution is claimed at the documentation head. Standing hostedCI, independent GitHub review and protected human monetary QA remain parent-owned gates. Own claim is released as the final tracker action with its exact atomic lease and absence verification; no source/PR edit follows release.
