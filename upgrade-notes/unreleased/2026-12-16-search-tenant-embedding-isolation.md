---
pr: 12784
spec: .ai/specs/2026-11-18-tenant-embedding-runtime-isolation.md
---

## Tenant embedding runtime isolation (#12784)

**STABLE API/DI behavior change; Emergency Security Exception approved by `@pkarw` on 2026-12-16 (supersedes #9808, closes #9135).**

Tenant embedding settings now affect only that tenant's request/job container (`vectorEmbeddingService` is no longer shared as a mutable process-wide singleton). Arbitrary public Ollama `baseUrl` values in tenant settings are rejected both on save (`POST /api/search/embeddings` returns `400` with `reason: operator_not_allowed`) and at runtime load/embed/search/reindex/worker time when already persisted in a tenant row (trusted instance-level and env-derived defaults remain preserved).

- **Clients:** sending an arbitrary public Ollama `baseUrl` to `POST /api/search/embeddings` receives `400` with `reason: operator_not_allowed`; use an operator-approved URL. Search settings admins can still load the settings page and replace a previously saved disallowed URL with an approved one.
- **Operators:** retain approved destinations with the existing `OLLAMA_BASE_URL` or `OM_SEARCH_OLLAMA_BASE_URL_ALLOWLIST` host/host:port settings. Allowlist matches require HTTPS; an HTTP endpoint must exactly match `OLLAMA_BASE_URL`, including its scheme and path, and still satisfy the existing SSRF policy. HTTPS requests refuse HTTP redirects before forwarding any request body. For tenant-selected URLs, cross-origin redirects also require an allowlisted HTTPS destination. Direct requests to explicitly configured HTTP endpoints remain supported. Audit saved tenant endpoints and replace or remove unexpected values, then restart web and worker processes to discard the previously shared mutable service.
- **Compatibility:** no new startup or configuration mechanism, schema migration, provider default, or index rebuild is required. A rollback restores cross-tenant query disclosure and unrestricted tenant public endpoints. Deprecation steps 1–3 were waived by `@pkarw` on 2026-12-16 under the Emergency Security Exception. See [the specification](../../.ai/specs/2026-11-18-tenant-embedding-runtime-isolation.md).
