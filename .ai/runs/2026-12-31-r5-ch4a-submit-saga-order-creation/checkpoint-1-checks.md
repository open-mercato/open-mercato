# Checkpoint 1 — after Steps 1.1–2.6

**Date:** 2026-12-31 · **Runner:** local mode (no compose `app` container used) · **Head:** after 2.6

| Check | Command | Result |
|---|---|---|
| Checkout unit suites | `yarn workspace @open-mercato/checkout test` | pass — 118 suites passed, 7 skipped; 1628 tests passed, 42 skipped |
| Checkout typecheck | `yarn workspace @open-mercato/checkout typecheck` | pass (exit 0) |
| Module coupling | `yarn check:module-coupling --fail` | first run: 1 new R2 pair (`checkout:sales`, the `/backend/sales/orders/` link in `lib/opsNotification.ts`) → fixed in Step 2.6 → pass, 0 new pairs |
| Submit suites | `npx jest submit\. lib/__tests__/(promotionsDeliveryEvaluation|opsNotification)` | pass — lock 28, reserveStock 7, createDocument 12, finalize 7, saga 17 |

Not run at this checkpoint: `yarn generate` (last clean at 1.3; Step 3.2 owns it), the real-Postgres suites (Step 3.1), the R8 guards and `rls --check` (Step 3.2), the full `validation.commands` gate (final gate).

UI: none in this card (the notification renderer landed in 1.3 with unit coverage); browser checks skipped — no UI surface changed since.

## Size stop (prompt R2)

Non-test code diff vs `origin/main`: ~2,960 added lines (generated table inventory, i18n JSON and the migration snapshot excluded); tests ~2,430. The prompt's stop line is ~1,900 after Step 8 (= 2.5). The run stops here and proposes moving the stale-holder release (`lib/staleCartHolder.ts` + its two call sites) and the §3.4 `salesDocumentLookupService` gate to CH4b. Steps 3.1–3.3 are not started.
