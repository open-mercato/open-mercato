# Checkpoint 1 — Phase 1 close (Steps 1.1–1.4)

**Date:** 2026-12-18
**Runner:** local (no compose `app` container running)
**Worktree:** .ai/tmp/om-auto-create-pr-loop/r5-cg4-credit-panel-20261218-150523 (branch feat/r5-cg4-credit-panel)

| Check | Result |
|-------|--------|
| `yarn workspace @open-mercato/customer-groups test` (credit-panel.test.tsx, ledger route test, existing suites) | pass — credit-panel.test.tsx 36/36 (21 new for the dialogs and gating); a mutation of the idempotency-key reuse fails the key test |
| `yarn workspace @open-mercato/customer-groups typecheck` | pass |
| `yarn check:module-coupling --fail` | pass — 0 new blocking pairs (after the `optionalRequires` change, RL-48 option b) |
| `yarn money:check-new-code` | pass — no new monetary fields |
| `yarn lint:ds` | pass — 0 errors (one justified `om-ds/require-loading-state` disable on the adjust POST inside CrudForm onSubmit) |
| `yarn i18n:check-sync`, `yarn i18n:check-values --baseline`, `yarn i18n:check-usage` | pass |
| `yarn i18n:check-hardcoded` (advisory) | nothing reported for the panel files |
| `yarn check:pagination-capped` | pass |
| eslint on the changed panel files | pass (0 errors) |

UI verification: the browser pass runs with Step 2.1 (TC-CGRP-037 on an ephemeral environment, with screenshots); see checkpoint 2.
