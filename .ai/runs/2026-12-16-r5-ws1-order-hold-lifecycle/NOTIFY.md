# Notify — 2026-12-16-r5-ws1-order-hold-lifecycle

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-16T13:23:20Z — run started
- Brief: step WS1 of the eComm Release 5 re-landing plan — release order stock holds on delete, re-hold on revival and delete-undo, per-order lock (D-R5-RM3).
- External skill URLs: none

## 2026-12-16T13:23:20Z — decision
- WS1-0 was not on main; owner instruction: apply it as the first commit of this PR (commit b7e80d24e6). Owner answers RL-24 = B, RL-25 = A.
- `restoredFromDeletion` is not on origin/main (open PR #12644): the on_hold delete-undo Playwright leg is not added; that path stays inert until #12644 merges.

## 2026-12-16T15:40:57Z — final gate
- validation.commands: build/generate/i18n/typecheck/build:app pass; lint and test fail only on pre-existing failures outside this diff (details in final-gate-checks.md).
- Playwright ephemeral: TC-WMS-045, TC-WMS-017, TC-WMS-028 replay pass (first attempt failed in the ephemeral app build, retry clean). Full integration suite left to CI.
- PG suite 5/5 with its own testcontainers DB. DS pass skipped: no UI.

## 2026-12-16T15:40:57Z — review
- om-auto-review-pr --autofix (inherited claim): one finding fixed in 1.6-review-fix (9e3cf4584f). Verdict clean after the fix.

## 2026-12-16T15:40:57Z — run complete
- PR https://github.com/open-mercato/open-mercato/pull/12775 marked ready; lock released after this commit.
