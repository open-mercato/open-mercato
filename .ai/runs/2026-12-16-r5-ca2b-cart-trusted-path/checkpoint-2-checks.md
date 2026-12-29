# Checkpoint 2 — review fixes (Step 3.1-review-fix)

**Date:** 2026-12-16
**Head:** 85a0c8038e
**Runner:** local mode, run worktree, `pwd` / `git branch --show-current` verified

The fix touches only `packages/cart` (one module), so the targeted re-gate is the cart suites plus the checks the fix could affect.

| Check | Result |
|---|---|
| `packages/cart` `tsc --noEmit` | pass |
| `yarn workspace @open-mercato/cart test` | pass — 40 suites, 701 tests (69 PG-skipped) |
| `yarn workspace @open-mercato/cart test:pg-integration` | pass — 10 suites, 70 tests, incl. TRUST-01 with the derived net side (20.83) |
| `yarn money:check-new-code` | pass — no new monetary fields |
| New tests (`-t` filter) | 6 ran, 6 passed: override scope 403 (tenant, org), merge-replace undo, override totals feed, promotion line both sides ×3 |

Re-review of the delta `c5fa8893ca..85a0c8038e` (independent reviewer): approve. M1 and m2 resolved; nits only.

UI: none touched — no browser checks or screenshots.
