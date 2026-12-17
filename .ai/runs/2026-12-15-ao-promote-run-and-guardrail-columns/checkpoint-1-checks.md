# Checkpoint 1 — Steps 1.1–3.4

**Timestamp:** 2026-12-15T19:31:05Z
**Runner:** local mode (no compose `app` container)
**Head before checkpoint commit:** fda49aedd3c

## Targeted validation
| Check | Command | Result |
|---|---|---|
| Package build | `yarn build:packages` (heavy wrapper) | pass (124/124 tasks) |
| Typecheck (enterprise, scoped) | `npx tsc --noEmit -p packages/enterprise/tsconfig.json` (agent_orchestrator) | pass, 0 errors |
| Unit tests (module) | `npx jest src/modules/agent_orchestrator` (heavy wrapper) | 389 suites / 4627 tests pass; 3 suites (4 tests) had stale expectations from Steps 2.2/3.1 — fixed in this checkpoint commit, re-run 34/34 pass |
| i18n sync | `yarn i18n:check-sync` | pass |
| Schema ↔ snapshot | `schema-promoted-run-guardrail-columns.test.ts` + helpers/migrations tests | pass |

## Fixes applied at this checkpoint
- `eval-replay-cli-identity.test.ts`, `agent-invoke-entry-points.test.ts`: `runAs` now carries `agentPrincipalId` (Step 3.1).
- `run-route-ids.test.ts`: guardrail check fixture uses typed columns (Step 2.2).

## UI verification
- Skipped: GuardrailsCard (Step 2.3) needs a database with the new migration applied; `yarn db:migrate` is ask-first locally. Covered by unit tests (`guardrails-card.test.tsx`, `integrity-surfaces.test.ts`); browser check deferred to the final-gate integration run on an ephemeral environment.
