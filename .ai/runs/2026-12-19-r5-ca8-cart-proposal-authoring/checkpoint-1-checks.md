# Checkpoint 1 — Steps 1.1, 2.1, 2.2, 2.3, 3.1, 3.2

**Timestamp:** 2026-12-19T15:33:40Z
**Head before checkpoint commit:** 0ddfaa60ed
**Runner:** local mode (no compose `app` container running); Node 24 via nvm

## Targeted validation
| Command | Result |
|---|---|
| `npx jest --config jest.config.cjs src/modules/cart` (packages/cart, whole module, after 2.3) | pass — 51 suites, 1057 passed, 109 skipped (real-PG suites skip without `OM_PG_INTEGRATION`) |
| `npx jest ... commands/__tests__/proposal.test.ts` | pass — 47 tests |
| `npx jest ... lib/__tests__/sweepers.test.ts` | pass — 54 tests |
| `npx jest ... workers` | pass — 10 tests (new expire.worker.test.ts + sweepWorkers.test.ts) |
| `yarn typecheck` (packages/cart, tsc --noEmit) | pass (exit 0) after every Step |

## Mutation spot checks
- Reverting the `taxMode ?? target.taxMode` fallback fails 1 create test.

## UI / browser
- Skipped: no UI and no route in this card (commands are reached in-process only until CA9b/AS3).

## Integration (Playwright)
- Not run at this checkpoint: no UI or HTTP surface changed. The final gate covers the cart suites.
