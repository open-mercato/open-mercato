# Bulk session revocation implementation

Source doc: .ai/specs/2026-12-17-bulk-session-revocation.md (spec PR #12965)
Issue: #12665
Implementation PR: #12967
Status: complete

## Implementation plan

1. Add store-owned bulk writes and compose an explicit-scope CLI command in one transaction.
2. Document the command and cover its argument and transaction boundaries with targeted tests.
3. Validate against disposable PostgreSQL, check compatibility and publish the exact head for review.

The command, CLI reference, and regression coverage are implemented. The implementation PR records exact-head checks and review status.
