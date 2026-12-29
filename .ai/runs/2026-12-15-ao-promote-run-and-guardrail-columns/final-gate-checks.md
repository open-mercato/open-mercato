# Final gate — Steps 1.1–6.1

**Timestamp:** 2026-12-15
**Runner:** local mode (no compose `app` container)

## validation.commands
| Check | Command | Result |
|---|---|---|
| Package build | `yarn build:packages` | pass |
| Generate | `yarn generate` | pass, no diff |
| Package build after generate | `yarn build:packages` | pass |
| i18n sync | `yarn i18n:check-sync` | pass |
| i18n values | `yarn i18n:check-values --baseline` | pass |
| i18n usage | `yarn i18n:check-usage` | pass (advisory) |
| Typecheck | `yarn typecheck` | pass |
| Unit tests | `yarn test` | enterprise: 682 suites / 7625 tests pass (re-run alone after the heavy wrapper's 10-minute cap cut the first run). data_exit secrets guard failed on `agent_runs.definition_hash` → allowlisted in 25ccb15427c, 275 tests pass. core: 3 failures in `staff/TimeEntryDialog.test.tsx` and `warranty_claims/quantity.test.ts` caused by the machine locale (`2,5` vs `2.5`); 84/84 pass under `LANG=en_US.UTF-8`. Not touched by this PR. |
| App build | `yarn build:app` | pass with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=12288` (default heap ran out of memory) |

## Integration suite (`om-integration-tests`)
Command: `yarn mercato test:integration agent_orchestrator/__integration__` on the ephemeral environment with every `OM_ENABLE_ENTERPRISE_MODULES*` flag on; `Migration20261215200000` applied by the ephemeral init.

- First run: 148 passed, 33 skipped (LLM-key gated, e.g. TC-AGENT-TRACE-004, TC-AO-MCP-DISPATCH-001), 9 failed. TC-AGENT-TRACE-010 (new) passed.
- All 9 failures (TC-AGENT-INT-002, -005 ×3, -006, -007 ×2, -008 ×2) came from `helpers/integrityFixtures.ts`: it seeded the integrity facts only inside `evidence` and never stamped `agent_runs.integrity_outcome` / `raw_output_key`. Fixed in the gate-fix commit: fixtures write the typed check columns and stamp the run columns.
- One real regression surfaced: `GET /api/agent_orchestrator/guardrail-checks` had dropped the `ruleId` field from list items (Step 2.2). Restored from the `rule_id` column.
- Re-run after the gate fix (eeb3051e881, rebuilt app): `TC-AGENT-INT-005` 5 passed / 1 skipped; full module suite **157 passed, 33 skipped (LLM-key gated), 0 failed** (8.8 min).

## Design-system pass
- `GuardrailsCard` outcome/shadow badges and `RunManifestCard` run facts use `StatusBadge`/`Tag` variants and semantic tokens; no hardcoded status colors, arbitrary values or `dark:` overrides in touched lines.
