# Capability: enterprise-apm-rate-limit-overruns

Provides scalability-safe, bounded rate-limit overrun aggregation, privacy-preserving hashed offender correlation, and installation-superadmin attack visibility inside the opt-in Enterprise APM module (`packages/enterprise/src/modules/apm/`), persisting exclusively to the dedicated external APM PostgreSQL database (`OM_APM_DATABASE_URL`).

## Requirement: Scalability-safe bounded overrun aggregation and external-PG persistence
The Enterprise APM module SHALL aggregate rate-limit overrun events in-process per 1-minute window using fixed-cap route×policy×scope buckets with 64-byte HyperLogLog distinct-client registers and a Space-Saving Top-K heavy-hitter sketch, persisting at most `<= 162` rows per pod per minute (default) exclusively to `OM_APM_DATABASE_URL` inside the existing jittered `writeWindow()` transaction, with migration-`002` readiness gating when `OM_APM_AUTO_MIGRATE=false`, priority load-shedding under storage pressure, rollup-time Top-100 offender capping, daily UTC partition pruning, and zero telemetry tables or runtime telemetry writes to the main application database.

### Scenario: Sustained 429 flood cannot exceed memory or PostgreSQL write budgets
- WHEN a pod experiences 100,000+ `429` responses in one minute across 50,000 distinct spoofed IP addresses arriving **first**, followed by a late-arriving dominant attacker exceeding `1/K + 1/S` (`> 3.91%` at default `K = 32, S = 128`) of the minute's events
- THEN zero database queries and zero HMAC-SHA256 / SHA-256 calls execute on the `429` request path (even with APM's metric observer registered), in-process rate-limit aggregator memory stays `<= 1.5 MB` (`< 250 KB` typical), at most `<= K` (`<= 32`) HMAC-SHA256 hashes run at window rotation, at most `162` rows flush to `OM_APM_DATABASE_URL` in one batched transaction (zero rows to the main app DB), the late-arriving heavy hitter is retained at rank `#1` in the flushed Top `K` with exact `SUM(Top K) + __tail__ === total` count conservation, and `apm_completeness_1m` records any overflow or priority-shedding counts.

### Scenario: External APM database outage degrades fail-open with priority shedding
- WHEN `OM_APM_DATABASE_URL` becomes slow (`> 1 500 ms`) or unreachable during a `429` burst
- THEN the flusher sheds `apm_rl_offenders_1m` rows first to protect route totals, opens the fail-open circuit breaker after `3` consecutive failures (`30..300 s` backoff), and causes `0` additional HTTP errors on live traffic.

Source: .ai/specs/enterprise/2026-12-22-enterprise-apm-rate-limit-overruns.md

## Requirement: Privacy-safe hashed offender correlation and attack-pattern visibility
The Enterprise APM module SHALL hash every offender identifier in-process with HMAC-SHA256 keyed by explicit `OM_APM_RL_HASH_KEY` (zero main-DB access) or a once-generated random 256-bit key stored in the main application database `module_configs` (`module_id='apm'`, `name='rl_hash_key_v1'`, `tenant_id IS NULL`) via direct uncached SQL — never stored in the external APM DB, never cached in Redis, never using a static fallback constant, and never reusing `OM_RATE_LIMIT_DIGEST_KEY` — skipping offenders and HLL while the main DB is unavailable without inventing a per-pod key, defaulting `client_hint` to `NULL` (`OM_APM_RL_CLIENT_HINT=off`, with opt-in `masked` `/24` IPv4 / `/48` IPv6), never persisting raw IPs, emails, user IDs, or API keys, and SHALL expose a live installation-superadmin-only API (`GET /api/apm/rate-limits`) and UI tab (`Settings → System → Performance Monitoring → Rate Limits & Attacks`) classifying overrun severity (`normal` | `elevated` | `under_attack`) and attack patterns (`single_source_burst`, `distributed_attack`, `auth_targeting`, `store_degradation`, `tenant_concentrated`).

### Scenario: Superadmin inspects an active credential-stuffing burst
- WHEN an installation superadmin opens `Settings → System → Performance Monitoring` during a credential-stuffing burst hitting `/auth/login`
- THEN the Overview tab shows an advisory banner with overrun rate and pattern, switching to the `Rate Limits & Attacks` tab renders the `Under Attack` hero banner, 6 KPI cards, dual-axis overruns-and-clients timeline, hashed Top Offenders table (zero raw IPs; `client_hint` omitted unless opted in), Affected Routes & Policies table, and Tenant/Org breakdown, while non-superadmins receive `403` and disabled modules fail closed with `404`.

Source: .ai/specs/enterprise/2026-12-22-enterprise-apm-rate-limit-overruns.md
