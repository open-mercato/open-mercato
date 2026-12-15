---
pr: 12312
---

## Agent Orchestrator: no backward-compatibility guarantee until GA (#12312)

No database migration.

- `agent_orchestrator` contract surfaces may change or be removed without deprecation bridges until GA; changes are still listed in upgrade notes.
- The squash-only / zero-DDL migration policy is retired; the module now uses stacked MikroORM migrations.
- The `migrations/adopt-squash.mjs` helper was removed.
