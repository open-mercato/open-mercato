# Sales audit snapshot storage

Source doc: .ai/specs/2026-12-20-sales-audit-snapshot-storage.md

Design: [#13438](https://github.com/open-mercato/open-mercato/pull/13438)

1. Record the current audit metadata and replay results.
2. Remove duplicate graphs from snapshot-only command envelopes.
3. Verify PostgreSQL history and replay, scoped CI and release applicability.

The published base failed the four PostgreSQL storage assertions because the command payload contains the same snapshots. The scoped correction removes 18 duplicate-only envelopes. All 333 focused Jest and 20 PostgreSQL cases pass, including the four storage regressions and coverage for older undo envelopes. Core and the PostgreSQL fixture typecheck independently.

The production deletion-only patch applies to all three supported release lines. Their current writers still store duplicate graphs, and both replay formats passed against their actual readers. This is a storage-only optimization, outside patch policy.

The published base also failed credit memo delete undo because the handler tries to insert the still-present soft-deleted memo's primary key. The credit memo case verifies its captured delete snapshot. Order, quote and invoice cases verify delete restoration against PostgreSQL.
