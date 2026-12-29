# Final gate — 2026-12-19-r5-av3-reservation-sweeps

**Run at:** 2026-12-19T18:16:22Z on ace705d3e4 (feat/r5-av3-reservation-sweeps)
**Runner:** local mode (no compose `app` container running); worktree path and branch verified before each sequence. Turbo tasks run with `--force` (shared turbo cache).
**Checkpoint:** the 5-Step checkpoint was folded into this gate (all 8 Steps landed before it).

## validation.commands (.ai/agentic.config.json)

| Command | Result |
|---|---|
| `yarn build:packages --force` | pass |
| `yarn generate --force` | pass; no tracked diff |
| `yarn build:packages --force` | pass |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass (baseline matches) |
| `yarn i18n:check-usage` | pass (advisory unused-key count only) |
| `yarn typecheck --force` | pass |
| `yarn test --force` | 129/132 tasks pass. Under the machine's Polish locale `cli#test` also failed two `mercato.test.ts` cases that assert English text, so the run was repeated with `LANG=C.UTF-8 --continue`. Remaining failures: `cli` `module-facts.bc-guard` CPU cap (151 s / 121 s under load; 418/418 pass in 90 s when rerun alone), `promotions` `evaluation-engine-performance` P95 171 ms under load (passes alone, P95 58 ms), `create-mercato-app` bwrap sandbox / harness cases (`bwrap: Permission denied`). These come from the environment or machine load (not re-run on `main`); none is in a package or file this diff touches. |
| `yarn build:app` | not run as a separate command; the ephemeral runner below built the app (345 s) and served it |
| `yarn lint --force` | pass |

## Card gate

| Command | Result |
|---|---|
| `yarn workspace @open-mercato/availability test` | pass — 266 passed, 71 skipped (PG suites without `OM_PG_INTEGRATION`) |
| `yarn workspace @open-mercato/availability typecheck` | pass |
| `yarn workspace @open-mercato/core test src/modules/wms/lib src/__tests__/moved-ecommerce-modules-compat` | pass — 832 passed, 34 skipped |
| `yarn workspace @open-mercato/upgrade-actions test` | pass — 158 passed |
| `yarn workspace @open-mercato/availability test:pg-integration` | pass — 9 suites, 71 tests (new `reservationSweep.integration.test.ts`: 12) |
| core PG `src/modules/(wms\|wms_sales)/.+\.integration\.test\.ts$` | pass — 9 suites, 46 tests |
| `UPGRADE_ACTIONS_ENABLED=true yarn test:integration:ephemeral TC-AVAIL-008` | pass — 1 passed, 0 skipped (with `upgrade_actions` registered in `apps/mercato/src/modules.ts` for the run only, reverted and regenerated afterwards) |
| `yarn check:module-coupling --fail` | pass after adding `scheduler` to `optionalRequires` |
| `module-facts.bc-guard` | pass alone (418/418); no cap raised |

## Integration suite

Full Playwright suite not run locally (hours on this machine). The affected surface has no UI or API route change; TC-AVAIL-008 is the only new spec and passed. CI runs the suite.

## Design-system pass

Not applicable: no UI files changed.
