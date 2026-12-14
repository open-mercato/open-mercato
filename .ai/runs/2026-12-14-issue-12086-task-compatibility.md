# Continue the customer task compatibility-edit fix

Issue: #12086
PR: #12112
Status: in-progress

## Goal

Keep TC-CRM-090 below its existing deadline while preserving status, title, full-record, navigation, scope, and cleanup assertions. Resume the existing implementation PR rather than duplicate it.

## Non-goals

No application behavior, auth policy, runner deadline/retry policy, release workflow, or public contract changes.

## Evidence and assumptions

The existing PR fixes slow navigation and test cleanup and retains isolated initializer fixtures. Its current head conflicts with main's newer admin actor and credential-isolation fixture changes. Resolve both together, preserving the admin actor and superadmin-only toggle setup. Unrelated existing owner assignments and maintainer gates remain untouched.

## Progress

- [x] Reconcile main with the task fixture and preserve all seven scenarios — 132de439af0186ae82e0e47f65d8a30c5b321e62
- [x] Validate focused CLI regressions, lint, and Playwright discovery — 108 tests passed; lint passed; seven scenarios listed.
- [ ] Obtain independent final review and publish the reviewed continuation on the same PR.

## Validation

Runner: local. Reused installed dependencies through ignored symlinks. No database or application was started. Focused package typechecking and source-mapped checking are recorded in the PR continuation evidence; the ordinary package attempt sees older linked workspace contracts. The full workspace gate and live CRM E2E are left to exact-head hosted CI under the task's lean validation policy. Earlier exact-head results in the PR description apply only to its previous head.
