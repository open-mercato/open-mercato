# Checkpoint 1 — Steps 1.1–1.5

**Timestamp:** 2026-12-18T19:07:31Z
**Head before checkpoint commit:** 63f296326f
**Runner:** local mode (no compose app container used), Node 24.16.0
**Worktree / branch verified:** pwd = worktree, branch = feat/r5-cg8-approval-notifications

| Command | Result |
|---------|--------|
| `yarn workspace @open-mercato/customer-groups test` | pass (846 passed, 69 skipped pg-integration) |
| `yarn workspace @open-mercato/customer-groups typecheck` | pass |
| `yarn workspace @open-mercato/core test moved-ecommerce-modules-compat privacy-table-coverage` | pass (480) |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-usage` | pass (advisory unused-key count only; no customer_groups entry) |
| `yarn check:module-coupling --fail` | pass (0 new blocking pairs) |
| `yarn money:check-new-code` | pass |

## Notes
- Migration produced by `yarn db:generate`; unrelated output for 4 other modules deleted. Snapshot copied byte for byte to the core compat path.
- No UI touched in Steps 1.1–1.5 except the e-mail template; rendered e-mail screenshots are taken at the final gate (UI pass skipped here: no screen changed).
