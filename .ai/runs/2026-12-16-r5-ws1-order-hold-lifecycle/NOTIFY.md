# Notify — 2026-12-16-r5-ws1-order-hold-lifecycle

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-16T13:23:20Z — run started
- Brief: step WS1 of the eComm Release 5 re-landing plan — release order stock holds on delete, re-hold on revival and delete-undo, per-order lock (D-R5-RM3).
- External skill URLs: none

## 2026-12-16T13:23:20Z — decision
- WS1-0 was not on main; owner instruction: apply it as the first commit of this PR (commit b7e80d24e6). Owner answers RL-24 = B, RL-25 = A.
- `restoredFromDeletion` is not on origin/main (open PR #12644): the on_hold delete-undo Playwright leg is not added; that path stays inert until #12644 merges.
