## 📸 UI QA evidence — PASS

**QA head:** `b5ae12dae25bb8468f906c23e2cdffed82c37c2c` — `haxiorz:feat/7700-crm-company-relationship-types`.
**Complex verdict: PASS; selfqa=ineligible.** Revenue reloads with the Polish comma while preserving exact decimal digits. The false two-decimal validation hint is corrected in all five locales. Human QA remains required; no signoff or merge.

Full complex coverage and ~18-minute exploration: `beee9f2025f9ea2884346d17879cc4fdb8702532`. The final five-string-only delta was independently re-reviewed by the parent; final production build, typecheck,143 tests and affected EN/PL browser cases passed on `b5ae12dae25bb8468f906c23e2cdffed82c37c2c`. Earlier e58 evidence is superseded by these fresh runs.

**Environment:** isolated skill-managed production app, local runner, Chromium desktop and390px, default English and explicit Polish. Own permission/isolation fixtures. Runtime is now stopped.

| # / Priority | Route and action | Expected | Observed | Result / Evidence |
|---|---|---|---|---|
| 1 / P1 | Fresh tenant company create; empty Company types (UI) | Disabled field explains empty dictionary | Real empty own tenant; disabled with localized explanation | PASS · [screenshot](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/00-empty-owned-tenant-settled.png) · `beee9f2` |
| 2 / P1 | PL390 company UI create 2345,67; reload; double-save types only (UI) | API2345.67, textbox2345,67; untouched overview preserved | Full before/after overview equal except types/version; both selected types persist | PASS · [screenshot](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/26-final-pl-comma-type-save.png) · `b5ae12d` |
| 3 / P1 | PL390 company list dictionary503 and Retry,10 attempts (UI) | Existing rows retained; translated error; labels recover | 10/10; warning cleared, labels restored and no warning after10s | PASS · [screenshot](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/04-pl-list-recovered.png) · `beee9f2` |
| 4 / P1 | EN desktop list dictionary503 and Retry,10 attempts (UI) | Same recovery, English copy | 10/10; rows retained, labels restored, warning cleared after10s | PASS · [screenshot](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/06-en-list-recovered.png) · `beee9f2` |
| 5 / P1 | Delayed options, narrow then wildcard manager,10 attempts each (UI) | Useful shell; pending picker disabled; responsive recovery | 10/10 each; pending state visible, options recover | PASS · [screenshot](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/07b-picker-delayed-loading-full-manager.png) · `beee9f2` |
| 6 / P1 | Own tenant viewer, assigned types and empty types; direct PUT (UI + API negative guard) | Readonly both states; direct mutation refused; record intact | Both readonly; direct PUT403 and whole record unchanged | PASS · [screenshot](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/08-viewer-assigned-readonly.png) · `beee9f2` |
| 7 / P1 | Own narrow and wildcard manager (UI) | Authorized field editable under both feature grants | Both manager roles have editable picker | PASS · [screenshot](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/10b-refreshed-save-preserves-overview.png) · `beee9f2` |
| 8 / P1 | Two different manager users edit same company; stale save3times, keyboard retry; refresh and double-save (UI) | Stale actor cannot overwrite winner; intentional refreshed save only changes types | 3 refusals; whole winning overview retained; refresh succeeds preserving exact9007199254740993.123456; no residual conflict after10s | PASS · [screenshot](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/10-two-users-stale-conflict.png) · `beee9f2` |
| 9 / P1 | 390px32selected chips,150-character label; replace type and double-save; directly submit33 (UI + API boundary) | No document overflow;33rd disabled until removal; API33 refused, record intact | Exactly32 persist; no horizontal body overflow;33 rejected400 with whole overview unchanged | PASS · [screenshot](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/11-max32-longlabel-mobile.png) · `beee9f2` |
| 10 / P1 | Dictionary edit immutable token, submit; Escape cancel (UI) | Readable rejection and original token/record preserved | 400 field error; Escape cancels dialog | PASS · [screenshot](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/12-immutable-value-ui-refused.png) · `beee9f2` |
| 11 / P1 | Dictionary label edit: Escape cancel, Ctrl+Enter rename, reload company (UI) | Cancel preserves; rename persists/relabels without company changes | Both paths pass; full company overview unchanged | PASS · [screenshot](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/14-settings-renamed.png) · `beee9f2` |
| 12 / P1 | Dictionary delete: cancel then keyboard confirm; assigned company then explicit type removal double-save (UI) | Deleted option remains recognizable until explicitly removed; no other field lost | Assignment retained with localized missing-entry text; explicit removal changes only types/version, comma retained | PASS · [screenshot](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/16-retired-type-explicitly-removed.png) · `beee9f2` |
| 13 / P1 | Actual upgrade action and packaged native CLI with opt-in manifest/ledger (Native CLI + ORM API; UI localized defaults) | Six defaults only when required; preserve curated, intentionally empty, legacy and settings; idempotent rerun | Six defaults,3completion ledger rows; repeat no changes; all preservation checks pass | PASS · [screenshot](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/13-upgrade-defaults-localized-pl.png) · `beee9f2` |
| 14 / P1 | Classic company scalar editor Ctrl+Enter (UI) | Shared consumer omits types; full other overview/revenue preserved | Save changes requested scalar only; types and exact amount preserved | PASS · [screenshot](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/17b-classic-save-preserves-types.png) · `beee9f2` |
| 15 / P1 | Person create/shared form and detail (UI) | Company-only field and relationshipType payload absent | UI create201; form/detail omit field; request omits company type | PASS · [screenshot](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/18-person-shared-form.png) · `beee9f2` |
| 16 / P1 | PL field-level503/retry10 attempts (UI) | Selected chips survive; localized alert; no record write | 10/10 recover labels; overview unchanged | PASS · [screenshot](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/19-pl-field-error.png) · `beee9f2` |
| 17 / P1 | EN field-level503/retry10 attempts after scope initialization (UI) | Selected chips survive; English alert; no record write | 10/10 stable recovery; overview unchanged | PASS · [screenshot](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/19c-en-field-error-stable.png) · `beee9f2` |
| 18 / P1 | Deal UI create, list and detail (UI) | Shared consumer does not acquire company-only field/payload | UI201, list and detail render; no company type field/payload | PASS · [screenshot](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/21b-deal-detail-adjacent.png) · `beee9f2` |
| 19 / P1 | Generic person Edit tags and Manage tags; save legacy category assignment (UI) | Reserved builtin hidden; existing legacy kebab-case category usable | Both dialogs hide company_relationship_types; company-relationship-types remains selectable and saved | PASS · [screenshot](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/22-legacy-tag-category-visible.png) · `beee9f2` |
| 20 / P1 | Own two-organization manager switches20times/10cycles (UI) | Cleared selection and only destination-org options | All20 switches correct; no cross-organization options | PASS · [screenshot](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/24-org-scope-options-cleared.png) · `beee9f2` |
| 21 / P1 | Final EN invalid number, retry with9007199254740993.123456; reload (UI) | Correct hint, no invalid write; exact valid decimal, other fields intact | Enter a valid amount. shown; no PUT for invalid; exact digits retained; full other overview equal | PASS · [screenshot](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/27-final-en-valid-amount-hint.png) · `b5ae12d` |
| 22 / P1 | Final PL invalid number, retry2345,67; reload (UI) | Polish hint, invalid emits no write; comma roundtrip | Wpisz poprawną kwotę. shown; no PUT for invalid; stored2345.67 and displayed2345,67 | PASS · [screenshot](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/28-final-pl-valid-amount-hint.png) · `b5ae12d` |
| 23 / P1 | Final PL clear/null,zero,restore comma, reload each; wait10s (UI) | Blank remains blank,zero remains0,comma restored, no stale error | All distinct API/text states match; clean screen after10s | PASS · [screenshot](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/29-final-pl-clean-reload.png) · `b5ae12d` |
| 24 / P1 | Native API/isolation/UI TC-CRM-7700 suites on final head (Native integration runner: UI + API invariants) | All27 scenarios green incl direct hidden routes, scope, filtering,exports,undo/redo,cascade,legacy and hydration | 27/27 in2.6min; native fixtures self-contained/teardown; hydration checks pass | PASS · [details](#validation) · `b5ae12d` |
| 25 / P1 | Real PG16 migration up/down/up; migration,seed,upgrade regression (Disposable database + unit tests) | Historical data preserved; intended schema and seed semantics valid | 4suites21tests pass on final head | PASS · [details](#validation) · `b5ae12d` |
| 26 / P1 | Locale mapping,DictionarySelectField,company v2 page regressions; core typecheck (Focused Jest + TypeScript) | Comma/default locale,exact precision,blank/zero and existing behavior preserved | 3suites95tests and core typecheck pass;11new behavioral locale cases | PASS · [details](#validation) · `b5ae12d` |
| 27 / P1 | Production prep cold build and warm reuse,final head (Skill-managed production runtime) | Correct production commit; healthy isolated app and reuse without rebuild | Build packages/generate/build packages/build app pass; TEST_ENV_REUSED=1 | PASS · [details](#validation) · `b5ae12d` |
| 28 / P1 | Translation coverage and changed screens in EN/PL (Locale audit + UI + commit hooks) | 29feature keys in all5locales; no raw feature keys; five corrected hint locales | All29keys nonempty in en/pl/de/es/ko; EN/PL UI read and photographed; translation/template commit checks pass | PASS · [details](#validation) · `b5ae12d` |

### Validation

- **143/143 tests**:95focused (form mapping,DictionarySelectField,v2page),21migration/seed/upgrade including real PG16 up/down/up,27native company-type API/isolation/UI. Core typecheck PASS.
- Production build sequence: `build:packages → generate → build:packages → build:app`; final warm prep reported `TEST_ENV_REUSED=1`. Native tests ran through `yarn mercato test:integration TC-CRM-7700-company-relationship-types --screenshots`.
- Focused cases add11 behavioral regressions for comma locales,default EN,exact precision,blank/null/zero and invalid legacy values. No new dependency/public contract break; optional mapper locale remains backward-compatible.
- Company feature29new keys present/nonempty in all5locales; updated hint values/hooks checked. Runtime EN/PL screens show localized feature text.
- Exploration ran15:02:01Z–15:19:56Z (1075s), including classic/person/deal/tag consumers,field outages and20organization switches. No captured hydration errors. One production navigation sample: responseStart385ms,DCL880ms,load1071ms (sample,not benchmark).

### Resolved QA findings

1. `beee9f2`: API decimal string was copied directly into the localized company edit textbox. Reused the existing exact locale decimal formatter; passed the selected locale from v2page. Polish2345,67 now persists2345.67 and reloads2345,67, including type-only saves.
2. `b5ae12d`: validation text claimed a two-decimal limit while valid exact multi-decimal amounts are supported. Corrected the five localized hints; no numeric parsing/storage behavior changed.

Two ordinary non-force pushes to the existing fork head; final delta vs`52a55485`:8files,56insertions/11deletions. Source branch is clean and contains no previous worker runtime-autosave ancestry. Parent static review: [final-head approval](https://github.com/open-mercato/open-mercato/pull/11868#pullrequestreview-6224160247). Current-head CI workflow47853418614 is owned by the parent,not claimed complete here.

### API-only checks and scope

- Direct403/400/404 guards,tenant/org/ancestor/sibling IDs,32/33 boundary and immutable token negatives use API because hidden/disabled UI cannot submit those requests.
- Native API assertions cover all four filter operators,IDs/totals across pages/groups/search/tags,CSV+JSON export totals,aggregate undo/redo/delete/cascade,and cross-tenant/org isolation. These invariant paths complement actual UI create/edit/list/settings exercises.
- Migration rollback/reapply and seed historical-data cases require a disposable PostgreSQL16 database,not a browser. Runtime action tested real ORM transactions; packaged runUpgradeActionsCli export tested with opt-in upgrade manifest/ledger metadata in an isolated CLI process (default app does not enable upgrade_actions). Native runner produced3real ledger rows and reran idempotently; six localized defaults then viewed in PL UI.
- No net/tax/gross,discount,stock,quota,document,credit/refund calculation was changed: annualRevenue is a standalone decimal scalar. Checked exact input,API and editable-detail roundtrip,clear/zero/invalid/cancel and unrelated saves. No invented revenue list/document/export display. Adjacent deal created without monetary value because own fresh tenant has no currency dictionary; no deal-money calculation claim.
- No applicable required path was waived; external payment/provider/queue stress and unrelated CRM activity-date flows were not affected by this diff.

### Harness observations

Disposable superadmin credential mismatch,collapsed profile sections,initial locator/alertdialog assumptions and a196-character fixture label were corrected in the harness (actual label limit150). Early EN retry raced organization initialization; after waiting for observed scope readiness,all10attempts passed. Full-page CrudForm keyboard retry used Enter on focused Save; actual dialogs/classic inline editor used Ctrl+Enter and Escape. None was waived as a product PASS. Skill-generated local prep recovery used worktree-owned listeners/PIDs,shortTMPDIR and auth readiness retries; these local ops edits were restored and were not committed upstream.

### Cleanup and handback

**72 cleanup requests:71deleted,1already absent,0failures.** Both owned phase runtimes and databases removed; final CLI/app PIDs404732/429307 gone,port44719 closed,DB4bd40d64aecf absent. Chromium closed. Private JWT/env,fixture state,cache,queue,attachments,build/runtime request data and test traces removed. Tracked email-capture/local prep instructions restored; source worktree clean. Shared Ryuk and sibling sessions untouched. Previous e58containers/fixtures had already disappeared externally; no shared-service teardown attempted.

Original inherited claim retained: run`de72b06d-0798-4d7d-ba28-6e6e6f258049`,comment7483057403,`refs/om-locks/pr-11868`=`044c5591a199b194ce7969a32f6bd819ef76c7c0`. Parent releases after handback. `in-progress`,`risk-high`,`needs-human-qa` preserved. No deferred actionable findings; no applicable scenario left failed/unexercised.

[Machine-readable full report](https://github.com/open-mercato/open-mercato/blob/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/report.json). Screenshots below contain only owned disposable fixtures.

### Screenshots

![Final Polish comma after type-only save](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/26-final-pl-comma-type-save.png)

![Final Polish invalid amount message](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/28-final-pl-valid-amount-hint.png)

![Final clean blank/zero/comma reload](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/29-final-pl-clean-reload.png)

![Two distinct users stale-write refusal](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/10-two-users-stale-conflict.png)

![32 selected types and long label on mobile](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/11-max32-longlabel-mobile.png)

![Polish503retry recovery](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/04-pl-list-recovered.png)

![Viewer readonly types](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/08-viewer-assigned-readonly.png)

![Retired assignment retained until explicit removal](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11868-23af4108/pr-11868-23af4108/15-retired-assignment-preserved.png)

