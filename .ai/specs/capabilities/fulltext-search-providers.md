# Capability: App-owned full-text search providers

An app registers full-text providers in `src/providers/fulltext.ts`. Static
package metadata identifies the provider and contract version. Bootstrap loads
only the selected definition, validates settings, and binds the same provider
selection to the server, worker and CLI. Explicit misconfiguration fails closed.
Without an explicit selector, `MEILISEARCH_HOST` retains stock activation.

Stock Meilisearch lives in `@open-mercato/fulltext-meilisearch`. Previous
synchronous factory paths, namespaced indexes and document formats remain
compatible. Host field projection precedes adapter writes. Search continues to
apply the host's record visibility and authorization checks.

Settings and CLI diagnostics expose provider identity, capability and readiness.
Tenant-wide maintenance checks provider capabilities before creating a job.
Cursor-based enumeration is available alongside the legacy offset contract.

Source: [App-owned npm providers for full-text search](../2026-12-07-fulltext-search-providers.md).
