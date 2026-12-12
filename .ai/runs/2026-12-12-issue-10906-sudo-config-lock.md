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

### Phase 3: Verify and finalize

- [ ] 3.1 Run affected regression tests, scoped typechecks, and applicable static checks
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

## Ownership

Operator requested `--force` takeover from stale maintenance run 977401db-1da2-4b27-ba81-4ae789179174, comment 7229925184, prior lock 97562179e5d62ee06278a709907432b786c02499. Current run 1f0a23dd-5ed9-43a1-ad42-06a32cacfe95, comment 7652428667, lock 001469afc1e3454608b175572dd134c9db68ddf4.
