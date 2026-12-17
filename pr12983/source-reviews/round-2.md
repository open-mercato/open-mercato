# Privacy12983 source review — round 2

**Verdict: approve for the narrow source follow-up; no actionable source findings.** Overall merge readiness remains blocked by pending gates described below.

Focus: Compatibility, merge provenance and test diff. Reviewer: root863ec75d, one continuation reviewer performing three distinct substantive passes; not three fresh reviewers.

The published nullable organization selector is restored without removing, renaming or narrowing any schema field, route, response, event, CLI argument, feature, DI key or export. Existing status/error shapes remain. This is the intended restoration of a supported request form, not a new untrusted tenant selector. The spec Migration & Backward Compatibility section explicitly records the authorized null/flag/omitted/concrete distinctions.

Strict git proof confirms four functional fix files, one continuation plan, and ten upstream merge files byte-identical to d511. Original7c3 remains an ancestor. access.ts, requestService.ts, validators.ts and commands/requests.ts are byte-identical to the prior PR head; existing carried commit credits remain in history. The guard conflict resolution equals the trusted base blob. Diff-check is clean. No migrations, dependency changes, generated edits or application/template/UI boundary changes were introduced by the follow-up.

Reviewed the unit matrix and integration diff rather than just test counts. The old expectation that authorized explicit null must fail is replaced with the correct authorization matrix; permission denial is retained for unauthorized actors. Native tests add persisted tenant_id plus organization_id assertions, test both explicit-null forms and tenantScopeWide:true, retain omitted/false implicit-All refusal, exercise authorized concrete selection and foreign-tenant denial, and clean owned fixtures. No assertion was weakened to hide the original403 regression. No actionable source finding; autofix:none.

Reviewed exact `c726356cb492bdc81bf066e2f945c01018149a26`, base `d511691ab8dc06d9d8aa9442a3becb0ba359f75c`; narrow privacy follow-up `a8da73e3fb` plus continuation plan and the merge of ten byte-identical upstream files. This is not a full review of all eight bundle features.

Validation source: GitHub checks; same-repository MEMBER head, trusted-base instructions. Runner: hosted CI plus local read-only git/source/evidence inspection. No local test/build/install/app/database execution, source changes, GitHub writes or native approval by this reviewer. Existing native evidence was audited, not independently rerun.

| Configured gate | Result | Exact-head evidence |
|---|---|---|
| `yarn build:packages` | PASS | prepare / Build packages |
| `yarn generate` | PASS | prepare / Prepare generated modules |
| `yarn build:packages (second)` | PASS | prepare / Rebuild packages with generated files |
| `yarn i18n:check-sync` | PASS | test / Check i18n sync |
| `yarn i18n:check-values --baseline` | PASS | test / Check i18n translation debt |
| `yarn i18n:check-usage` | PASS | test / Check i18n usage |
| `yarn typecheck` | PASS | test / Checking types |
| `yarn test` | PENDING | test workflow has not completed; no local substitute |
| `yarn build:app` | PASS | prepare / Build app |

CI remains pending: current-head run50108203879 is in progress; the saved snapshot contains50 check records and no failed checks. Template parity/full integration completion and full CI still gate delivery; a pending job is neither a pass nor a failure. Human/native approval and full eight-feature qualification remain unwaived. No new UI/template/DS source was changed by this narrow fix; no separate local template or frontend gate was substituted for hosted checks.
