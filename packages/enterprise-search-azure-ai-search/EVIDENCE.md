# Azure AI Search qualification evidence

| Tenancy | Authentication | Live qualification |
| --- | --- | --- |
| Shared index | Microsoft Entra ID | Unqualified, first release profile pending |
| Per-tenant index | Microsoft Entra ID | Unqualified |
| Shared index | API key, optional query key | Unqualified |
| Per-tenant index | API key, optional query key | Unqualified |

## Local validation

2026-12-14, local runner. Dependency versions used for the checks were `@azure/search-documents@12.2.0` and `@azure/identity@4.14.1`. Azure SDK calls were mocked. No cloud requests or credentials were used.

| Check | Result |
| --- | --- |
| Package Jest configuration with `--runInBand` | 1 suite passed, 17 tests passed, 0 snapshots |
| Scoped `tsc --noEmit` with workspace sources resolved from the task checkout and Azure dependencies from an isolated install | Exit 0 |
| `node packages/enterprise-search-azure-ai-search/build.mjs` | Found 5 entry points, built successfully |
| `npm pack --dry-run --json ./packages/enterprise-search-azure-ai-search` | Verified package metadata, license and runbook, runtime and TypeScript entry points for the package root and lazy registration |
| `git diff --cached --check` | Exit 0 |

The mocks exercise host selection, both activation flags, SDK credential selection, tenant and organization OData filters, cross-tenant keys, scoped maintenance, recreation capability, a 100,001-record keyset walk, per-entry batch responses, and sanitized failures. The provider also needs live verification of Azure's partial-batch wire behavior, permissions, OData and pagination semantics, quota behavior, and identity refresh. Run the host's Settings, reindex, and shared conformance checks after integrating this package with the newer host branch.
