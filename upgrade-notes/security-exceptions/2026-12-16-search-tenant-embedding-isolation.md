---
pr: 12784
surface: "Search tenant embedding runtime & Ollama baseUrl destination policy (`POST /api/search/embeddings`, `resolveEmbeddingConfig`, `vectorEmbeddingService`, STABLE §7/§9)"
classification: STABLE
waiver_by: "@pkarw"
spec: .ai/specs/2026-11-18-tenant-embedding-runtime-isolation.md
---

## Tenant embedding runtime isolation and destination policy (2026-12-16, #12784)

STABLE §7/§9: `vectorEmbeddingService` is isolated per request/job container instead of shared as a mutable process singleton, and tenant-supplied or already-persisted tenant Ollama `baseUrl` values must match the operator's `OLLAMA_BASE_URL` or an HTTPS host in `OM_SEARCH_OLLAMA_BASE_URL_ALLOWLIST` at both save time and runtime load/use time (while preserving trusted instance-level fallback). Retaining arbitrary tenant public endpoints or shared mutable state as a bridge would preserve cross-tenant query/content disclosure.

Deprecation steps 1–3 were waived by `@pkarw` on 2026-12-16 under the Emergency Security Exception (supersedes #9808, closes #9135). See the [upgrade notes](../unreleased/2026-12-16-search-tenant-embedding-isolation.md) and [specification](../../.ai/specs/2026-11-18-tenant-embedding-runtime-isolation.md).
