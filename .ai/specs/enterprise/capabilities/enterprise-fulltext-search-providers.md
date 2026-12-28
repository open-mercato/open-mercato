# Capability: Enterprise full-text search providers

The commercial adapters are separate workspaces. Installing an adapter does not
install its siblings or add commercial search dependencies to the default app.
The OSS host checks Enterprise activation before loading an Enterprise adapter.
The commercial registration and factory also enforce the dedicated search
providers flag.

| Adapter | Profiles | Live qualification |
| --- | --- | --- |
| Algolia | Scoped admin key, optional separate query key | Pending |
| Amazon OpenSearch | Managed IAM or basic auth, Serverless IAM | Pending |
| Azure AI Search | Shared or per-tenant index, Entra ID or API key | Pending |
| Vertex AI Search | Shared or explicitly mapped data store, ADC | Pending |

All live qualification is pending authorization for isolated sandboxes.
Consult each package's evidence file for the preflight scope and remaining cases.

Source: [Enterprise full-text search provider packages](../2026-12-09-enterprise-fulltext-search-providers.md).
