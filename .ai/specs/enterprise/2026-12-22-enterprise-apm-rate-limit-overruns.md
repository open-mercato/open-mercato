# Enterprise APM: Scalability-Safe Rate-Limit Overruns & Attack Visibility

Extends: .ai/specs/enterprise/2026-12-20-enterprise-apm.md
Extends: .ai/specs/2026-12-15-apm-ingestion-seams.md

## 📝 TLDR

Enterprise installation superadmins and security operators currently have no in-app visibility into tripped rate limits (`429`) or fail-closed rate-limit outages (`503`), making it difficult to tell during an incident whether traffic is normal, a noisy client is misbehaving, or the system is under a credential-stuffing or DDoS attack. This proposal extends the opt-in **Enterprise APM** module (`packages/enterprise/src/modules/apm/`, currently in open PR `#13489`) with a strictly Enterprise-only **Rate-Limit Overruns & Attack Visibility** tab under `Settings → System → Performance Monitoring` backed by a minimal additive OSS observer seam in `@open-mercato/shared` and `@open-mercato/core`. Every hot-path `429`/`503` executes **zero** database or network writes: events are pre-aggregated in-process using fixed-memory Space-Saving heavy-hitter sketching, 64-byte HyperLogLog distinct-client estimators, and strict per-minute write budgets flushed only to the dedicated external APM PostgreSQL database (`OM_APM_DATABASE_URL`) behind the existing fail-open circuit breaker — making PostgreSQL overwhelm mathematically impossible even during a sustained DDoS storm.

## Resolved assumptions (autonomous defaults)

| # | Question | Applied default | Why | Confirm? |
|---|---|---|---|---|
| Q1 | Should the minimal OSS rate-limit observer seam live as Phase 1 of this spec (shipped in its own OSS PR ahead of the Enterprise PRs) or be split into a separate OSS spec file? | Keep the ~120 LOC OSS observer seam as Phase 1 of this spec and deliver it in a dedicated OSS-only PR before Enterprise Phases 2–4 (fresh-context review noted `SPLIT` precedent from `#12692`/`#13410`; Phase 1 is self-contained so maintainers can optionally lift it verbatim into `.ai/specs/2026-12-22-oss-ratelimit-telemetry-seam.md` before implementation). | Keeps the full end-to-end proposal reviewable in one PR for the APM track as requested while preserving strict OSS/Enterprise PR isolation and zero Enterprise imports in OSS. | reversible |
| Q2 | How should offender IPs and client identifiers be represented so operators can identify attackers without storing raw PII in the external APM database? | Store a 16-hex HMAC-SHA256 `client_hash` keyed with a **mandatory secret** (`OM_APM_RL_HASH_KEY`, explicit `OM_RATE_LIMIT_DIGEST_KEY`, or auto-generated 256-bit random salt persisted in `apm_rl_salt` — **never** a static/public fallback key) plus non-PII `client_kind` (`ip` \| `user` \| `api_key` \| `tenant` \| `fallback` \| `other`). Default `OM_APM_RL_CLIENT_HINT=off` (`client_hint = NULL`); operators may opt into `OM_APM_RL_CLIENT_HINT=masked` (`/24` IPv4, `/48` IPv6) where permitted by their privacy policy. Never persist raw IPs, emails, user IDs, or API keys. | Prevents trivial ≤256-trial IPv4 reversal under static fallback keys + `/24` hints, keeps default storage strictly pseudonymized with auto-expiring `7d`/`30d` partitions and salt rotation, and lets operators correlate single-source bursts vs distributed botnets. | reversible |
| Q3 | Should the UI live as a tab inside `Settings → System → Performance Monitoring` (reusing `apm.view` + `isLiveInstallationSuperAdmin`) or as a separate Settings page and ACL feature? | Add an `Overview` \| `Rate Limits & Attacks` tab switcher on `/backend/config/performance-monitoring` (synced to `?tab=rate-limits`), backed by a dedicated read-only `GET /api/apm/rate-limits` endpoint gated by `apm.view` + `isLiveInstallationSuperAdmin`. | Reuses Enterprise APM's existing superadmin gate, external DB, navigation slot (`pageOrder: 6`), and single-pane operator workflow without cluttering the Settings sidebar; can later split into a separate page or feature with zero schema changes. | reversible |
| Q4 | Should multi-pod overrun pre-aggregation require Redis, or use bounded in-process sketching flushing to external APM PostgreSQL? | Use bounded in-process pre-aggregation (Space-Saving `S = 4K = 128` slots → flush Top `K = 32` with flush-time HMAC + bounded route×policy×scope map + 64-byte unsampled HLL) piggybacking on Enterprise APM's existing 1-minute jittered `writeWindow()` flush to external APM PostgreSQL (never main app DB); zero Redis requirement. | Matches Enterprise APM's zero-Redis architecture, guarantees strict O(1) CPU and zero hot-path DB/crypto/network I/O on `429`s, bounds DB writes to `<= 162` rows/pod/min regardless of attack volume, and gracefully degrades via the existing fail-open circuit breaker. | reversible |
| Q5 | Should successful `429` attack shedding turn the main APM Hero Health Banner red (`Critical`), or stay a separate security signal? | Evaluate a dedicated `attackStatus` (`normal` \| `elevated` \| `under_attack`) surfaced on the Rate Limits tab and as an advisory banner on Overview; only fail-closed `503` rate-limit outages (`fail_closed_503`) degrade the main APM Health Banner. | Prevents conflating "rate limiter is successfully defending the app" with "application outage", while still escalating genuine rate-limit backing-store failures (`503`) to SRE health status. | reversible |
| Q6 | Should v1 include active mitigation controls (one-click IP block or live limit overrides) or stay strictly read-only? | Strictly read-only operational visibility in v1; defer active IP blocking and dynamic policy editing to a separate follow-up spec. | Preserves Enterprise APM's zero-mutation posture, avoids accidental NAT/proxy self-lockout from hashed identifiers, and avoids coupling APM to WAF/edge provider write APIs. | reversible |

---

## 📝 Overview

Open Mercato enforces rate limits across four runtime paths:
1. **Counter-store limits** via `checkRateLimit()` (`packages/shared/src/lib/ratelimit/helpers.ts`) backed by `RateLimiterService` (`memory`, `redis`, or opt-in distributed/cloud `OM_RATE_LIMIT_PROVIDER` stores) across `packages/core/src/api/dispatcher.ts`, `packages/core/src/modules/auth/lib/rateLimitCheck.ts`, and 30+ module routes.
2. **Regional edge admission** via `evaluateRateLimitAdmissionGuard()` (`packages/shared/src/lib/ratelimit/admission.ts`, e.g. Vercel Firewall behind `OM_RATE_LIMIT_ADMISSION_PROVIDER`).
3. **API-key bcrypt-12 verification throttling** (`ApiKeyVerificationRateLimitError` / `x-om-api-key-verification-throttled` in `dispatcher.ts` and `ai_assistant`).
4. **Module-local custom `429` guards** (such as `inbox_ops` webhook quotas and `communication_channels` import throttling).

Today, every tripped limit returns HTTP `429` (or fail-closed `503`) and leaves at most scattered logs or an aggregate `status = 429` count in HTTP latency histograms. Operators cannot see **which policies or routes are tripping**, **whether overruns come from 1 client or 5,000 botnet IPs**, **which tenants or organizations are impacted**, or **whether fail-closed `503`s are silently blocking legitimate users**.

