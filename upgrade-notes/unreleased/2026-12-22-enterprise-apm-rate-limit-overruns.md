---
pr: 14309
spec: .ai/specs/enterprise/2026-12-22-enterprise-apm-rate-limit-overruns.md
---

## Enterprise APM: Rate-Limit Overruns & Attack Visibility (#14309)

Extends the opt-in Enterprise APM module (`packages/enterprise/src/modules/apm/`) with a strictly read-only **Rate Limits & Attacks** tab under `Settings → System → Performance Monitoring` (`?tab=rate-limits`), backed by `GET /api/apm/rate-limits`, an additive `rateLimits` summary on `GET /api/apm/overview`, and bounded in-process Space-Saving + 64-byte HyperLogLog pre-aggregation.

Operational notes:

- **External APM DB migration (`002_rate_limit_overruns`):** Strictly additive migration creating `apm_rl_rollup_state`, `apm_merge_hll(bytea)`, daily-partitioned `apm_rl_buckets_{1m,5m,1h}` and `apm_rl_offenders_{1m,5m,1h}`, and adding `rl_overflow_hits` / `rl_shed_rows` to `apm_completeness_{1m,1h}`. Applied automatically on startup when `OM_APM_AUTO_MIGRATE=true`, or manually via `yarn mercato apm migrate`. Under `OM_APM_AUTO_MIGRATE=false`, existing APM collection continues uninterrupted until migration `002` is applied, and the Rate Limits tab displays a migration-pending notice (`schemaReady: false`).
- **Offender hash key (`OM_APM_RL_HASH_KEY`):** Never stored in the external APM database. When `OM_APM_RL_HASH_KEY` is configured (`>= 16` chars, `>= 32` recommended), zero main-DB queries occur. When unset, APM auto-generates a one-time 256-bit key in main-DB `module_configs` (`module_id='apm'`, `name='rl_hash_key_v1'`, `tenant_id IS NULL`) via direct uncached SQL. Operators requiring dual-DB-reader resistance (or running under `OM_APM_ALLOW_SHARED_PG_CLUSTER=true`) should set `OM_APM_RL_HASH_KEY` explicitly in the environment.
- **Privacy defaults & kill switches:** Raw IPs, emails, user IDs, and API keys are never persisted. `OM_APM_RL_CLIENT_HINT` defaults to `off` (`NULL` client hint); set `masked` for opt-in `/24` IPv4 / `/48` IPv6 prefixes. Set `OM_APM_RL_OFFENDERS_ENABLED=false` to disable offender rows while keeping route/policy totals, or `OM_APM_RL_ENABLED=false` to stop rate-limit overrun collection immediately without affecting core APM.
- **Main application database:** Zero new tables, zero MikroORM migrations, and zero runtime telemetry writes.

[Implementation specification](../../.ai/specs/enterprise/2026-12-22-enterprise-apm-rate-limit-overruns.md), section Migration & Backward Compatibility.
