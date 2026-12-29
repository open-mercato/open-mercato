# Execution plan — finish sudo configuration stale-write protection (adopted from PR #10985)

**Origin:** adopted by `om-auto-continue-pr` on 2026-12-12 because the PR had no execution plan.
**PR:** #10985 · **Issue:** #10906 · **Branch:** `fix/issue-10906-sudo-config-lock` · **Base:** `main`
**Author:** @pkarw

## Goal

Make the existing sudo configuration optimistic-locking fix merge-ready, preserving scoped, transaction-held version checks, standard stale-write conflicts, audit state, and headerless compatibility.

## Scope

Resolve conflicts with current main, incorporate upstream CI repairs, fix any remaining regressions in the PR, validate affected paths, and obtain an authoritative review.

## Non-goals

No merge into main, force-push, pipeline changes, public-contract redesign, database reset, or unrelated feature work.

## Evidence

| Conclusion | Evidence | Confidence |
|---|---|---|
| Required semantics and coverage | Issue #10906 acceptance criteria and `.ai/specs/enterprise/2026-10-22-sudo-config-optimistic-locking.md` | High |
| Implementation and browser coverage already landed | Commit 580730f788 and the PR's verification record | High |
| Both failing jobs share one forms export assertion | CI run 46069485003: test and core-timezone expect the old Content-Disposition value | High |
| Upstream already repaired the assertion | Main commit 2643aacea1 (#10995) | High |
| Branch requires conflict resolution | GitHub reports mergeable=false | High |

## Assumptions

The operator's explicit instruction to autofix and finish authorizes autonomous adoption and ordinary non-force pushes. Merge current main without rewriting history. Reuse this linked worktree. Preserve the author's original PR text. Run affected tests and scoped typechecks under the operator's lean validation instruction; disclose broader validation limits.

## Risks

Security-sensitive writes require tenant/org scoping and unchanged MFA, mutation, encryption, and audit guards. Independent review and host-required checks remain merge gates.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Already landed on this PR

- [x] 1.1 Implement version-aware sudo edit/delete with command, route, service, and browser coverage — 580730f788

### Phase 2: Resolve conflicts and failing CI

- [x] 2.1 Merge current main, resolve conflicts preserving both fixes, and address remaining CI regressions — 421c6001fd

- [x] 2.2 Isolate editor MFA counters in stale-write browser coverage — 2b266580fb

- [x] 2.3 Prove PostgreSQL lock contention and real audit predecessors across competing writes — 9c0d957317

### Phase 3: Verify and finalize

- [x] 3.1 Run affected regression tests, scoped typechecks, and applicable static checks — 421c6001fd
- [ ] 3.2 Complete authoritative review, publish evidence, and finalize PR status

## Validation evidence

- Runner: local (Compose probes could not interpolate the optional dev credentials; no running app selected).
- 97 focused Enterprise sudo command/route/service tests passed.
- Forms export regression passed in UTC and America/New_York.
- Enterprise build and typecheck passed after generation; CLI prerequisite builds and Enterprise-enabled `yarn generate` passed.
- Translation sync, baseline (against main), and usage checks passed. The baseline refresh removes one resolved German key from upstream; no new translation debt is permitted.
- 12 i18n scope/ratchet tests passed, including a real merge fixture proving either parent's accepted debt survives while newly introduced merge debt is rejected.
- Pre-commit checks and template sync passed without bypasses. Full remote validation is pending on the updated head; repo-local review instructions prefer GitHub checks over duplicate local full-suite runs.

## Resume findings

Current main refactors sudo routes and commands and adds organization-restricted write authorization. Conflict resolution retains those checks, central route dispatch, transaction-held guard/audit snapshots, and post-commit events. The merge exposed a pre-commit ratchet bug comparing only the old first parent; the check now validates staged debt against the union of merge-parent budgets while still enforcing the staged baseline. No hook is disabled.

## Authoritative review

The `om-auto-review-pr --autofix` pass re-entered this run's claim, verified same-repository/core-team trust and current-head triage, and reviewed the changed runtime, API, entity metadata, UI, tests, and i18n tooling against the spec and compatibility/security checklists. It found one merge regression: initialization of developer defaults had moved before the guarded command transaction. Two stale-command tests reproduced registration calls before the fix. Initialization now remains only in the existing update facade; the command boundary performs no default registration. All 97 focused tests pass after the correction.

No destructive schema or published contract changes are introduced. The `updatedAt` ORM hook adjustment changes timestamp generation only, with no DDL change. New API/command version fields are additive; headerless clients, delete/create responses, events, scope restrictions, and audit/replay controls remain compatible. The resumed work does not change rendered UI; prior browser evidence is attributed to the original author and has not been rerun locally.

Independent GitHub approval and current-head remote CI remain required. This run authenticates as the PR author and cannot provide an independent APPROVE. Keep routing in `review`, preserve the QA request, and release the lock for another reviewer. Re-entry: `/om-auto-continue-pr 10985`.

## Ownership

Operator requested `--force` takeover from stale maintenance run 977401db-1da2-4b27-ba81-4ae789179174, comment 7229925184, prior lock 97562179e5d62ee06278a709907432b786c02499. Current run 1f0a23dd-5ed9-43a1-ad42-06a32cacfe95, comment 7652428667, lock 001469afc1e3454608b175572dd134c9db68ddf4.

## CI follow-up — browser fixture correction

At head 990aa6b972, all unit/timezone/CodeQL and Autopay checks passed. The security integration job passed 64 tests but both stale-write browser cases timed out. The artifacts show `/api/security/sudo/verify` returned 401, followed by a login redirect, before any stale write was sent. The test had used one principal for API sudo verification (which consumes the next TOTP counter), then tried an older code in the browser. Main's replay protection correctly rejected it.

The competing editor now enrolls its own MFA method using the existing isolated fixture's second user. The browser principal uses the next code after its enrollment, and the test asserts HTTP 200 on sudo verification before waiting for the intended 409. No runtime security control, expected conflict, or retry/timeout is weakened. The fixture already deletes every created user's MFA methods/challenges in cleanup. A fresh CI run must verify the corrected cases.

The test-only correction passed TypeScript syntax transformation and normal commit hooks. Local Playwright `--list` produced no output before its 60-second timeout, so discovery is not claimed as a passing check. The current-head remote integration rerun remains the authoritative execution evidence. Production code did not change in this follow-up.

## Independent review — deterministic PostgreSQL coverage

Fresh read-only review task abeef381-0d66-437e-933a-3af0fc0a9e9c inspected the exact head e8f7d196ca and independently verified all current-head CI gates passed. It found no concrete production defect but requested changes because the Promise.all API test did not force contention, and the mocked command transaction did not prove real audit predecessors. The existing spec explicitly requires those cases.

Added `TC-SEC-017-sudo-config-contention.spec.ts`: six real PostgreSQL scenarios (versioned, headerless and gate-off, each update/update and update/delete) use actual command bus, sudo service, ORM transactions and ActionLogService. An asynchronous ORM after-flush observer holds the first write before commit. PostgreSQL activity must show the second writer waiting on SELECT FOR UPDATE behind that transaction before release. Separate reads show no uncommitted write, audit or event escaped. After release, stale writes have exactly one successful predecessor/event/audit; successful legacy/gate-off writes persist before snapshots equal to the first writer's committed after snapshot. Test tables live in a unique disposable schema, dropped in finally, with test-process environment restored.

The six scenarios passed against a dedicated disposable PostgreSQL instance; every schema was removed afterward. A controlled local mutation removing PESSIMISTIC_WRITE is used to prove the test rejects loss of the row lock; production source is restored before committing. Native independent GitHub approval remains a separate external gate.

Validation: all six contention scenarios passed again after restoration (3.6 seconds), Enterprise typecheck passed, whitespace passed, and the controlled missing-row-lock mutation failed at the PostgreSQL blocking assertion as intended. No production source diff remains. Both local package builds passed.
