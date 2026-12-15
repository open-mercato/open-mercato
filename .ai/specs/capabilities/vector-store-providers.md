# Capability: vector-store-providers

Lets Open Mercato deployments select, register, and operate app-owned npm vector-store providers consistently across web, worker, and CLI processes.

## Requirement: Explicit deployment-owned vector store

A search-consuming process SHALL select one registered deployment default and share its resolution across qualified read, write, maintenance and diagnostic paths.

### Scenario: Standalone app selects a qualified provider

- WHEN web, vector indexing worker and search CLI run with the same explicit registration and valid settings
- THEN they use the same provider identity and namespace and it is reported in Settings → Search → Vector Search.

### Scenario: Selected provider fails or loses availability

- WHEN a package is unknown, unqualified or misconfigured, or an active backend cannot be reached
- THEN the process reports a stable diagnostic, writes retry or fail explicitly, and existing hybrid reads can skip the vector strategy without substituting a different vector store.

Source: .ai/specs/2026-12-07-vector-store-providers.md

## Requirement: Provider-scoped vector operations and rebuilds

Every qualified provider SHALL isolate tenant and organization data for queries, index administration and maintenance, and preserve tenant-specific embedding dimension checks.

### Scenario: Cross-scope neighbors outrank authorized results

- WHEN a search or index list would rank ineligible records above eligible ones
- THEN provider filtering occurs before the search limit or list pagination, and Mercato performs the existing authoritative scope and visibility checks before emitting a result.

### Scenario: Operator replaces the physical store

- WHEN the new provider is selected during a coordinated cutover
- THEN the operator reseeds the derived index from authoritative records through scoped reindex, existing data remains on the previous store, and tenant embedding settings do not mutate a shared collection.

Source: .ai/specs/2026-12-07-vector-store-providers.md
