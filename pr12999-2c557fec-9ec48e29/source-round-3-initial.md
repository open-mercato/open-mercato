# Platform PR #12999 — root review round 3, initial findings

Verdict: request changes. Exact head `9698b94aa79cc27f61a8592cf452b08f46187adf`.

**Major — hard optional-module coupling in the native fixture.** `apps/mercato/src/modules/example/api/command-recovery-fixture/route.ts:17` runtime-imports the Audit Logs `ActionLog` entity. The module is optional, so this import is loaded even when the three fixture opt-ins are disabled. Exact-head test job154574737945 stops at the coupling gate with `R1:example:audit_logs`:1newblockingpair,0stale,0preset-breaking. This finding was missed in the first two source passes. Use actual optional canonical DI ActionLogService operations and no-write missing-service refusal; preserve exact actor/tenant/organization/resource cleanup and template parity. Do not mask the import, use raw-table access, add a baseline exemption or weaken checks. Add the absent-service regression and rerun focused coupling/guards plus actual native fixture rounds after the change.

**Blocking validation:** current snapshot42checks:13success/23inprogress/1failure/4skipped/1neutral. Prior dependency installation and latest-base Sales inventory defects remain disclosed. Sales test fixc497 separately independently accepted, requires actual newcommand source/base before port.

This pass independently audited all six native raw result documents and their hashes, one attempt per passing case, zero unexpected/flaky outcomes;3recovery+2dedicatedquota passed in EACH of three rounds (15total), with4other-profile skips perround (12total), explicitly excluded from the passing count. Allsix CLI reuse attachments establish sameowner1090462/baseURL; attachment keys contain no credential values. Read runtime proof script: real loopback listener, actual Vite8.2.6/Rolldown1.2.19 library build+import returning42. Checked original PNG hashes and viewed mobile/desktop login; the stock Enterprise privacy toast obscures lower mobile links, no UI change is part of this PR. Ownprocess and DB cleanup independently read back absent. These native passes are preparer executions at9698, not root executions or proof of a later corrected head.

Validation source: GitHub checks; no full local stand-in.

|Configured gate|Result|
|---|---|
|`yarn build:packages`|NOT VERIFIED — current-head complete hosted evidence pending|
|`yarn generate`|NOT VERIFIED — current-head complete hosted evidence pending|
|`yarn build:packages`|NOT VERIFIED — current-head complete hosted evidence pending|
|`yarn i18n:check-sync`|NOT VERIFIED — current-head complete hosted evidence pending|
|`yarn i18n:check-values --baseline`|NOT VERIFIED — current-head complete hosted evidence pending|
|`yarn i18n:check-usage`|NOT VERIFIED — current-head complete hosted evidence pending|
|`yarn typecheck`|NOT VERIFIED — current-head complete hosted evidence pending|
|`yarn test`|BLOCKED by failed coupling prerequisite before this gate|
|`yarn build:app`|NOT VERIFIED — current-head complete hosted evidence pending|

Autofix assigned to owning2c557fec; current round3 is changes-required until legitimate fixture repair, current evidence and source re-review. Same root reviewer for three distinct source passes, no native approving review/human waiver/fullCI approval/base merge.
