# Vercel Marketplace Upstash Redis Rate-Limit Provider Runbook

## First Release Profile & Qualification Status

| Profile | Service | Transport | Primary Consistency | Live Qualification |
| --- | --- | --- | --- | --- |
| `vercel-upstash-regional-rest` | Dedicated single-region Regional Upstash Redis (Vercel Marketplace) | HTTPS REST (`retry: false`, `enableAutoPipelining: false`, per-request `AbortSignal.timeout`) | All operations (including `get()`) run single-key Lua `EVALSHA` on primary | `blocked` (unit + HTTP fault-injection preflight verified; live Upstash sandbox qualification pending) |

## Provisioning Requirements

1. Provision a **dedicated single-region Regional** Upstash Redis database via Vercel Marketplace with `noeviction` behavior.
2. **NEVER** point rate limiting at a shared application cache/KV database (LRU eviction or cache flushes can clear active brute-force blocks) or a Global multi-region read-replica database.
3. Configure dedicated env vars (`OM_RATE_LIMIT_VERCEL_UPSTASH_URL`, `OM_RATE_LIMIT_VERCEL_UPSTASH_TOKEN`). Only wire `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` (or legacy `KV_REST_API_*`) inside `src/providers/rate-limit.ts` when that Vercel Marketplace database is dedicated solely to rate limiting.
4. Upstash HTTP `400` (`ERR max daily request limit exceeded`), plan-throttled `429`, and `5xx` responses map to sanitized `unavailable` (triggering fail-closed `503` on `requireShared` routes, never misclassified as an end-user rate-limit `429`).
