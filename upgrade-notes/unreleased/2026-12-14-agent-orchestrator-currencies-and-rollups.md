---
pr: 12517
---

## Agent Orchestrator encryption, rollup and index changes (#12517)

If you enable the pre-GA Agent Orchestrator, back up your database and coordinate the application upgrade with migration `Migration20261214120000_agent_orchestrator_currencies_rollups_indexes`.

- For `metrics/agents` and `agents/:id/metrics`, handle a null `costMinorTotal` when currencies differ. Use `costMinorByCurrency` for separate totals. The batch average can also be null. Eval case runs now expose nullable `currency` and store minor units as bigint.
- Pass a window key (`24h`, `7d`, `30d`, or `90d`) as the third argument of `readFreshRollupsByAgent` in place of milliseconds. Rollups now have `window_key` and `updated_at`. Writers upsert by organization, agent, key and window start. The aggregate endpoints still support only the first three windows.
- The migration updates tenant encryption maps for correction values and reasons, proposal disposition reasons, session outcomes, and run and tool errors. Existing plaintext needs a separate tenant-scoped re-encryption pass if historical coverage is required.
- Active-row uniqueness now permits reuse after soft deletion for run external IDs, assertion keys, artifact keys and process idempotency keys. Run external IDs are scoped by organization and runtime. Check for duplicate keys and out-of-range eval costs before rollback.
- Demo cleanup matches only runs stamped with `demo:<own run UUID>`. Review older demo records separately.
