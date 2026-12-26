# Checkpoint 2 — Steps 2.2 … 2.5

**Timestamp:** 2026-12-23T17:21:29Z
**Steps covered:** 2.2, 2.3, 2.4, 2.5 (57a765d77f … b6bab4bf40)
**Touched areas:** lib/payLinkCartSeed.ts (new), session create link branch, POST /sessions link route, session error codes + i18n ×5, rate-limit key for link creates, delivery quote link flat rate/tax rate/label, Phase A pay GET/submit 404 for simple_checkout, upgrade-notes fragment, TC-CHKT-060.
**Runner:** local mode, Node 24.

| Check | Result |
|---|---|
| `yarn workspace @open-mercato/checkout test` | pass — 1409 passed, 40 skipped, 0 failed |
| `yarn workspace @open-mercato/checkout typecheck` | pass (covers `__integration__`) |
| `yarn workspace @open-mercato/cart test` | pass — 1299 passed, 173 skipped (no cart change) |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-usage` | exit 0; every key this PR adds is used |
| `yarn money:check-new-code` | pass |
| R8 guards (optimistic-lock / command-interceptor coverage) | pass 12/12, no rows (Step 2.5) |
| `module-facts.bc-guard` | 1 failure: CPU-time cap only (128 s vs 90 s at load ≈ 11–13, known pre-existing); size caps pass with the CPU cap lifted locally (not committed) |
| `yarn check:module-coupling --fail` | pass, 0 new pairs |
| `yarn generate` | pass, no tracked change |
| Playwright TC-CHKT-060 | not run — shared dev DB lacks the new migration and is not migrated; CI is its first run |
| UI verification | skipped — no UI touched in this window |

Code size (non-test, non-i18n, non-snapshot): +1679 / -137 before Phase 3; under the R2 ~2,200 line at Step 3.1.
