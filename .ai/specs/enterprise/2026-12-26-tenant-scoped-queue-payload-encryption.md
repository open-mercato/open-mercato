# Enterprise provider-independent tenant-scoped queue payload encryption

- **Scope:** Enterprise, new `@open-mercato/enterprise-queue-encryption` package; additive OSS transport contract only
- **Status:** Proposed — design only, no runtime changes
- **Implementation tracker:** [#14382](https://github.com/open-mercato/open-mercato/issues/14382)
- **Baseline:** main at `0a137b1fb13f2da0edea519c73fabaa07d7662ed`
- **Related specifications:** [OSS queue payload sealing](../2026-12-01-queue-payload-encryption.md), [persistent cache sealing](../2026-12-16-persistent-cache-value-sealing.md), [pluggable queues](2026-11-24-enterprise-queue-providers.md), [Kafka](2026-12-11-enterprise-kafka-provider.md)

## 📝 TLDR

Enterprise deployments shall protect persisted tenant job payloads with the tenant's data encryption key, irrespective of queue provider. One automatically activated, commercial npm package supplies the policy and cryptographic implementation at the common producer/consumer boundary; adapters transport opaque protected records. Existing OSS cache and Local/BullMQ encryption remain available and compatible. Enterprise persistent cache uses the existing common tenant sealer, not a second implementation.

## 📝 Overview and problem statement

The storage engine is an infrastructure dependency, not the authority for access to tenant data. The desired confidentiality boundary is the application and its tenant key service, not a particular queue vendor. Broker-side encryption, TLS, broker ACLs and isolated accounts remain necessary complementary controls. The protection must cover persistent events, webhooks, scheduler dispatch, inline and CLI producers, worker lifecycle, retries and dead-letter handling, not just the usual interactive request.

The existing [queue payload specification](../2026-12-01-queue-payload-encryption.md) is a useful compatibility baseline for OSS. The [queue runtime and driver contract](../../../packages/queue/src/driver.ts) support multiple providers. The [cache service wrapper](../../../packages/cache/src/service.ts) and [tenant record sealer](../../../packages/shared/src/lib/cache/tenant-record-sealer.ts) already demonstrate provider-independent protection. Extend that architectural pattern, do not relocate previously shipped OSS security features or promise protection of arbitrary broker clients outside the supported platform API.

## Confirmed product decisions

- Available only as a **new Enterprise capability**. Publish a distinct commercial package; do not make enterprise an OSS build dependency or move OSS encryption behind a paywall.
- Enabled by default for Enterprise when tenant data encryption is enabled. No provider-specific opt-in required. Explicit deployment-wide disable/compatibility mode is an operator decision, documented and observable, never an implicit fallback.
- Update the Enterprise feature inventory, package listing, documentation and release notes **when implementation and qualification are complete**. Don't advertise this spec as shipped.
- Scope is persisted queue payloads and security conformance covering the existing persistent cache boundary. Separate SSE/browser event transports, DB field encryption, arbitrary raw broker clients, and cache-in-memory/process compromise are not new capabilities in this spec.

## Resolved assumptions (autonomous defaults)

| # | Question | Decision |
|---|---|---|
| Q1 | Move existing OSS protection into Enterprise? | No. Keep OSS queue codec/config/reader and persistent cache sealing unchanged; add the Enterprise tenant-key guarantee above providers. |
| Q2 | Fresh installs and upgrades? | Fresh licensed installs are write-protected by default; existing fleets use a documented reader-first cutover with an explicit bounded compatibility stage. Activation cannot silently strand older readers or write cleartext because a key is missing. |
| Q3 | Jobs without a tenant? | Explicitly declared genuinely global jobs can use a separate KMS-managed system key. Unknown/ambiguous tenant scope is a producer error; no generic plaintext or global-key fallback for tenant data. |
| Q4 | Other infrastructure/event encryption? | Defer independently deployable transport encryption. Retain the current cache implementation and add common provider security contract checks, rather than a second sealer. |
| Q5 | Change existing public queue driver ABI? | Prefer an additive opaque-envelope boundary with an adapter-neutral compatibility bridge. Any required incompatible driver change needs a separate reviewed compatibility record and rollout gate before implementation; unsupported providers cannot be selected in protected mode. |

Q2 and Q5 require production rollout and contract-compatibility evidence before shipping implementation, not a change to the product direction. No migration or upgrade is executed by this spec.

## 📝 Proposed solution

Use an optional, narrow host-side payload protection extension point in `@open-mercato/queue` / queue-provider-kit. The OSS contract accepts the configured protection implementation and invokes it at **every** supported storage boundary, without containing the Enterprise policy or implementation. Resolve one process-wide immutable effective configuration before producers/consumers start; do not rely on a caller or provider to remember to encrypt. Register the Enterprise implementation through the existing Enterprise bootstrap and generated provider manifests (web, CLI, embedded workers and standalone workers; no generated-file manual edits). Direct stock factory and registered default routes must also cross this boundary, or fail explicitly when protected operation is requested.

```mermaid
flowchart LR
  P["Existing producer / Queue API"] --> H["Host: validated scope + routing"]
  H --> E["New Enterprise protection package"]
  E --> B["Opaque job envelope"]
  B --> D["Any qualified storage driver"]
  D --> R["Host: verify/open in worker"]
  R --> W["Existing handler + verified context"]
  K["Existing tenant KMS/key lifecycle"] --> E
  K --> R
```

All adapters share a single host policy and never receive business payloads from protected writes. Preserve the existing handler's original typed input. The transport remains replaceable.

### Architecture and scope inventory

| Layer | Responsibility |
|---|---|
| Existing OSS queue facade and provider kit | Additive, transport-neutral hook contract, invocation and failure result; no commercial import/dependency. Existing behavior unchanged with no Enterprise hook. All entrypoints use it, including standalone entrypoints and baseline beside an external route. |
| New `packages/enterprise-queue-encryption` | Runtime gate, scoped key resolution, versioned authenticated envelope, migration/read compatibility, policy, sanitized telemetry, conformance harness. Depend on existing key and encryption abstractions, not broker SDKs. |
| Local file, BullMQ Redis | Preserve original OSS format support; protected writes go through the common hook prior to persistence, including parked coalesced jobs and retention. Avoid double-sealing; resolve compatibility with legacy codec through a defined precedence. |
| RabbitMQ, SQS, Azure Queue Storage, Google Pub/Sub, Kafka | Use same protected host record via external runtime. Preserve native capabilities and configured limits. No provider-specific encryption switches. |
| Future partner/npm drivers | Receive opaque records via host contract. Require protection conformance and explicit compatibility/version negotiation before a rollout advertises support. No silent plaintext fallbacks or downgrade to baseline. |
| Existing cache DI wrapper | Keep OSS sealer; verify persistent stock Redis, SQLite, JSON-file and registered Redis, Valkey, KeyDB, Memcached, Infinispan, Ignite, Azure Managed Redis, AWS ElastiCache, Google Memorystore and fixture providers through the shared wrapper. Memory remains a process-local cache. |
| Tenant KMS service | Reuse current write/read key accessors and key rotation bridge; no new KMS provider, password, master-key env variable or secret storage. |

### Edition, activation and packaging

- Package metadata follows `packages/enterprise/AGENTS.md`: `private: true`, `license: SEE LICENSE IN LICENSE.md`, restricted commercial distribution, Enterprise manifest, per-package LICENSE and references to existing Enterprise terms. Use the actual commercial build/release path rather than publishing publicly. No public OSS transitive dependency on the package.
- Require the established Enterprise entitlement/activation gate (`OM_ENABLE_ENTERPRISE_MODULES=true` plus existing license policy) and tenant encryption. Fresh Enterprise installs with tenant encryption on have effective protected-write mode without explicit package/provider settings. Make the package available through standard Enterprise installation, initialization, Docker and standalone templates; missing/incompatible registration in effective protected mode is a readiness error, not an ordinary queue.
- Proposed deployment-wide `OM_ENTERPRISE_QUEUE_ENCRYPTION_MODE=write|compatibility|off`. Unset resolves to write for ready Enterprise deployments with tenant encryption enabled. Compatibility is temporary, explicitly selected by operators for migration; report that the guarantee is not yet active. Off is a documented opt-out; continue handling protected backlog with installed reader, never route it to legacy handlers. If tenant encryption is disabled, expose inactive status and preserve older protected records; reject contradictory explicit write mode. Existing OSS mode/key settings remain intact for OSS and explicitly staged legacy handling. Never let a flag downgrade an already protected write silently.
- One effective configuration across all writers/readers/maintenance processes in a deployment. Verify preflight/readiness and log only mode, version, readiness category. Never infer license validity from npm availability or destroy data when entitlement/configuration changes.
- Enterprise cache default: ensure the existing `CACHE_PERSISTENCE_ENCRYPTION_MODE=write` (when tenant encryption enabled) for fresh Enterprise setups, verify on upgrades and warn/block protected-readiness claims where not active. Respect existing explicit OSS and operator settings; do not change OSS defaults, globally allowlist sensitive data, or advertise memory/cache metadata as encrypted.

## 📝 Data model and API contracts

No new application entities, routes or UI forms. Preserve `Queue<T>`, `enqueue`, existing worker metadata/handler signatures, externally routed job semantics and the public driver v1 compatibility contract. Propose a versioned transport record with minimal routing/ownership metadata needed by existing broker operations plus an opaque authenticated protected payload. Exact schema and backwards-compatible representation are an implementation gate, qualified with existing drivers before activation. Version marker, tenant key reference/version (non-secret), queue/job identity and scope are authenticated together with serialized original payload. Restore the original public handler input after successful verification; never deserialize unverified data into an executable job or return a ciphertext as a handler payload.

Use trusted server-side scope declarations and existing request/worker database context mechanisms, e.g. [database job declarations](../../../packages/shared/src/lib/db/declarations.ts). Validate the tenant and organization consistently against declared policy, authoritative producer context and the verified job scope; reconcile conflicting values and fail closed. Do not equate `metadata._tenant` (observability attribution) with security identity. Candidate key references are untrusted hints until the record is successfully authenticated and the inner scope matches the intended identity. No cross-tenant delivery or unauthorized key provisioning. Genuinely global/system work uses an explicit audited declaration and a distinct system-scope KMS key; mixed-tenant fan-out carries non-sensitive references or splits into tenant jobs. No missing-scope fallback. Do not include arbitrary content in job labels, coalescing/dedup identifiers, error text, headers, tags or trace baggage.

### Key lifecycle and privacy

Resolve tenant DEKs through `TenantDataEncryptionService` / established service-key bridge; use the existing required-write-key policy with an explicitly strict secret path (no plaintext fallback, even if a different entity-write policy allows it). Derive purpose-separated queue keys from the tenant DEK with the existing HKDF/AES-GCM primitives, independent of cache derivation; no hand-rolled crypto. Reuse shared authenticated encryption facilities, extend them additively if needed for authenticated scope binding. Use a fresh nonce and authenticated version/domain binding, strict decoding, finite size limits and a bounded authorized read-key set. Retain required historical key versions until all waiting, delayed, failed, parked, retry and dead-letter records/backup retention referencing them are resolved. Never embed raw DEKs or secrets in a record, dependency logs, telemetry or UI. Do not make a broker-side key request per hot job; budget cold key resolution, caching and revocation according to current KMS lifecycle constraints.

The threat model protects business payload confidentiality against storage readers, snapshots and backups of the queue/cache store; it does not protect a compromised authorized producer/worker or application process with valid key access, and does not prevent deletion, replay, availability loss or traffic analysis. Routing identifiers, timestamps, minimal ownership metadata and lengths remain visible. Idempotency and authoritative access checks are still required. Preserve tenant-scoped deletion and retention, inspection ACLs and audit controls without opening business payloads in operational tools. Completion scrubs content; failures and diagnostics must be payload-free.

## 📝 Edge cases, failure scenarios and migration

| Scenario | Required behavior |
|---|---|
| KMS unavailable, missing scope/key, unsupported driver or oversized protected record | Reject enqueue before storage; typed sanitized error; respect idempotent retry/uncertain publication semantics. No cleartext fallback. Validate actual encoded size after protection, including provider-specific transport overhead. |
| Cannot open a valid protected record because key unavailable | Preserve opaque record and defer using supported broker semantics; no handler invocation. Use existing deferred-open behavior where possible; distinguish broker delivery attempts from handler attempts. For finite broker redelivery limits, prove a durable protected hold/DLQ and controlled replay (no ack/delete until custody assured). No new custom poller or unbounded retry. |
| Corrupt or mismatched scope/version | Quarantine as opaque data with bounded diagnostic; no execution, no plaintext logging, no automatic reassignment to another tenant. Preserve existing secured operator redrive semantics. |
| Coalescing, delayed jobs, retries, DLQ/redrive | Same protected guarantee; trusted host computes required coalescing/routing metadata before sealing. Preservation of idempotency, due times, ordering/capability semantics and scoped cleanup; verify actual provider before claiming support. |
| Legacy records | Old plaintext and existing shared-key records are read only by compatible, explicitly staged readers until drained/retained under known policy. Never describe existing persisted data as retroactively encrypted; preserve legacy key during migration. |
| Rolling deployment | Inventory every producer, worker, scheduler, CLI, maintenance task and route; first deploy readers and validate both formats; prevent old writers/readers sharing protected lanes; explicitly cut over after readiness, verify synthetic tenant fixtures and ciphertext-only new writes. If not ready, require operator compatibility selection or refuse protected readiness; default-on is not silent mixed-fleet rollout. |
| Rollback/downgrade | Stop new writes or switch to approved compatibility plan, keep compatible readers and key custody until protected backlog and replayable retention safely drained or isolated; do not replace it with an older consumer, delete records, or decrypt them in place. Document implications of package/license and key removal. |
| Cache provider unavailable | Existing sealer behavior unchanged: misses / skipped persistent fill, existing bounded process-memory fallback where supported. No plaintext persistent fallback; global non-personal allowlist remains explicit. Legacy cache cleanup and backup retention follow existing cache upgrade guide. |

## 📝 Risks & impact review

High implementation risk: storage envelope and rolling migration affect every persistent worker. Require cross-version qualification before a release changes effective defaults; availability risk is visible and handled by explicit migration, not weaker security. Provider limitations (payload size, retry/lease support, DLQ) may require rejecting a route until qualified, not introducing unverified emulation. Measure realistic local/Redis and remote broker enqueue/delivery throughput, p95 latency, encoded byte overhead, cold/warm key usage, memory and DB-pool footprint. Agree regression budget against current baseline before enabling production rollout. No tenant/job IDs in metric labels or secret values in telemetry.

### Research and alternatives

[BullMQ production guidance](https://docs.bullmq.io/guide/going-to-production#protecting-data) recommends minimizing sensitive queued content and applying application-side protection. [AWS Encryption SDK concepts](https://docs.aws.amazon.com/encryption-sdk/latest/developer-guide/concepts.html) illustrate data-key separation, authenticated context, and key lifecycle rather than reliance on server-side storage encryption. Apply their principles using the platform's existing shared encryption service, not a new SDK dependency. Broker-native encryption and adapter-specific implementations are complementary but cannot supply a uniform tenant-key guarantee. Keeping only IDs in jobs is encouraged but cannot substitute for protecting existing business payloads.

## ✅ Acceptance criteria / test matrix

All fixtures synthetic and two distinct tenants/keys; use actual common enqueue + worker entrypoints, capture only synthetic raw records at the storage boundary. For each of Local, BullMQ, RabbitMQ, SQS, Azure Queue Storage, Pub/Sub, Kafka and a separately packaged fake/custom provider: new protected writes have no business plaintext, handler sees original typed payload, wrong/retired/unavailable keys and inconsistent scope fail safely, authenticated version/scope binding rejects corrupted records, size limit checked after encoding, no downgrade on unsupported adapter. Test coalescing/follow-up, delayed and duplicate delivery, retry/DLQ/redrive, completion scrubbing, tenant cleanup, inspector authorization and diagnostic/metric redaction where each capability exists. Explicitly exercise baseline plus external route, producer and worker in separate processes, global declarations, missing package/license, explicit mode changes and KMS outage/rotation. Validate the existing OSS no-hook and legacy codec behavior unchanged.

Cache conformance: use common `createCacheService` / DI path and inspect synthetic persisted values and logical keys behind each stock and registered provider; prove tenant-specific key isolation, missing-key skips, rotation, scope binding and invalidation/TTL under write mode, plus legacy-read and no-bypass behavior; assert what minimal metadata remains visible. Verify no change in memory and OSS defaults. Add a reusable security conformance assertion to the existing common cache/provider suite rather than duplicating provider tests. Scope raw stores and fixtures to disposable local containers, emulators or opt-in licensed hosted qualification explicitly authorized later. Do not claim hosted production support from unit tests.

Integration: existing representative persistent events, inbound webhook, scheduler-triggered jobs and directly constructed module queues must pass dispatch/worker integration with the new policy, including chained jobs, tenant-context propagation and scoped cleanup. List actual routes and worker IDs during implementation discovery; existing route auth and HTTP behavior stay unchanged. No interactive UI changes: verify existing inspector/status permissions and payload-free response contract, no new screenshots required. Every implementation phase includes tests and evidence; no claim of execution in this doc-only spec.

## 📋 Phasing and Implementation Plan

### Phase 1 — additive shared host contract and qualification scaffolding (OSS-neutral)
1. Inventory all producer/worker/bootstrap and maintenance boundaries. Define the versioned opaque record/optional hook and safe compatibility negotiation, preserving old interfaces and unconfigured behavior. Test direct factories, registered defaults, external routes and third-party fixture.
2. Centralize host-side scope resolution and invocation around persistence/dispatch; reject unsupported protected paths. Add compatibility record and harness guidance if an additive contract is introduced. Tests include no-hook OSS, security identity distinct from attribution and provider limits.

### Phase 2 — separate Enterprise package, default-on policy
3. Implement protected record sealing/opening with tenant key service, strict key policy, bounded authorized version reads, authenticated scope and explicit system-scope declaration. Test two tenants, key rotation, absent keys, malformed data and license/config gates.
4. Wire Enterprise package installation and all bootstrap entrypoints; include commercial packaging/licensing, build/release manifest, standalone generator/template sync, Docker manifests and guard paths. Prove an OSS-only install has no commercial dependency. Validate effective default and mode/preflight on fresh and existing deployments.
5. Conform Local/BullMQ and every first-party external driver through common boundary, preserving stored legacy readers and lifecycle semantics. Add fixture/container/emulator tests as above; fail closed for unqualified providers. No provider-specific business cryptography.

### Phase 3 — operability, integration and release qualification
6. Rehearse staged upgrade, legacy queue draining, key retention/rotation and rollback with disposable stores and distinct producer/worker versions; verify operational status/readiness, metrics and logs. Review all affected queues and existing API/worker integration tests. Add cache security conformance against all supported strategies and document limitations.
7. Update `packages/enterprise/README.md` Enterprise Security Bundle and feature table, `packages/enterprise/LICENSE.md`, `apps/docs/docs/enterprise/overview.mdx`, queue/cache and encryption operator docs, standalone harness and upgrade notes: package, enabled defaults, supported providers, prerequisites, opt-out and migration/readiness caveats. Product/marketing claims only after evidence; no public claim of comprehensive GDPR compliance or all-field encryption.
8. Launch only after contract, security, migration and qualification evidence clears implementation review. Mark the tracking issue completed only when the implementation and documentation land. Keep license/rollout gates explicit in the implementation PR.

## Final Compliance Report — 2026-12-26

| Rule source | Design assessment |
|---|---|
| Root and spec AGENTS; Enterprise AGENTS | One independently deployable commercial capability, correct enterprise path and separate package; no migration of shipped OSS protection. |
| Queue/Cache AGENTS; shared/core encryption and events guidance | Existing worker contract/DI, no parallel queues, existing key-service/crypto primitives, idempotency and tenant isolation; persistent cache continues through existing wrapper. |
| BACKWARD_COMPATIBILITY.md | Additive extension preferred, existing handler/route/config behavior retained; any unavoidable compatibility break blocked pending record, review and staged rollout. |
| Licensing, standalone/Docker, API/UI and integration discipline | Packaging/feature inventory/harness gates included; no new DB entities, routes, or UI mockup; test matrix covers real entrypoints and existing inspector contract. |
| Security/operational review | No implicit plaintext fallback, scope and key lifecycle, migration/rollback, bounded diagnostics and provider qualification specified. |

Design review only: author checked source boundaries and compatibility risks; independent fresh-context review and runtime/hosted qualification are outstanding implementation/PR review gates. No implementation, deployment, code or production records touched.

## Changelog

- **2026-12-26** — Initial autonomous specification; separate Enterprise package, default-on policy, provider-independent queue protection, preservation of existing OSS safeguards, cache security conformance, migration and release qualification.
