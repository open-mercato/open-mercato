---
title: "Shared security-default changes require a complete consumer audit"
modules: ["shared","auth","cache","events","example","create_app","sso","api_keys","ai_assistant","agent_orchestrator","entities","workflows"]
areas: ["integration","testing","module-data"]
topics: ["access-control","data-scoping","events","testing","password-policy"]
---

# Shared security-default changes require a complete consumer audit

**Context**: Hardening the shared rate-limit proxy-depth default fixed auth and metadata-driven consumers, but checkout public routes still passed a hard-coded trust depth of `1`.

**Problem**: A secure shared default has no effect when a downstream consumer overrides it. Direct checkout deployments could still trust attacker-controlled forwarding headers and rotate rate-limit buckets.

**Rule**: When changing a shared security default, enumerate every production call site and remove local overrides that bypass the contract. Centralize repeated key derivation in the owning module and add tests for direct, one-proxy, multi-proxy, and fallback behavior.

**Applies to**: shared auth, rate-limit, origin, session, encryption, and tenant-scoping helpers and every module that consumes them.

- 2026-11-10 · entities/workflows: tenant-wide entity restriction checks also affect workflow task access. Run the consumer's tests with realistic tenant/global predicates, preserve page-level deduplication while accounting for the added restriction query, and assert sibling restrictions survive local overlays. Run the consuming package's typecheck too: a union-shaped ORM predicate can infer a narrower entity than its constructor; explicitly parameterize the decryption helper with the entity instance type when necessary (PR #9219).

- 2026-11-06 · api_keys/ai_assistant/agent_orchestrator: throttle is not credential invalidity. Returning false on crypto admission exhaustion poisoned the negative cache and could trigger provisioning rotation. Use a typed retryable error, audit direct verifier callers as well as lookup callers, map HTTP overload to 429 with Retry-After, and preserve configuration/credentials. Bound rotation candidate selection by the existing unique prefix; test legacy and overlapping keys plus separate invalid/overloaded outcomes.

- 2026-11-01 · api_keys: raising bcrypt cost on random API secrets also raises unauthenticated verification cost. A public key prefix and distinct wrong suffixes bypass full-secret negative caching; audit application and MCP callers for pre-verification admission and bounded work before increasing the factor. Successful create/verify regressions alone do not prove the change improves security (review of #8376).

- 2026-10-29 · sso: enumerable public token prefixes must never select private admission budgets; use a persistent exact full-bearer lookup fingerprint for cold admission and keep only fully verified hints in the shared DI cache; invalidate hints on revoke and test wrong-suffix exhaustion alongside independent verified-tenant budgets. Cache warmth is not an availability guarantee: document and inventory legacy enrollment before cutover. Cache invalidation after a committed revocation must report failure without reversing API success; a stale admission entry must never bypass active-token verification. Fingerprint lookup, enrollment, and generation failures can contain private SQL literals: replace ORM/driver errors with constant safe errors without the original cause before telemetry or API logging, and inject raw-token/digest/verifier text in regressions.

- 2026-10-28 · sso/api_keys: handler-only SCIM limiter tests missed generic API-key bcrypt before dispatch admission → exercise the production dispatcher and real credential verifiers with instrumented DB/bcrypt boundaries; exhausted requests must skip every credential path, and admitted requests must consume one quota point.

- 2026-08-11 · events/example: options-only SSE scope hardening would have dropped 53 of 62 current browser event types → use an explicit trusted-scope marker and audit every `clientBroadcast` producer before changing the legacy fallback.

- 2026-08-12 · example_customers_sync: a positive security-control fixture omitted fields required by the downstream sync contract, so it could not prove the guarded delete sink was reachable → make legitimate controls satisfy every downstream invariant before contrasting them with rejected probes.

- 2026-07-10 · payment_gateways: mock-only idempotency coverage missed Stripe partial-refund terminalization and retry advancement → test production adapters, successor-state reconciliation, and rerunnable operation IDs.
- 2026-07-09 · customer_accounts: organization-scoped RBAC queries can still trust pre-hardening ACL caches → version the cache-key namespace when authorization semantics change
- 2026-07-10 · payment_gateways: a stale-claim lease without owner heartbeats can steal slow live provider calls; renew token-scoped leases during provider I/O and let followers wait for the shared result.
- 2026-07-09 · api_keys: Do not confuse a superadmin's immutable actor tenant with its intentional selected-tenant CRUD scope → fail-close organization arrays without overriding effective `auth.tenantId`.
- 2026-07-09 · customer_accounts: denial tests covered status but missed secondary side effects and complete same-org parity → assert every write/event/cache path stays untouched and exercise all affected positive routes
- 2026-07-10 · storage_s3: Temp-path tests hard-coded POSIX separators → build expected paths with `node:path` so Windows coverage stays valid.
- 2026-07-10 · ai_assistant: A TOCTOU test that swaps only before descriptor validation does not prove same-handle reads → also swap after identity validation and assert the validated descriptor content is returned.

- 2026-11-13 · auth: when enforcing credential policy, trace bootstrap callers as well as validators. `mercato init` converted development demo defaults into explicit environment overrides and generated production secrets without required character classes. Preserve absent development overrides, generate production credentials against the configured policy, and test the init-to-auth-setup handoff alongside actual setup password hashes (PR #8582).
