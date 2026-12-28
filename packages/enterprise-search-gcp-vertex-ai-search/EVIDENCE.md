# Qualification evidence

| Profile | Mock coverage | Live qualification |
| --- | --- | --- |
| Shared data store with ADC or Workload Identity Federation | Scoped ranking, ID round-trip, cursor pagination, imports, and shared purge fence | Unqualified |
| Dedicated data store per tenant with ADC or Workload Identity Federation | Explicit unique mappings and wildcard clear confined to the mapped branch | Unqualified |
| Either topology with a service-account key file | Local file mode and symlink rejection | Unqualified |

No live Discovery Engine calls or cloud credentials were used. Qualify shared mode with workload identity first using a non-production project and synthetic tenants, then qualify the dedicated profile and any key-file deployment separately. Confirm exact ID retrieval, tenant and organization visibility for overlapping record IDs, import completion and partial errors, reconciliation through multiple list pages, and shared purge issuing individual deletes only. For dedicated clear, verify a second tenant's data store keeps its records. Retain redacted checks and operation outcomes before changing the status above.

## Local checks

With workspace dependencies installed, run the focused package commands from the repository root.

```sh
yarn workspace @open-mercato/enterprise-search-gcp-vertex-ai-search typecheck
yarn workspace @open-mercato/enterprise-search-gcp-vertex-ai-search build
yarn workspace @open-mercato/enterprise-search-gcp-vertex-ai-search test --runInBand
```

The mock suite checks the driver directly alongside the shared `@open-mercato/enterprise-search-kit/testing` conformance contract (`describeFulltextProviderContract`).