> **Market Reference**: Benchmarked against **Cloudflare Rate Limiting Analytics / WAF Security Events**, **Datadog App & API Protection (ASM)**, **Kong / Envoy Rate-Limit Telemetry**, and **Laravel Pulse**.
> - **Adopted:** Time-bucketed overrun timelines distinguishing `429` shedding from `503` limiter unavailability; **Space-Saving heavy-hitter sketching** (Metwally, Agrawal & El Abbadi, 2005) to resist slot-filling/eviction poisoning during distributed botnet attacks; **64-byte HyperLogLog** mergeable distinct-client cardinality estimation (`1` single-source scraper vs `4,200` botnet IPs); automatic attack-pattern classification (`single_source_burst`, `distributed_attack`, `auth_targeting`, `store_degradation`, `tenant_concentrated`); and strict priority load-shedding under storage pressure.
> - **Rejected:** Per-event raw request logging into PostgreSQL (causes write amplification and DB collapse during a DDoS storm — the exact failure mode this spec prevents); mandatory ClickHouse/Elasticsearch/Redis sidecars (breaks Enterprise APM's external-PG-only operational simplicity); storing raw IP addresses or emails in telemetry tables (creates GDPR PII/erasure liability); and coupling read-only telemetry to active WAF/firewall mutation APIs.

---

## 📝 Problem Statement

1. **Blind spot during active abuse and incidents:** When an Open Mercato deployment experiences credential stuffing on `/auth/login`, API scraping, or a Redis rate-limit store outage causing fail-closed `503`s, superadmins have no single view showing overrun velocity, affected endpoints/policies, top offending client fingerprints, or impacted tenants/organizations.
2. **Naive rate-limit logging is a self-inflicted DoS vector:** Writing one database row (or emitting one persistent queue job / audit entry) per `429` turns an application-level rate limit into a PostgreSQL write-amplification amplifier: a 10,000 req/s credential-stuffing burst generates 600,000 DB inserts/minute and takes down the database that rate limiting was meant to protect.
3. **High-cardinality spoofed-IP attacks defeat naive in-memory maps:** A naive first-come-first-served `Map` capped at `N` keys can be poisoned in the first second of a minute by `N` throwaway IPs, hiding the real heavy-hitter attacker in `__other__`, while an uncapped `Map` OOM-kills web pods.
4. **No decoupled OSS telemetry seam for rate-limit decisions:** `checkRateLimit()` and `evaluateRateLimitAdmissionGuard()` currently emit no structured observer signal, and `packages/shared/src/lib/ratelimit/` must remain strictly free of `@open-mercato/enterprise` dependencies.

---

## 📝 Prior spec drift

Audited related specifications against `origin/main` and open implementation PR `#13489` (`af508d06183ef8ecdfd6e3fc865b766d1bad6561`):

- **`.ai/specs/2026-12-15-apm-ingestion-seams.md` (PR `#12692`)** — **In sync** with `main` (implemented in merged PR `#13440`): `packages/shared/src/lib/telemetry/runtime.ts` exports `registerTelemetryMetricObserver`, `registerTelemetryHttpObserver`, `registerTelemetryJobObserver`, `recordTelemetryHttpDuration`, `recordTelemetryJobExecution`, `registerWorkerTelemetryStarter`, `startWorkerTelemetryObservers`, `withTelemetryTracingSuppressed`, and `resetTelemetryObserversForTests`; `packages/core/src/api/dispatcher.ts` runs every API request inside `runInOwnedRequestScope(...)` (`packages/shared/src/lib/di/request-scope.ts:185`), making `getRequestScopeSlot` immediately available on every API call.
- **`.ai/specs/enterprise/2026-12-20-enterprise-apm.md` (PR `#13410`)** — **Not yet merged to `main` (implementation in open PR `#13489`)**: `packages/enterprise/src/modules/apm/` does not exist on `main` yet, while PR `#13489` implements `ApmCollector`, `ApmFlusher`, `PostgresApmStorage`, `APM_SQL_MIGRATIONS` (`migrations/001_init.ts`), `getApmOverview`, `authorizeApmRequest`, `ApmDashboardClient`, and `ApmTablesSection` matching the spec. Enterprise Phases 2–4 of this spec build cleanly on top of PR `#13489` (as migration `002_rate_limit_overruns.ts` plus additive collector, storage, API, and UI files) and require PR `#13489` to merge before Enterprise implementation PRs merge.
- **`.ai/specs/enterprise/2026-12-11-enterprise-rate-limit-providers.md` & `packages/shared/src/lib/ratelimit/`** — **In sync for host contracts**: `RateLimiterService`, `checkRateLimit`, `evaluateRateLimitAdmissionGuard`, and `provider.ts` (`deriveOpaqueRateLimitBucketKey`, `resolveRateLimitDigestKey`) are all present on `main` and currently emit no rate-limit overrun observer event.

---

## 📝 Proposed Solution

Deliver the feature in two cleanly decoupled layers — a tiny additive **OSS observer seam** (Phase 1) and an **Enterprise-only APM extension** (Phases 2–4):

1. **OSS Rate-Limit Observer Seam (`@open-mercato/shared` + `@open-mercato/core`, Phase 1):**
   - Add a single-slot `registerTelemetryRateLimitObserver` / `hasTelemetryRateLimitObserver` / `recordTelemetryRateLimitEvent` seam on the existing `globalThis[Symbol.for('@open-mercato/shared.telemetryRuntime')]` store (zero allocations and single boolean short-circuit when unregistered; isolated `try/catch` with 30 s-throttled warning and explicit `reportTelemetryError` recursion exemption).
   - Expose a tiny request-scoped telemetry context slot (`setTelemetryRequestContext` / `getTelemetryRequestContext` backed by existing `getRequestScopeSlot`) populated once per API request in `packages/core/src/api/dispatcher.ts` (`method`, canonical `route`, `moduleId`, `tenantId`, `organizationId`, `skipApm`, `rateLimitObserved`), so all 30+ existing `checkRateLimit()` call sites automatically inherit canonical route + tenant/org context **with zero edits to individual module routes**.
   - Emit `TelemetryRateLimitEvent` on overrun/degradation decisions from: (a) `checkRateLimit()` (`limited_429`, `fail_closed_503`, `fail_open_degraded`), (b) `evaluateRateLimitAdmissionGuard()` (`limited_429`, `fail_closed_503`, `fail_open_degraded`), (c) `dispatcher.ts` API-key verification throttle `429` and admission init `503`, and (d) a single deduplicated `dispatcher.ts` `http_fallback` capture for any custom route returning `429` without calling `checkRateLimit()`.
   - Also emit a strictly closed-enum low-cardinality OTel counter `om.ratelimit.overruns{outcome, source}` (`<= 12` series, zero route/policy/tenant/IP labels) when `hasTelemetryMetricConsumer()` is true.
2. **Scalability-Safe In-Process Pre-Aggregation & Bounded External-PG Persistence (Enterprise Phase 2):**
   - Extend `ApmCollector` with a `RateLimitOverrunAggregator` (double-buffered `1m` windows, strict `<= 1.5 MB` RAM budget inside the existing `<= 16 MB` APM ceiling):
     - **Zero raw PII & zero hot-path crypto CPU:** Normalizes client identifiers in-process (length-capped via keyed `SipHash-2-4-128` for keys `> 256` chars, IPv6-safe suffix stripping + `net.isIP()`) and defers **secret-only** HMAC-SHA256 (`OM_APM_RL_HASH_KEY`, explicit `OM_RATE_LIMIT_DIGEST_KEY`, or auto-generated 256-bit random salt in `apm_rl_salt`, never a static fallback) and opt-in `client_hint` (`OM_APM_RL_CLIENT_HINT=off` by default; opt-in `masked` `/24` or `/48`) to **window flush time** for only the `<= K` (`<= 32`, max `64`) surviving Top-K offenders (`<= 0.05 ms` total crypto CPU/pod/min; zero admission drops; zero raw keys ever leave memory or enter serialized payloads).
     - **Exact bounded route×policy×scope buckets** (`<= 128` + `1` overflow sentinel per pod/min) with an **unsampled 64-byte HyperLogLog** fed by a fast keyed non-crypto 64-bit hash (`SipHash-2-4`, ~30 ns/event) so multi-pod distinct-client estimates remain unbiased even at 100k req/s.
     - **O(1) Space-Saving Stream-Summary heavy-hitter sketch** (`S = 4K = 128` in-memory slots for default `K = 32`, flushing at most top `K = 32` + `1` `'__tail__'` sentinel per pod/min with exact `429`/`503` count conservation) — every `429`/`503` event enters Space-Saving with zero admission cap, preserving order-independent heavy-hitter detection and OOM immunity under spoofed-IP DDoS.
   - Piggyback on Enterprise APM's existing single-transaction, jittered (`0..10 s`) `writeWindow()` flush to external APM PostgreSQL (`OM_APM_DATABASE_URL`, **zero writes to main app DB**) with adaptive **priority load shedding** (drop offender rows first under storage pressure while keeping route/policy totals intact) and the existing fail-open circuit breaker (`3 000 ms` timeout, `3` failures → `30..300 s` backoff).
   - Add migration `002_rate_limit_overruns.ts` creating `apm_rl_salt`, `apm_rl_rollup_state`, daily-partitioned `apm_rl_buckets_{1m,5m,1h}` and `apm_rl_offenders_{1m,5m,1h}`, `apm_merge_hll(bytea)` aggregate, exact associative `_1m → _5m → _1h` rollups for route/policy buckets (`apm_rl_buckets_*`, 5-minute cadence for `_1h`), independent single-stage approximate rollups directly from `_1m` for offenders (`apm_rl_offenders_1m → _5m` at 60 s and complete-hour `apm_rl_offenders_1m → _1h` at 5-minute cadence with atomic `offenders_1h_through` watermark — never cascading lossy `_5m` Top-100 pruning into `_1h`) with Top-100 offender cap + exact `'__tail__'` count conservation, automated daily partition `DROP`, and completeness columns (`rl_overflow_hits`, `rl_shed_rows`).
3. **Attack/Spike Detection API & Enterprise UI Tab (Enterprise Phase 3):**
   - Add read-only `GET /api/apm/rate-limits` (installation superadmin only via `authorizeApmRequest`, `apm.view`, `Cache-Control: private, no-store`, Zod-validated range + drill filters, installation-wide DI cache via `runWithCacheTenant(null, ...)`).
   - Add a lightweight optional `rateLimits` summary block on `GET /api/apm/overview` and surface an advisory banner on Overview when `elevated` or `under_attack`.
   - Add a lazy-loaded `Rate Limits & Attacks` tab on `/backend/config/performance-monitoring` with two lean (`<= 300 LOC`) client islands built strictly on `@open-mercato/ui` primitives (`KpiCard`, `ComposedSeriesChart`, `<TopNTable bare />`, `StatusBadge`, `Alert`, `SegmentedControl`) and DS semantic tokens across all 5 locales.

### Design Decisions

| Decision | Rationale |
|---|---|
| **Populate request telemetry context once in `dispatcher.ts` via `getRequestScopeSlot`** | Automatically attaches canonical `route`, `moduleId`, `tenantId`, and `organizationId` to all 30+ existing `checkRateLimit()` call sites without changing their function signatures or touching 30+ module files. |
| **Space-Saving Stream-Summary sketch (`S = 4K` slots → flush Top `K`) instead of first-come-first-served Map** | First-come-first-served caps are trivially poisoned by a botnet sending 1 request from `K` throwaway IPs. With `S = 4K` slots (default `K = 32` → `S = 128`), Space-Saving guarantees in O(1) time and O(S) memory that any client exceeding `1/S` (`> 0.78%`) share stays in the sketch regardless of arrival order (`est_error <= floor(N / S)`), and any heavy hitter exceeding `1/K + 1/S` (`> 3.91%`) — or beating rank `K + 1` by more than `N / S` — is guaranteed to appear in the flushed Top `K` with exact `SUM(Top K) + __tail__ === N` count conservation. |
| **Fast keyed non-crypto hash for unsampled HLL + flush-time HMAC on Space-Saving survivors** | Feeding sampled keys into HLL biases distinct-client counts and breaks multi-pod `apm_merge_hll`, while gating Space-Saving behind a per-minute HMAC admission budget would drop a dominant heavy hitter that arrives after the budget is exhausted. Running unsampled `SipHash-2-4` (~30 ns) for HLL, admitting 100% of `429`/`503` events into the `O(1)` Space-Saving sketch directly (at most `S <= 256` normalized keys in RAM, immediately cleared on 60 s rotate — removing the `4,096`-entry `clientHashCache` completely), and computing `HMAC-SHA256` ONLY at flush time for the `<= K` (`<= 32`) survivors cuts crypto CPU to `<= 0.05 ms/pod/min` while keeping heavy-hitter tracking 100% order-independent. |
| **Split rollup paths: two-stage `_5m → _1h` for buckets, direct `_1m → _1h` for offenders** | For `apm_rl_buckets_*`, there is no Top-N truncation and `SUM`, `MAX`, and `apm_merge_hll` (bytewise `MAX`) are strictly associative, so rolling `apm_rl_buckets_1h` from `apm_rl_buckets_5m` every 5 minutes scans 12× fewer rows at 5× lower frequency (~60× lighter) with identical results. By contrast, `apm_rl_offenders_5m` applies lossy Top-100 pruning, which is non-associative (a persistent client at rank `#101` in every 5-minute slice would vanish from `_1h`). Rolling `apm_rl_offenders_1h` directly from `apm_rl_offenders_1m` (`48h` retention, `<= 33` rows/pod/min) on a 5-minute cadence prevents cascading lossy truncations while keeping scan cost minimal (`<= 5,940` rows/pod per 3h window). |
| **Forbid static fallback HMAC key & default `OM_APM_RL_CLIENT_HINT=off`** | A static default key paired with a `/24` hint lets anyone with APM DB/API access reverse every IPv4 in ≤256 HMAC trials. Requiring an explicit secret or persisted random 256-bit DB salt (`apm_rl_salt`, auto-rotated) and defaulting subnet hints to `off` closes the brute-force reversal vector. |
| **Rollup-time Top-100 offender cap (`ROW_NUMBER() <= 100` per 5m/1h bucket)** | Bounds long-term offender table growth to `<= 28,800` rows/day in `_5m` (`7d` retention) and `<= 2,400` rows/day in `_1h` (`30d` retention) regardless of pod count or attack scale. |
| **Priority shedding before circuit-breaker trip** | When external APM DB write latency exceeds `1 500 ms` or ring buffer reaches `>= 2` windows, shedding offender detail first preserves route/policy attack visibility and core HTTP/runtime APM health. |
| **Normalize IPv4-mapped IPv6 and strip compound suffixes before hashing IP** | Ensures an attacker credential-stuffing 1,000 different emails from one IP (`203.0.113.42:<emailHash1..1000>`) hashes to the **same** `clientHash`, immediately exposing single-source brute force rather than fragmenting it across 1,000 keys. |
| **Closed-enum OTel counter `om.ratelimit.overruns{outcome, source}`** | Gives OTLP deployments rate-limit visibility (`<= 12` series) while strictly preventing `route`, `policyKey`, `tenantId`, or `clientHash` cardinality explosion in Prometheus/OTLP backends. |

### Alternatives Considered

| Alternative | Why Rejected |
|---|---|
| **Insert one row per `429` (or batch raw event rows) into PostgreSQL** | Write amplification scales linearly with attack RPS (`O(RPS)`). A 10k req/s DDoS produces 600k rows/min, saturating WAL, autovacuum, and connection pools even on a dedicated DB. Pre-aggregation makes DB writes `O(1)` (`<= 162` rows/pod/min). |
| **Store rate-limit overrun tables in the main application PostgreSQL database** | Violates Enterprise APM's zero-main-DB-writes invariant (`2026-12-20-enterprise-apm.md`) and risks impacting transactional workloads during an attack. |
| **Require Redis as a mandatory overrun pre-aggregation layer** | Adds a new hard infrastructure dependency to Enterprise APM (which works with external PG alone) and puts network I/O on the `429` hot path, risking cascading Redis saturation during an attack (especially when Redis is also the rate-limit counter store). |
| **Store raw IP addresses with encryption maps** | External APM PostgreSQL is not managed by MikroORM/KMS encryption maps; storing raw IPs there would break `privacy.ts: { dataClasses: [] }` / `data-exit.ts: {}` and create GDPR erasure complexity across partitioned telemetry tables. |

---

## 📝 Delta

### Capability: oss-telemetry-ratelimit-seams

#### ADDED Requirement: Zero-overhead single-slot rate-limit observer seam

The system SHALL provide a browser-safe single-slot observer registration (`registerTelemetryRateLimitObserver`, `hasTelemetryRateLimitObserver`, `recordTelemetryRateLimitEvent`) on the global telemetry runtime store (`@open-mercato/shared/lib/telemetry/runtime`) and a request-scoped telemetry context slot (`setTelemetryRequestContext`, `getTelemetryRequestContext`) populated by `packages/core/src/api/dispatcher.ts`, such that unregistered deployments perform a single falsy check with zero allocations and registered observers execute inside isolated `try/catch` blocks without calling `reportTelemetryError`.

##### Scenario: Rate-limit overruns emit structured observer events without altering HTTP responses

- WHEN an in-process rate-limit observer is registered and a request trips `checkRateLimit()` (`429` or `failClosed` `503`), `evaluateRateLimitAdmissionGuard()` (`limited` `429` or `unavailable` `503`), API-key verification throttling (`429`), or an unattributed custom route `429`
- THEN the observer receives one `TelemetryRateLimitEvent` carrying `outcome`, `source`, `policyKey`, canonical `route`, `method`, `moduleId`, `tenantId`, `organizationId`, and raw `clientKey` (never sent to OTel labels), the HTTP response status/headers remain unchanged, and any error thrown by the observer is swallowed with a 30 s-throttled warning.

##### Scenario: Unregistered deployments pay negligible overhead and emit no tenant or client labels to OTel

- WHEN no rate-limit observer is registered and an OTel runtime is active
- THEN `checkRateLimit()` and `evaluateRateLimitAdmissionGuard()` emit only the closed-enum `om.ratelimit.overruns{outcome, source}` counter (containing zero IP, route, policy, tenant, or organization labels) and skip observer dispatch with zero extra DB or network calls.

#### MODIFIED Requirement: Dispatcher request telemetry tracking

The system SHALL continue recording HTTP request durations via `recordTelemetryHttpDuration` on every non-404 API exit while additionally binding a lightweight request-scoped telemetry context (`method`, `route`, `moduleId`, `tenantId`, `organizationId`, `skipApm`, `rateLimitObserved`) inside `runInOwnedRequestScope` when a rate-limit observer is registered, and emitting a single fallback `http_fallback` rate-limit event when a non-skipped request finishes with HTTP `429` without an earlier rate-limit observer emission.

##### Scenario: Custom route returning 429 directly is captured once without double-counting standard limiters

- WHEN a route calls `checkRateLimit()` and returns `429`, the dispatcher does NOT emit a duplicate `http_fallback` event; WHEN a custom route returns `429` directly without calling `checkRateLimit()` or admission guards, the dispatcher emits exactly one `http_fallback` rate-limit event with canonical `route` and `tenantId`.

Frozen by: `apps/mercato/src/__tests__/api-telemetry.test.ts`

### Capability: enterprise-apm-rate-limit-overruns

#### ADDED Requirement: Scalability-safe bounded overrun aggregation and external-PG persistence

The Enterprise APM module SHALL aggregate rate-limit overrun events in-process per 1-minute window using fixed-cap route×policy×scope buckets with 64-byte HyperLogLog distinct-client registers and a Space-Saving Top-K heavy-hitter sketch, persisting at most `<= 162` rows per pod per minute (default) exclusively to `OM_APM_DATABASE_URL` inside the existing jittered `writeWindow()` transaction, with priority load-shedding under storage pressure, rollup-time Top-100 offender capping, daily UTC partition pruning, and zero writes to the main application database.

##### Scenario: Sustained 429 flood cannot exceed memory or PostgreSQL write budgets

- WHEN a pod experiences 100,000+ `429` responses in one minute across 50,000 distinct spoofed IP addresses arriving **first**, followed by a late-arriving dominant attacker exceeding `1/K + 1/S` (`> 3.91%` at default `K = 32, S = 128`) of the minute's events
- THEN zero database queries and zero HMAC-SHA256 calls execute on the `429` request path, in-process rate-limit aggregator memory stays `<= 1.5 MB` (`< 250 KB` typical), at most `<= K` (`<= 32`) HMAC-SHA256 hashes run at window rotation, at most `162` rows flush to `OM_APM_DATABASE_URL` in one batched transaction (zero rows to the main app DB), the late-arriving heavy hitter is retained at rank `#1` in the flushed Top `K` with exact `SUM(Top K) + __tail__ === total` count conservation, and `apm_completeness_1m` records any overflow or priority-shedding counts.

##### Scenario: External APM database outage degrades fail-open with priority shedding

- WHEN `OM_APM_DATABASE_URL` becomes slow (`> 1 500 ms`) or unreachable during a `429` burst
- THEN the flusher sheds `apm_rl_offenders_1m` rows first to protect route totals, opens the fail-open circuit breaker after `3` consecutive failures (`30..300 s` backoff), and causes `0` additional HTTP errors on live traffic.

#### ADDED Requirement: Privacy-safe hashed offender correlation and attack-pattern visibility

The Enterprise APM module SHALL hash every offender identifier in-process with HMAC-SHA256 keyed by a non-static deployment secret (`OM_APM_RL_HASH_KEY`, explicit `OM_RATE_LIMIT_DIGEST_KEY`, or auto-generated 256-bit random salt in `apm_rl_salt` — never a static fallback constant), defaulting `client_hint` to `NULL` (`OM_APM_RL_CLIENT_HINT=off`, with opt-in `masked` `/24` IPv4 / `/48` IPv6), never persisting raw IPs, emails, user IDs, or API keys, and SHALL expose a live installation-superadmin-only API (`GET /api/apm/rate-limits`) and UI tab (`Settings → System → Performance Monitoring → Rate Limits & Attacks`) classifying overrun severity (`normal` \| `elevated` \| `under_attack`) and attack patterns (`single_source_burst`, `distributed_attack`, `auth_targeting`, `store_degradation`, `tenant_concentrated`).

##### Scenario: Superadmin inspects an active credential-stuffing burst

- WHEN an installation superadmin opens `Settings → System → Performance Monitoring` during a credential-stuffing burst hitting `/auth/login`
- THEN the Overview tab shows an advisory banner with overrun rate and pattern, switching to the `Rate Limits & Attacks` tab renders the `Under Attack` hero banner, 6 KPI cards, dual-axis overruns-and-clients timeline, hashed Top Offenders table (zero raw IPs; `client_hint` omitted unless opted in), Affected Routes & Policies table, and Tenant/Org breakdown, while non-superadmins receive `403` and disabled modules fail closed with `404`.

---

## 📝 Architecture

```mermaid
flowchart TB
    subgraph HotPath["Hot Path (Zero DB / Zero Network I/O on 429/503)"]
        DISP["core/api/dispatcher.ts (existing + extended)<br/>Populates RequestScopeSlot (route, moduleId, tenantId, orgId)<br/>+ fallback 429 + API-key verify 429"]
        HELP["shared/lib/ratelimit/helpers.ts (existing + extended)<br/>checkRateLimit() -> 429 / fail-closed 503 / fail-open degraded"]
        ADM["shared/lib/ratelimit/admission.ts (existing + extended)<br/>evaluateRateLimitAdmissionGuard() -> 429 / 503"]
        SEAM["shared/lib/telemetry/runtime.ts (existing + extended)<br/>registerTelemetryRateLimitObserver + closed-enum OTel counter"]
    end

    subgraph InProcess["Enterprise APM In-Process Aggregator (<= 1.5 MB inside 16 MB ceiling)"]
        HASH["Client Normalizer & Fast Keyed Hash (new)<br/>Zero hot-path HMAC · Unsampled SipHash-2-4 -> HLL<br/>Flush-time HMAC-SHA256 on <=K survivors (<=0.05 ms/min)"]
        BKT["Bounded Route x Policy x Scope Map (new)<br/>Cap 128 + 1 overflow + 64-byte unsampled HLL/bucket"]
        SS["Space-Saving Stream-Summary (new)<br/>O(1) · S=4K=128 slots -> flush Top K=32 + 1 tail"]
        SHED["Priority Shedder + Existing ApmFlusher & Circuit Breaker<br/>(<= 162 rows/pod/min · 0..10 s jitter · 3 s timeout · 30..300 s backoff)"]
    end

    subgraph ExternalPG["Dedicated External APM PostgreSQL 15+ (OM_APM_DATABASE_URL — Zero Main DB Writes)"]
        RAW["Daily Partitions (48h) + apm_rl_salt:<br/>apm_rl_buckets_1m · apm_rl_offenders_1m · apm_completeness_1m"]
        ROLL["Advisory-Locked Rollups + Daily Partition DROP:<br/>Buckets: _1m -> _5m (60s) -> _1h (5m, exact/associative)<br/>Offenders: _1m -> _5m (60s) & _1m -> _1h (5m, Top 100 + __tail__)"]
    end

    subgraph AdminUI["Installation Superadmin UI & API (Enterprise Only)"]
        API["GET /api/apm/rate-limits + additive summary on GET /api/apm/overview<br/>(isLiveInstallationSuperAdmin · apm.view · private, no-store · DI Cache)"]
        UI["Settings -> System -> Performance Monitoring<br/>Tab: Rate Limits & Attacks (2 lazy client islands <= 300 LOC)"]
    end

    DISP & HELP & ADM --> SEAM
    SEAM --> HASH
    HASH --> BKT & SS
    BKT & SS --> SHED
    SHED -->|Existing single writeWindow tx + withTelemetryTracingSuppressed| RAW
    RAW --> ROLL
    API --> RAW & ROLL
    UI -->|apiCall| API
```

**Takeaway:** Rate-limit telemetry flows strictly one-way from OSS decision points into a bounded in-process sketch that piggybacks on Enterprise APM's existing external-PG flush pipeline, guaranteeing zero main-DB impact and hard-capped external-PG write volume regardless of attack traffic.

### 1. OSS Rate-Limit Observer Seam (`packages/shared` + `packages/core`)

**Browser-safety constraint:** `packages/shared/src/lib/telemetry/runtime.ts` is imported by browser bundles and MUST remain free of `node:*` imports. The request-context slot uses a tiny dynamic/lazy bridge (or lives in `packages/shared/src/lib/ratelimit/telemetryContext.ts` importing `getRequestScopeSlot` from `../di/request-scope`, server-only, never imported by browser bundles!). Keeping `telemetry/runtime.ts` strictly browser-safe and placing `telemetryContext.ts` inside `packages/shared/src/lib/ratelimit/` (already server-only because `provider.ts` and `admission.ts` import `node:crypto`) guarantees zero browser-bundle regression.

```typescript
// Additive exports in packages/shared/src/lib/telemetry/runtime.ts
export type TelemetryRateLimitOutcome =
  | 'limited_429'
  | 'fail_closed_503'
  | 'fail_open_degraded'

export type TelemetryRateLimitSource =
  | 'store'
  | 'admission'
  | 'api_key_verify'
  | 'http_fallback'

export type TelemetryRateLimitEvent = {
  readonly outcome: TelemetryRateLimitOutcome
  readonly source: TelemetryRateLimitSource
  /** Policy identifier: `config.keyPrefix` (store), `decision.policyId` (admission), or `'api_key_verification'` / `'custom_429'`. */
  readonly policyKey: string
  /** Strategy or provider ID (e.g. `'memory'`, `'redis'`, `'provider:open-mercato/aws-elasticache'`, `'open-mercato/vercel-firewall'`). */
  readonly providerId?: string
  /** Canonical matched route pattern (e.g. `'/auth/login'`, `'/customers/people'`), never raw URL with entity IDs. */
  readonly route: string
  readonly method: string
  readonly moduleId?: string
  /** Observability-only tenant & org UUIDs (never authorization; never emitted to OTel metric labels). */
  readonly tenantId?: string | null
  readonly organizationId?: string | null
  /** Hint of client subject kind when known at emitter (`'ip' | 'user' | 'api_key' | 'tenant' | 'fallback' | 'unknown'`). */
  readonly clientKindHint?: 'ip' | 'user' | 'api_key' | 'tenant' | 'fallback' | 'unknown'
  /** In-process-only raw limiter/subject key for normalization, fast keyed HLL hashing, and flush-time keyed HMAC hashing of surviving offenders; NEVER logged, persisted, or exported to OTel. */
  readonly clientKey?: string | null
  readonly retryAfterSec?: number
  readonly reason?: string
}

export type TelemetryRateLimitObserver = (event: TelemetryRateLimitEvent) => void
```

**Additive Exports in `@open-mercato/shared/lib/telemetry/runtime`:**
- `registerTelemetryRateLimitObserver(observer: TelemetryRateLimitObserver): () => void` — single-slot observer on `globalThis[Symbol.for('@open-mercato/shared.telemetryRuntime')]` with 30 s-throttled overwrite warning and reference-checked disposer.
- `hasTelemetryRateLimitObserver(): boolean` — O(1) fast check.
- `recordTelemetryRateLimitEvent(event: TelemetryRateLimitEvent): boolean` —
  1. When `hasTelemetryMetricConsumer()` is true, emits closed-enum counter `recordTelemetryMetric({ kind: 'counter', name: 'om.ratelimit.overruns', value: 1, labels: { outcome: event.outcome, source: event.source } })` (strictly `<= 12` series; zero `route`, `policyKey`, `tenantId`, `organizationId`, or `clientKey` labels!).
  2. When `rateLimitObserver` is registered, invokes it synchronously inside an isolated `try/catch` (30 s-throttled warning on throw/rejection, **no** `reportTelemetryError` re-entry).
- Update `resetTelemetryObserversForTests()` to also clear `rateLimitObserver`.

**Server-Only Request Context Bridge (`packages/shared/src/lib/ratelimit/telemetryContext.ts`):**
- Uses `getRequestScopeSlot<RateLimitRequestTelemetryContext>(RATE_LIMIT_REQUEST_CONTEXT_SLOT, ...)` from `@open-mercato/shared/lib/di/request-scope`.
- Holds `{ method, route, moduleId, tenantId, organizationId, skipApm, rateLimitObserved }`.
- In `packages/core/src/api/dispatcher.ts`:
  - Populated only when `hasTelemetryRateLimitObserver()` is true (zero allocation when unregistered).
  - Updated at the exact same points as `routeContext` (`match.route.path`, `match.route.moduleId`, `skipApm`, `auth?.tenantId`, `auth?.orgId`).
  - In `checkRateLimit()` (`helpers.ts`) and `evaluateRateLimitAdmissionGuard()` (`admission.ts`): when emitting a `TelemetryRateLimitEvent`, read `getRateLimitRequestTelemetryContext()` (unless `skipApm === true`, in which case suppress), mark `ctx.rateLimitObserved = true` **only when `outcome === 'limited_429'`** (so a `fail_open_degraded` pass-through never suppresses a downstream custom route `429` in `http_fallback`), and fill `method`, `route`, `moduleId`, `tenantId`, `organizationId` automatically.
  - In `dispatcher.ts` `finally`: if `durationStatus === 429 && !routeContext.skipApm && hasTelemetryRateLimitObserver()` and `!ctx?.rateLimitObserved`, emit one `source: 'http_fallback'`, `policyKey: 'custom_429'` event using `durationRouteLabel` (which resolves `<admission>` / `<unmatched>` when `routeContext.routePath === null`, never dropping admission-rejected `429`s) and `getClientIp` when `rateLimiterService` is cached.
  - In `RateLimiterService` (`packages/shared/src/lib/ratelimit/service.ts`):
    - Expose readonly `strategyLabel: string`: `'provider:' + externalProviderId` when external store is used, else `globalConfig.strategy` (`'memory' | 'redis'`).
    - When `externalStore.consume(...)` fails and `!config.requireShared` falls back to `consumeWithLocalInsurance(...)`, emit `recordTelemetryRateLimitEvent({ outcome: 'fail_open_degraded', source: 'store', ... })` directly (honoring `!ctx?.skipApm`). For the built-in `redis` strategy, `rate-limiter-flexible` invokes `insuranceLimiter.consume(...)` internally without throwing to `RateLimiterService.consume()`, so wrap the `insuranceLimiter` instance's `consume` method to emit `fail_open_degraded` (honoring `!ctx?.skipApm`, without setting `ctx.rateLimitObserved`). Also emit `fail_open_degraded` from `checkRateLimit()` whenever `result.degraded && !options.failClosed`.

### 2. Scalability-Safe In-Process Aggregator (`packages/enterprise/src/modules/apm/lib/rateLimitCollector.ts`)

**Hard Memory & CPU Guarantees (Proof by Bound):**
- **RAM ceiling: `<= 1.5 MB`** (double-buffered active + sealed windows, accounted inside Enterprise APM's `<= 16 MB` total budget):
  - `buckets` map: max `128` entries (`OM_APM_RL_MAX_BUCKETS`, clamped `16..512`) × `~320 bytes` (incl. 64-byte `Uint8Array` HLL) = `~41 KB` per buffer (`~82 KB` active + sealed; `~330 KB` at max `512`).
  - `offenders` Space-Saving Stream-Summary sketch: `S = 4 * K` slots (`K = OM_APM_RL_TOP_OFFENDERS`, default `32` → `S = 128` slots; clamped `K ∈ [10..64]` → `S = 4 * K ∈ [40..256]` slots) × `~320 bytes` (canonical normalized key capped at `<= 256` bytes + counters + doubly-linked frequency bucket pointers) = `~41 KB` per buffer (`~82 KB` active + sealed; `~164 KB` at max `S = 256`).
  - No hot-path `clientHashCache` is needed (saving `~656 KB` and reducing live in-heap keys by `32×` to at most `S <= 256` per window, all cleared immediately upon 60 s window rotation).
  - **Total active + sealed `< 200 KB` typical, `< 1.5 MB` worst-case at max config!**
- **Hot-path CPU bound (strictly `O(1)` with ZERO hot-path crypto even at 100k req/s):**
  - **Input-length guard & normalization (`normalizeClientKey`):** Any raw `clientKey` longer than `256` chars is immediately folded via fast pure-JS keyed `SipHash-2-4-128` (using the window's snapshotted 128-bit SipHash subkey `SHA-256(windowSecret).subarray(0, 16)`) into `'opaque:' + 32-hex` before any regex/IP parsing, guaranteeing bounded O(1) string work and bounded slot memory.
  - **100% unsampled HLL via fast keyed non-crypto 64-bit hash (~30 ns/event):** Every event updates the bucket's 64-byte HLL using pure-JS `SipHash-2-4` keyed by the window's snapshotted 128-bit SipHash subkey `SHA-256(windowSecret).subarray(0, 16)` (zero OpenSSL call, zero sampling bias, preserving exact multi-pod `apm_merge_hll` accuracy).
  - **Order-independent `O(1)` Space-Saving Stream-Summary (100% admission of `429`/`503` events, ZERO admission drops):**
    - Only `limited_429` and `fail_closed_503` events enter the offender sketch (`fail_open_degraded` reflects a limiter store degradation rather than an offending client and updates route/policy buckets only).
    - Uses Metwally et al.'s doubly-linked frequency-bucket Stream-Summary (`S = 4K` slots, default `128`), making both cache-hit increment and minimum-slot eviction strict **`O(1)`** (`~0.1 µs`/event) with **zero** OpenSSL HMAC calls on the hot path.
    - **Outcome-preserving eviction & exact count conservation:** Each slot stores `totalCount = limited429Count + failClosed503Count` and `estError`. When an unseen key evicts `minSlot` (`c_min = minSlot.totalCount`), the new slot inherits `minSlot.limited429Count` and `minSlot.failClosed503Count`, sets `estError = c_min`, and increments the counter matching the incoming event's outcome (`limited429Count += 1` or `failClosed503Count += 1`). This maintains `SUM(all S slots' limited429Count) === exact pod-minute 429s` and `SUM(all S slots' failClosed503Count) === exact pod-minute 503s`.
    - **Exact mathematical heavy-hitter guarantee (Metwally, Agrawal & El Abbadi, 2005):** With `S = 4K` slots (`128` at default `K = 32`) and zero admission drops:
      1. Every slot satisfies `0 <= est_error <= floor(N / S)` and `true_count ∈ [count - est_error, count]`.
      2. Every client with true pod-minute share `> 1 / S` (`> 0.78%` at `S = 128`) is **mathematically guaranteed to be retained in the `S` slots regardless of arrival order** (even if 50,000 distinct spoofed IPs arrive before it).
      3. When flushing the Top `K` (`32` default) sorted by `totalCount DESC`, every heavy hitter whose true share exceeds `1 / K + 1 / S` (`> 3.91%` at `K = 32, S = 128`) — or whose true count exceeds the `(K + 1)`-th true client's count by more than `N / S` — is **guaranteed to appear in the flushed Top `K` regardless of arrival order**.
  - **Flush-time HMAC-SHA256 & `clientHint` (`<= K` calls/pod/min = `<= 0.05 ms/min` total crypto CPU):**
    - On 60 s `rotate()`, sort the `S` slots by `(limited429Count + failClosed503Count) DESC`.
    - For only the Top `K` (`<= 32`, max `64`) survivors, compute `clientHash = HMAC-SHA256(secretKey, canonicalKey).slice(0, 16)` and optional `clientHint` (only when `OM_APM_RL_CLIENT_HINT=masked`), then immediately drop all in-memory canonical keys.
    - Fold the remaining `S - K` slots (`96` slots at default `S = 128, K = 32`) into a single `'__tail__'` row (`estError = 0`), preserving exact count conservation (`SUM(Top K) + __tail__ === exact pod-minute 429s & 503s`). Because `normalizeClientKey` and the shared secret salt are deterministic across pods, identical attackers produce the exact same `clientHash` on every pod.
- **PostgreSQL Write Budget (Proof by Bound):**
  - Per pod per minute (default config): `<= 129` rows into `apm_rl_buckets_1m` + `<= 33` rows into `apm_rl_offenders_1m` = **`<= 162` rows/pod/min** (`2.7` rows/sec/pod).
  - Combined across a 20-pod production cluster: `<= 3,240` rows/min = **`<= 54` rows/sec** into the dedicated external APM PostgreSQL, executed as 2 batched multi-row `INSERT ... ON CONFLICT DO NOTHING` statements inside each pod's existing single `writeWindow()` transaction (staggered across `0..10 s` deterministic jitter).
  - **Hard cap override:** `OM_APM_RL_MAX_ROWS_PER_FLUSH` (default `200`, clamped `32..600`) enforced right before serialization.
  - **Adaptive Storage-Pressure Load Shedding (in `ApmFlusher`):**
    - Track `lastFlushDurationMs` and `ringBuffer.length`.
    - **Pressure Level 1** (`ringBuffer.length >= 2` OR `lastFlushDurationMs >= 1 500 ms` OR breaker half-open): omit `rlOffenders` from the flushed payload (`rlShedRows += payload.rlOffenders.length`), preserving `rlBuckets` and all core HTTP/signal/tenant APM data.
    - **Pressure Level 2** (`ringBuffer.length >= 4` OR payload exceeds `4 MB` ring cap): collapse `rlBuckets` into at most `4` summary rows (one per `source` with `routeKey = '__shed__'`, `policyKey = '__shed__'`, `tenantId = '__unscoped__'`), recording exact `rlShedRows`.
    - **Pressure Level 3** (`3` consecutive flush failures/timeouts at `3 000 ms`): existing fail-open circuit breaker opens (`30 → 60 → 120 → 240 → 300 s`), dropping excess windows cleanly to `dropped_events`.
- **Client Identifier Classification, Tenant/Org Sanitization & Secret-Only Hashing (`classifyAndHashClientKey`):**
  - **UUID sanitization:** Trim, lowercase, and validate `event.tenantId` and `event.organizationId` against `UUID_RE` (folding invalid/absent values to `'__unscoped__'`, preventing `22P02` SQL errors on `tenants` name lookup).
  - **Secret-only HMAC key resolution (NEVER a static/public constant):**
    1. Explicit `OM_APM_RL_HASH_KEY` (validated `>= 16` chars; warn if `< 32` chars).
    2. Explicit `OM_RATE_LIMIT_DIGEST_KEY` (only when explicitly set in env — **never** calling `resolveRateLimitDigestKey`'s static `sha256('open-mercato:ratelimit:v1:...')` fallback!).
    3. Auto-generated cryptographically random 256-bit salt persisted once in `apm_rl_salt` in the external APM DB (`INSERT INTO apm_rl_salt (id, salt_hex) VALUES (1, $1) ON CONFLICT (id) DO NOTHING` followed by `SELECT salt_hex, rotated_at FROM apm_rl_salt WHERE id = 1`, shared across all pods, rotated automatically by the advisory-locked leader every `OM_APM_RL_SALT_ROTATION_DAYS`, default `30d`). Before DB readiness, uses an ephemeral per-boot `randomBytes(32)` key.
    4. **Multi-pod synchronization & window-scoped key snapshot:** When using `apm_rl_salt`, every pod (including non-leader followers) refreshes `SELECT salt_hex FROM apm_rl_salt WHERE id = 1` outside the advisory lock on each 5-minute maintenance tick AND immediately upon first successful APM DB connection after an ephemeral boot fallback, so followers never diverge from the leader on rotation or DB recovery. The aggregator snapshots `windowSecret` (and its derived 128-bit SipHash subkey `SHA-256(windowSecret).subarray(0, 16)`) once per `1m` window at `rotate()`, so an open minute window never mixes two keys across HLL registers, `> 256`-char normalized keys, or flush-time HMACs.
  - **IPv6-safe compound-key parsing (using Node `node:net` `isIP`):**
    1. Strip trailing `:[0-9a-f]{64}$` SHA-256 email-hash suffix first (from `auth/lib/rateLimitCheck.ts` `${clientKey}:${emailHash}`) — prevents breaking IPv6 colons such as `2001:db8::1:<64-hex>`.
    2. Strip known structural prefixes (`identifier:`, `client:`, `actor:`, `<provider>:`), normalize bracketed IPv6 (`[2001:db8::1]`) and IPv4-mapped IPv6 (`::ffff:203.0.113.42` → `203.0.113.42`).
    3. Validate with `net.isIP(candidate)` (`4` → IPv4, `6` → IPv6). Compound auth keys sharing the same IP aggregate under the **same** `clientHash`.
  - **`clientKind` (always stored, closed enum) vs `clientHint` (default `OM_APM_RL_CLIENT_HINT=off` → `NULL`):**
    - `clientKind`: `'ip' | 'user' | 'api_key' | 'tenant' | 'fallback' | 'other'`.
    - When `OM_APM_RL_CLIENT_HINT=masked` (explicit opt-in): IPv4 → `/24` (`203.0.113.0/24`), IPv6 → `/48` (`2001:db8:abcd::/48`), authenticated/fallback classes → fixed enum labels (`'actor:user'`, `'actor:api_key'`, `'scope:tenant'`, `'anonymous:fallback'`, `'custom:opaque'` — never echoing substrings of unrecognized keys). When `OM_APM_RL_CLIENT_HINT=off` (default): `clientHint` is always `null` for IP clients (class labels remain visible via `clientKind`).
- **64-Byte HyperLogLog (`lib/hll.ts`):**
  - `p = 6` (`m = 64` registers, `Uint8Array(64)`, 64 bytes per bucket).
  - Fed from the fast keyed 64-bit hash (first 6 bits = register index `0..63`, remaining 58 bits = leading-zero count + 1) on **every** event (never sampled).
  - Uses HyperLogLog with LinearCounting small-range correction (`E <= 2.5 * m` and `V > 0` → `m * ln(m / V)`), giving near-exact counts for `1..25` attackers and `~13%` standard error up to `10^8` distributed botnet IPs.
  - Mergeable across pods and across time buckets via element-wise byte `MAX` (`apm_merge_hll(bytea)` in PostgreSQL and `mergeHll(a, b)` in TypeScript).

### 3. Attack / Burst Detection (`packages/enterprise/src/modules/apm/lib/rateLimitHealth.ts`)

Evaluated server-side from the trailing `5m` `_1m` tail (eliminating rollup watermark lag) compared against a **fixed trailing `24h` baseline** (average `5m` bucket rate over `[now - 24h, now - 5m)`, completely independent of the UI's `range` selector so a sustained `>= 60 min` DDoS cannot poison its own baseline on `range=1h` and `status.level` stays identical across Overview and every Range tab):

- **`unconfigured`:** `OM_APM_DATABASE_URL` unset (highest precedence, matching `2026-12-20-enterprise-apm.md` so unconfigured installs always render setup guidance even if `OM_APM_ENABLED=false`).
- **`paused`:** `collectionEnabled === false` (`OM_APM_ENABLED=false`, non-green historical banner).
- **`under_attack`:**
  - `recent5mRatePerMin >= OM_APM_RL_ATTACK_PER_MIN` (default `100/min`) **AND** (`spikeMultiplier >= OM_APM_RL_SPIKE_MULTIPLIER` (default `5`) OR `baselineRatePerMin < 5`), **OR**
  - `recent5mFailClosed503 >= OM_APM_RL_CRITICAL_503_COUNT` (default `5`), **OR**
  - Auth/credential-targeting policies (`policyKey` matching `/^(login|auth|reset|mfa|signup|magic|api_key_verification)/i` or `moduleId === 'auth' | 'customer_accounts'`) reach `>= OM_APM_RL_AUTH_ATTACK_PER_MIN` (default `30/min`) in trailing `5m`.
- **`elevated`:**
  - `recent5mRatePerMin >= OM_APM_RL_ELEVATED_PER_MIN` (default `20/min`), **OR**
  - (`recent5mTotal >= 25` AND `spikeMultiplier >= 3`), **OR**
  - `recent5mFailOpenDegraded > 0` (rate-limit store degraded silently to fail-open).
- **`normal`:** None of the above triggers.
- **Main APM Health integration (`lib/health.ts`):**
  - Only `recent5mFailClosed503 >= OM_APM_RL_CRITICAL_503_COUNT` appends `'rate_limit_store_fail_closed_503'` to main APM `health.reasons` (elevating main health to `critical`), and `recent5mFailOpenDegraded > 0` appends `'rate_limit_store_degraded'` (`degraded`). Successful `429` shedding never falsifies main SRE health as red; it surfaces as a dedicated advisory strip on Overview.
- **Attack Pattern Tags:**
  - `single_source_burst`: `topOffender.sharePct >= 50 && total >= 20`
  - `distributed_attack`: `estimatedDistinctClients >= 25 && (topOffender?.sharePct ?? 0) < 15`
  - `auth_targeting`: `authOverruns / total >= 0.5 && authOverruns >= 15`
  - `store_degradation`: `totalFailClosed503 > 0 || totalFailOpenDegraded > 0`
  - `tenant_concentrated`: multi-tenant install AND top real tenant accounts for `>= 70%` of tenant-scoped overruns (`>= 20`)

---

## 📝 Data Model

**Main Application Database:** **Zero tables / zero ORM entities.** `packages/enterprise/src/modules/apm/privacy.ts` (`dataClasses: []` for main-DB entities, plus explicit disclosure comment for external APM pseudonymized network telemetry: keyed-HMAC `client_hash` with non-static rotated salt, default `OM_APM_RL_CLIENT_HINT=off`, `7d`/`30d` auto-dropped partitions, and `OM_APM_RL_OFFENDERS_ENABLED=false` opt-out) and `data-exit.ts` (`dataExit: DataExitModuleDeclaration = {}`) document this boundary transparently so operators include the external APM database in their GDPR ROPA / retention schedule.

**External APM PostgreSQL 15+ Schema — Additive Migration `002_rate_limit_overruns.ts`** (registered in `packages/enterprise/src/modules/apm/lib/storage/migrations/index.ts`, executed automatically via `OM_APM_AUTO_MIGRATE=true` or `yarn mercato apm migrate`, preserving `...getPgSessionConfig()` and explicit UTC partition boundaries):

```mermaid
flowchart LR
    classDef newEntity fill:#2f6feb,color:#fff,stroke:#1b4fb0
    classDef existingEntity fill:#e5e7eb,color:#111,stroke:#9ca3af

    entity_1["apm_rl_buckets_1m (48h)"]:::newEntity
    entity_2["apm_rl_buckets_5m (14d)"]:::newEntity
    entity_3["apm_rl_buckets_1h (90d)"]:::newEntity
    entity_4["apm_rl_offenders_1m (48h)"]:::newEntity
    entity_5["apm_rl_offenders_5m (7d, Top 100)"]:::newEntity
    entity_6["apm_rl_offenders_1h (30d, Top 100)"]:::newEntity
    entity_7["apm_completeness_1m / _1h (+2 cols)"]:::existingEntity
    entity_8["apm_instance_heartbeats"]:::existingEntity
    entity_9["apm_rl_salt (1 row, 256-bit secret)"]:::newEntity
    entity_10["apm_rl_rollup_state (offenders_1h_through)"]:::newEntity

    entity_1 -->|rollup 5m + apm_merge_hll| entity_2
    entity_2 -->|rollup 1h 5m-cadence + apm_merge_hll| entity_3
    entity_4 -->|rollup 5m Top 100 + __tail__| entity_5
    entity_4 -->|rollup 1h complete hours from _1m, Top 100 + __tail__| entity_6
    entity_6 -.->|atomic watermark| entity_10
    entity_1 -.->|instance_id| entity_8
    entity_4 -.->|instance_id| entity_8
    entity_1 -.->|overflow/shed metrics| entity_7
    entity_9 -.->|flush HMAC & HLL key| entity_4
```

### New SQL Aggregate, Salt Table & Partitioned Tables (`002_rate_limit_overruns.ts`)

1. **Tables `apm_rl_salt` & `apm_rl_rollup_state` (unpartitioned, single-row installation state):**
   - `apm_rl_salt`: `id int2 PRIMARY KEY CHECK (id = 1)`, `salt_hex text NOT NULL`, `rotated_at timestamptz NOT NULL DEFAULT now()`. Initialized atomically via `INSERT INTO apm_rl_salt (id, salt_hex) VALUES (1, $1) ON CONFLICT (id) DO NOTHING` followed by `SELECT salt_hex, rotated_at FROM apm_rl_salt WHERE id = 1` when neither `OM_APM_RL_HASH_KEY` nor explicit `OM_RATE_LIMIT_DIGEST_KEY` is provided; rotated by the advisory-locked leader when `rotated_at < now() - interval '<OM_APM_RL_SALT_ROTATION_DAYS> days'` and refreshed by every pod outside the advisory lock on each 5-minute maintenance tick + first successful DB connection after boot fallback (never logged or returned by any API).
   - `apm_rl_rollup_state`: `id int2 PRIMARY KEY CHECK (id = 1)`, `offenders_1h_through timestamptz` (nullable exclusive UTC hour boundary updated atomically inside the `apm_rl_offenders_1m → _1h` rollup transaction so multi-hour offender queries split `_1h` vs `_1m` with zero double-counting and zero top-of-hour gaps).
2. **Aggregate `apm_merge_hll(bytea)` (`IMMUTABLE`, `PARALLEL = SAFE`):**
   - Element-wise byte `GREATEST(get_byte(a, i), get_byte(b, i))` across 64 bytes (handles `NULL`/empty safely, returns 64-byte `bytea`), allowing lossless multi-pod and cross-bucket HLL merging inside standard `GROUP BY` rollups and queries.
3. **`apm_rl_buckets_1m` (`48h`) / `apm_rl_buckets_5m` (`14d`) / `apm_rl_buckets_1h` (`90d`)** — daily `PARTITION BY RANGE (bucket_ts)`:
   - Columns: `bucket_ts timestamptz NOT NULL`, `instance_id text NOT NULL` *(`_1m` only)*, `bucket_key varchar(16) NOT NULL` (deterministic 16-hex SHA-256 of `(route_key, policy_key, source, tenant_id, org_id)` for compact PK), `route_key text NOT NULL`, `module_id text NOT NULL DEFAULT ''`, `policy_key text NOT NULL`, `source text NOT NULL` (`'store' | 'admission' | 'api_key_verify' | 'http_fallback'`), `tenant_id text NOT NULL DEFAULT '__unscoped__'`, `org_id text NOT NULL DEFAULT '__unscoped__'`, `limited_429_count int4 NOT NULL DEFAULT 0`, `fail_closed_503_count int4 NOT NULL DEFAULT 0`, `fail_open_degraded_count int4 NOT NULL DEFAULT 0`, `max_retry_after_sec int4 NOT NULL DEFAULT 0`, `client_hll bytea NOT NULL` (64 bytes), `partial boolean NOT NULL DEFAULT false` *(`_1m` only)*.
   - PK: `_1m`: `(bucket_ts, instance_id, bucket_key)`; `_5m`/`_1h`: `(bucket_ts, bucket_key)`.
   - Indexes on `_5m`/`_1h`: `(route_key, bucket_ts DESC)`, `(policy_key, bucket_ts DESC)`, `(tenant_id, bucket_ts DESC)`.
4. **`apm_rl_offenders_1m` (`48h`) / `apm_rl_offenders_5m` (`7d`) / `apm_rl_offenders_1h` (`30d`)** — daily `PARTITION BY RANGE (bucket_ts)`:
   - Columns: `bucket_ts timestamptz NOT NULL`, `instance_id text NOT NULL` *(`_1m` only)*, `client_hash varchar(16) NOT NULL` (16-hex HMAC prefix or `'__tail__'`), `client_kind text NOT NULL` (`'ip' | 'user' | 'api_key' | 'tenant' | 'fallback' | 'other'`), `client_hint text` (nullable `/24`, `/48`, or `NULL` by default), `top_route_key text NOT NULL`, `top_policy_key text NOT NULL`, `top_source text NOT NULL DEFAULT 'store'` (`'store' | 'admission' | 'api_key_verify' | 'http_fallback'`), `tenant_id text NOT NULL DEFAULT '__unscoped__'`, `org_id text NOT NULL DEFAULT '__unscoped__'`, `limited_429_count int4 NOT NULL DEFAULT 0`, `fail_closed_503_count int4 NOT NULL DEFAULT 0`, `est_error int4 NOT NULL DEFAULT 0`, `partial boolean NOT NULL DEFAULT false` *(`_1m` only)*.
   - PK: `_1m`: `(bucket_ts, instance_id, client_hash)`; `_5m`/`_1h`: `(bucket_ts, client_hash)`.
   - Index on `_5m`/`_1h`: `(bucket_ts DESC, limited_429_count DESC)`.
5. **Additive columns on `apm_completeness_1m` & `apm_completeness_1h`:**
   - `ALTER TABLE apm_completeness_1m ADD COLUMN IF NOT EXISTS rl_overflow_hits int4 NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS rl_shed_rows int4 NOT NULL DEFAULT 0;`
   - Same 2 columns on `apm_completeness_1h` (and rolled up via `SUM(...)` in existing `completeness_1m → 1h` rollup).

### Exact Bucket Rollups vs Approximate Offender Rollups, Retention & Query Semantics

- **Exact associative two-stage rollups for route/policy/tenant buckets (`apm_rl_buckets_1m → _5m → _1h`):**
  - Under the existing `pg_try_advisory_lock(hashtext('om_apm_rollup'))`:
    - **`apm_rl_buckets_1m → _5m` (every `60 s`):** Snapped window `[floorUtc5m(now - 15m), now - 2m)` via `ON CONFLICT DO UPDATE SET` (`SUM`, `MAX`, `apm_merge_hll`).
    - **`apm_rl_buckets_5m → _1h` (every `5 min`, NOT every `60 s`):** Because `apm_rl_buckets_*` applies NO Top-N truncation and `SUM`, `MAX`, and `apm_merge_hll` (bytewise `MAX`) are strictly associative, rolling `apm_rl_buckets_1h` from `apm_rl_buckets_5m` over snapped window `[floorUtc1h(now - 3h), floorUtc5m(now - 5m))` scans 12× fewer rows at 5× lower frequency (~60× less CPU/WAL) with **mathematically identical** route totals and HLL registers.
- **Independent single-stage approximate rollups for offenders (`apm_rl_offenders_1m → _5m` AND `apm_rl_offenders_1m → _1h` directly — NEVER `_5m → _1h`):**
  - Top-100 pruning is **lossy and non-associative**: a persistent hourly heavy hitter ranked `#101` in every 5-minute slice gets folded into `'__tail__'` in every `apm_rl_offenders_5m` bucket and cannot be recovered from `_5m`.
  - Therefore, both offender rollup targets derive **directly from `apm_rl_offenders_1m`** (`48h` retention, comfortably covering the `3h` late-arrival rollup window, bounded to `<= 33` rows/pod/min = `<= 5,940` rows/pod per 3h window):
    - **`apm_rl_offenders_1m → _5m` (every `60 s`):** Snapped window `[floorUtc5m(now - 15m), now - 2m)`.
    - **`apm_rl_offenders_1m → _1h` (every `5 min`, complete UTC hours only):** Snapped window `[floorUtc1h(now - 3h), floorUtc1h(now - 5m))` directly from `apm_rl_offenders_1m` (indexed range scan taking ~5–15 ms across 10 pods), applying Top-100 ranking **once per completed UTC hour** instead of cascading lossy 5-minute truncations or writing partial in-progress hours. In the **same database transaction**, upsert `apm_rl_rollup_state.offenders_1h_through = floorUtc1h(now - 5m)` (exclusive upper bound of all completed rolled hours).
  - **Top-100 cap with exact `'__tail__'` count conservation (without full-range delete churn):**
    1. Separate `client_hash <> '__tail__'` BEFORE ranking so `'__tail__'` never consumes one of the 100 offender slots.
    2. Aggregate non-tail rows by `(bucket_target, client_hash)` (`SUM(limited_429_count)`, `SUM(fail_closed_503_count)`, `SUM(est_error)`, plus `top_route_key` / `top_policy_key` / `top_source` / `tenant_id` / `org_id` / `client_kind` / `client_hint` from the highest-count contributing row) and rank via `ROW_NUMBER() OVER (PARTITION BY bucket_target ORDER BY (limited_429_count + fail_closed_503_count) DESC, client_hash ASC)`.
    3. Keep ranks `<= 100` verbatim.
    4. Emit one `'__tail__'` row (`est_error = 0`) whenever non-zero, summing **BOTH** all source `_1m` `'__tail__'` rows **AND** all pruned non-tail candidates with rank `> 100`. This guarantees exact count conservation in every `_5m` and `_1h` bucket: `SUM(Top 100) + __tail__ === SUM(all source _1m rows)` for both `limited_429_count` and `fail_closed_503_count`.
    5. Apply via `INSERT ... ON CONFLICT (bucket_ts, client_hash) DO UPDATE SET ...` followed by a targeted stale-rank prune (`DELETE ... WHERE bucket_ts = $1 AND client_hash NOT IN (<kept_hashes>)`) only for buckets whose Top-100 membership changed — avoiding unnecessary dead-tuple churn.
  - **Documented offender approximation error bounds (never claimed exact):**
    - *Pod-minute (`_1m`):* Space-Saving overestimate bound `est_error <= floor(N_{p,m} / S)` (`S = 4K = 128`). Clients below Top `K` on a pod-minute fold into `'__tail__'` (per-pod-minute undercount bounded by that pod-minute's `K`-th slot count `<= N_{p,m} / K`).
    - *5m & 1h rollups (`_5m`, `_1h`):* Exact aggregation of all `_1m` candidate rows up to Top 100 per bucket with exact `'__tail__'` count conservation; `_1h` preserves persistent hourly heavy hitters that fell below rank 100 in individual 5-minute slices. `est_error` sums the contributing `_1m` overestimate bounds.
    - *Multi-hour queries (`7d`, `30d`):* Sum Top-100 hourly buckets from `apm_rl_offenders_1h`, so a low-and-slow client that never reaches Top 100 in any individual hour remains in `'__tail__'` while total counts stay conserved. Route/policy totals and HLL distinct counts in `apm_rl_buckets_*` have zero Top-N pruning and remain exact/associative across all ranges.
- **Partition horizon & pruning:** Add all 6 new tables to `PARTITIONED_TABLES` in `lib/storage/postgres.ts` (pre-created 3 days ahead, expired daily partitions dropped automatically via `DROP TABLE IF EXISTS`).
- **Range → table mapping & cold-start fallback:**
  - *Buckets (`series`, `topRoutes`, `topPolicies`, `byTenant`):* `1h` reads `apm_rl_buckets_1m`; `6h`/`24h` read `apm_rl_buckets_5m` (auto-falling back to `_1m` when `_5m` has zero rows on a fresh install); `7d`/`30d` read `apm_rl_buckets_1h`.
  - *Offenders (`topOffenders`, disjoint watermark-bounded split — zero double-counting, zero top-of-hour gaps):* Read `offenders_1h_through` from `apm_rl_rollup_state` and compute `splitHour = offenders_1h_through === null ? null : LEAST(floorUtc1h(to), offenders_1h_through)`:
    - `1h` (`[from, to)`): read `apm_rl_offenders_1m` over `[from, to)`.
    - `6h` / `24h` (`[from, to)`): if `splitHour === null || splitHour <= ceilUtc1h(from)`, read `apm_rl_offenders_1m` over `[from, to)`; otherwise union three strictly disjoint intervals: `_1m` `[from, ceilUtc1h(from))` ∪ `_1h` `[ceilUtc1h(from), splitHour)` ∪ `_1m` `[splitHour, to)` (remember `_1m` retains `48h`, so both boundary intervals are always available losslessly, including during `:00..:09` before the prior hour finishes rolling!).
    - `7d` / `30d` (`[from, to)`): if `splitHour === null`, fall back directly to `apm_rl_offenders_1m` over `[from, to)` (fresh-install data `< 1h` old already lives losslessly in `_1m`); otherwise union two strictly disjoint intervals: `_1h` `[floorUtc1h(from), splitHour)` ∪ `_1m` `[GREATEST(from, splitHour), to)`.
    - `apm_rl_offenders_5m` (`7d` retention) remains available for 5-minute forensic inspection.
  - *Live attack/spike status:* ALWAYS reads the trailing `5m` window from `apm_rl_buckets_1m` for immediate detection (`<= 70 s` latency after attack onset) compared against the fixed trailing `24h` baseline (independent of `range`).
- **Raw `pg` normalization:** Every `int8` aggregate normalized with `toFiniteNumber(...)`, every `timestamptz` with `toIsoTimestamp(...)`, and every `bytea` HLL decoded into `Uint8Array` before cardinality estimation.

---

## 📝 API Contracts

### 1. New Endpoint: `GET /api/apm/rate-limits`

File: `packages/enterprise/src/modules/apm/api/rate-limits/route.ts`
- **`metadata`:** `{ GET: { requireAuth: true, requireFeatures: ['apm.view'], skipApmTracking: true } }`
- **Authorization:** `authorizeApmRequest(req, ctx?.auth)` — fail-closed `404` when `!OM_ENABLE_ENTERPRISE_MODULES || !OM_ENABLE_ENTERPRISE_MODULES_APM`, `isLiveInstallationSuperAdmin` live interactive human superadmin only (rejects API keys, portal users, impersonated sessions), `Cache-Control: private, no-store` (plus existing `/api/apm/` dispatcher backstop).
- **Query validation (Zod):**
  ```typescript
  export const rateLimitsQuerySchema = z.object({
    range: z.enum(['1h', '6h', '24h', '7d', '30d']).default('24h'),
    routeKey: z.string().trim().min(1).max(256).optional(),
    policyKey: z.string().trim().min(1).max(128).optional(),
    tenantId: z.string().uuid().optional(),
    source: z.enum(['store', 'admission', 'api_key_verify', 'http_fallback']).optional(),
  })
  ```
- **DI Cache:** Cache **unfiltered** requests (`!routeKey && !policyKey && !tenantId && !source`) via `runWithCacheTenant(null, ...)` with key `apm:v1:rate-limits:${dbKeyHash}:${range}:${collectionState}` (automatically whitelisted by `'apm:*'` in `UNSEALED_GLOBAL_CACHE_KEY_PATTERNS`), TTL `15_000 ms` (`1h`/`6h`), `60_000 ms` (`24h`+), `<= 5_000 ms` on cold-start/empty, tags `['apm:rate-limits']`, with post-read runtime `collectionEnabled` enforcement. Bypass DI cache for ad-hoc drill-filtered requests so arbitrary filter permutations cannot bloat the shared cache.
- **SQL statement budget:** Cache hit = `isLiveInstallationSuperAdmin` (`3–5` main-DB statements, `0` APM-DB statements); cache miss = same auth check + `<= 1` bounded read-only `tenants` name lookup (`SET LOCAL statement_timeout = 400ms`, `<= 200` IDs, immediate UUID fallback) + `<= 5` indexed external APM-DB queries (`series`, `topRoutes/topPolicies`, `topOffenders`, `byTenant`, `live5m + completeness`).
- **Response (`200 OK`):**
  ```typescript
  export type ApmRateLimitsResponse = {
    configured: boolean
    collectionEnabled: boolean
    /** Indicates whether `topOffenders` reflects all overruns (`'all'`) or only offenders whose primary route/policy/tenant matched active drill filters (`'primary_match_only'`). */
    offendersFilterScope: 'all' | 'primary_match_only'
    status: {
      level: 'normal' | 'elevated' | 'under_attack' | 'paused' | 'unconfigured'
      reasons: string[]
      patterns: ('single_source_burst' | 'distributed_attack' | 'auth_targeting' | 'store_degradation' | 'tenant_concentrated')[]
      recent5mRatePerMin: number
      baselineRatePerMin: number
      spikeMultiplier: number | null
    }
    kpis: {
      total429: number
      totalFailClosed503: number
      totalFailOpenDegraded: number
      overrunsPerMin: number
      estimatedDistinctClients: number
      affectedRoutesCount: number
      affectedTenantsCount: number
      peakBucketRatePerMin: number
    }
    series: Array<{
      bucketTs: string
      limited429: number
      failClosed503: number
      failOpenDegraded: number
      estimatedDistinctClients: number
    }>
    topRoutes: Array<{
      routeKey: string
      moduleId: string
      policyKey: string
      source: TelemetryRateLimitSource
      limited429: number
      failClosed503: number
      estimatedDistinctClients: number
      sharePct: number
    }>
    topPolicies: Array<{
      policyKey: string
      source: TelemetryRateLimitSource
      limited429: number
      failClosed503: number
      affectedRoutes: number
      sharePct: number
    }>
    /** Up to 25 top non-tail offenders plus the `'__tail__'` summary row when non-zero (approximate heavy-hitter summary with explicit `estError` upper bound; exact count conservation with `'__tail__'`). */
    topOffenders: Array<{
      clientHash: string
      clientKind: 'ip' | 'user' | 'api_key' | 'tenant' | 'fallback' | 'other'
      clientHint: string | null
      topRouteKey: string
      topPolicyKey: string
      tenantId: string
      tenantName: string | null
      orgId: string
      limited429: number
      failClosed503: number
      sharePct: number
      estError: number
    }>
    byTenant: {
      hidden: boolean
      items: Array<{
        tenantId: string
        tenantName: string | null
        orgId: string
        limited429: number
        failClosed503: number
        affectedRoutes: number
        estimatedDistinctClients: number
      }>
    }
    completeness: {
      hasOverflowOrShedding: boolean
      rlOverflowHits: number
      rlShedRows: number
      breakerOpenSeconds: number
    }
  }
  ```
- **Errors & OpenAPI:** Export full `openApi: OpenApiRouteDoc` documenting `200`, `400`, `401`, `403`, `404`, `503`. When `OM_APM_DATABASE_URL` is unset, returns `200` with `configured: false` and `status.level: 'unconfigured'`. When external APM DB is unreachable, returns `503` with credential-scrubbed error detail.

### 2. Additive Field on Existing `GET /api/apm/overview`

Add optional field `rateLimits` to `ApmOverviewResponse` (strictly additive; omitted or defaulted safely if migration `002` has not run yet on a rolling upgrade):
```typescript
rateLimits?: {
  level: 'normal' | 'elevated' | 'under_attack' | 'paused' | 'unconfigured'
  total429: number
  totalFailClosed503: number
  recent5mRatePerMin: number
  spikeMultiplier: number | null
  patterns: string[]
}
```

---

## 📝 UI/UX & Frontend Architecture Contract

**Route:** `Settings → System → Performance Monitoring` (`/backend/config/performance-monitoring`) — extends the existing server-rooted page (`page.tsx` remains a Server Component with `isLiveInstallationSuperAdmin`).

**Proposed Visual Mockups (illustrative proposals — not accepted prototypes):**
- Under-attack view (credential-stuffing & DDoS state): [`assets/enterprise-apm-rate-limit-overruns/mockup-01-rate-limits-under-attack.png`](assets/enterprise-apm-rate-limit-overruns/mockup-01-rate-limits-under-attack.png)
- Overview advisory strip & normal state: [`assets/enterprise-apm-rate-limit-overruns/mockup-02-overview-advisory-and-normal.png`](assets/enterprise-apm-rate-limit-overruns/mockup-02-overview-advisory-and-normal.png)

**Key Flows & Unique UI Elements (strictly `@open-mercato/ui` primitives + DS semantic tokens):**
1. **Top View Switcher (`ApmDashboardClient.tsx`):** `SegmentedControl` switching `Overview` (`?tab=overview`) vs `Rate Limits & Attacks` (`?tab=rate-limits`), showing a semantic `StatusBadge` indicator (`warning` / `error`) on the tab label when `overview.rateLimits?.level` is `elevated` or `under_attack`.
2. **Overview Security Advisory Strip (`ApmDashboardClient.tsx`):** Rendered only when `overview.rateLimits?.level` is `elevated` or `under_attack` — `<Alert status="warning" | "error">` displaying live overrun velocity, multiplier, and detected pattern with a `Button` (`variant="outline"`, `size="sm"`) jumping directly to `?tab=rate-limits`.
3. **Rate Limits & Attacks Tab (`ApmRateLimitsSection.tsx` + `ApmRateLimitTablesSection.tsx`, lazy-loaded only when tab is active):**
   - **Attack Status Hero Banner:** Semantic `status-error-*` (`Under Attack`), `status-warning-*` (`Elevated`), `status-success-*` (`Normal`), or `status-info-*` (`Paused`), displaying live 5m rate/min, baseline multiplier, pattern chips (`StatusBadge`), and active drill-down filter chips (`routeKey`, `policyKey`, `tenantId`, `source`) with a clear-filters button.
   - **6 `KpiCard`s** (`appearance="default"`, `text-card-foreground` scalar values, semantic `signal` badges, `value === null` fallback in `footer`): `Blocked (429)`, `Fail-Closed (503)`, `Current Rate (/min)`, `Est. Distinct Clients` (with HLL note in `footer`), `Affected Routes`, and `Affected Tenants` (or `Fail-Open Degraded` when `> 0`).
   - **High-Volume Protection Notice:** `<Alert status="information">` rendered only when `completeness.hasOverflowOrShedding` is true, showing exact `rlOverflowHits` / `rlShedRows` / `breakerOpenSeconds` counts.
   - **Overruns & Clients Timeline (`ComposedSeriesChart`):** Left Y-axis = `429 Blocked` (`'amber'` `area`) + `503 Fail-Closed` (`'rose'` `line`); Right Y-axis = `Est. Distinct Clients` (`'blue'` `line`) with minimum right-axis floor (`>= 10`) so small client counts stay readable alongside large 429 bursts.
   - **Three Diagnostic Tables (`<TopNTable bare />` inside single outer card frames — `om-ds/no-nested-frames`):**
     - **Top Offenders (Hashed Client Identifiers):** `Client Hash` (`font-mono text-xs` + `clientKind` badge), `Network / Class Hint` (`clientHint` when opted in, else `'—'` + `<HelpTip>` explaining raw IPs are never stored), `Top Route`, `Top Policy`, `Tenant / Org`, `429s`, `503s`, `Share %` (with `±err` muted note when Space-Saving `estError > 0`). When `offendersFilterScope === 'primary_match_only'`, shows a muted caption clarifying that rows reflect offenders whose primary hit matches the active filter.
     - **Affected Routes & Policies:** Sortable (`SegmentedControl`: `Total` | `503s` | `Clients`); clicking a row applies a `routeKey` / `policyKey` drill filter via `GET /api/apm/rate-limits`.
     - **Tenant & Organization Breakdown:** Auto-hidden when `byTenant.hidden === true` (single-tenant or `OM_APM_TENANT_ATTRIBUTION=off`); clicking a row filters by `tenantId`.
   - **Empty / Unconfigured / Error states:** Reuses `ApmSetupState` when `configured === false`, `<EmptyState>` when zero overruns occurred in the selected window, `<LoadingMessage label={t(...)} />`, and `<ErrorMessage>` with retry action.

### Frontend Architecture Contract

#### 1. Server/Client Boundary Map

| Route / surface | Server root | Client islands | Data owner | Notes |
|---|---|---|---|---|
| `/backend/config/performance-monitoring` | `backend/config/performance-monitoring/page.tsx` (existing) | Existing: `ApmDashboardClient`, `ApmChartsSection`, `ApmTablesSection`, `ApmSetupState`<br/>New (lazy): `ApmRateLimitsSection`, `ApmRateLimitTablesSection` | `GET /api/apm/overview` & `GET /api/apm/rate-limits` via `apiCall` | `page.tsx` remains a Server Component; rate-limit islands load only when `?tab=rate-limits` is active |

#### 2. `"use client"` Ledger

| File | Reason | Imported by | Heavy deps? | Cleanup / hydration risk | Alternative rejected |
|---|---|---|---|---|---|
| `components/ApmDashboardClient.tsx` (modified) | Tab state (`?tab=overview\|rate-limits`), range selector, advisory banner jump button | `page.tsx` | None (dynamically loads `ApmChartsSection` & `ApmRateLimitsSection`) | `AbortController` cleanup; keeps `<= 300 LOC` by extracting tab panels | Separate page route duplicating range header and setup/error chrome |
| `components/ApmRateLimitsSection.tsx` (new) | Drill-filter state, `apiCall` fetch lifecycle for `/api/apm/rate-limits`, attack hero banner, 6 `KpiCard`s, and `ComposedSeriesChart` timeline (`next/dynamic` `ssr: false`) | `ApmDashboardClient` (lazy) | Recharts encapsulated inside `@open-mercato/ui/backend/charts` (zero direct `recharts` import in `@open-mercato/enterprise`) | `AbortController` cleanup on filter/range change/unmount; `ssr: false` prevents chart hydration mismatch | Eagerly loading rate-limit view on Overview tab |
| `components/ApmRateLimitTablesSection.tsx` (new) | Client sort toggle (`SegmentedControl`), interactive row-click filter callbacks, `<TopNTable bare />` in single outer card frames | `ApmRateLimitsSection` | None (`TopNTable`, `SegmentedControl`, `StatusBadge`, `HelpTip`) | Pure derived state; zero timers/listeners | Merging tables into `ApmRateLimitsSection` (would exceed 300 LOC) |

#### 3. Client Blob Guardrail
- Both new client islands are budgeted at **`<= 300 LOC`** each; `ApmDashboardClient.tsx` stays **`<= 300 LOC`** (shared rate-limit status/pattern formatters live in pure non-client `components/apmRateLimitFormatters.ts`).
- `ApmRateLimitsSection` loads via `next/dynamic(..., { ssr: false, loading: () => <ApmRateLimitsLoading /> })` so Recharts and rate-limit UI code add **0 KB** to the initial Overview tab bundle.

#### 4. Budgets

| Budget | Default target | Spec value |
|---|---|---|
| Generated backend page-root `"use client"` | 0 new unallowlisted | **0** (`page.tsx` remains Server Component) |
| Touched client page/root files over 300 LOC | 0 unless justified | **0** (`ApmDashboardClient`, `ApmRateLimitsSection`, `ApmRateLimitTablesSection` each `<= 300 LOC`) |
| Heavy browser libraries at page/provider root | 0 | **0** (Recharts remains encapsulated in `@open-mercato/ui/backend/charts` and lazy-loaded) |
| Per-route hydration smoke test | required for changed interactive route | **Required** (`TC-APM-003` Playwright route load + tab switch + drill filter + zero hydration/console errors) |
| Performance evidence | static check + runtime/build/bundle/RSS signal | `yarn check:client-boundaries:fail` + scoped `eslint.ds.config.mjs` + `yarn lint:ds` + Jest soak/overhead test (100k `429` flood asserting `<= 1.5 MB` RAM and `<= 162` rows/min) |

#### 5. Provider / Bootstrap Scope

| Provider/bootstrap | Global? | Scope | Why | Exit criteria to narrow |
|---|---|---|---|---|
| `packages/enterprise/src/modules/apm/bootstrap.ts` (modified) | Server-only (opt-in) | Next.js Node server & worker processes when APM enabled | Registers `registerTelemetryRateLimitObserver` alongside existing HTTP/metric/job observers inside `startApmRuntime()` | Already opt-in, server-only, zero client bootstrap footprint |

#### 6. Test and Evidence Plan
- Self-contained Playwright integration spec `packages/enterprise/src/modules/apm/__integration__/TC-APM-003.spec.ts` (gated by existing `meta.ts`: `dependsOnModules: ['apm', 'auth']`, `requiredEnvVars: ['OM_ENABLE_ENTERPRISE_MODULES', 'OM_ENABLE_ENTERPRISE_MODULES_APM']`).
- Static gates: `yarn check:client-boundaries:fail`, `node --require ./scripts/typescript-js-require-hook.cjs node_modules/eslint/bin/eslint.js --config eslint.ds.config.mjs packages/enterprise/src/modules/apm` + `yarn lint:ds`, `yarn i18n:check` + zero-finding `yarn i18n:check-hardcoded`.
- Runtime scalability gate: Jest soak test feeding `100,000` synthetic `429` events across `50,000` spoofed IPs + `1` heavy-hitter IP in a single minute, asserting: `0` DB calls during event ingestion, `<= 1.5 MB` estimated RAM, `<= 162` rows emitted in `ApmWindowPayload`, heavy-hitter preserved at rank `#1`, and `0` raw IPs anywhere in serialized rows.

---

## 📝 Internationalization (i18n) & Configuration

- **i18n:** Extend `packages/enterprise/src/modules/apm/i18n/{en,de,es,pl,ko}.json` with all new tab labels, attack status labels, pattern chips, KPI titles/footers, chart labels, table columns, privacy `<HelpTip>` copy, shedding banner, and empty states. Zero new ACL feature strings needed (reuses `apm.view`). Verify with `yarn i18n:check` and zero-finding `yarn i18n:check-hardcoded`.
- **Configuration (all optional with safe defaults; add commented defaults to `apps/mercato/.env.example` and mirror via `yarn template:sync:fix`):**

| Environment Variable | Default | Bounds / Description |
|---|---|---|
| `OM_APM_RL_ENABLED` | `true` *(when APM enabled)* | Independent kill switch for rate-limit overrun collection without pausing HTTP/runtime APM |
| `OM_APM_RL_OFFENDERS_ENABLED` | `true` | Optional opt-out (`false`) disabling offender hash rows while keeping route/policy/HLL aggregates |
| `OM_APM_RL_HASH_KEY` | Explicit `OM_RATE_LIMIT_DIGEST_KEY` or random 256-bit `apm_rl_salt` | Dedicated HMAC-SHA256 secret for `client_hash` (never static/public; never logged) |
| `OM_APM_RL_SALT_ROTATION_DAYS` | `30` | Clamped `1..365` — automatic rotation cadence for `apm_rl_salt` when no explicit `OM_APM_RL_HASH_KEY` is set |
| `OM_APM_RL_CLIENT_HINT` | `off` | `off` (`NULL` for IPs, default) \| `masked` (opt-in `/24` IPv4, `/48` IPv6) |
| `OM_APM_RL_MAX_BUCKETS` | `128` | Clamped `16..512` — max route×policy×scope buckets per pod per minute before `__other__` |
| `OM_APM_RL_TOP_OFFENDERS` | `32` | Clamped `10..64` — Top-K offenders flushed per pod per minute (Space-Saving keeps `S = 4K` slots: `128` at default `K = 32`, max `256` at `K = 64`; flush-time HMAC runs only on the `<= K` survivors) |
| `OM_APM_RL_MAX_ROWS_PER_FLUSH` | `200` | Clamped `32..600` — hard ceiling on total rate-limit rows per pod per minute flush |
| `OM_APM_RL_OFFENDER_RETENTION_DAYS` | `7` | Clamped `1..30` — retention days for `apm_rl_offenders_5m` (shorter privacy-minimizing default) |
| `OM_APM_RL_ELEVATED_PER_MIN` | `20` | Clamped `1..100000` — trailing 5m rate/min triggering `elevated` |
| `OM_APM_RL_ATTACK_PER_MIN` | `100` | Clamped `5..1000000` — trailing 5m rate/min triggering `under_attack` |
| `OM_APM_RL_AUTH_ATTACK_PER_MIN` | `30` | Clamped `5..100000` — trailing 5m auth-policy rate/min triggering `under_attack` |
| `OM_APM_RL_SPIKE_MULTIPLIER` | `5` | Clamped `1.5..100` — trailing 5m vs baseline multiplier required for volume-based `under_attack` |
| `OM_APM_RL_CRITICAL_503_COUNT` | `5` | Clamped `1..10000` — trailing 5m fail-closed `503` count triggering `under_attack` + main APM Critical |

---

## 📝 Edge Cases & Failure Scenarios

1. **Sustained 100k req/s spoofed-IP DDoS storm:**
   - *Behavior:* Zero DB queries and zero HMAC-SHA256 calls on the `429` path; HLL updates on 100% of events via fast keyed `SipHash-2-4` (~30 ns); 100% of `429`/`503` events enter the `O(1)` Space-Saving Stream-Summary (`S = 4K = 128` slots) with zero admission budget drops, so even a dominant attacker arriving after 50,000 spoofed IPs is retained at rank `#1`; at 60 s rotation, `HMAC-SHA256` runs ONLY on the `<= K` (`<= 32`) survivors (`<= 0.05 ms` total crypto CPU), remaining `S - K` slots fold into `'__tail__'` with exact count conservation, flush writes at most `162` rows/pod/min, and `_1m → _5m` / `_1m → _1h` rollups independently cap offenders at Top 100 + conserved `'__tail__'`.
   - *User sees:* `Under Attack` banner with `Distributed attack` chip, exact route/policy totals, unbiased HLL distinct-client estimate, top heavy-hitters with explicit `estError` bounds, and an info banner if bucket overflow or DB shedding occurred.
2. **External APM PostgreSQL slow or unreachable during attack:**
   - *Behavior:* At `lastFlushDurationMs >= 1 500 ms` or `>= 2` buffered windows, `ApmFlusher` sheds offender rows first (`rl_shed_rows`); after `3` consecutive `3 000 ms` failures/timeouts, circuit breaker opens (`30..300 s` backoff). Zero impact on HTTP request latency or main app PostgreSQL.
   - *User sees:* `GET /api/apm/rate-limits` returns `503` with sanitized error detail (or cached response while TTL holds) and shows the completeness shedding/breaker banner once recovered.
3. **Rate-limit backing store outage (Redis / ElastiCache / Upstash unreachable) causing fail-closed `503`s:**
   - *Behavior:* `checkRateLimit(..., { failClosed: true })` and `evaluateRateLimitAdmissionGuard()` emit `outcome: 'fail_closed_503'`. `rateLimitHealth.ts` sets `status.level = 'under_attack'` with `store_degradation` pattern AND elevates main APM `health.status` to `critical` (`rate_limit_store_fail_closed_503`).
   - *User sees:* Red status on both Overview and Rate Limits & Attacks tabs clearly pointing to rate-limit store unavailability (`503`) rather than normal `429` shedding.
4. **Reverse proxy misconfiguration (`RATE_LIMIT_TRUST_PROXY_DEPTH=0` in prod):**
   - *Behavior:* `getClientIp()` returns `null`; callers fall back to `global` / `RATE_LIMIT_FALLBACK_KEY` or `actor:<tenant>:<user>`. Aggregator classifies these as `clientKind: 'fallback'` (`clientHint: 'anonymous:fallback'`) or `'user'`, never crashing and never inventing fake IPs.
5. **Rolling upgrade where web pods run new API code before migration `002` completes:**
   - *Behavior:* `GET /api/apm/overview` catches `42P01` (`undefined_table`) on the optional `rateLimits` summary query and returns `rateLimits: undefined` so existing Overview charts never break during rolling deploys; `GET /api/apm/rate-limits` surfaces a clean migration-pending setup/info message.
6. **Single-tenant installation or `OM_APM_TENANT_ATTRIBUTION=off`:**
   - *Behavior:* Aggregator folds tenant/org IDs to `'__unscoped__'` when `OM_APM_TENANT_ATTRIBUTION=off`; `byTenant.hidden = true` on single-tenant installs (matching `tenantHealth.hidden`).
7. **Concurrent requests on the same route (AsyncLocalStorage isolation):**
   - *Behavior:* `getRequestScopeSlot` is scoped per `runInOwnedRequestScope` `RequestDisposals` instance (`WeakMap`), so concurrent requests never cross-contaminate `route`, `tenantId`, `organizationId`, or `rateLimitObserved`.

---

## 📝 Migration & Backward Compatibility

Reviewed against [`BACKWARD_COMPATIBILITY.md`](../../../BACKWARD_COMPATIBILITY.md):
- **§2 Types & Interfaces (STABLE) / §3 Function Signatures (STABLE):**
  - `@open-mercato/shared/lib/telemetry/runtime`: strictly additive exports (`TelemetryRateLimitEvent`, `TelemetryRateLimitObserver`, `registerTelemetryRateLimitObserver`, `hasTelemetryRateLimitObserver`, `recordTelemetryRateLimitEvent`). Zero existing exports modified or narrowed.
  - `CheckRateLimitOptions` (`@open-mercato/shared/lib/ratelimit/helpers`): optional additive `telemetryContext?` field only; `checkRateLimit(...)` parameter order and return type (`Promise<NextResponse | null>`) unchanged.
  - `RateLimiterService` (`@open-mercato/shared/lib/ratelimit/service`): strictly additive readonly property `strategyLabel: string`.
  - `GET /api/apm/overview` (`ApmOverviewResponse`): strictly additive optional `rateLimits?` summary field.
- **§8 Database Schema:**
  - **Main app DB:** Zero migrations, zero entities.
  - **External APM DB:** Strictly additive migration `002_rate_limit_overruns.ts` (new tables + `ADD COLUMN IF NOT EXISTS ... NOT NULL DEFAULT 0` on `apm_completeness_{1m,1h}`), applied automatically via non-blocking `pg_try_advisory_lock` or `yarn mercato apm migrate`. Rollback: set `OM_APM_RL_ENABLED=false` (immediately stops collection and writes without schema rollback; tables can be dropped offline if desired).
- **Upgrade notes:** Ship `upgrade-notes/unreleased/2026-12-22-enterprise-apm-rate-limit-overruns.md` documenting the new tab, optional env knobs, and automatic external-DB migration `002`.

---

## 📝 Risks & Impact Review

### Risk Register

#### 1. PostgreSQL Write Amplification During DDoS / Credential-Stuffing Storm
- **Scenario**: An attacker generates 50k–200k `429`/s across tens of thousands of rotating IPs, attempting to exhaust DB connections, WAL, or disk.
- **Severity**: Critical
- **Affected area**: `lib/rateLimitCollector.ts`, `lib/flusher.ts`, `lib/storage/postgres.ts`, external APM PostgreSQL, main PostgreSQL
- **Mitigation**: Zero DB/network calls on the `429` hot path; zero tables/writes in main app PostgreSQL (enforced by Guard L1/L2); in-process bounded maps (`<= 128` buckets) + Space-Saving Top-K (`<= 32` offenders flushed/pod/min) + hard `OM_APM_RL_MAX_ROWS_PER_FLUSH` cap; adaptive priority shedding dropping offender rows first when flush latency `>= 1 500 ms`; rollup-time `ROW_NUMBER() <= 100` cap; fail-open circuit breaker (`3 000 ms` timeout, `30..300 s` backoff); daily partition `DROP` (no `VACUUM` bloat).
- **Residual risk**: Low (under extreme multi-pod fleet sizes > 100 pods, operators can lower `OM_APM_RL_TOP_OFFENDERS` / `OM_APM_RL_MAX_BUCKETS` via `.env`).

#### 2. PII Leakage or Hash Reversal of Client IPs, Emails, or API Keys in External APM DB
- **Scenario**: A custom route passes a raw email, IP address, or bearer token as `key` to `checkRateLimit()`, or an adversary attempts to brute-force IPv4 hashes inside a `/24` subnet.
- **Severity**: High
- **Affected area**: `lib/rateLimitCollector.ts`, `lib/storage/migrations/002_rate_limit_overruns.ts`, `api/rate-limits/route.ts`
- **Mitigation**: `classifyAndHashClientKey()` forbids static fallback keys (requiring `OM_APM_RL_HASH_KEY`, explicit `OM_RATE_LIMIT_DIGEST_KEY`, or a persisted random 256-bit `apm_rl_salt` with auto-rotation), defaults `OM_APM_RL_CLIENT_HINT=off` (`NULL` for IPs), uses IPv6-safe `net.isIP()` parsing after stripping trailing 64-hex compound suffixes, never echoes substrings of unrecognized keys, discloses pseudonymized network telemetry in `privacy.ts`, supports `OM_APM_RL_OFFENDERS_ENABLED=false` opt-out, and is verified by unit tests asserting zero raw IPs, emails, or tokens in serialized DB payloads and API JSON.
- **Residual risk**: Low (operators opting into `OM_APM_RL_CLIENT_HINT=masked` should set a dedicated `OM_APM_RL_HASH_KEY` and document the external APM DB in their privacy/retention schedule).

#### 3. Hot-Path Pod CPU or RAM Exhaustion Under Rotating-IP Botnet
- **Scenario**: A distributed botnet hits a single web pod with 50,000+ unique IPs per minute, stressing CPU or heap allocation, or sending 50,000 throwaway IPs before a dominant heavy hitter arrives.
- **Severity**: High
- **Affected area**: `lib/rateLimitCollector.ts`, web pod event loop & heap
- **Mitigation**: Fast keyed `SipHash-2-4` (~30 ns) keeps HLL 100% unsampled at negligible CPU; length-capped normalization (`> 256` chars folded via `SipHash-2-4-128`) + `O(1)` Space-Saving Stream-Summary (`S = 4K = 128` slots, `< 200 KB` typical, `<= 1.5 MB` worst-case) admits 100% of `429`/`503` events with zero hot-path crypto; `HMAC-SHA256` runs ONLY at 60 s window flush on the `<= K` (`<= 32`) survivors (`<= 0.05 ms/min`); mandatory ordered Jest soak test verifies `<= 1.5 MB` RAM, `<= K` HMAC calls, and late-arriving heavy-hitter retention after 50k distinct spoofed IPs.
- **Residual risk**: Low.

#### 4. Unauthorized Exposure of Cross-Tenant Attack Telemetry
- **Scenario**: A tenant admin, API key, or impersonated session queries `GET /api/apm/rate-limits` to observe another tenant's traffic or attack patterns.
- **Severity**: High
- **Affected area**: `api/rate-limits/route.ts`, `lib/authorization.ts`
- **Mitigation**: Reuses `authorizeApmRequest(req, ctx?.auth)` enforcing fail-closed `404` when Enterprise/APM flags are off, `isLiveInstallationSuperAdmin` live interactive-human check (`apm.view`), and `Cache-Control: private, no-store` (+ dispatcher backstop).
- **Residual risk**: Low.

#### 5. Space-Saving Slot Poisoning / Eviction Under Distributed Flood
- **Scenario**: Attacker floods 50,000 random spoofed IPs first to poison fixed slots before launching a heavy-hitter burst, or spreads a steady attack across 5-minute slices to sit at rank `#101` in every 5-minute bucket.
- **Severity**: Medium
- **Affected area**: `lib/rateLimitCollector.ts`, `lib/storage/postgres.ts`
- **Mitigation**: In-process Space-Saving (`S = 4K = 128` tracked slots for `K = 32` flushed, zero admission drops) mathematically guarantees any client exceeding `1/S` (`> 0.78%`) share stays in the sketch regardless of arrival order and any heavy hitter exceeding `1/K + 1/S` (`> 3.91%`) appears in Top `K` with explicit `est_error <= floor(N / S)`; in PostgreSQL, `apm_rl_offenders_1h` rolls directly from `apm_rl_offenders_1m` (never from Top-100-pruned `_5m`) so persistent hourly heavy hitters absent from every 5-minute Top-100 still surface at rank `#1` in `_1h`.
- **Residual risk**: Low.

---

## 📋 Phasing

- **Phase 1 (OSS PR — independently shippable):** Minimal OSS rate-limit observer seam in `@open-mercato/shared` and `@open-mercato/core` (`telemetry/runtime.ts`, `ratelimit/{telemetryContext,helpers,admission,service}.ts`, `core/api/dispatcher.ts`) + characterization & unit tests. Zero Enterprise imports; zero behavior change when unregistered.
- **Phase 2 (Enterprise PR — depends on Phase 1 & PR `#13489`):** External APM DB migration `002_rate_limit_overruns.ts`, `lib/hll.ts`, `lib/rateLimitCollector.ts` (Space-Saving + HLL + zero-PII classifier), `ApmFlusher` priority load-shedding, `PostgresApmStorage` rollups/pruning, `bootstrap.ts` observer wiring, and 100k-event DDoS soak + live-Postgres tests.
- **Phase 3 (Enterprise PR — depends on Phase 2):** `lib/rateLimitHealth.ts`, `GET /api/apm/rate-limits`, additive `rateLimits` summary on `GET /api/apm/overview`, Overview advisory banner, lazy `Rate Limits & Attacks` UI tab (`ApmRateLimitsSection`, `ApmRateLimitTablesSection`, `apmRateLimitFormatters`), 5-locale i18n, `.env.example` mirror, upgrade note, and Playwright integration tests (`TC-APM-003`).
- **Phase 4 (Verification & Delta Archive):** Full scalability soak benchmark + static DS/client-boundary/i18n gates + archive Delta into `.ai/specs/capabilities/oss-telemetry-ratelimit-seams.md` and `.ai/specs/enterprise/capabilities/enterprise-apm-rate-limit-overruns.md`.

---

## 📋 Implementation Plan

### Phase 1: OSS Rate-Limit Observer Seam (Shipped in Separate OSS PR)
1. **Characterize existing dispatcher & rate-limit telemetry behavior:** Add characterization assertions in `apps/mercato/src/__tests__/api-telemetry.test.ts` pinning current `recordTelemetryHttpDuration` behavior on `429` and `503` responses (and zero extra calls when no observer is registered); run green and commit alone before modifying dispatcher code.
2. **Add browser-safe rate-limit observer seam to `packages/shared/src/lib/telemetry/runtime.ts`:** Export `TelemetryRateLimitOutcome`, `TelemetryRateLimitSource`, `TelemetryRateLimitEvent`, `TelemetryRateLimitObserver`, `registerTelemetryRateLimitObserver`, `hasTelemetryRateLimitObserver`, `recordTelemetryRateLimitEvent` (with closed-enum `om.ratelimit.overruns{outcome, source}` OTel counter + isolated observer `try/catch` exempt from `reportTelemetryError`), and extend `resetTelemetryObserversForTests()`. Verify zero `node:*` imports.
3. **Add server-only request telemetry context bridge & wire emitters:**
   - Create `packages/shared/src/lib/ratelimit/telemetryContext.ts` backed by `getRequestScopeSlot`.
   - Expose readonly `strategyLabel` on `RateLimiterService` (`packages/shared/src/lib/ratelimit/service.ts`) and wrap built-in Redis `insuranceLimiter.consume` (plus external-store `consumeWithLocalInsurance` fallback) to emit `fail_open_degraded` (honoring `!ctx?.skipApm`, without setting `ctx.rateLimitObserved`).
   - Emit `recordTelemetryRateLimitEvent` from `checkRateLimit()` (`packages/shared/src/lib/ratelimit/helpers.ts`, adding optional `telemetryContext?` to `CheckRateLimitOptions`) on `limited_429`, `fail_closed_503`, and `fail_open_degraded`, marking `ctx.rateLimitObserved = true` only on `limited_429`.
   - Emit `recordTelemetryRateLimitEvent` from `evaluateRateLimitAdmissionGuard()` (`packages/shared/src/lib/ratelimit/admission.ts`) on `limited` (`429`, marking `ctx.rateLimitObserved = true`) and `unavailable` (`fail_closed_503` / `fail_open_degraded`).
   - Update `packages/core/src/api/dispatcher.ts` to populate `RateLimitRequestTelemetryContext` inside `runInOwnedRequestScope` when `hasTelemetryRateLimitObserver()` is true, emit on API-key verification throttle `429` and admission init `503`, and emit a single deduplicated `http_fallback` event when a non-skipped request exits with `429` without `rateLimitObserved === true`.
4. **Update dispatcher test mocks & add unit tests:** Update `apps/mercato` + mirrored `packages/create-app/template` mocks (`yarn template:sync:fix`), update the Phase 1 Step 1 characterization test in `apps/mercato/src/__tests__/api-telemetry.test.ts`, add `packages/shared/src/lib/ratelimit/__tests__/telemetry-observer.test.ts` (covering `checkRateLimit`, `admission`, closed-enum OTel labels with zero IP/tenant/route leakage, throwing observer isolation, and AsyncLocalStorage concurrency), and document the seam in `packages/shared/AGENTS.md`.

### Phase 2: Enterprise Bounded Pre-Aggregator, External-PG Migration `002` & Shedding
1. **Extend APM config (`packages/enterprise/src/modules/apm/lib/config.ts`):** Add bounded env parsers for all `OM_APM_RL_*` knobs (`rlEnabled`, `rlOffendersEnabled`, `rlHashKey`, `rlSaltRotationDays`, `rlClientHint` defaulting `'off'`, `rlMaxBuckets`, `rlTopOffenders`, `rlMaxRowsPerFlush`, `rlOffenderRetentionDays`, attack/spike thresholds).
2. **Implement 64-byte HLL & Space-Saving pre-aggregator (`lib/hll.ts`, `lib/rateLimitCollector.ts`):**
   - Implement `Hll64` (`addFastHash64`, `merge`, `estimate`, `toBuffer`, `fromBuffer`) with LinearCounting small-range correction and fast keyed `SipHash-2-4` 64-bit hashing (~30 ns/event, never sampled).
   - Implement `normalizeClientKey()` + flush-time `hashSurvivingOffender()` (length-guard folding `> 256`-char keys via keyed `SipHash-2-4-128`, IPv6-safe compound suffix stripping + `net.isIP()` IPv4/IPv6 normalization, secret-only HMAC-SHA256 `16`-hex prefix with zero static fallback computed ONLY at rotation for the `<= K` survivors, `clientKind`, opt-in `clientHint` defaulting `null`, UUID sanitization for `tenantId`/`orgId`).
   - Implement `RateLimitOverrunAggregator` (double-buffered `1m` windows synchronized with `ApmCollector.rotate()`, snapshotting `windowSecret` + 128-bit SipHash subkey `SHA-256(windowSecret).subarray(0, 16)` once per window, `128`-bucket cap with `'__other__'` overflow, `O(1)` Stream-Summary Space-Saving `S = 4K` (`128` at default `K = 32`) admitting 100% of `429`/`503` events with outcome-preserving eviction → flush Top `K` + exact-conserved `'__tail__'`, `rlMaxRowsPerFlush` enforcement).
   - Wire `ApmCollector.recordRateLimit(event)` and register `registerTelemetryRateLimitObserver` inside `bootstrap.ts` (`startApmRuntime()`), loading/initializing `apm_rl_salt` when no explicit env secret is set, refreshing `apm_rl_salt` on every pod outside the advisory lock on each 5-minute maintenance tick and on first successful DB recovery after boot fallback, and disposing cleanly in `stop()`.
3. **Implement migration `002_rate_limit_overruns.ts` & storage rollups (`lib/storage/`):**
   - Create `lib/storage/migrations/002_rate_limit_overruns.ts` (`apm_rl_salt`, `apm_rl_rollup_state`, `apm_merge_hll(bytea)`, `apm_rl_buckets_{1m,5m,1h}`, `apm_rl_offenders_{1m,5m,1h}` with `top_source`, 2 additive completeness columns `rl_overflow_hits`/`rl_shed_rows`) and register in `migrations/index.ts`.
   - Extend `ApmWindowPayload` (`rlBuckets`, `rlOffenders`), `ApmCompletenessInput` (`rlOverflowHits`, `rlShedRows`), `ApmFlusher` priority shedding (`Pressure Level 1/2`), and `PostgresApmStorage` (`writeWindow`, `ensureOrRotateRateLimitSalt`, `readRateLimitSalt`, `PARTITIONED_TABLES`, exact associative UTC-snapped `apm_rl_buckets_1m → _5m` (60 s) → `_1h` (5 min cadence) with `apm_merge_hll`, independent single-stage `apm_rl_offenders_1m → _5m` (60 s) and complete-hour `apm_rl_offenders_1m → _1h` (5 min cadence, `[floorUtc1h(now - 3h), floorUtc1h(now - 5m))`, atomically updating `apm_rl_rollup_state.offenders_1h_through`) with pre-ranked `client_hash <> '__tail__'` Top-100 upsert + exact `'__tail__'` conservation + targeted stale-rank prune, plus watermark-split read queries for `getRateLimitsData` and `getRateLimitsOverviewSummary`).
4. **Add unit, soak, and live-Postgres tests:**
   - `packages/enterprise/src/modules/apm/__tests__/rate-limit-collector-soak.test.ts`:
     - **Ordered adversarial soak case:** ingest `50,000` distinct spoofed IPs **first** (`1` hit each), and **only after** those `50,000` arrivals ingest `10,000` hits from a single late-arriving dominant attacker (not interleaved from the start!), asserting: `0` DB calls and `0` HMAC calls during hot-path ingestion, `<= K` (`<= 32`) HMAC-SHA256 calls total at rotation, `<= 1.5 MB` RAM (`< 250 KB` typical), `<= 162` rows flushed, late-arriving heavy hitter retained at **rank `#1`** with `est_error <= floor(N / S)`, exact `429`/`503` count conservation (`SUM(Top K) + __tail__ === N`), and `0` raw IP/email/key strings in output.
     - Additional assertions: `100,000`-event sustained burst, unsampled HLL accuracy (`1` IP vs `5,000` IPs vs `50,000` IPs), window-scoped secret snapshot stability (no mid-minute key skew), IPv6 compound-key parsing (`2001:db8::1:<64-hex>`), `> 256`-char opaque key length guard, `fail_open_degraded` excluded from offenders, and zero static-key fallback.
   - Extend `storage-unit.test.ts` and `storage-postgres.live.test.ts`: migration `002` idempotency, `apm_rl_salt` atomic init/rotation & follower refresh, `apm_merge_hll` multi-pod merge, exact associative `apm_rl_buckets_1m → _5m → _1h` rollups, **hourly persistent heavy-hitter regression** (seeding 60 minutes of `apm_rl_offenders_1m` where a persistent client has `20` hits/min = `100` hits per 5m slice = `1,200` hits/hour while `100` distinct one-slice clients per 5m slice get `101` hits each, asserting the persistent client is **absent from every 5-minute Top-100** in `apm_rl_offenders_5m`, is **rank `#1` with `1,200` hits** in `apm_rl_offenders_1h`, and exact `429`/`503` count + `'__tail__'` conservation holds in both `_5m` and `_1h`), **mid-hour (`14:37 UTC`) and top-of-hour (`14:03 UTC`) disjoint `_1h` + `_1m` offender query assertions** (proving zero double-counting and zero minute gaps across `offenders_1h_through`), targeted stale-rank prune, partition pruning, and `ApmFlusher` priority load-shedding under slow DB simulation.

### Phase 3: Attack Detection Service, Superadmin API & Settings UI Tab
1. **Implement attack/spike evaluator & service (`lib/rateLimitHealth.ts`, `lib/rateLimitService.ts`):**
   - Evaluate `normal | elevated | under_attack | paused | unconfigured`, `spikeMultiplier`, and all 5 attack patterns from `_1m` live tail + baseline; integrate `fail_closed_503` / `fail_open_degraded` reasons into `lib/health.ts`.
   - Implement `getApmRateLimits(...)` with `runWithCacheTenant(null, ...)` DI cache, post-read `collectionEnabled` enforcement, `_1m` cold-start fallback, bounded `400 ms` `SET LOCAL statement_timeout` tenant-name lookup with UUID fallback, and `42P01` rolling-upgrade resilience on `getApmOverview(...)`'s optional `rateLimits` summary.
2. **Implement `GET /api/apm/rate-limits` (`api/rate-limits/route.ts`):** Zod validation, `authorizeApmRequest`, `openApi`, `skipApmTracking: true`, `private, no-store`, and sanitized `503` error envelope. Extend `api-and-health.test.ts` with route authz (`401`/`403`/`404`), Zod (`400`), warm-cache pause, driver string/`bigint` normalization, and zero-PII assertions.
3. **Build lazy UI tab & Overview advisory strip (`components/`):**
   - Add pure `components/apmRateLimitFormatters.ts`.
   - Create lazy-loaded `components/ApmRateLimitsSection.tsx` (`<= 300 LOC`) and `components/ApmRateLimitTablesSection.tsx` (`<= 300 LOC`).
   - Update `components/ApmDashboardClient.tsx` (`<= 300 LOC`) with `Overview` \| `Rate Limits & Attacks` `SegmentedControl` synced to `?tab=rate-limits`, tab alert indicator, and Overview advisory `<Alert>` strip.
   - Add translations to `packages/enterprise/src/modules/apm/i18n/{en,de,es,pl,ko}.json`, update `apps/mercato/.env.example` + `packages/create-app/template/.env.example`, and create `upgrade-notes/unreleased/2026-12-22-enterprise-apm-rate-limit-overruns.md`.
4. **Add Playwright integration spec (`packages/enterprise/src/modules/apm/__integration__/TC-APM-003.spec.ts`):** Verify API & UI flows end-to-end (see Integration Test Coverage table below).

### Phase 4: Verification Gates & Archive Delta
1. Run static & unit verification: `yarn build:packages`, `yarn generate`, `yarn typecheck`, `yarn check:client-boundaries:fail`, scoped `eslint.ds.config.mjs` + `yarn lint:ds`, `yarn i18n:check` + zero-finding `yarn i18n:check-hardcoded`, and all Jest unit/soak/Postgres tests.
2. Run Playwright integration tests (`TC-APM-001`, `TC-APM-002`, `TC-APM-003`) against an isolated test APM database.
3. **Archive Delta:** On merge of Phase 1, write `.ai/specs/capabilities/oss-telemetry-ratelimit-seams.md`; on merge of Phase 3, write `.ai/specs/enterprise/capabilities/enterprise-apm-rate-limit-overruns.md` matching the Delta requirements above.

### Integration Test Coverage

Per `.ai/qa/AGENTS.md`, all integration specs are self-contained (provisioning and dropping their own isolated external APM test database in setup/teardown, never targeting the main app DB and never relying on seeded data):

| Path / Surface | Harness | Test Case | Asserts |
|---|---|---|---|
| `checkRateLimit` / `admission` / `dispatcher` OSS seam | Jest (`apps/mercato/src/__tests__/api-telemetry.test.ts`, `packages/shared/src/lib/ratelimit/__tests__/telemetry-observer.test.ts`) | Phase 1 | Single event per `429`/`503` (zero duplicate `http_fallback`), canonical `route` + `tenantId`/`orgId` from request-scope slot, closed-enum OTel counter (zero PII/tenant labels), throwing observer isolated |
| 100k-event DDoS soak & priority shedding | Jest (`packages/enterprise/src/modules/apm/__tests__/rate-limit-collector-soak.test.ts`) | Phase 2 | `0` DB & `0` HMAC calls on hot path, `<= K` flush-time HMAC calls, `<= 1.5 MB` RAM, `<= 162` rows/min flushed, ordered adversarial soak (50k spoofed IPs **first**, then dominant heavy hitter retained at `#1`), exact `429`/`503` + `'__tail__'` conservation, priority shedding under slow DB, zero raw IP/email leakage |
| External PG migration `002`, `apm_merge_hll`, direct `_1m → _1h` offender rollup & pruning | Jest live PG (`packages/enterprise/src/modules/apm/__tests__/storage-postgres.live.test.ts`) | Phase 2 | Idempotent migration `002`, multi-pod HLL merge, associative bucket `_1m → _5m → _1h` rollups, persistent hourly heavy-hitter absent from every 5m Top-100 yet rank `#1` in `apm_rl_offenders_1h`, mid-hour (`14:37`) & top-of-hour (`14:03`) disjoint `_1h`+`_1m` seam queries (zero double-counting / zero gaps), exact `__tail__`/count conservation in `_5m` and `_1h`, daily partition `DROP` |
| `GET /api/apm/rate-limits` & `GET /api/apm/overview` | Playwright (`packages/enterprise/src/modules/apm/__integration__/TC-APM-003.spec.ts`) | Phase 3 | Superadmin `200` with `under_attack` + `elevated` + `normal` + `paused` states, drill filters (`routeKey`, `policyKey`, `tenantId`, `source`), Zod `400`, non-superadmin `createMinimalRoleUser` `403`, API-key `403`, `Cache-Control: private, no-store`, disabled-flag `404` (via `startIsolatedAppInstance`), zero raw IPs in payload |
| `/backend/config/performance-monitoring?tab=rate-limits` | Playwright (`packages/enterprise/src/modules/apm/__integration__/TC-APM-003.spec.ts`) | Phase 3 | Hydration smoke (zero console/hydration errors), Overview advisory strip jump to tab, Attack Hero banner + pattern chips + 6 KPI cards + timeline chart + Top Offenders / Affected Routes / Tenant tables, row-click drill filtering + clear filters, shedding notice visibility |

### File Manifest

| File | Action | Phase | Purpose |
|---|---|---|---|
| `packages/shared/src/lib/telemetry/runtime.ts` | Modify | 1 | Browser-safe single-slot rate-limit observer seam + closed-enum `om.ratelimit.overruns` counter |
| `packages/shared/src/lib/ratelimit/telemetryContext.ts` | Create | 1 | Server-only `getRequestScopeSlot` request telemetry context bridge |
| `packages/shared/src/lib/ratelimit/{helpers,admission,service,index}.ts` | Modify | 1 | Emit `TelemetryRateLimitEvent` on `429`/`503`/degraded decisions + `RateLimiterService.strategyLabel` |
| `packages/core/src/api/dispatcher.ts` | Modify | 1 | Bind request telemetry context slot, emit API-key throttle `429` / admission init `503` / deduplicated `http_fallback` `429` |
| `packages/shared/src/lib/ratelimit/__tests__/telemetry-observer.test.ts` | Create | 1 | OSS rate-limit observer & concurrency unit tests |
| `apps/mercato/src/__tests__/api-telemetry.test.ts` (+ template dispatcher mock mirrors) | Modify | 1 | Characterization & dispatcher `429`/`503` observer tests (`yarn template:sync:fix`) |
| `packages/shared/AGENTS.md` | Modify | 1 | Document rate-limit observer seam and closed-enum OTel cardinality rule |
| `packages/enterprise/src/modules/apm/lib/{hll,rateLimitCollector,rateLimitHealth,rateLimitService}.ts` | Create | 2–3 | 64-byte HLL, Space-Saving pre-aggregator, zero-PII classifier, attack/spike detection, cached overview/query service |
| `packages/enterprise/src/modules/apm/lib/storage/migrations/002_rate_limit_overruns.ts` | Create | 2 | External-PG migration: `apm_merge_hll(bytea)`, `apm_rl_buckets_*`, `apm_rl_offenders_*`, completeness columns |
| `packages/enterprise/src/modules/apm/lib/{config,collector,flusher,health,overviewService}.ts`, `lib/storage/{types,postgres,migrations/index}.ts`, `bootstrap.ts`, `privacy.ts`, `data-exit.ts` | Modify | 2–3 | Config knobs, observer wiring, priority load-shedding, rollups/pruning, additive overview summary |
| `packages/enterprise/src/modules/apm/api/rate-limits/route.ts` | Create | 3 | Read-only installation-superadmin `GET /api/apm/rate-limits` with Zod + OpenAPI |
| `packages/enterprise/src/modules/apm/components/{ApmRateLimitsSection,ApmRateLimitTablesSection,apmRateLimitFormatters}.tsx?` | Create | 3 | Two lazy (`<= 300 LOC`) client islands + pure formatters |
| `packages/enterprise/src/modules/apm/components/ApmDashboardClient.tsx` | Modify | 3 | `Overview` \| `Rate Limits & Attacks` tab switcher + Overview security advisory strip |
| `packages/enterprise/src/modules/apm/i18n/{en,de,es,pl,ko}.json` | Modify | 3 | Full 5-locale translations |
| `packages/enterprise/src/modules/apm/__tests__/rate-limit-collector-soak.test.ts` (+ updates to `api-and-health`, `storage-unit`, `storage-postgres.live`) | Create / Modify | 2–3 | 100k-event DDoS soak, HLL/Space-Saving, priority shedding, PG rollup, and API unit tests |
| `packages/enterprise/src/modules/apm/__integration__/TC-APM-003.spec.ts` | Create | 3 | Self-contained Playwright API + UI integration coverage |
| `apps/mercato/.env.example`, `packages/create-app/template/.env.example` | Modify | 3 | Document commented `OM_APM_RL_*` defaults |
| `upgrade-notes/unreleased/2026-12-22-enterprise-apm-rate-limit-overruns.md` | Create | 3 | Operator upgrade note |

---

## Final Compliance Report — 2026-12-22

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `packages/enterprise/AGENTS.md`
- `packages/core/AGENTS.md`
- `packages/shared/AGENTS.md`
- `packages/telemetry/AGENTS.md`
- `packages/ui/AGENTS.md`
- `packages/cache/AGENTS.md`
- `.ai/specs/AGENTS.md`
- `.ai/qa/AGENTS.md`
- `.ai/ds-rules.md` & `.ai/ui-backend-components.md`
- `BACKWARD_COMPATIBILITY.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| root `AGENTS.md` | Minimal focused changes; zero cross-tenant leaks; zero Enterprise imports in OSS | Compliant | Phase 1 OSS seam has zero `@open-mercato/enterprise` or `@opentelemetry/*` imports; Enterprise view strictly gated to live installation superadmins |
| `packages/enterprise/AGENTS.md` | Enterprise-only features in `packages/enterprise/src/modules/<id>/`; fail-closed gate | Compliant | Extends `packages/enterprise/src/modules/apm/` behind `OM_ENABLE_ENTERPRISE_MODULES` + `OM_ENABLE_ENTERPRISE_MODULES_APM` (`404` when off) |
| `packages/core/AGENTS.md` | API routes export `metadata` + `openApi`; `privacy.ts` + `data-exit.ts` accurate | Compliant | `GET /api/apm/rate-limits` exports `metadata` + `openApi`; zero raw PII persisted (flush-time keyed HMAC + default `OM_APM_RL_CLIENT_HINT=off` with opt-in `masked` `/24`/`/48` hints) |
| `packages/telemetry/AGENTS.md` | Low-cardinality OTel labels; `globalThis` store; `reportError` recursion exemption | Compliant | OTel `om.ratelimit.overruns` carries only `{outcome, source}` (`<= 12` series); observer catches exempt `reportTelemetryError` to prevent sink recursion |
| `packages/ui/AGENTS.md` + `.ai/ds-rules.md` | `@open-mercato/ui` primitives, `apiCall`, semantic `status-*` / `chart-*` tokens, `<TopNTable bare />`, 5 locales | Compliant | Uses `SegmentedControl`, `Alert`, `KpiCard` (`appearance="default"`), `ComposedSeriesChart` (named tokens `'amber'`/`'rose'`/`'blue'`), `<TopNTable bare />` in single frames, `StatusBadge`, `HelpTip`, `EmptyState`, `LoadingMessage`, `ErrorMessage`; 5 locales |
| `references/frontend-architecture-contract.md` | Server root `page.tsx`, client islands `<= 300 LOC`, lazy Recharts, static + hydration tests | Compliant | `page.tsx` remains Server Component; new islands lazy-loaded and `<= 300 LOC`; gated by `yarn check:client-boundaries:fail` + `TC-APM-003` |
| `packages/cache/AGENTS.md` | DI-resolved `container.resolve('cache')` | Compliant | `GET /api/apm/rate-limits` uses `runWithCacheTenant(null, ...)` under existing `'apm:*'` unsealed-global whitelist + post-read runtime `collectionEnabled` check |
| `BACKWARD_COMPATIBILITY.md` | Strictly additive contracts; no breaking signature/schema changes | Compliant | All OSS exports, optional `CheckRateLimitOptions.telemetryContext`, `RateLimiterService.strategyLabel`, `ApmOverviewResponse.rateLimits`, and external-PG migration `002` are strictly additive |

### Internal Consistency Check

| Check | Status | Notes |
|---|---|---|
| Data models match API contracts | Pass | `apm_rl_buckets_*`, `apm_rl_offenders_*`, and `apm_completeness_*` supply every field in `GET /api/apm/rate-limits` and `ApmOverviewResponse.rateLimits` |
| API contracts match UI/UX section | Pass | Attack hero status, 5 pattern chips, 6 KPI cards, timeline series, 3 diagnostic tables, drill filters, and shedding alert map 1:1 to `ApmRateLimitsResponse` |
| Scalability bounds proven end-to-end | Pass | Zero hot-path DB/network I/O, `<= 1.5 MB` RAM, `<= 162` rows/pod/min, priority shedding, Top-100 rollup cap, fail-open circuit breaker, daily partition `DROP` |
| Commands defined for all mutations | Pass | N/A — strictly read-only operational visibility in v1 |
| Cache strategy covers all read APIs | Pass | `GET /api/apm/rate-limits` and `GET /api/apm/overview` use installation-wide DI cache with collection-state partitioning and cold-start short TTL |

### Non-Compliant Items

None.

### Verdict
- **Spec-compliant — ready for review** (fresh-context review findings `#1–#6` resolved; Enterprise Phases 2–4 depend on open PR `#13489` merging on `main`, and Phase 1 ships in its own OSS PR).

## Changelog

### 2026-12-22
- Initial specification drafted autonomously via `om-auto-write-spec` extending `.ai/specs/enterprise/2026-12-20-enterprise-apm.md` (PR `#13410` / open PR `#13489`) and `.ai/specs/2026-12-15-apm-ingestion-seams.md` (PR `#12692` / merged PR `#13440`).

### Review — 2026-12-22
- **Reviewer**: Fresh-Context Agent Subagent (adversarial staff-engineer audit)
- **Scope-Cohesion**: `SPLIT` advisory noted for Phase 1 OSS seam vs Phases 2–4 Enterprise view; Phase 1 kept self-contained for dedicated OSS PR delivery and explicitly documented in Q1 so maintainers can lift it into `.ai/specs/2026-12-22-oss-ratelimit-telemetry-seam.md` if desired.
- **Security**: Resolved Critical #1 — eliminated static `resolveRateLimitDigestKey` fallback (requiring `OM_APM_RL_HASH_KEY`, explicit `OM_RATE_LIMIT_DIGEST_KEY`, or auto-generated 256-bit `apm_rl_salt`), defaulted `OM_APM_RL_CLIENT_HINT=off`, added `OM_APM_RL_OFFENDERS_ENABLED` opt-out, and disclosed pseudonymized external network telemetry in `privacy.ts`.
- **Performance**: Resolved High #2 & #3 — replaced `1/16` HLL sampling with 100% unsampled fast keyed 64-bit hashing + hard `5,000`/min HMAC miss CPU budget (`<= 7.5 ms/min`), switched `_1h` rollups from `_1m` (60 s) to associative `_5m → _1h` (5m cadence, ~60× reduction), and replaced full-range offender deletes with upsert + targeted stale-rank prune.
- **Cache**: Resolved Low #6 — restricted DI caching to unfiltered `GET /api/apm/rate-limits` calls to prevent filter-permutation cache bloat.
- **Commands**: N/A (strictly read-only).
- **Risks**: Resolved Medium #4 & #5 — added `offendersFilterScope: 'primary_match_only'`, strict UUID sanitization for `tenantId`/`orgId`, IPv6-safe compound suffix stripping + `net.isIP()`, `durationRouteLabel` for `http_fallback`, and `fail_open_degraded` emission on `RateLimiterService` local-insurance fallback.
- **Verdict**: Approved (after applying all 6 remediations above).

### Review — 2026-12-22 (PR #13850 follow-up)
- **Reviewer**: `open-mercato-maintenance[bot]` (PR #13850 review `#6461560788`)
- **Major #1 (HMAC admission budget defeated heavy-hitter guarantee + `2K = 128` vs `K = 32` arithmetic):** Removed the hot-path `5,000`/min HMAC admission budget, `clientHashCache`, `OM_APM_RL_MAX_HMAC_PER_MIN`, and `rl_offender_budget_drops`. Switched to zero-crypto hot-path ingestion into an `O(1)` Space-Saving Stream-Summary (`S = 4K = 128` slots for default `K = 32`, clamped `S = 4K ∈ [40..256]`) admitting 100% of `429`/`503` events with outcome-preserving eviction and deferring `HMAC-SHA256` + opt-in `clientHint` to 60 s window flush on only the `<= K` (`<= 32`) survivors (`<= 0.05 ms/pod/min` total crypto CPU). Documented exact `1/S` retention and `1/K + 1/S` Top-K flush guarantees and added an ordered adversarial soak case (50,000 distinct spoofed IPs arriving **before** the dominant attacker).
- **Major #2 (lossy Top-100 pruning made offender rollup non-associative):** Kept the exact associative two-stage `_1m → _5m → _1h` rollup for `apm_rl_buckets_*` (route/policy/tenant totals + `apm_merge_hll`) and separated `apm_rl_offenders_*` into independent single-stage approximate rollups directly from `apm_rl_offenders_1m` (`_1m → _5m` every 60 s and `_1m → _1h` every 5 min, never cascading lossy `_5m` Top-100 pruning into `_1h`). Specified `client_hash <> '__tail__'` pre-ranking with exact `'__tail__'` count conservation, documented per-layer approximation error bounds, updated `6h`/`24h` offender queries to combine `_1h` + boundary `_1m`, and added the mandatory live-PG regression verifying a persistent hourly heavy hitter absent from every 5-minute Top-100 ranks `#1` in `apm_rl_offenders_1h` with exact count/tail conservation.
- **Consistency & Mockups:** Updated `mockup-01-rate-limits-under-attack.{html,png}` (`4K=128`, removed obsolete `budget drops`) and `mockup-02-overview-advisory-and-normal.{html,png}` (opt-in masked hints) plus the Compliance Matrix `OM_APM_RL_CLIENT_HINT` wording.
- **Self-audit (fresh-context re-review):** Added `apm_rl_rollup_state.offenders_1h_through` atomic watermark + complete-hour `[floorUtc1h(now - 3h), floorUtc1h(now - 5m))` offender `_1h` rollup with strictly disjoint `_1m`/`_1h` query split (preventing mid-hour double-counting and top-of-hour gaps); added 5-minute follower `apm_rl_salt` refresh, per-window secret/128-bit SipHash subkey snapshot, `ctx.rateLimitObserved = true` restricted to `limited_429` + `insuranceLimiter.consume` wrapper, `top_source` column on `apm_rl_offenders_*`, fixed trailing `24h` baseline for `rateLimitHealth.ts`, and `unconfigured` precedence ahead of `paused`.
