# Checkpoint 1 — Steps 1.1–2.7

**Timestamp:** 2026-12-19T20:08:00Z
**Head:** ee06fc047a (branch feat/r5-as6-retention-erasure, worktree pwd verified)
**Runner:** local mode (no compose `app` container running)

| Check | Result |
|---|---|
| `yarn workspace @open-mercato/assisted-selling test` | pass — 20 suites, 231 tests |
| `yarn workspace @open-mercato/assisted-selling typecheck` | pass |
| core guards `privacy-table-coverage`, `moved-ecommerce-modules-compat`, `module-decoupling` | pass — 3 suites, 506 tests |
| `yarn generate` | pass — no tracked drift; generated registry lists the three subscribers and two workers |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-usage` | pass (advisory unused-key summary only) |
| `yarn check:module-coupling --fail` | first run: 1 new pair `R1:assisted_selling:scheduler` → fixed in Step 2.7 (`optionalRequires: ['scheduler']` + capability label); re-run: 0 new, 0 stale, 0 preset-breaking |
| `yarn money:check-new-code` | pass |

UI: none touched (upgrade-banner text only); no browser pass.
Upgrade action discovery: the app does not enable `upgrade_actions`, so the generated registry carries no upgrade-action manifest (same as checkout and customer_groups); TC-ASSIST-005 gates on it.
