# Checkpoint 1 — Steps 1.1–2.4

**When:** 2026-12-15T12:44:33Z
**Head:** aaa93ce5854
**Runner:** local (no compose app container)

| Check | Result |
|-------|--------|
| `yarn db:generate` (agents enabled) | agent_orchestrator diff = exactly the new table, 8 columns, 2 indexes; unrelated module output discarded; snapshot updated with only these changes |
| `jest __tests__/schema-eval-set-snapshots.test.ts schema-currencies-rollups-indexes encryption-map-entity-ids` | pass |
| `jest src/modules/agent_orchestrator/__tests__/eval*` | 584 pass, 3 fail — the pinned-manifest report tests owned by Step 3.3 (buildEvalReport still reads the retired summary pointer) |
| `yarn workspace @open-mercato/enterprise typecheck` | pass |

UI: not touched in these steps — no browser checks.
