# Capability: enterprise-rate-limit-providers

Allows Enterprise Open Mercato deployments on AWS, GCP, Azure, Cloudflare, and Vercel to opt into commercial, cloud-native shared rate-limit counter stores behind the v1 `RateLimitStore` contract.

## Requirement: Commercial package isolation and dual-flag Enterprise activation
Open Mercato SHALL ship each official cloud rate-limit provider as an independently installable, Enterprise-licensed (`private: true`, `license: "SEE LICENSE IN LICENSE.md"`, `publishConfig.access: "restricted"`, `openMercato.rateLimitProvider.edition: "enterprise"`) workspace package under `packages/enterprise-rate-limit-*`, excluded from OSS installs and public npm publishing, and activatable only when both `OM_ENABLE_ENTERPRISE_MODULES=true` and `OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS=true`.

### Scenario: Enterprise rate-limit provider activates cleanly on all processes
- WHEN an Enterprise deployment installs one `@open-mercato/enterprise-rate-limit-*` package, adds its gated `/registration` helper to `src/providers/rate-limit.ts`, sets `OM_ENABLE_ENTERPRISE_MODULES=true` and `OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS=true`, supplies valid provider settings, and selects its canonical ID via `OM_RATE_LIMIT_PROVIDER`
- THEN web and worker processes initialize only that provider (requiring none of the other four commercial packages or cloud SDKs), enforce shared budgets across replicas through `RateLimiterService`, and report sanitized readiness and telemetry.

### Scenario: Enterprise gate fails closed before settings or SDK evaluation
- WHEN a deployment registers and selects any `@open-mercato/enterprise-rate-limit-*` package while either `OM_ENABLE_ENTERPRISE_MODULES` or `OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS` is unset or false
- THEN startup fails closed with a sanitized `unavailable` (`enterprise_required`) error before evaluating the app's `settings()` thunk, importing any cloud SDK, reading cloud credentials, or opening any network connection, and never falls back to process-local memory or stock Redis.

Source: .ai/specs/enterprise/2026-12-11-enterprise-rate-limit-providers.md

## Requirement: Five cloud-native rate-limit store adapters with full v1 contract parity
Open Mercato Enterprise SHALL provide five commercial adapters implementing the v1 OSS rate-limit store contract (`consume`, `get`, `delete`, `penalty`, `reward`, `block`, `healthcheck`, `close`): Amazon ElastiCache (`open-mercato/aws-elasticache`), Google Cloud Memorystore (`open-mercato/google-memorystore`), Azure Managed Redis (`open-mercato/azure-managed-redis`), Cloudflare Durable Objects (`open-mercato/cloudflare-durable-objects`), and Vercel Marketplace Upstash Redis (`open-mercato/vercel-upstash`). Every adapter SHALL execute state transitions atomically per opaque bucket key, enforce strict TLS verification, suppress retries on uncertain mutating operations, and scrub credentials and raw identifiers from errors and logs.

### Scenario: Two web replicas enforce one shared budget and honor successful-login reset
- WHEN two independent web replicas share any qualified Enterprise provider, deployment namespace, and host digest key
- THEN concurrent `consume` calls against the same opaque bucket key are serialized atomically without undercounting, `429` responses preserve `Retry-After` and `X-RateLimit-*` headers, repeated denied retries do not infinitely extend an active `blockDuration`, and a `delete` call (such as successful login reset) clears the bucket immediately for both replicas.

### Scenario: Uncertain mutation timeout or socket drop returns unavailable without double-consuming
- WHEN a `consume`, `penalty`, `reward`, or `block` call to any Enterprise provider exceeds its configured deadline or drops mid-flight after the store may have committed
- THEN the adapter does NOT automatically re-send or retry the mutation, reports `unavailable` with a sanitized diagnostic, and lets the OSS host apply the caller's existing fail-closed `503` (`requireShared` + `failClosed`) or caller-permitted local insurance policy.

### Scenario: Managed Redis/Valkey token refresh survives reconnect and shard discovery
- WHEN an AWS ElastiCache (IAM), Google Cloud Memorystore (IAM/ADC), or Azure Managed Redis (Entra ID) deployment runs past its proactive refresh window (`refreshSkewMs`) or discovers a new cluster shard
- THEN the adapter refreshes short-lived credentials ahead of expiry and re-authenticates every live and newly opened connection without exposing raw tokens in logs or telemetry.

### Scenario: Cloudflare Durable Objects reclaims expired buckets safely under concurrency
- WHEN a bucket in `@open-mercato/enterprise-rate-limit-cloudflare-durable-objects` passes both its active window expiry and any explicit block expiry with no further traffic (or receives a concurrent write as its alarm fires)
- THEN reads return absent immediately regardless of alarm timing, `alarm()` runs inside `blockConcurrencyWhile` to delete all state only when still expired (rescheduling `setAlarm` if extended), and subsequent requests on the same warm DO lazily recreate `bucket_state` cleanly.

Source: .ai/specs/enterprise/2026-12-11-enterprise-rate-limit-providers.md

## Requirement: Per-profile live cloud qualification gate
Open Mercato SHALL mark a cloud rate-limit provider's engine, topology, deployment mode, or authentication profile as supported (and admit it into the package's production Zod schema) ONLY after executing the shared rate-limit conformance suite and two-replica verification against an authorized live non-production cloud instance and recording redacted verification evidence.

### Scenario: Container or emulator preflight alone does not promote a cloud profile
- WHEN a provider profile passes unit, mock, Miniflare, or local Valkey/Redis container preflight tests but has not executed against an authorized live cloud service with real IAM/Entra/ADC/Worker/Upstash auth and TLS
- THEN its release record marks that profile as `blocked` / `unverified` and excludes it from the supported production matrix.

### Current Qualification Matrix

| Provider Package | First Release Profile | Local Unit / Conformance Preflight | Live Cloud Qualification |
| --- | --- | --- | --- |
| `@open-mercato/enterprise-rate-limit-aws-elasticache` | `aws-valkey-standalone-iam` | Passed | `blocked` (pending authorized AWS ElastiCache sandbox) |
| `@open-mercato/enterprise-rate-limit-google-memorystore` | `gcp-valkey-cluster-iam` | Passed | `blocked` (pending authorized GCP Memorystore sandbox) |
| `@open-mercato/enterprise-rate-limit-azure-managed-redis` | `azure-non-clustered-entra` | Passed | `blocked` (pending authorized Azure Managed Redis sandbox) |
| `@open-mercato/enterprise-rate-limit-cloudflare-durable-objects` | `cf-sqlite-do-hmac` | Passed (full 10-case v1 conformance through Worker + DO) | `blocked` (pending authorized Cloudflare Worker sandbox) |
| `@open-mercato/enterprise-rate-limit-vercel-upstash` | `vercel-upstash-regional-rest` | Passed | `blocked` (pending authorized single-region Upstash sandbox) |

Source: .ai/specs/enterprise/2026-12-11-enterprise-rate-limit-providers.md
