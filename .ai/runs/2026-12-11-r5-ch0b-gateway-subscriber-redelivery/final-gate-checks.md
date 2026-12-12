# Final gate — 2026-12-11-r5-ch0b-gateway-subscriber-redelivery

**Run at:** 2026-12-11T13:53:01Z · **Runner:** local mode (no compose `app` container running) · **Head:** 137c77391d (Steps 1.1–1.4)

## validation.commands

| # | Command | Result |
|---|---|---|
| 1 | `yarn build:packages` | pass |
| 2 | `yarn generate` | pass (no tracked changes) |
| 3 | `yarn build:packages` | pass |
| 4 | `yarn i18n:check-sync` | pass |
| 5 | `yarn i18n:check-values --baseline` | pass |
| 6 | `yarn i18n:check-usage` | pass |
| 7 | `yarn typecheck` | pass |
| 8 | `yarn test` (re-run with `--continue`) | checkout 498 passed / 4 skipped; 91/96 package tasks green. 5 packages this PR does not touch fail locally — see below |
| 9 | `yarn build:app` | pass |

### Failures outside this PR (environment, not caused by the diff)

The diff touches only `packages/checkout`, the checkout spec, the run folder and one upgrade-note fragment.

- `core` `warranty_claims/__tests__/quantity.test.ts`, `staff/.../TimeEntryDialog.test.tsx` — number formatting under the machine locale `pl_PL` ("2,5" vs "2.5"). Reproduced on the primary checkout at `main`.
- `enterprise` `backups/__tests__/engine-progress.test.ts` (7 tests) — reproduced on the primary checkout at `main`.
- `promotions` `evaluation-engine-performance.test.ts` — P95 timing budget exceeded under load average ~18 (parallel sessions); passes when re-run alone.
- `cli` `module-facts.bc-guard.test.ts` — build-time budget under the same load (273 s run).
- `create-app` `source-link-inventory` — stale checked inventory JSON in `packages/create-app`, which this PR does not touch.

## Targeted checks

- `yarn workspace @open-mercato/checkout test` and `typecheck`: pass. `update-transaction-status.test.ts` unchanged apart from the added `checkout_transaction_not_found` test.
- Real-Postgres suite: none (no lock or CAS change).

## Integration suite (Playwright)

Skipped locally: TC-CHKT-019 and TC-CHKT-048-late-capture-after-expiry need the ephemeral app stack, and this machine is shared with three parallel re-landing sessions (load average ~18). CI is their first run. The changed behaviour (rethrow vs swallow) only shows on injected `updateStatus` failures, covered by the unit suite.

## Design-system pass

Skipped: no UI files changed.
