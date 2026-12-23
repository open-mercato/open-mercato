# Handoff — 2026-12-16-r5-cg6-approvals-core

**Last updated:** 2026-12-16T13:00:00Z
**Branch:** feat/r5-cg6-approvals-core
**PR:** https://github.com/open-mercato/open-mercato/pull/12745
**Current phase/step:** complete. Every Tasks row is done, including gate fixes 2.5/2.8 and review fixes 2.6/2.7.
**Last commit:** see `git log`; this handoff lands in the final run-folder commit.

## What just happened
- The final gate ran (final-gate-checks.md), the review fixes were applied, and the review was posted as a comment (self-approval is blocked).

## Next concrete action
- An independent reviewer approves the PR.
- A human runs the QA steps from the PR comment: migrations up/down on a DB copy, the encryption-map row, the new-tenant schedule.
- CI is the first run on the hosted runner for `build:app` and for `module-facts.bc-guard` without machine load.

## Blockers / open questions
- None blocking. Owner decisions were applied by recommendation and can be overridden: privacy option (a), and a release may ship CA7 before CG5a.

## Environment caveats
- `build:app` needs `OM_BUILD_NODE_OPTIONS=--max-old-space-size=12288` on this machine, as in CI.
- The Polish locale breaks the core formatQuantity and TimeEntryDialog tests (pre-existing).

## Worktree
- Path: .ai/tmp/om-auto-create-pr-loop/r5-cg6-approvals-core-20261216-095524
- Created this run: yes (remove after the run)
