# Staff login body limit continuation

**Origin** Adopted from PR #10355 on 2026-12-14.

## Goal

Resolve conflicts with current main and restore CI while retaining the PR's direct-handler regression coverage for bounded staff login forms.

## Evidence

GitHub reported conflicts against main and the previous test job failed four standalone compatibility context budget cases. Current main already enforces a 16 KiB limit and records it in the upgrade ledger. The existing PR tests were written for 64 KiB.

## Non-goals

Changing the current main login limit, replacing upstream login safeguards, waiving review or QA, and merging the PR.

## Assumptions

The shipped main limit is authoritative. Align the PR's tests and spec with it and preserve the upstream compatibility and upgrade ledgers.

## Progress

### Phase 1: Conflicts and targeted checks

- [x] 1.1 Resolve main conflicts and verify login regressions and standalone context budgets — 00b3e62a78

### Phase 2: Validation and review

- [ ] 2.1 Verify the published head and run the required review
