# Checkpoint 1 — Steps 1.1–2.6

**Recorded:** 2026-12-22T11:40:00Z
**Head at check:** db5396ab64 (branch `feat/r5-as2b-thread-actions`)
**Runner:** local mode (no compose `app` container)

| Check | Result |
|-------|--------|
| `yarn workspace @open-mercato/assisted-selling test` | pass — 27 suites, 395 tests |
| `yarn workspace @open-mercato/assisted-selling typecheck` | pass |
| core guard suites (command-interceptor-http-coverage, optimistic-lock-command-coverage, feature-policy-authorization-coverage, module-decoupling, moved-ecommerce-modules-compat, privacy-table-coverage) | pass — 6 suites, 520 tests, no new allowlist rows |
| `yarn generate` | pass — no tracked drift; `assisted_selling.message.post` discovered under `assisted_selling:commands:messages` |

UI: skipped — API-only change, no screen in this card (the console is AS7).
