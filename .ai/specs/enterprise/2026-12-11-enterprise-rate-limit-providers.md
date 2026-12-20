# Enterprise distributed rate-limit providers (AWS, GCP, Azure, Cloudflare, Vercel)

Extends: .ai/specs/2026-12-07-distributed-rate-limit-providers.md
Related follow-up: `.ai/specs/enterprise/2026-12-12-enterprise-rate-limit-vercel-firewall.md` (complementary regional request-admission provider via native `@vercel/firewall` SDK behind `OM_RATE_LIMIT_ADMISSION_PROVIDER`, separate from the full counter-store Vercel Marketplace Upstash Redis package below)

## 📝 TLDR

Enterprise deployments running Open Mercato on AWS, GCP, Azure, Cloudflare, or Vercel need commercial, cloud-native shared rate-limit counter stores rather than self-managed Redis or PostgreSQL. Today `RateLimiterService` constructs only built-in `memory` and `redis` limiters, while `.ai/specs/2026-12-07-distributed-rate-limit-providers.md` (PR #11890) specifies an opt-in v1 store contract and an OSS PostgreSQL store. This proposal specifies a shared private Enterprise kit (`@open-mercato/enterprise-rate-limit-kit`) and five independently installable commercial packages — **Amazon ElastiCache**, **Google Cloud Memorystore**, **Azure Managed Redis**, **Cloudflare Durable Objects**, and **Vercel Marketplace Upstash Redis** — with cloud-native identity, strict single-bucket atomicity, zero-retry uncertain-write semantics, fail-closed Enterprise gating, and per-profile live sandbox qualification.

## Resolved assumptions (autonomous defaults)

| # | Question | Applied default | Why | Confirm? |
| --- | --- | --- | --- | --- |
| Q1 | Should all five cloud vendors stay in one umbrella Enterprise spec with independent per-provider phases, or be split into separate specs? | **Confirmed (umbrella spec, independent Phases 2A–2E):** Keep one umbrella Enterprise spec with a shared kit (Phase 1) and five independent per-vendor delivery workstreams (Phases 2A–2E), each shipped as its own npm package and PR. Phase 2D (Cloudflare Durable Objects) stays cleanly isolated on kit root `.` (zero `ioredis`), isolated `worker/tsconfig.json`, and isolated `test:worker`, so its implementation PR never blocks or couples with Phases 1, 2A–2C, or 2E. | Matches repository precedent (`2026-11-24-managed-cloud-cache-providers.md`, `2026-12-09-enterprise-fulltext-search-providers.md`) and delivers the full five-vendor roadmap in one reviewable spec PR while keeping Phase 2D independently shippable and reversible to a separate file if ever needed. | confirmed (reversible) |
| Q2 | Which AWS backing service(s) should be in scope: ElastiCache, DynamoDB, or both? | **Amazon ElastiCache** (Valkey and Redis OSS — Node-based and Serverless, IAM SigV4 + TLS) in v1 (`@open-mercato/enterprise-rate-limit-aws-elasticache`); defer an optional zero-VPC DynamoDB package to a follow-up spec. | Smallest scope with sub-millisecond atomic Lua execution, direct parity with `@open-mercato/enterprise-cache-provider-aws-elasticache`, and no DynamoDB hot-partition WCU throttling or 48 h asynchronous TTL lag. Adding a separate DynamoDB package later is purely additive. | reversible |
| Q3 | Which Cloudflare backing architecture should implement the store contract? | **Cloudflare Durable Objects** accessed via a bundled, pre-built companion Worker over authenticated HTTPS RPC (`@open-mercato/enterprise-rate-limit-cloudflare-durable-objects`). | Cloudflare KV is eventually consistent (~60 s lag — unsafe for brute-force auth and fail-closed mutations) and the Workers Rate Limiting binding is per-PoP, Worker-only, and `limit()`-only (lacks `get`, `delete`, `penalty`, `reward`, `block`). Per-bucket Durable Objects are the only Cloudflare primitive with strong global consistency and full v1 contract parity. | reversible |
| Q4 | Which Vercel backing service(s) should the Vercel provider target? | **Vercel Marketplace Upstash Redis** over HTTPS REST (`@open-mercato/enterprise-rate-limit-vercel-upstash`), reading dedicated `OM_RATE_LIMIT_VERCEL_UPSTASH_*` env vars targeting a dedicated single-region Upstash database (with documented opt-in registration fallback only when a project's Marketplace Redis DB is dedicated to rate limiting). | Vercel sunset first-party Vercel KV in favor of Vercel Marketplace Upstash Redis; `@vercel/firewall` (`checkRateLimit`) is per-region edge WAF and cannot implement `get`, `delete`, `penalty`, `reward`, or dynamic `block`. Upstash REST runs the same single-key atomic Lua scripts with zero TCP connection pool overhead on Vercel Serverless/Fluid Compute. | reversible |
| Q5 | Should GCP and Azure target managed Redis/Valkey only, or also serverless NoSQL (Cosmos DB / Cloud Spanner)? | **Google Cloud Memorystore** (Valkey / Redis / Redis Cluster, Workload Identity / ADC + TLS) and **Azure Managed Redis** (Non-clustered / OSS Cluster / Enterprise Proxy, Microsoft Entra ID + TLS); defer Cosmos DB and Spanner. | Smallest scope with sub-millisecond atomic execution and direct architectural alignment with `@open-mercato/enterprise-cache-provider-google-memorystore` and `@open-mercato/enterprise-cache-provider-azure-managed-redis`. Firestore's 1 write/s/doc ceiling and Cosmos DB ETag retry storms make them poor v1 defaults for hot rate-limit buckets. | reversible |

## 📝 Overview

Enterprise deployments running Open Mercato in regulated or multi-region cloud environments standardize on their cloud provider's managed identity, network boundaries, and data stores rather than operating standalone Redis instances or dedicating PostgreSQL connections to hot rate-limit counters. Using the app-owned registration seam (`src/providers/rate-limit.ts` and `OM_RATE_LIMIT_PROVIDER`) defined in [`.ai/specs/2026-12-07-distributed-rate-limit-providers.md`](../2026-12-07-distributed-rate-limit-providers.md), an Enterprise operator installs only the single `@open-mercato/enterprise-rate-limit-*` package matching their cloud platform, enables Enterprise rate-limit providers, and selects its canonical provider ID.

`RateLimiterService`, route metadata, compound auth/cart keys, host-side keyed digest derivation, HTTP 429 headers, fail-closed 503 responses, and process-local API-key bcrypt admission control (`2026-11-06-api-key-bcrypt12-rate-limiting.md`) remain unchanged and owned by the OSS host. Edge WAF services (AWS WAF, Google Cloud Armor, Azure Front Door WAF, Cloudflare WAF, Vercel Firewall) remain complementary ingress defenses outside this counter-store contract because they cannot evaluate app-layer compound keys (`email+ip`, tenant-scoped cart/promotion limits) or execute successful-login `delete()`, `penalty()`, and `reward()` operations.

> **Market Reference**: Studied **`rate-limiter-flexible`** (Open Mercato's current stock engine — atomic single-key Redis Lua `INCRBY`/`PEXPIRE`/`PTTL`, crossing-call-only auto-block), **`@upstash/ratelimit`** (connectionless HTTP REST Lua scripts for Vercel/serverless runtimes), **Cloudflare Durable Objects rate-limiter reference architecture** (per-bucket single-threaded SQLite storage + `blockConcurrencyWhile` alarm garbage collection vs per-PoP Workers Rate Limiting binding), and **AWS ElastiCache / Azure Managed Redis / GCP Memorystore cluster-mode Lua rules**. **Adopted**: single-key (`KEYS[1]`) deterministic Lua scripts using relative server-side `PTTL`/`PEXPIRE` (zero `redis.call('TIME')` inside mutating scripts, zero `CROSSSLOT` across cluster/proxy topologies, mandatory `KEYS[1]` for ElastiCache Serverless, monotonic relative offsets if dual window/block expiry is required by OSS characterization), strict disabling of socket/HTTP retries on mutating calls (`autoResendUnfulfilledCommands: false`, `enableOfflineQueue: false` on both `ClusterOptions` and `redisOptions`, `retry: false` on Upstash), per-bucket Durable Objects with concurrency-safe `alarm()` cleanup, and proactive short-lived IAM/Entra/ADC token refresh (5 min skew, 5 s scheduling floor) across reconnects and shards. **Rejected for v1**: Cloudflare KV (eventual consistency), Workers Rate Limiting binding and `@vercel/firewall` (per-PoP/per-region, consume-only, incompatible with `delete`/`penalty`/`reward`/`block`), `redis.call('TIME')` before writes in Lua (rejected by deterministic replication checks on managed engines), and multi-key Lua scripts (blocked on Azure Enterprise Proxy and cluster hash slots).

## 📝 Problem Statement

Today, `packages/shared/src/lib/ratelimit/service.ts` constructs only process-local `RateLimiterMemory` and single-URL `RateLimiterRedis` instances, and `packages/shared/src/lib/ratelimit/config.ts` accepts only `RATE_LIMIT_STRATEGY` (`'memory' | 'redis'`). While `.ai/specs/2026-12-07-distributed-rate-limit-providers.md` (PR #11890) introduces the replaceable store contract and an OSS PostgreSQL backend, Enterprise teams targeting the five major cloud/edge platforms hit distinct technical gaps that a generic `REDIS_URL` or SQL driver cannot bridge:

1. **Cloud-native short-lived identity & TLS verification (AWS, GCP, Azure):** Production AWS ElastiCache, Google Cloud Memorystore, and Azure Managed Redis authenticate via short-lived IAM SigV4 tokens (900 s TTL), Google OAuth2 access tokens (`credentials.expiry_date`), and Microsoft Entra ID bearer tokens over strict TLS (including instance-specific private CAs on Memorystore and SNI hostname preservation on ElastiCache clusters) — requiring proactive `AUTH` refresh on every live connection, reconnect, and newly discovered cluster shard.
2. **Managed topology & Lua command restrictions (AWS, GCP, Azure):** ElastiCache Serverless rejects Lua scripts with `0` input keys (`ERR Lua scripts without any input keys are not supported`); Azure Managed Redis Enterprise Proxy and OSS Cluster / Memorystore Valkey Cluster reject multi-key `CROSSSLOT` Lua scripts; non-deterministic `redis.call('TIME')` before writes breaks managed replication rules.
3. **Serverless & edge runtime impedance mismatch (Cloudflare, Vercel):** Vercel Serverless / Fluid Compute functions cannot safely hold unbounded persistent TCP Redis pools across ephemeral isolates, and Cloudflare offers no externally reachable TCP Redis service at all — while naive substitutes (Cloudflare KV, Workers Rate Limiting binding, Vercel Firewall) break either global consistency or the `get`/`delete`/`penalty`/`reward`/`block` contract required by Open Mercato auth and cart flows.
4. **Uncertain-write double consumption on TCP and HTTP transports:** Default `ioredis` (`autoResendUnfulfilledCommands: true`, `ClusterOptions.enableOfflineQueue: true`) and `@upstash/redis` (`retry: { retries: 5 }`) retry policies can silently re-send an already-committed `consume()` or `penalty()` after a socket drop or HTTP timeout, violating PR #11890's invariant that uncertain writes return `unavailable` without retrying a possibly consumed quota.
5. **Commercial isolation & live qualification:** Cloud SDKs (`@aws-sdk/*`, `@azure/identity`, `google-auth-library`, `@upstash/redis`) and commercial Enterprise packages must stay strictly out of OSS installs and public npm artifacts, and every advertised cloud topology/auth profile must be proven against an authorized live service before release.

## 📝 Prior spec drift

Checking related prior specs against `origin/main` (`1a34c5b481`):

- **`.ai/specs/2026-12-07-distributed-rate-limit-providers.md`** (PR #11890, merged 2026-12-10) — **Not implemented yet**: `apps/mercato/src/providers/rate-limit.ts` does not exist yet, `packages/shared/src/lib/ratelimit/config.ts` still validates only `RATE_LIMIT_STRATEGY` (`'memory' | 'redis'`), `packages/shared/src/lib/ratelimit/service.ts` still instantiates `RateLimiterMemory` and `RateLimiterRedis` directly, and `packages/core/src/bootstrap.ts` constructs `RateLimiterService` from `readRateLimitConfig()` without provider resolution. Every package in this spec depends on Phase 1–2 of that OSS spec landing first (specifically the server-only `src/providers/rate-limit.ts` manifest, `OM_RATE_LIMIT_PROVIDER` selector, host-side deployment-scoped keyed digest derivation, normalized store contract v1, and conformance test suite).
  - _Illustrative placeholder note:_ Until PR #11890 Phase 1–2 lands, host-owned identifiers referenced below (`RateLimitProviderRegistration`, `RateLimitProviderError`, `@open-mercato/shared/lib/ratelimit/provider`, and the deployment namespace env var `OM_RATE_LIMIT_NAMESPACE`) are illustrative placeholders that Phase 1 Step 1 will reconcile verbatim against the merged OSS contract.
- **`REDIS_KEY_PREFIX` (PR #11933, commit `4c5daac609`, merged 2026-12-11):** Stock `readRateLimitConfig().keyPrefix` now nests under `REDIS_KEY_PREFIX` for shared-Redis OSS deployments (and `CACHE_PROVIDER_NAMESPACE` falls back to a sanitized `REDIS_KEY_PREFIX` when unset). Enterprise cloud rate-limit providers isolate exclusively via their explicit deployment `namespace` (`OM_RATE_LIMIT_NAMESPACE` placeholder; never silently double-prefixed by `REDIS_KEY_PREFIX`, matching `CACHE_PROVIDER_NAMESPACE`'s explicit-wins convention).
- **`.ai/specs/enterprise/2026-11-24-managed-cloud-cache-providers.md`** — **In sync (Phase 1 implemented; live profiles still blocked on sandbox access)**: `packages/enterprise-cache-provider-managed-kit`, `packages/enterprise-cache-provider-aws-elasticache`, `packages/enterprise-cache-provider-azure-managed-redis`, and `packages/enterprise-cache-provider-google-memorystore` implement the dual-flag Enterprise gate (`OM_ENABLE_ENTERPRISE_MODULES` + sub-flag), gated `/registration` export, short-lived credential refresh (`createCachedCredentialsProvider`: `refreshSkewMs = 300_000` default, `MANAGED_REAUTH_FLOOR_MS = 5_000`, ElastiCache 10 m re-auth cap, Google real `expiry_date`), required `tls.ca` on Memorystore, `auth.objectId` / `auth.identity` on Azure, and strict per-profile Zod schema gating. Rate-limit providers follow these proven cloud constraints without coupling to `@open-mercato/cache`.

## 📝 Proposed Solution

Deliver one private shared Enterprise rate-limit kit (split cleanly into root `.` and optional `./resp` subpaths so serverless adapters never pull `ioredis`) and five independently installable commercial provider packages under `packages/enterprise-rate-limit-*`, implementing v1 of the OSS rate-limit store contract from `.ai/specs/2026-12-07-distributed-rate-limit-providers.md`:

1. **Shared Enterprise Kit (`@open-mercato/enterprise-rate-limit-kit`)**:
   - **Root entrypoint (`.`, zero `ioredis`):** Dual-flag fail-closed Enterprise activation gate (`OM_ENABLE_ENTERPRISE_MODULES=true` + `OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS=true`), canonical single-key deterministic Lua script strings & SHA-1 digests (`consume`, `get`, `delete`, `penalty`, `reward`, `block`), bounded deadline / zero-retry wrappers, and secret/credential error scrubbing.
   - **Managed RESP subpath (`./resp`, optional `peerDependencies: { "ioredis": ">=6.0.0" }`):** Managed `ioredis` standalone & `Cluster` lifecycle helpers with `autoResendUnfulfilledCommands: false`, `enableOfflineQueue: false` on both `ClusterOptions` and `redisOptions`, `maxRetriesPerRequest: 0`, short-lived cloud credential caching (`refreshSkewMs: 300_000` default, `reauthFloorMs: 5_000`), proactive per-connection and per-shard `AUTH` refresh, and `EVALSHA` → one-shot `NOSCRIPT` → `EVAL` runner.
   - **Workspace-only test support (unexported):** Reusable conformance + redacted live-sandbox qualification runner.
2. **Three Managed Cloud RESP/Valkey Providers (AWS, GCP, Azure)** — each owns its cloud SDK, strict per-profile Zod schema (accepting only live-qualified topology/auth combinations at each release), strict TLS verification, and live qualification runbook:
   - `@open-mercato/enterprise-rate-limit-aws-elasticache` (`open-mercato/aws-elasticache`)
   - `@open-mercato/enterprise-rate-limit-google-memorystore` (`open-mercato/google-memorystore`)
   - `@open-mercato/enterprise-rate-limit-azure-managed-redis` (`open-mercato/azure-managed-redis`)
3. **Two Serverless/Edge HTTP Providers (Cloudflare, Vercel)** — each adapts its cloud's strongly consistent serverless store over HTTPS with per-request `AbortSignal.timeout`, strict TLS, zero `ioredis` dependency, and **zero retries on uncertain mutating requests**:
   - `@open-mercato/enterprise-rate-limit-cloudflare-durable-objects` (`open-mercato/cloudflare-durable-objects`) — ships the Open Mercato Node.js client adapter plus a pre-bundled, versioned companion Cloudflare Worker (`dist/worker/index.js`, `worker/` source with isolated `worker/tsconfig.json`, `wrangler.jsonc` template) backed by per-bucket SQLite Durable Objects with concurrency-safe alarm reclamation.
   - `@open-mercato/enterprise-rate-limit-vercel-upstash` (`open-mercato/vercel-upstash`) — wraps `@upstash/redis` over HTTPS REST (`retry: false`, `enableAutoPipelining: false`, `signal: () => AbortSignal.timeout(timeoutMs)`) executing the exact same single-key deterministic Lua scripts via `EVALSHA` (including `get()` so primary routing is enforced) against a dedicated single-region Upstash Redis database provisioned via Vercel Marketplace.

### Design Decisions

| Decision | Rationale |
| --- | --- |
| Split kit into `.` (zero `ioredis`) and `./resp` (optional `ioredis` peer) | Keeps AWS/GCP/Azure managed RESP plumbing deduplicated while preventing Cloudflare and Vercel serverless bundles from pulling `ioredis`. |
| Single-key (`KEYS[1]`) deterministic Lua state using relative `PTTL`/`PEXPIRE` (no `redis.call('TIME')`), reconciled with OSS Phase 1 characterization | Guarantees zero `CROSSSLOT` failures across ElastiCache Cluster/Serverless, Memorystore Valkey/Redis Cluster, Azure Managed Redis OSS & Enterprise Proxy, and Upstash Redis; satisfies ElastiCache Serverless's mandatory `numkeys >= 1` rule; avoids non-deterministic `TIME`-before-write Lua rejections; eliminates cross-replica wall-clock skew. |
| Strict `ioredis` zero-resend settings (`autoResendUnfulfilledCommands: false`, `maxRetriesPerRequest: 0`, `enableOfflineQueue: false` on both `ClusterOptions` and `redisOptions`) and Upstash `retry: false` | Enforces PR #11890's invariant across both TCP and HTTP transports: an uncertain write after socket drop or timeout NEVER double-consumes quota; only pre-execution routing (`MOVED`/`ASK`, explicit `NOSCRIPT` → `EVAL`) may retry. |
| Separate `refreshSkewMs` (`300_000` ms default) from re-auth scheduling floor (`5_000` ms) | Matches `packages/enterprise-cache-provider-managed-kit`: refreshes tokens 5 minutes before expiry to survive clock skew and IDP latency, while clamping rapid retry/re-auth timers to a 5 s minimum floor. |
| Restrict initial Zod schemas to each provider's first qualified profile | Matches `enterprise-cache-provider-*` and the Delta live-qualification gate: prevents operators from accidentally selecting unqualified topologies or auth modes before live evidence exists. |
| Cloudflare DO lazy `CREATE TABLE IF NOT EXISTS` + `blockConcurrencyWhile` in `alarm()` + dual-secret HMAC rotation | Eliminates warm-DO table-drop crashes after `deleteAll()`, prevents concurrent `consume()`/`alarm()` data loss, enables zero-downtime HMAC secret rotation, and binds protocol version + namespace into every signed request (including `/v1/health`). |

### Alternatives Considered

| Alternative | Why Rejected |
| --- | --- |
| Cloudflare KV | Eventually consistent (up to 60 s propagation lag across PoPs); permits brute-force credential stuffing and concurrent cart-promotion bypasses. |
| Cloudflare Workers Rate Limiting binding (`env.LIMITER.limit()`) | Per-PoP approximate counting, accessible only inside Cloudflare Workers (no external API for Node.js origins), fixed limited window periods, and lacks `get`, `delete`, `penalty`, `reward`, and explicit `block`. |
| Cloudflare D1 via REST API | Single-primary SQLite introduces higher write contention and cross-region tail latency than per-bucket sharded Durable Objects, while still requiring operator provisioning and migration of a D1 database. |
| Vercel Firewall (`@vercel/firewall` `checkRateLimit`) as the primary store | Per-region counters, requires pre-configured dashboard rule IDs, and cannot execute `get`, `delete` (needed on successful login reset), `penalty`, `reward`, or dynamic `block`. Remains an optional complementary edge WAF outside `RateLimiterService`. |
| Amazon DynamoDB / Azure Cosmos DB / GCP Firestore or Spanner in v1 | Firestore caps sustained writes to 1/sec per document (unusable for hot buckets); DynamoDB/Cosmos add 5–20 ms latency, retry-on-contention/WCU throttling, and async TTL cleanup complexity. DynamoDB can ship later as an additive zero-VPC AWS package if operators need it. |
| Reusing the deployment's `CACHE_PROVIDER` or app KV database for rate limiting | Violates PR #11890's operational isolation: cache eviction (`volatile-lru`/`allkeys-lru`), cache flush/tag invalidation, and fail-open cache behavior directly conflict with security-critical rate-limit retention and fail-closed 503 enforcement. |

## 📝 Delta

### Capability: enterprise-rate-limit-providers

#### ADDED Requirement: Commercial package isolation and dual-flag Enterprise activation

Open Mercato SHALL ship each official cloud rate-limit provider as an independently installable, Enterprise-licensed (`private: true`, `license: "SEE LICENSE IN LICENSE.md"`, `publishConfig.access: "restricted"`, `openMercato.rateLimitProvider.edition: "enterprise"`) workspace package under `packages/enterprise-rate-limit-*`, excluded from OSS installs and public npm publishing, and activatable only when both `OM_ENABLE_ENTERPRISE_MODULES=true` and `OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS=true`.

##### Scenario: Enterprise rate-limit provider activates cleanly on all processes

- WHEN an Enterprise deployment installs one `@open-mercato/enterprise-rate-limit-*` package, adds its gated `/registration` helper to `src/providers/rate-limit.ts`, sets `OM_ENABLE_ENTERPRISE_MODULES=true` and `OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS=true`, supplies valid provider settings, and selects its canonical ID via `OM_RATE_LIMIT_PROVIDER`
- THEN web and worker processes initialize only that provider (requiring none of the other four commercial packages or cloud SDKs), enforce shared budgets across replicas through `RateLimiterService`, and report sanitized readiness and telemetry.

##### Scenario: Enterprise gate fails closed before settings or SDK evaluation

- WHEN a deployment registers and selects any `@open-mercato/enterprise-rate-limit-*` package while either `OM_ENABLE_ENTERPRISE_MODULES` or `OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS` is unset or false
- THEN startup fails closed with a sanitized `unavailable` (`enterprise_required`) error before evaluating the app's `settings()` thunk, importing any cloud SDK, reading cloud credentials, or opening any network connection, and never falls back to process-local memory or stock Redis.

#### ADDED Requirement: Five cloud-native rate-limit store adapters with full v1 contract parity

Open Mercato Enterprise SHALL provide five commercial adapters implementing the v1 OSS rate-limit store contract (`consume`, `get`, `delete`, `penalty`, `reward`, `block`, `healthcheck`, `close`): Amazon ElastiCache (`open-mercato/aws-elasticache`), Google Cloud Memorystore (`open-mercato/google-memorystore`), Azure Managed Redis (`open-mercato/azure-managed-redis`), Cloudflare Durable Objects (`open-mercato/cloudflare-durable-objects`), and Vercel Marketplace Upstash Redis (`open-mercato/vercel-upstash`). Every adapter SHALL execute state transitions atomically per opaque bucket key, enforce strict TLS verification, suppress retries on uncertain mutating operations, and scrub credentials and raw identifiers from errors and logs.

##### Scenario: Two web replicas enforce one shared budget and honor successful-login reset

- WHEN two independent web replicas share any qualified Enterprise provider, deployment namespace, and host digest key
- THEN concurrent `consume` calls against the same opaque bucket key are serialized atomically without undercounting, `429` responses preserve `Retry-After` and `X-RateLimit-*` headers, repeated denied retries do not infinitely extend an active `blockDuration`, and a `delete` call (such as successful login reset) clears the bucket immediately for both replicas.

##### Scenario: Uncertain mutation timeout or socket drop returns unavailable without double-consuming

- WHEN a `consume`, `penalty`, `reward`, or `block` call to any Enterprise provider exceeds its configured deadline or drops mid-flight after the store may have committed
- THEN the adapter does NOT automatically re-send or retry the mutation, reports `unavailable` with a sanitized diagnostic, and lets the OSS host apply the caller's existing fail-closed `503` (`requireShared` + `failClosed`) or caller-permitted local insurance policy.

##### Scenario: Managed Redis/Valkey token refresh survives reconnect and shard discovery

- WHEN an AWS ElastiCache (IAM), Google Cloud Memorystore (IAM/ADC), or Azure Managed Redis (Entra ID) deployment runs past its proactive refresh window (`refreshSkewMs`) or discovers a new cluster shard
- THEN the adapter refreshes short-lived credentials ahead of expiry and re-authenticates every live and newly opened connection without exposing raw tokens in logs or telemetry.

##### Scenario: Cloudflare Durable Objects reclaims expired buckets safely under concurrency

- WHEN a bucket in `@open-mercato/enterprise-rate-limit-cloudflare-durable-objects` passes both its active window expiry and any explicit block expiry with no further traffic (or receives a concurrent write as its alarm fires)
- THEN reads return absent immediately regardless of alarm timing, `alarm()` runs inside `blockConcurrencyWhile` to delete all state only when still expired (rescheduling `setAlarm` if extended), and subsequent requests on the same warm DO lazily recreate `bucket_state` cleanly.

#### ADDED Requirement: Per-profile live cloud qualification gate

Open Mercato SHALL mark a cloud rate-limit provider's engine, topology, deployment mode, or authentication profile as supported (and admit it into the package's production Zod schema) ONLY after executing the shared rate-limit conformance suite and two-replica verification against an authorized live non-production cloud instance and recording redacted verification evidence.

##### Scenario: Container or emulator preflight alone does not promote a cloud profile

- WHEN a provider profile passes unit, mock, Miniflare, or local Valkey/Redis container preflight tests but has not executed against an authorized live cloud service with real IAM/Entra/ADC/Worker/Upstash auth and TLS
- THEN its release record marks that profile as `blocked` / `unverified` and excludes it from the supported production matrix.

## 📝 Architecture

### Commercial packaging and Enterprise licensing boundary

Every workspace follows the `packages/enterprise-*` contract in `packages/enterprise/AGENTS.md` and mirrors `packages/enterprise-cache-provider-managed-kit` / `packages/enterprise-cache-provider-*`:

| Workspace | npm package name | Provider ID | Edition & License | Primary runtime SDK(s) |
| --- | --- | --- | --- | --- |
| `packages/enterprise-rate-limit-kit` | `@open-mercato/enterprise-rate-limit-kit` | _(shared kit — no provider manifest)_ | Enterprise (`private: true`, `SEE LICENSE IN LICENSE.md`) | `zod` (optional peer: `ioredis` for `./resp`; peer: `@open-mercato/shared`) |
| `packages/enterprise-rate-limit-aws-elasticache` | `@open-mercato/enterprise-rate-limit-aws-elasticache` | `open-mercato/aws-elasticache` | Enterprise (`private: true`, `SEE LICENSE IN LICENSE.md`) | `ioredis`, `@aws-sdk/credential-provider-node`, `@smithy/signature-v4` |
| `packages/enterprise-rate-limit-google-memorystore` | `@open-mercato/enterprise-rate-limit-google-memorystore` | `open-mercato/google-memorystore` | Enterprise (`private: true`, `SEE LICENSE IN LICENSE.md`) | `ioredis`, `google-auth-library` |
| `packages/enterprise-rate-limit-azure-managed-redis` | `@open-mercato/enterprise-rate-limit-azure-managed-redis` | `open-mercato/azure-managed-redis` | Enterprise (`private: true`, `SEE LICENSE IN LICENSE.md`) | `ioredis`, `@azure/identity` |
| `packages/enterprise-rate-limit-cloudflare-durable-objects` | `@open-mercato/enterprise-rate-limit-cloudflare-durable-objects` | `open-mercato/cloudflare-durable-objects` | Enterprise (`private: true`, `SEE LICENSE IN LICENSE.md`) | Native `fetch` + `node:crypto` (HMAC-SHA256) + pre-bundled Worker (`dist/worker/index.js`) |
| `packages/enterprise-rate-limit-vercel-upstash` | `@open-mercato/enterprise-rate-limit-vercel-upstash` | `open-mercato/vercel-upstash` | Enterprise (`private: true`, `SEE LICENSE IN LICENSE.md`) | `@upstash/redis` |

- **Per-package manifest & licensing:**
  - All six workspaces declare `"private": true`, `"license": "SEE LICENSE IN LICENSE.md"`, `"publishConfig": { "access": "restricted" }`, a package `LICENSE.md` linking to `../enterprise/README.md` and `../enterprise/TERMS.md`, `README.md`, and keep any published `@types/*` referenced by exported sources in `dependencies` (not `devDependencies`) so standalone apps typecheck.
  - The **five provider packages** (not `@open-mercato/enterprise-rate-limit-kit`) each ship `RUNBOOK.md`, expose `"./package.json": "./package.json"`, and declare static manifest metadata:
    ```json
    "openMercato": {
      "rateLimitProvider": {
        "contractVersion": 1,
        "id": "open-mercato/<provider>",
        "edition": "enterprise"
      }
    }
    ```
  - Provider packages export ONLY `./registration` (lightweight gated registration helper; imports zero cloud SDKs) and `.` (gated factory, never an ungated default provider export). Workspace-only test/live harness helpers stay unexported from `exports`.
  - Commercial documentation links are added in `packages/enterprise/LICENSE.md`, `packages/enterprise/README.md`, and `apps/docs/docs/enterprise/overview.mdx` as each package ships.
- **Zero OSS contamination:** `@open-mercato/shared`, `@open-mercato/core`, `@open-mercato/cli`, `@open-mercato/enterprise`, `apps/mercato` default dependencies, and `packages/create-app/template` MUST NOT depend on any `@open-mercato/enterprise-rate-limit-*` package or cloud SDK. Installing one provider package MUST NOT pull in any other provider package; installing Cloudflare or Vercel MUST NOT pull in `ioredis`.
- **Dual-flag fail-closed activation gate (`@open-mercato/enterprise-rate-limit-kit`):**
  - Checks `OM_ENABLE_ENTERPRISE_MODULES=true` AND `OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS=true` (accepting the same normalized boolean tokens as `enterprise-cache-provider-managed-kit`, reading the same `env` passed to bootstrap).
  - With the gate closed, the `/registration` helper returns a stand-in disabled provider definition that skips `settings()`, never dynamically imports the adapter or any cloud SDK, and throws a sanitized `unavailable` (`enterprise_required`) error from `create()`. The adapter factory re-checks the gate so programmatic calls cannot bypass it.

### System reach and component boundaries

```mermaid
flowchart LR
  subgraph OSS["OSS Host (existing + planned in PR #11890)"]
    RL["RateLimiterService<br/>(policy, 429/503, local insurance)"]
    HD["Host Keyed Digest &<br/>src/providers/rate-limit.ts<br/>(planned: OSS PR #11890)"]
    RL --> HD
  end

  subgraph ENT_KIT["Enterprise Shared Kit (new)"]
    KIT_CORE["kit root (.)<br/>dual-flag gate, 1-key Lua strings,<br/>redaction, error mapping"]
    KIT_RESP["kit ./resp (optional ioredis peer)<br/>managed ioredis/Cluster, re-AUTH,<br/>zero-resend, EVALSHA runner"]
  end

  subgraph MANAGED_RESP["Managed Cloud RESP Adapters (new)"]
    AWS["AWS ElastiCache<br/>Valkey / Redis OSS<br/>(IAM SigV4 + TLS)"]
    GCP["GCP Memorystore<br/>Valkey / Redis / Cluster<br/>(ADC/WIF + CA TLS)"]
    AZ["Azure Managed Redis<br/>Non-cluster / OSS / Proxy<br/>(Entra ID + TLS)"]
  end

  subgraph EDGE_HTTP["Serverless / Edge HTTP Adapters (new)"]
    CF["Cloudflare Durable Objects<br/>(HTTPS RPC -> Companion Worker<br/>-> Per-bucket DO + Alarm)"]
    VC["Vercel Marketplace Upstash<br/>(HTTPS REST, retry: false,<br/>1-key Lua EVALSHA)"]
  end

  HD -->|"OM_RATE_LIMIT_PROVIDER"| KIT_CORE
  KIT_CORE --> KIT_RESP
  KIT_RESP --> AWS
  KIT_RESP --> GCP
  KIT_RESP --> AZ
  KIT_CORE --> CF
  KIT_CORE --> VC
```

**Takeaway:** All rate-limit policy, client-IP trust depth, opaque bucket hashing, and degradation decisions stay inside the OSS host; managed RESP adapters share `./resp` while Cloudflare and Vercel stay free of `ioredis`, and every deployment installs exactly one commercial adapter behind `OM_RATE_LIMIT_PROVIDER`.

### Single-key atomic counter protocol (RESP & Upstash REST)

To guarantee compatibility across AWS ElastiCache (Node-based & Serverless), Google Cloud Memorystore (Valkey, Redis, Redis Cluster), Azure Managed Redis (Non-clustered, OSS Clustering, Enterprise Proxy), and Upstash Redis REST:

- **One key per bucket (`KEYS[1]`):** Every bucket maps to a single key `${namespace}:rl:{${opaqueBucketKey}}` (using a Redis hash-tag `{...}` on the opaque HMAC digest so even future single-bucket metadata stays slot-pinned, while v1 touches strictly `KEYS[1]` only). Managed rate-limit providers scope keys exclusively with the deployment `namespace` (never silently prepending `REDIS_KEY_PREFIX` on top of an explicit `namespace`).
- **Deterministic server-side clock via `PTTL`/`PEXPIRE` (zero `redis.call('TIME')`):** Scripts NEVER call `redis.call('TIME')` before writes and NEVER rely on web-replica wall clocks. Every operation uses `PTTL KEYS[1]` directly on the server's monotonic TTL clock, explicitly distinguishing:
  - `PTTL == -2`: key is missing or expired (start fresh window / return absent on `get`).
  - `PTTL == -1`: key exists with no expiry (`duration === 0` or `block(key, 0)` permanent/indefinite counter until `delete`, pinned to OSS Phase 1 characterization).
  - `PTTL > 0`: active key with `PTTL` ms remaining.
- **Window vs block expiry representation (reconciled with OSS Phase 1 characterization):**
  - Do NOT hard-freeze a single-TTL boolean flag before PR #11890 Step 1–2 characterizes whether the v1 store contract follows stock `rate-limiter-flexible` single-TTL semantics (where block overwrites key TTL or persists on `0`) or dual-expiry semantics (like PR #11890's PostgreSQL table with independent `window_expires_at` and `blocked_until`).
  - If dual-expiry is required without `redis.call('TIME')`, store a single Hash on `KEYS[1]` with fields `{ p, w_off, b_off }` using **distinct non-colliding sentinels** (`-1` = unset/none, `-2` = indefinite/permanent, `>= 0` = non-negative ms offset from `key_ttl`). When both active timers are finite, set key TTL to `key_ttl = max(window_rem, block_rem)` (`w_off = key_ttl - window_rem` or `-1` if unset; `b_off = key_ttl - block_rem` or `-1` if unset), and on every subsequent operation check sentinels explicitly before computing `pttl - off` (`-1` -> `0`, `-2` -> indefinite, `>= 0` -> `max(0, pttl - off)`).
  - **Mixed indefinite + finite rule (`PTTL == -1` constraint):** Because a single Redis key cannot stay persistent (`PTTL == -1`) while simultaneously counting down a finite sibling timer, `block(key, 0)` (indefinite block) sets `b_off = -2`, clears any finite `w_off` to `-1`, and persists `KEYS[1]` (`PERSIST` / no `PEXPIRE`) — matching stock `rate-limiter-flexible`'s block-supersedes-TTL behavior — while a finite `block(key, durationSec > 0)` on a `duration === 0` (indefinite window) key follows the OSS Phase 1 characterization contract (either stock single-TTL block overwrite or rejecting mixed indefinite-window + finite-block at contract validation rather than silently dropping the counter or ignoring the block timer).
  - **Auto-block & reward transitions:** Matching stock `rate-limiter-flexible` (`RateLimiterStoreAbstract`), automatic `blockDuration` MUST trigger ONLY on the crossing call (`consumed <= points + weight` and `consumed > points`) so subsequent denied retries do not extend the block indefinitely. Exact `reward()`-while-blocked, zero-duration, and `block(key, 0)` outcomes are pinned verbatim by the OSS Phase 1 conformance suite before Phase 1 Step 3 freezes the scripts.
- **Mandatory `KEYS[1]` on every script:** Every Lua invocation passes `numkeys = 1` (`KEYS[1]`), satisfying ElastiCache Serverless and cluster slot routing.
- **Script caching (`EVALSHA` → one-shot `NOSCRIPT` → `EVAL`):** Compute SHA-1 once at kit load time; invoke `EVALSHA` first and transparently fall back to `EVAL` once ONLY when the server explicitly returns `NOSCRIPT` (never on network timeout or socket reset).
- **Minimal Redis/Valkey ACL command set:** Every Lua script restricts itself to `HMGET`, `HSET`, `HINCRBY`, `DEL`, `PTTL`, `PEXPIRE` on `KEYS[1]` (plus `PING` for `healthcheck`). No `SCRIPT LOAD` permission is required because `EVAL` caches scripts automatically on `NOSCRIPT`.

### Cross-provider support and capability matrix

| Dimension | AWS ElastiCache (`open-mercato/aws-elasticache`) | GCP Memorystore (`open-mercato/google-memorystore`) | Azure Managed Redis (`open-mercato/azure-managed-redis`) | Cloudflare Durable Objects (`open-mercato/cloudflare-durable-objects`) | Vercel Upstash (`open-mercato/vercel-upstash`) |
| --- | --- | --- | --- | --- | --- |
| **Transport** | RESP over TLS (`ioredis` / Cluster via kit `./resp`) | RESP over TLS (`ioredis` / Cluster via kit `./resp`) | RESP over TLS (`ioredis` / Cluster via kit `./resp`) | HTTPS JSON RPC (`fetch`, TLS 1.2+) -> Companion Worker -> DO | HTTPS REST (`@upstash/redis`, TLS 1.2+) |
| **Atomicity primitive** | Single-key deterministic Lua (`EVALSHA`) | Single-key deterministic Lua (`EVALSHA`) | Single-key deterministic Lua (`EVALSHA`) | Per-bucket single-threaded DO SQLite `transactionSync` + `blockConcurrencyWhile` | Single-key deterministic Lua (`EVALSHA` for reads & writes) |
| **Clock authority** | Redis/Valkey server `PTTL`/`PEXPIRE` | Valkey/Redis server `PTTL`/`PEXPIRE` | Redis Enterprise server `PTTL`/`PEXPIRE` | Durable Object isolate clock (`Date.now()` inside single-threaded bucket owner) | Upstash server `PTTL`/`PEXPIRE` |
| **Expiry cleanup** | Native Redis/Valkey TTL (`noeviction` memory policy recommended) | Native Valkey/Redis TTL | Native Redis Enterprise TTL | Immediate read-time expiry check + `blockConcurrencyWhile` `alarm()` -> `deleteAll()` | Native Upstash TTL |
| **Primary auth** | AWS IAM SigV4 token (`@aws-sdk/credential-provider-node`, 900 s TTL, `refreshSkewMs` 5 m, `<=10 m` re-auth cap, 5 s floor) | Google ADC / Workload Identity (`google-auth-library`, real `expiry_date` - 5 m skew, 5 s floor) | Microsoft Entra ID (`DefaultAzureCredential` / Managed / Workload Identity, `expiresOnTimestamp` - 5 m skew, 5 s floor) | HMAC-SHA256 signed envelope (dual-secret rotation) or Cloudflare Access Service Token + HMAC-SHA256 | Upstash REST Bearer token (dedicated single-region database) |
| **Secondary auth (follow-on profiles)** | Least-privilege Redis ACL user | Standalone Memorystore Redis `AUTH` string | Azure Managed Redis access key (rotation-tested) | — | — |
| **Uncertain-write retry** | Disabled (`autoResendUnfulfilledCommands: false`, `maxRetriesPerRequest: 0`, `enableOfflineQueue: false` on Cluster & Redis) | Disabled (same kit `./resp` flags) | Disabled (same kit `./resp` flags) | Disabled (single attempt per call with `AbortSignal.timeout`) | Disabled (`retry: false`, `enableAutoPipelining: false`, `signal: () => AbortSignal.timeout(timeoutMs)`) |
| **First release profile (only profile admitted in initial Zod schema)** | Node-based Valkey, cluster mode disabled, IAM auth, TLS | Memorystore for Valkey, cluster mode enabled, IAM auth, TLS (required `tls.ca`) | Non-clustered policy, Microsoft Entra ID, TLS | Per-bucket SQLite DO + Companion Worker, HMAC-SHA256 (or Access + HMAC) + TLS | Dedicated single-region Vercel Marketplace Upstash Redis, REST token + TLS |

---

### Provider 1: Amazon ElastiCache (`@open-mercato/enterprise-rate-limit-aws-elasticache`)

- **Provider ID:** `open-mercato/aws-elasticache`
- **Incremental profile qualification:**
  - **First release profile (initial Zod schema admits ONLY this combination):** Node-based Valkey, cluster mode disabled (`deploymentMode: 'node-standalone'`, `engine: 'valkey'`), IAM authentication (`authMode: 'iam'`), strict TLS.
  - **Follow-on profiles (admitted to Zod schema only as each passes live qualification):** Node-based Valkey cluster mode enabled (`node-cluster`), Serverless Valkey (`serverless`), Node-based & Serverless Redis OSS, and least-privilege Redis ACL user (`acl`).
- **Settings & connection behavior:**
  - `host`, `port` (default `6379`), `region`, `cacheName` (replication group ID or serverless cache name for SigV4 resource signing), `userId` (ElastiCache IAM user ID), `namespace`.
  - `tls`: mandatory strict certificate + hostname verification (`rejectUnauthorized: true`, optional custom `ca` PEM; no insecure bypass). For future `node-cluster` / `serverless` profiles, configure `ioredis.Cluster` with `dnsLookup: (address, cb) => cb(null, address)` so TLS SNI hostname verification is preserved on cluster endpoints.
  - Timeouts & re-auth: `commandTimeoutMs` (default `1000`, bounded `50..10000`), `connectTimeoutMs` (default `3000`), `refreshSkewMs` (default `300000`, 5 min before 900 s IAM token expiry), `reauthIntervalMs` (default `600000`, hard-capped at `600000` ms, minimum scheduling floor `5000` ms).
  - Dedicated rate-limit cluster/serverless cache configured with `maxmemory-policy=noeviction` (or headroom alerts) — never rely on `SELECT != 0` logical databases (unsupported on Cluster Mode Enabled and Serverless).
  - Least-privilege IAM policy: `elasticache:Connect` scoped solely to `arn:aws:elasticache:<region>:<account>:replicationgroup:<id>` (or `serverlesscache:<name>`) and `arn:aws:elasticache:<region>:<account>:user:<userId>`.
  - Least-privilege Redis ACL user (for follow-on `acl` profile): `-@all +evalsha +eval +hmget +hset +hincrby +del +pttl +pexpire +ping ~${namespace}:rl:*` (synced to exact Phase 1 Lua commands).
- **Health probe (`healthcheck`):** Non-mutating `PING` within `commandTimeoutMs`.

### Provider 2: Google Cloud Memorystore (`@open-mercato/enterprise-rate-limit-google-memorystore`)

- **Provider ID:** `open-mercato/google-memorystore`
- **Incremental profile qualification:**
  - **First release profile (initial Zod schema admits ONLY this combination):** Memorystore for Valkey, cluster mode enabled (`product: 'valkey'`, `topology: 'cluster'`), IAM authentication (`authMode: 'iam'` via Google ADC / Workload Identity), strict TLS with required instance CA.
  - **Follow-on profiles (admitted only as each passes live qualification):** Memorystore for Valkey cluster mode disabled (`standalone`), Memorystore for Redis Cluster (`redis-cluster`, IAM + CA TLS), and Memorystore for Redis standalone (`redis`, `AUTH` + CA TLS).
- **Settings & connection behavior:**
  - `host`, `port` (default `6379`), `namespace`, `authMode: 'iam'` (`google-auth-library` `GoogleAuth` requesting `https://www.googleapis.com/auth/cloud-platform`, reading real `credentials.expiry_date` rather than assuming a fixed lifetime).
  - `tls`: **mandatory `ca` PEM** (`managedTlsWithCaSchema` pattern matching `enterprise-cache-provider-google-memorystore`) because Memorystore Valkey/Redis Cluster certificates are issued by an instance-specific private GCP CA. **Shard TLS verification gate:** live qualification MUST prove TLS certificate / IP-SAN / hostname validation on discovered shard connections without ever disabling `rejectUnauthorized`.
  - Cluster options via kit `./resp`: `scaleReads: 'master'` (NEVER read rate-limit state from replicas), `enableOfflineQueue: false` on both `ClusterOptions` and `redisOptions`, `autoResendUnfulfilledCommands: false`, `maxRetriesPerRequest: 0`, proactive re-`AUTH` on existing nodes, new shard joins, and reconnects (`refreshSkewMs: 300000`, scheduling floor `5000` ms).
  - Least-privilege GCP IAM role: `roles/memorystore.dbConnectionUser` (Valkey) or `roles/redis.dbConnectionUser` (Redis Cluster) scoped to the target instance.
- **Health probe (`healthcheck`):** Non-mutating `PING` against writable primary/cluster route within `commandTimeoutMs`.

### Provider 3: Azure Managed Redis (`@open-mercato/enterprise-rate-limit-azure-managed-redis`)

- **Provider ID:** `open-mercato/azure-managed-redis`
- **Incremental profile qualification:**
  - **First release profile (initial Zod schema admits ONLY this combination):** Non-clustered policy (`clusteringPolicy: 'non-clustered'`), Microsoft Entra ID authentication (`authMode: 'entra'`), strict TLS.
  - **Follow-on profiles (admitted only as each passes live qualification):** OSS Cluster policy (`oss-cluster`, `ioredis.Cluster`), Enterprise Cluster policy (`enterprise-proxy`, standalone `ioredis.Redis` over single-key Lua), and access-key auth (`access-key`) with rotation verification.
- **Settings & connection behavior:**
  - `host`, `port` (default `10000`), `namespace`.
  - `auth` (when `entra`, mirroring `enterprise-cache-provider-azure-managed-redis`): `identity` (`'default' | 'managed-identity' | 'workload-identity'`), optional `clientId` (user-assigned managed identity / workload identity app registration client ID), optional `objectId` (principal OID fallback when the Entra JWT omits `oid`), requesting scope `https://redis.azure.com/.default` via `@azure/identity`, refreshing at `expiresOnTimestamp - refreshSkewMs` (`300000` ms default, scheduling floor `5000` ms).
  - Client topology mapping: `non-clustered` and `enterprise-proxy` use standalone `Redis`; `oss-cluster` uses `Cluster` (`scaleReads: 'master'`, `enableOfflineQueue: false` on both `ClusterOptions` and `redisOptions`, `autoResendUnfulfilledCommands: false`).
  - `tls`: mandatory strict TLS with `servername: host` and `rejectUnauthorized: true` (optional `ca` PEM).
  - Least-privilege Azure RBAC / Redis Access Policy: custom data-access policy restricted to the exact Phase 1 Lua command allowlist on `~${namespace}:rl:*` (or `Data Contributor` on the dedicated rate-limit database).
- **Health probe (`healthcheck`):** Non-mutating `PING` within `commandTimeoutMs`.

### Provider 4: Cloudflare Durable Objects (`@open-mercato/enterprise-rate-limit-cloudflare-durable-objects`)

> **Scope note (see Q1):** Confirmed to remain in this umbrella specification as an independently shippable workstream (Phase 2D) isolated on kit root `.`, `worker/tsconfig.json`, and `test:worker` with zero coupling to Phases 1, 2A–2C, or 2E.

- **Provider ID:** `open-mercato/cloudflare-durable-objects`
- **Architecture — Client adapter + pre-bundled companion Worker:**
  1. **Open Mercato Client Adapter:** Server-only Node.js adapter using standard `fetch` and `node:crypto` (zero `ioredis`, zero Cloudflare SDK runtime dep). Sends authenticated HTTPS RPC calls (`POST /v1/ops`, `GET /v1/health`) with per-call `AbortSignal.timeout(timeoutMs)` and **zero automatic retries**.
  2. **Pre-bundled Companion Worker (`dist/worker/index.js` + `worker/` TypeScript source + `worker/tsconfig.json` isolated with `@cloudflare/workers-types` + `worker/wrangler.jsonc` template):** Pre-bundled into a self-contained ESM Worker artifact at package build time so operators can deploy directly with `wrangler deploy` (or Terraform/Pulumi) without fighting `node_modules` resolution or `@types/node` vs `@cloudflare/workers-types` conflicts. Exports `MercatoRateLimitBucketDO` (SQLite-backed Durable Object class, `new_sqlite_classes` migration).
- **Sharding, atomicity & concurrency-safe lifecycle inside `MercatoRateLimitBucketDO`:**
  - The Worker routes each authenticated request by `env.RATE_LIMIT_BUCKETS.idFromName(`${namespace}:${bucketKey}`)` (`bucketKey` is the host's opaque HMAC digest — zero raw IPs/emails enter Cloudflare).
  - **Warm-DO schema safety & indefinite-timer encoding:** Because `ctx.storage.deleteAll()` on SQLite-backed Durable Objects drops ALL SQLite tables while a warm DO stays resident without re-running `constructor()`, the DO runs an idempotent `ensureSchema()` (`CREATE TABLE IF NOT EXISTS bucket_state (id INTEGER PRIMARY KEY CHECK (id = 1), consumed_points INTEGER NOT NULL, window_expires_at_ms INTEGER, blocked_until_ms INTEGER)`) lazily before every SQLite transaction. Both expiry columns use **distinct non-colliding encodings**: `NULL` = unset/none, `-1` = indefinite (`duration === 0` or `block(key, 0)`), and positive epoch ms (`> 0`) = finite expiry — never overloading `0` for unset or indefinite.
  - **Atomic transitions, `delete` cleanup, & concurrency-safe `alarm()`:**
    - Every RPC operation executes inside `this.ctx.storage.sql.transactionSync(...)`, evaluating `now = Date.now()` inline against `window_expires_at_ms` and `blocked_until_ms` (treating `-1` as never-expired and `NULL` as unset) so expired finite state returns absent immediately regardless of alarm timing. When either active timer is indefinite (`-1`), the DO clears any pending alarm via `await this.ctx.storage.deleteAlarm()` instead of scheduling cleanup; when both active timers are finite (or one is finite and the other `NULL`), it schedules `this.ctx.storage.setAlarm(Math.max(windowExpiresAtMs ?? 0, blockedUntilMs ?? 0) + 1000)` when the new expiry extends beyond any existing alarm.
    - `op: 'delete'` executes inside `await this.ctx.blockConcurrencyWhile(async () => { await this.ctx.storage.deleteAll() })` (or deletes the row + calls `await this.ctx.storage.deleteAlarm()`) so successful-login resets clear both state and any scheduled alarm immediately without leaving orphan billable alarm wakeups.
    - `alarm()` executes inside `await this.ctx.blockConcurrencyWhile(async () => { ... })` so incoming `fetch()` calls CANNOT interleave between expiry check and cleanup: it calls `ensureSchema()`, reads `bucket_state`, and if no row exists or if either column is `-1` (indefinite), returns without deleting; otherwise if `now >= Math.max(window_expires_at_ms ?? 0, blocked_until_ms ?? 0)` it executes `await this.ctx.storage.deleteAll()`; otherwise (if a newer write extended expiry) it reschedules `await this.ctx.storage.setAlarm(Math.max(window_expires_at_ms ?? 0, blocked_until_ms ?? 0) + 1000)` so storage never leaks.
- **RPC Authentication, Rotation & Abuse Controls:**
  - Mandatory HTTPS endpoint (`https://...` validated strictly by Zod).
  - Supported `authMode`:
    - `'hmac'` (default): Open Mercato sends `X-OM-RL-Protocol: 1`, `X-OM-RL-Namespace: <namespace>`, `X-OM-RL-Timestamp: <unixMs>`, and `X-OM-RL-Signature: <hex>` computed as HMAC-SHA256 over `${protocolVersion}.${timestampMs}.${method}.${pathWithQuery}.${namespace}.${sha256(body)}`. The Worker verifies timestamp freshness within `±30 s` and constant-time MAC equality (`crypto.subtle.verify`) against `OM_RATE_LIMIT_CF_SIGNING_SECRET` (min 32 bytes) **or** optional `OM_RATE_LIMIT_CF_SIGNING_SECRET_PREVIOUS` for zero-downtime secret rotation. (Note: `±30 s` bounds request freshness while TLS + optional Cloudflare Access mitigate network replay.)
    - `'access-and-hmac'` (recommended for Enterprise Zero Trust): Adds Cloudflare Access Service Token headers (`CF-Access-Client-Id`, `CF-Access-Client-Secret`) validated at Cloudflare's edge in front of the Worker's HMAC verification.
  - **Pre-routing defense:** The Worker enforces an incremental streaming `4 KiB` request-body byte cap (rejecting oversized or chunked floods with `413` without trusting `Content-Length`) and verifies protocol version, namespace, timestamp, and HMAC signature **before** parsing JSON or calling `idFromName()` (preventing unauthenticated DO instantiation/billing).
  - **Worker fail-closed startup:** If `OM_RATE_LIMIT_CF_SIGNING_SECRET` (< 32 bytes) or `OM_RATE_LIMIT_NAMESPACE` is missing in Worker env, every route returns `503` fail-closed.
- **Settings schema (Zod-validated):**
  - `endpoint` (HTTPS URL), `namespace`, `authMode` (`'hmac' | 'access-and-hmac'`), `signingSecret` (min 32 chars), optional `accessClientId` + `accessClientSecret` (required when `authMode === 'access-and-hmac'`), `timeoutMs` (default `1500`, bounded `100..10000`).
- **Health probe (`healthcheck`):** Signed non-mutating `GET /v1/health` carrying `X-OM-RL-Protocol: 1` and `X-OM-RL-Namespace` returning `{ ok: true, protocolVersion: 1, namespaceMatch: true }` without instantiating any Durable Object.

### Provider 5: Vercel Marketplace Upstash Redis (`@open-mercato/enterprise-rate-limit-vercel-upstash`)

- **Provider ID:** `open-mercato/vercel-upstash`
- **Target runtime & service:** Vercel deployments (Vercel Serverless Functions, Vercel Fluid Compute, Next.js Node.js runtime) and external Node.js deployments backed by a **dedicated single-region Upstash Redis database** provisioned via the Vercel Marketplace (never shared with an app cache/KV database that runs LRU eviction or cache flushes).
- **Transport, primary routing & zero-retry guarantee:**
  - Uses `@upstash/redis` over HTTPS REST — connectionless and immune to TCP socket exhaustion during Vercel serverless bursts.
  - Instantiates `new Redis({ url, token, retry: false, automaticDeserialization: false, enableAutoPipelining: false, signal: () => AbortSignal.timeout(timeoutMs) })` — explicitly disabling `@upstash/redis`'s default 5-retry policy and auto-pipelining, and attaching a fresh per-request timeout signal on every HTTP call.
  - **Primary-consistent Lua execution:** Executes the shared single-key deterministic Lua scripts from `@open-mercato/enterprise-rate-limit-kit` via `EVALSHA` (one-shot `NOSCRIPT` → `EVAL` fallback only on explicit `NOSCRIPT` response) for **all** bucket operations — including `get()` (never plain `HGETALL`/`PTTL`, which Upstash Global databases can route to stale read replicas).
  - **Error classification:** Every non-2xx HTTP status (including Upstash HTTP `400` `"ERR max daily request limit exceeded"`, plan-throttled `429`, `401`/`403`, and `5xx`) and any non-`NOSCRIPT` command/network error maps to sanitized `unavailable` — NEVER misclassified as an end-user rate-limit `429`.
- **Settings schema (Zod-validated):**
  - `url` (HTTPS URL, strict TLS; non-HTTPS rejected), `token` (non-empty REST token), `namespace`, `timeoutMs` (default `1500`, bounded `100..10000`).
  - **Vercel Marketplace env conventions (`RUNBOOK.md`):** App registration reads `OM_RATE_LIMIT_VERCEL_UPSTASH_URL` / `OM_RATE_LIMIT_VERCEL_UPSTASH_TOKEN` targeting a dedicated single-region Regional Upstash database. Operators who provision a dedicated rate-limit Upstash integration on Vercel Marketplace may wire `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` (or legacy `KV_REST_API_URL` / `KV_REST_API_TOKEN`) explicitly inside `src/providers/rate-limit.ts`, with a prominent runbook warning NEVER to point rate limiting at a shared application cache/KV database or a Global multi-region read-replica database.
- **Health probe (`healthcheck`):** Non-mutating `PING` over HTTPS REST with `retry: false` and `signal: () => AbortSignal.timeout(timeoutMs)`.

### App registration example (`apps/mercato/src/providers/rate-limit.ts`)

_(Illustrative placeholder — exact host import path and registration type reconcile with PR #11890 Phase 1–2 in Phase 1 Step 1.)_

```typescript
import type { RateLimitProviderRegistration } from '@open-mercato/shared/lib/ratelimit/provider'
import { createAwsElastiCacheRateLimitRegistration } from '@open-mercato/enterprise-rate-limit-aws-elasticache/registration'

export const rateLimitProviders: RateLimitProviderRegistration[] = [
  createAwsElastiCacheRateLimitRegistration({
    settings: () => ({
      deploymentMode: 'node-standalone',
      engine: 'valkey',
      host: process.env.OM_RATE_LIMIT_AWS_HOST,
      port: Number(process.env.OM_RATE_LIMIT_AWS_PORT ?? 6379),
      region: process.env.OM_RATE_LIMIT_AWS_REGION ?? process.env.AWS_REGION,
      cacheName: process.env.OM_RATE_LIMIT_AWS_CACHE_NAME,
      authMode: 'iam',
      userId: process.env.OM_RATE_LIMIT_AWS_IAM_USER_ID,
      namespace: process.env.OM_RATE_LIMIT_NAMESPACE,
    }),
  }),
]
```

Setting `OM_RATE_LIMIT_PROVIDER=open-mercato/aws-elasticache`, `OM_ENABLE_ENTERPRISE_MODULES=true`, and `OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS=true` activates AWS ElastiCache uniformly across web and worker processes while leaving all other commercial packages uninstalled.

## 📝 Data Model

No Mercato PostgreSQL entities, MikroORM migrations, or database credential tables are added by any package in this specification.

- **Transient counter state only:** Each cloud store holds only ephemeral, namespace-scoped counter records keyed by the OSS host's deployment-scoped keyed HMAC digest (`opaqueBucketKey`) — containing integer `consumedPoints` and window/block expiry metadata.
- **PII & secret hygiene:** Raw client IP addresses, login emails, API key prefixes, tenant IDs, and route keys NEVER leave the OSS host in plaintext; only the opaque host-derived bucket digest is transmitted to AWS, GCP, Azure, Cloudflare, or Vercel/Upstash. Cloud credentials, IAM/Entra/ADC tokens, CA certificates, HMAC secrets, and Upstash REST tokens live solely in runtime secret injection and process memory — never persisted in PostgreSQL, never serialized in diagnostics, and scrubbed from all errors and telemetry.
- **Cloudflare Durable Object internal SQLite table (inside the operator's Cloudflare Worker, outside Mercato PostgreSQL):** Single-row table `bucket_state(id, consumed_points, window_expires_at_ms, blocked_until_ms)` (with nullable expiry columns: `NULL` = unset, `-1` = indefinite, positive epoch ms = finite expiry) per bucket DO, lazily created via `CREATE TABLE IF NOT EXISTS` before every access and deleted via `blockConcurrencyWhile` in `alarm()` on finite expiry or `op: 'delete'`.

## 📝 API Contracts

- **Host contracts unchanged:** `RateLimiterService`, its DI key (`rateLimiterService`), `getCachedRateLimiterService()`, `RateLimitConfig`, `RateLimitResult`, `checkRateLimit()`, HTTP `429` headers (`Retry-After`, `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`), fail-closed `503` behavior, and `RATE_LIMIT_ENABLED=false` semantics remain strictly unchanged.
- **No new Mercato HTTP routes or ACL features:** Operator setup uses deployment environment variables, `src/providers/rate-limit.ts`, and existing process readiness/telemetry channels.
- **Cloudflare Companion Worker internal RPC contract (provider-private, Zod `discriminatedUnion('op', ...)` validated on both sides, body streaming-capped at `4 KiB`, authenticated via HMAC + `X-OM-RL-Protocol: 1` + `X-OM-RL-Namespace` before JSON parse or DO routing):**
  - `GET /v1/health` → `200 { ok: true, protocolVersion: 1, namespaceMatch: true }` | `401` (auth/timestamp invalid) | `403` (namespace mismatch) | `426` (protocol mismatch) | `503` (Worker misconfigured).
  - `POST /v1/ops` with discriminated union payload:
    - `{ op: 'consume', bucketKey, limit: { points, durationSec, blockDurationSec }, weight }`
    - `{ op: 'get', bucketKey, limit }`
    - `{ op: 'delete', bucketKey }`
    - `{ op: 'penalty', bucketKey, limit, points }`
    - `{ op: 'reward', bucketKey, limit, points }`
    - `{ op: 'block', bucketKey, limit, durationSec }`
  - Response: `200 { found: boolean, allowed?: boolean, consumedPoints?: number, remainingPoints?: number, msBeforeNext?: number }` | `400` (invalid schema) | `401`/`403`/`413`/`426` | `500`/`503` (mapped by client to `unavailable`).

## 📝 UI/UX

No new backoffice, portal, or settings UI screens are added. Consistent with `.ai/specs/2026-12-07-distributed-rate-limit-providers.md`, rate-limit store selection, cloud credentials, and key namespaces are deployment-wide infrastructure settings configured via environment variables and `src/providers/rate-limit.ts`, surfaced through existing process readiness and sanitized telemetry channels.

## 📝 Implementation-time live verification

Mirroring `.ai/specs/enterprise/2026-11-24-managed-cloud-cache-providers.md`, each advertised cloud profile requires live verification before promotion:

1. **Approved non-production sandbox:** The cloud environment owner designates a disposable or isolated **non-production** resource for each profile (ElastiCache cluster/serverless cache, Memorystore instance, Azure Managed Redis instance, Cloudflare Worker + Durable Objects namespace, or Vercel Marketplace single-region Upstash Redis database) with an isolated test namespace and synthetic traffic only.
2. **Protected secret injection:** Credentials (AWS IAM role/OIDC, GCP Workload Identity/ADC, Azure Entra principal/Managed Identity, Cloudflare Access Service Token + HMAC secret, Upstash REST token) are supplied exclusively through protected CI secret stores or approved local secret runners — never copied into chat, Git, PRs, CLI arguments, or test reports.
3. **Live conformance & resilience suite:** Execute the shared OSS rate-limit conformance suite plus Enterprise resilience checks from two independent client processes against the live endpoint: concurrent `consume` atomicity (zero undercounting), `get`/`delete`/`penalty`/`reward`/`block`, crossing-call-only auto-block, window + block expiry, forced timeout/socket-drop returning `unavailable` without double-consumption, short-lived credential refresh & reconnect (AWS/GCP/Azure), shard TLS certificate/SAN verification (GCP), DO warm-post-alarm + concurrent-write cleanup and dual-secret HMAC rotation (Cloudflare), and secret redaction across induced auth/TLS/network errors.
4. **Redacted evidence record:** Record package version, cloud engine/product version, topology/auth profile ID, verification date, runner/job reference, pass/fail totals, and clean namespace teardown. Never include endpoints with credentials, account IDs, tokens, or raw secrets.
5. **Per-profile promotion gate:** Missing credentials or unreachable sandboxes record the profile as `blocked` (never `passed`). Container Valkey/Redis tests (AWS/GCP/Azure), Miniflare/`@cloudflare/vitest-pool-workers` tests (Cloudflare), and mock HTTP tests (Vercel Upstash) run as mandatory CI preflight, but NEVER substitute for live cloud qualification.

## 📝 Migration & Backward Compatibility

- **Strictly additive opt-in:** All six packages are optional commercial Enterprise packages. Existing OSS deployments using `RATE_LIMIT_STRATEGY=memory`, `RATE_LIMIT_STRATEGY=redis`, or the planned OSS PostgreSQL provider are completely unaffected and incur zero new dependencies, migrations, or config requirements.
- **No contract breaks (`BACKWARD_COMPATIBILITY.md`):** Preserves `RateLimiterService`, `RateLimitConfig`, `RateLimitResult`, `checkRateLimit`, DI tokens, and all HTTP headers.
- **Coordinated cutover & rollback:** Follows `.ai/specs/2026-12-07-distributed-rate-limit-providers.md`: pre-stage the cloud resource, credentials, package, and `src/providers/rate-limit.ts` registration; verify `healthcheck` from a staging/canary probe; roll out all web/worker replicas as one cohort with the same `OM_RATE_LIMIT_PROVIDER`, deployment namespace, and host digest key. Switching backends starts a fresh enforcement window (hold the previous backend until active transient blocks expire if full block duration must survive cutover). Roll back by reverting `OM_RATE_LIMIT_PROVIDER` across the cohort and verifying readiness; expired cloud buckets clean themselves up automatically via TTL or DO alarms.

## 📝 Edge Cases & Failure Scenarios

| Condition | Handling | Residual risk |
| --- | --- | --- |
| Mutation timeout or TCP socket drop after cloud store committed | Return `unavailable` with **zero automatic retry** (`autoResendUnfulfilledCommands: false`, `maxRetriesPerRequest: 0`, `enableOfflineQueue: false` on Cluster & Redis; `retry: false` on Upstash; single-attempt `fetch` on Cloudflare). Host applies fail-closed `503` (for `requireShared` + `failClosed`) or caller-permitted local insurance, and emits a sanitized telemetry error. | An external HTTP client that retries may consume an additional point. |
| Short-lived IAM / Entra / GCP token expires during pool idle, reconnect, or new cluster shard join | Kit `./resp` refreshes cached tokens proactively at `expiry - refreshSkewMs` (5 min default; ElastiCache `<=10 m` cap; Google real `expiry_date`; 5 s scheduling floor) and re-`AUTH`s every live and newly joined connection; expired/denied auth surfaces `unavailable` with redacted error. | Identity provider outage (STS / Entra / GCP IAM) renders rate-limit checks unavailable until IDP recovers. |
| ElastiCache Serverless `0`-key Lua or Azure Enterprise Proxy `CROSSSLOT` rejection | All kit Lua scripts operate on exactly one `KEYS[1]` bucket key with relative `PTTL`/`PEXPIRE` (zero `TIME`, zero multi-key access); verified by unit + live profile gates. | Future contract additions touching multiple keys would require a new contract version and topology re-qualification. |
| Zero-duration limits (`duration === 0` or `block(key, 0)`) or repeated denied `consume()` retries | Lua scripts explicitly distinguish `PTTL == -1` (indefinite) from `PTTL == -2` (missing/expired), use separate sentinels (`-1` unset vs `-2` indefinite) in any dual-expiry hash, follow OSS Phase 1 characterization for mixed indefinite+finite pairs, and trigger `blockDuration` only on the crossing call (`consumed <= points + weight`). Cloudflare DO stores `-1` for indefinite timers (`NULL` for unset) and calls `deleteAlarm()` so indefinite buckets are never wiped. | Must re-run conformance if OSS characterization semantics change. |
| Cloudflare Durable Object `alarm()` races with incoming `consume()`, drops SQLite tables on a warm DO, or leaves orphan alarms after `delete` | `alarm()` runs inside `blockConcurrencyWhile` (skipping `-1` indefinite timers, re-checking finite expiry before `deleteAll()`, and rescheduling `setAlarm` if extended); `op: 'delete'` clears both state and alarm inside `blockConcurrencyWhile`; every SQLite access calls lazy `CREATE TABLE IF NOT EXISTS bucket_state (...)`. | Temporarily higher DO storage usage until delayed alarm executes. |
| Cloudflare HMAC secret rotation or clock/protocol skew | Worker verifies both `OM_RATE_LIMIT_CF_SIGNING_SECRET` and optional `OM_RATE_LIMIT_CF_SIGNING_SECRET_PREVIOUS` (zero-downtime rotation); rejects timestamps outside `±30 s` (`401`), namespace mismatches (`403`), and protocol mismatches (`426`) before JSON parsing or DO routing. | Operators must deploy companion Worker upgrades in lockstep on protocol version bumps (documented in `RUNBOOK.md`). |
| Vercel Upstash REST returns HTTP `400` (daily limit exceeded), plan-throttled `429`, or `5xx` | Adapter maps all non-2xx statuses and non-`NOSCRIPT` errors to `unavailable` (never confusing Upstash quota errors with an end-user rate-limit `429`), with `retry: false`. | Under-provisioned Upstash tier triggers fail-closed `503` on required-shared routes until capacity is upgraded. |
| Managed Redis/Valkey runs out of memory with LRU eviction enabled | Runbooks mandate a dedicated rate-limit store with `noeviction` (or headroom alerts); `OOM` errors surface as `unavailable` rather than silent allow. | Misconfigured `allkeys-lru` on a shared cache could prematurely evict active auth blocks. |
| Enterprise activation flag missing on one process (e.g., worker or one replica) | Dual-flag gate fails closed at bootstrap before SDK load or network dial, failing process readiness so traffic is never routed to an unactivated replica. | Misconfigured deploy blocks rollout until both env flags are set consistently. |

## 📝 Risks & Impact Review

| Scenario | Severity & Affected Area | Mitigation & Residual Risk |
| --- | --- | --- |
| **OSS prerequisite drift:** PR #11890 (`2026-12-07-distributed-rate-limit-providers.md`) is design-only; exact v1 TypeScript store interface names, env vars, and single-vs-dual expiry characterization may shift during OSS implementation | **High** · All 6 Enterprise packages | Phase 1 starts ONLY after PR #11890's Phase 1–2 OSS contract and conformance kit merge to `main`; Phase 1 Step 1 reconciles all placeholder names and Lua state layout against merged OSS characterization tests. Residual: minor signature alignment when Phase 1 begins. |
| **Uncertain-write retry double-counting or silent fail-open** on `ioredis` (`autoResendUnfulfilledCommands`, Cluster offline queue) or Upstash HTTP retries | **High** · Auth brute-force & cart promotion safety | Enforce `autoResendUnfulfilledCommands: false`, `maxRetriesPerRequest: 0`, `enableOfflineQueue: false` (Cluster & Redis), `retry: false` (Upstash), and single-attempt `fetch` (Cloudflare), verified by socket-drop-after-execution and HTTP-timeout fault-injection tests. Residual: external client retries remain outside server control. |
| **Cloud SDK or commercial package leakage** into OSS installs or public npm publish graph | **High** · Enterprise licensing & OSS supply chain | Mark all 6 packages `private: true`, `SEE LICENSE IN LICENSE.md`, `publishConfig.access: "restricted"`; verify packed OSS/standalone tarballs and `@types/*`-in-`dependencies` in Phase 1 CI tests. Residual: release pipelines must keep private packages on the commercial registry path. |
| **Memorystore shard TLS hostname / IP-SAN mismatch** on cluster discovery | **High** · GCP Memorystore Valkey/Redis Cluster | Require `tls.ca` in Zod schema and verify real shard certificate/SAN validation during Phase 2B live qualification; never advertise `rejectUnauthorized: false`. Residual: cluster profile stays blocked until live TLS verification passes. |
| **Cloudflare companion Worker security & high-cardinality DO billing amplification** | **High** · Cloudflare DO adapter security & cost | Enforce streaming `4 KiB` cap and HMAC (or Access + HMAC) verification BEFORE JSON parsing or `idFromName()` DO routing; fail closed when Worker secrets are unset; document Cloudflare WAF ingress rate-limiting in `RUNBOOK.md` to shed high-cardinality credential-stuffing/DDoS before per-bucket DO instantiation + `alarm()` billing doubles per key. Residual: operator owns Worker deployment and WAF tier in their Cloudflare account. |
| **Upstash multi-region read-replica staleness or shared-cache eviction** | **Medium** · Vercel Upstash adapter | Route `get()` through Lua `EVALSHA` (enforcing primary execution) and mandate a dedicated single-region Regional Upstash DB in `RUNBOOK.md` (explicitly warning against sharing an app KV/cache DB). Residual: cross-region RTT adds latency for geographically distant Vercel regions. |
| **Sandbox availability delaying live qualification** | **Medium** · Release schedule | Container (Valkey/Redis), Miniflare (`test:worker`), and mock HTTP (Upstash) preflight suites run without secrets; each cloud vendor ships independently so one blocked sandbox never stalls another vendor. |

## 📝 Integration coverage

Every implementation PR MUST ship self-contained tests that create and clean up their own fixtures:

| Surface | Required coverage |
| --- | --- |
| **Enterprise gate, subpath split & packaging isolation (Phase 1)** | Packed standalone app install test proving OSS install contains zero `@open-mercato/enterprise-rate-limit-*` packages or cloud SDKs; tarball check verifying `@types/*` referenced by exports live in `dependencies` and kit root `.` does not pull `ioredis`; gated `/registration` test proving both `OM_ENABLE_ENTERPRISE_MODULES` and `OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS` are enforced before `settings()`, SDK import, or socket creation across web and worker bootstrap. |
| **Single-key Lua & zero-resend conformance (Phase 1)** | Execute the full OSS v1 rate-limit conformance suite (`consume`, `get`, `delete`, `penalty`, `reward`, `block`, weighted points, zero-duration `PTTL == -1`, crossing-call-only auto-block, expiry, reward-under-block, `NOSCRIPT` reload, and socket-drop-after-execution proving zero re-send with `autoResendUnfulfilledCommands: false`) against real Valkey and Redis containers. |
| **Managed RESP providers (Phases 2A–2C)** | Unit tests for strict first-profile Zod schemas (rejecting unqualified modes), IAM/ADC/Entra credential refresh (`refreshSkewMs: 300_000`, `reauthFloorMs: 5_000`), reconnect/shard re-auth, `enableOfflineQueue: false` on Cluster & Redis, and secret redaction; container preflight against Valkey/Redis; two-replica live qualification against authorized AWS ElastiCache, GCP Memorystore (including shard TLS CA/SAN), and Azure Managed Redis sandboxes. |
| **Cloudflare Durable Objects (Phase 2D)** | Isolated `test:worker` script using `@cloudflare/vitest-pool-workers` (Miniflare, kept separate from root Jest `yarn test` and using isolated `worker/tsconfig.json`) exercising `MercatoRateLimitBucketDO` concurrency atomicity, `blockConcurrencyWhile` `alarm()` + warm-post-alarm table recreation, early-alarm rescheduling, indefinite `duration === 0` / `block(key, 0)` non-expiry + `deleteAlarm()`, `op: 'delete'` alarm cleanup, dual-secret HMAC rotation, `±30 s` freshness rejection, signed `/v1/health` namespace check, streaming `4 KiB` cap before DO routing, and client timeout -> `unavailable` with zero retry; live sandbox qualification against a deployed non-prod Worker. |
| **Vercel Marketplace Upstash Redis (Phase 2E)** | Unit + local HTTP stub tests verifying `retry: false`, `enableAutoPipelining: false`, per-request `signal: () => AbortSignal.timeout(...)`, `get()` routed via `EVALSHA`, Upstash HTTP `400` daily-limit / `429` / `5xx` -> `unavailable` mapping (never false end-user `429`), HTTPS enforcement, and secret redaction; two-replica live qualification against an authorized non-prod single-region Upstash Redis database. |
| **End-to-end host paths (all Phase 2 workstreams)** | Run the OSS two-replica catch-all dispatcher probe, auth login + successful-login reset flow, and cart fail-closed `503` mutation flow against the qualified adapter using owned test fixtures cleaned up in `finally`. |

## 📋 Phasing

**Prerequisite:** Phase 1–2 of `.ai/specs/2026-12-07-distributed-rate-limit-providers.md` (OSS `src/providers/rate-limit.ts` contract v1, `OM_RATE_LIMIT_PROVIDER`, host keyed-digest hashing, and characterization/conformance suite) merged on `main`.

1. **Phase 1 — Shared Enterprise kit, dual-flag gate, single-key Lua & `./resp` harness:** Ship `@open-mercato/enterprise-rate-limit-kit` with root `.` (zero `ioredis`) and `./resp` (optional `ioredis` peer) subpaths, dual-flag activation gate, single-key deterministic Lua suite reconciled to OSS characterization, credential refresh & zero-resend helpers, error scrubbing, and packaging/container/live qualification harnesses.
2. **Phase 2A — AWS ElastiCache (`@open-mercato/enterprise-rate-limit-aws-elasticache`):** Independently shippable; first release profile is Node-based Valkey (cluster mode disabled, IAM + TLS), followed incrementally by cluster-mode, Serverless, Redis OSS, and ACL profiles.
3. **Phase 2B — Google Cloud Memorystore (`@open-mercato/enterprise-rate-limit-google-memorystore`):** Independently shippable; first release profile is Memorystore for Valkey (cluster mode enabled, IAM/ADC + required CA TLS), followed incrementally by Valkey standalone, Redis Cluster, and standalone Redis AUTH profiles.
4. **Phase 2C — Azure Managed Redis (`@open-mercato/enterprise-rate-limit-azure-managed-redis`):** Independently shippable; first release profile is Non-clustered with Microsoft Entra ID + TLS, followed incrementally by OSS Cluster, Enterprise Proxy, and access-key rotation profiles.
5. **Phase 2D — Cloudflare Durable Objects (`@open-mercato/enterprise-rate-limit-cloudflare-durable-objects`):** Independently shippable; ships both the Node.js HTTPS RPC client adapter and the pre-bundled companion Worker (`MercatoRateLimitBucketDO`) + Wrangler/IaC & WAF runbook.
6. **Phase 2E — Vercel Marketplace Upstash Redis (`@open-mercato/enterprise-rate-limit-vercel-upstash`):** Independently shippable; ships the zero-retry HTTPS REST adapter over `@upstash/redis` reusing the kit's root single-key Lua scripts + Vercel Marketplace runbook.

No Phase 2 vendor workstream depends on any other Phase 2 vendor's code, sandbox, or release schedule.

## 📋 Implementation Plan

### Phase 1 — Shared Enterprise kit & qualification harness

1. **Reconcile with merged OSS v1 contract:** Confirm exact TypeScript interface names, env vars, error taxonomy, and single-vs-dual expiry characterization tests merged from `.ai/specs/2026-12-07-distributed-rate-limit-providers.md`; pin `peerDependencies` on `@open-mercato/shared`.
2. **Scaffold `@open-mercato/enterprise-rate-limit-kit` root (`.`):** Create workspace manifest (`private: true`, `SEE LICENSE IN LICENSE.md`, `publishConfig.access: "restricted"`, `LICENSE.md`, zero `ioredis` runtime dep, no `openMercato.rateLimitProvider` provider ID), dual-flag fail-closed activation helpers (`OM_ENABLE_ENTERPRISE_MODULES` + `OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS`), gated registration wrapper, and credential/error redaction utilities. Add unit tests proving zero SDK/settings evaluation when either flag is off.
3. **Implement single-key deterministic Lua scripts & `./resp` managed runner:** Implement `consume`, `get`, `delete`, `penalty`, `reward`, and `block` single-key (`KEYS[1]`, `PTTL`/`PEXPIRE`, zero `TIME`, `PTTL == -1`/`-2` handling, crossing-call-only auto-block) Lua scripts in root `.`, and implement `./resp` (optional `ioredis` peer) with `autoResendUnfulfilledCommands: false`, `maxRetriesPerRequest: 0`, `enableOfflineQueue: false` on both `ClusterOptions` and `redisOptions`, proactive credential refresh (`refreshSkewMs: 300_000`, `reauthFloorMs: 5_000`), and `EVALSHA` → one-shot `NOSCRIPT` → `EVAL`. Verify against real Valkey and Redis containers via the OSS conformance suite plus socket-drop-after-execution zero-resend test.
4. **Add packaging isolation & live-harness scaffold:** Add tarball inspection tests confirming zero leakage into OSS packages/create-app template, zero `ioredis` in kit root `.`, and all export-referenced `@types/*` in `dependencies`; add the redacted live-sandbox runner contract. Update `packages/enterprise/LICENSE.md`, `packages/enterprise/README.md`, and `apps/docs/docs/enterprise/overview.mdx`.

### Phase 2A — AWS ElastiCache (`@open-mercato/enterprise-rate-limit-aws-elasticache`)

1. **Implement first-profile adapter & gated `/registration`:** Add strict Zod settings admitting only the first release profile (`node-standalone`, `valkey`, `iam`, strict TLS), IAM SigV4 token signer (`refreshSkewMs: 300_000`, `reauthIntervalMs <= 600_000`, 5 s floor), kit `./resp` zero-resend client, and non-mutating `PING` healthcheck. Verify with unit + Valkey container preflight tests.
2. **Qualify first live profile & publish runbook:** Run two-replica live conformance, auth reset, cart fail-closed `503`, and IAM token refresh/reconnect tests against **Node-based Valkey, cluster mode disabled, IAM + TLS**; publish `RUNBOOK.md` and redacted evidence. Widen Zod schemas and qualify `node-cluster` / `serverless` (with `dnsLookup` SNI preservation), Redis OSS, and ACL profiles incrementally.

### Phase 2B — Google Cloud Memorystore (`@open-mercato/enterprise-rate-limit-google-memorystore`)

1. **Implement first-profile adapter & gated `/registration`:** Add strict Zod settings admitting only **Memorystore for Valkey, cluster mode enabled, IAM + required `tls.ca`**, `google-auth-library` ADC token refresh reading real `credentials.expiry_date` (`refreshSkewMs: 300_000`, 5 s floor), shard-join re-`AUTH`, `scaleReads: 'master'`, and unit + Valkey container preflight tests.
2. **Qualify first live profile & publish runbook:** Run two-replica live conformance, shard TLS certificate/IP-SAN verification, and IAM refresh tests against **Memorystore for Valkey, cluster mode enabled, IAM + CA TLS**; publish `RUNBOOK.md` and redacted evidence. Widen schemas and qualify remaining Valkey/Redis profiles incrementally.

### Phase 2C — Azure Managed Redis (`@open-mercato/enterprise-rate-limit-azure-managed-redis`)

1. **Implement first-profile adapter & gated `/registration`:** Add strict Zod settings admitting only **Non-clustered, Microsoft Entra ID (`identity`, optional `clientId` / `objectId`), strict TLS (`port: 10000`)**, `@azure/identity` proactive `AUTH` refresh (`https://redis.azure.com/.default`, `refreshSkewMs: 300_000`, 5 s floor), and unit + container preflight tests.
2. **Qualify first live profile & publish runbook:** Run two-replica live conformance and Entra token refresh/reconnect tests against **Non-clustered, Microsoft Entra ID, TLS**; publish `RUNBOOK.md` and redacted evidence. Widen schemas and qualify OSS Cluster (`Cluster`), Enterprise Proxy (`Redis`), and access-key rotation profiles incrementally.

### Phase 2D — Cloudflare Durable Objects (`@open-mercato/enterprise-rate-limit-cloudflare-durable-objects`)

1. **Implement companion Worker (`worker/`) & `MercatoRateLimitBucketDO`:** Build the isolated `worker/tsconfig.json` (`@cloudflare/workers-types`), pre-bundled `dist/worker/index.js` build step, Zod `discriminatedUnion('op', ...)` `/v1/ops` and `/v1/health` routes, streaming `4 KiB` body cap and pre-parse HMAC-SHA256 verification (dual-secret rotation, `±30 s` freshness, signed protocol + namespace) + optional Access headers, lazy `CREATE TABLE IF NOT EXISTS` with nullable/sentinel expiry columns (`NULL` unset, `-1` indefinite), `transactionSync` state transitions, `deleteAlarm()` on indefinite timers and `op: 'delete'`, and `blockConcurrencyWhile` `alarm()` `deleteAll()` / reschedule logic. Ship `wrangler.jsonc` template and pass full conformance + warm-post-alarm + indefinite-timer + concurrency tests via isolated `test:worker` (`@cloudflare/vitest-pool-workers`).
2. **Implement Node.js client adapter, gated `/registration`, & live qualification:** Build the zero-retry HTTPS `fetch` client (using kit root `.` only — zero `ioredis`) with per-call `AbortSignal.timeout`, protocol/namespace checks, and secret scrubbing. Verify against local Miniflare and then run two-replica live qualification against an authorized non-production Cloudflare Worker + DO namespace; publish `RUNBOOK.md` (including Wrangler/IaC deployment, zero-downtime secret rotation, and WAF ingress pre-filter guidance) and redacted evidence.

### Phase 2E — Vercel Marketplace Upstash Redis (`@open-mercato/enterprise-rate-limit-vercel-upstash`)

1. **Implement adapter & gated `/registration`:** Wrap `@upstash/redis` (using kit root `.` only — zero `ioredis`) with `retry: false`, `enableAutoPipelining: false`, `signal: () => AbortSignal.timeout(timeoutMs)`, strict HTTPS validation, shared single-key Lua `EVALSHA` (including `get()` for primary routing) + one-shot `NOSCRIPT` fallback, and non-2xx (`400` daily limit, `429`, `5xx`) -> `unavailable` mapping. Verify with unit + fault-injection HTTP stub tests proving zero retries on timed-out mutations.
2. **Qualify live profile & publish runbook:** Run two-replica live conformance, auth reset, and cart fail-closed `503` tests against an authorized non-production dedicated single-region Upstash Redis database; publish `RUNBOOK.md` (mandating a dedicated single-region database, documenting `OM_RATE_LIMIT_VERCEL_UPSTASH_*` and opt-in Vercel Marketplace wiring) and redacted evidence.

### Archive Step (on implementation PRs)

- As Phase 1 and each Phase 2A–2E workstream merges with verified evidence, archive its applicable Delta and qualified support matrix into `.ai/specs/enterprise/capabilities/enterprise-rate-limit-providers.md`.

## 📝 Final Compliance Report — 2026-12-11

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `.ai/specs/AGENTS.md`
- `packages/enterprise/AGENTS.md`
- `packages/shared/AGENTS.md`
- `BACKWARD_COMPATIBILITY.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
| --- | --- | --- | --- |
| `.ai/specs/AGENTS.md` | Enterprise-only specs live in `.ai/specs/enterprise/` with `{YYYY-MM-DD}-{title}.md` naming (no `SPEC-ENT-*` prefix) | Compliant | Located at `.ai/specs/enterprise/2026-12-11-enterprise-rate-limit-providers.md` |
| `packages/enterprise/AGENTS.md` | Commercial provider packages named `packages/enterprise-*` (`@open-mercato/enterprise-*`) with `private: true`, `SEE LICENSE IN LICENSE.md`, `publishConfig.access: "restricted"`, `edition: "enterprise"` (provider packages), `LICENSE.md`, runtime activation gate (`OM_ENABLE_ENTERPRISE_MODULES=true`, fail closed, no OSS fallback), linked from `packages/enterprise/{LICENSE,README}.md` + `apps/docs/docs/enterprise/overview.mdx` | Compliant | Specified in Architecture and Phase 1–2 implementation steps for all 6 packages |
| `packages/enterprise/AGENTS.md` | Keep any published `@types/*` referenced by exported enterprise sources in `dependencies`, not `devDependencies` | Compliant | Enforced in Architecture packaging contract and Phase 1 Step 4 tarball check |
| `packages/enterprise/AGENTS.md` | Never put commercial-only behavior or cloud SDKs into OSS packages | Compliant | Zero cloud SDKs or commercial deps in `@open-mercato/shared`, `@open-mercato/core`, `apps/mercato`, or `packages/create-app/template`; verified by tarball isolation tests |
| `root AGENTS.md` | Never expose cross-tenant data, hard-code user-facing strings, or log credentials/raw tokens | Compliant | Host transmits only deployment-scoped opaque HMAC bucket digests; all credentials/tokens scrubbed from errors, logs, and live reports |
| `root AGENTS.md` | Use structured logging (`createLogger`) and `reportTelemetryError` / `reportError` on recorded errors | Compliant | Host error-reporting & telemetry channels preserved; no raw `console.*` |
| `packages/shared/AGENTS.md` | Precise TypeScript types, Zod schemas + `z.infer`, no `any`, zero domain imports | Compliant | Every provider settings schema and Cloudflare RPC `discriminatedUnion` uses strict Zod schemas |
| `BACKWARD_COMPATIBILITY.md` | Preserve existing `RateLimiterService`, DI key, HTTP 429/503 responses, and stock `memory`/`redis` behavior | Compliant | Purely additive opt-in commercial packages; zero breaking changes |
| `root AGENTS.md` (Data / UI / Money / Encryption maps) | `Money`, `CrudForm`, `DataTable`, `encryption.ts`, DS tokens | N/A | Infrastructure counter stores only — no Mercato DB entities, money fields, or UI screens |

### Internal Consistency Check

| Check | Status | Notes |
| --- | --- | --- |
| Package names, subpaths & provider IDs consistent across TLDR, Delta, Architecture, Phasing, and Implementation Plan | Pass | 1 kit (`.` + `./resp`) + 5 provider packages aligned identically |
| Uncertain-write zero-retry invariant consistent across RESP and HTTP providers | Pass | `autoResendUnfulfilledCommands: false`, `maxRetriesPerRequest: 0`, `enableOfflineQueue: false` on Cluster & Redis; `retry: false` + per-request `signal` factory on Upstash; single-attempt `fetch` on Cloudflare |
| First-profile Zod gating aligned with live qualification Delta | Pass | Initial schemas admit only each provider's first qualified profile |
| Prerequisite dependency on OSS PR #11890 explicitly tracked | Pass | Documented in Prior spec drift (with illustrative placeholder note), Risks, and Phasing |
| Risks cover all external calls, auth refresh, DO concurrency/billing, licensing, and rollback paths | Pass | Covered in Edge Cases, Risks & Impact Review, and Migration & Backward Compatibility |

### Non-Compliant Items
None.

### Verdict
- **Compliant — ready for implementation (after OSS PR #11890 Phase 1–2 merges)**: All technical, security, grounding, and scope-resolution items (including Q1) are resolved.

## Changelog

- 2026-12-11: Drafted Enterprise distributed rate-limit provider architecture for AWS ElastiCache, Google Cloud Memorystore, Azure Managed Redis, Cloudflare Durable Objects, and Vercel Marketplace Upstash Redis extending `.ai/specs/2026-12-07-distributed-rate-limit-providers.md` (PR #11890).
- 2026-12-11: Incorporated all 12 findings from fresh-context adversarial staff-engineer review:
  - Fixed single-key Lua dual-expiry offset model, `PTTL == -1`/`-2` handling, crossing-call-only auto-block, and OSS Phase 1 characterization gate.
  - Added `autoResendUnfulfilledCommands: false` and dual `ClusterOptions`/`redisOptions` `enableOfflineQueue: false` across `./resp` managed clients.
  - Separated `refreshSkewMs` (5 min) from the 5 s re-auth scheduling floor; aligned AWS (`dnsLookup` SNI, no `SELECT != 0`), GCP (mandatory `tls.ca`), and Azure (`identity`/`objectId`, standalone vs Cluster mapping) with `enterprise-cache-provider-*` and strict first-profile Zod gating.
  - Hardened Cloudflare Durable Objects (`blockConcurrencyWhile` in `alarm()`, lazy `CREATE TABLE IF NOT EXISTS`, early-alarm reschedule, dual-secret HMAC rotation, signed protocol + namespace on `/v1/health`, streaming `4 KiB` cap before JSON parse/DO routing, discriminated-union `/v1/ops`, pre-bundled Worker dist + isolated `worker/tsconfig.json` + `test:worker`, WAF billing-amplification mitigation).
  - Hardened Vercel Upstash (`signal: () => AbortSignal.timeout(...)`, `get()` via Lua `EVALSHA` for primary routing, dedicated single-region DB runbook requirement, HTTP `400` daily-limit / `429` / `5xx` -> `unavailable`).
  - Split kit into `.` (zero `ioredis`) and `./resp` (optional `ioredis` peer); aligned Redis ACL allowlist, kit manifest scope, `@types/*` dependency check, and OSS PR #11890 illustrative placeholder note; flagged Q1 `⚠ NEEDS HUMAN CONFIRMATION` per the reviewer's `SPLIT` recommendation on Phase 2D.

- 2026-12-12: Addressed PR #12310 specification review technical findings:
  - Separated dual-expiry Lua sentinels (`-1` unset vs `-2` indefinite) with explicit sentinel guards and documented the mixed indefinite+finite `PTTL == -1` rule.
  - Updated Cloudflare DO `bucket_state` expiry columns to nullable (`NULL` unset, `-1` indefinite, positive epoch ms finite) with `deleteAlarm()` on indefinite timers and `op: 'delete'`, plus `test:worker` coverage.
  - Aligned Azure Entra field name (`clientId`) with `enterprise-cache-provider-azure-managed-redis` and recorded `REDIS_KEY_PREFIX` (PR #11933, `4c5daac609`) isolation semantics in Prior spec drift.
  - Kept Q1 (`⚠ NEEDS HUMAN CONFIRMATION`) open pending maintainer decision before merge.

- 2026-12-12: Confirmed Q1 (keep all five vendors in this umbrella Enterprise spec with Phase 2D isolated into its own independent package/PR), cleared the draft-gate wording, and finalized PR #12310 specification review.

### Review — 2026-12-12
- **Reviewer**: Agent (`om-auto-review-pr` specification review)
- **Findings resolved**: Dual-expiry Lua sentinel separation (`-1` unset vs `-2` indefinite) and `PTTL == -1` mixed-timer rule; Cloudflare DO nullable/sentinel `bucket_state` expiry columns and `deleteAlarm()` on indefinite timers and `op: 'delete'`; Azure `clientId` alignment with `enterprise-cache-provider-azure-managed-redis`; `REDIS_KEY_PREFIX` (PR #11933) namespace isolation note; Q1 umbrella confirmation.
- **Verdict**: Approved (ready for merge once CI is green and an independent reviewer approves on GitHub).

### Review — 2026-12-11
- **Reviewer**: Agent (fresh-context subagent `db0974a6-6cd5-4690-bdb6-0c2ee63e7592`)
- **Security**: Passed after revision (fixed Cloudflare HMAC signing coverage, dual-secret rotation, pre-parse 4 KiB cap, DO `blockConcurrencyWhile` cleanup, zero-resend `ioredis` & Upstash settings, mandatory Memorystore `tls.ca`)
- **Performance**: Passed after revision (single-key Lua without `TIME`, per-bucket DO sharding + WAF ingress mitigation, zero `ioredis` in serverless kit root)
- **Cache**: N/A (isolated rate-limit counter stores; no application cache reuse)
- **Commands**: N/A (infrastructure store adapters behind existing `RateLimiterService`; no domain commands)
- **Risks**: Passed after revision (added OSS PR #11890 placeholder drift, DO billing amplification, Upstash regional isolation, Memorystore shard SAN TLS)
- **Scope Cohesion**: `SPLIT` recommended for Cloudflare Durable Objects (Phase 2D) → surfaced to maintainer via Q1 `⚠ NEEDS HUMAN CONFIRMATION` and draft PR gate
- **Verdict**: Approved for draft spec PR pending Q1 scope decision
