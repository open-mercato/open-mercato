# Enterprise full-text qualification

Status below applies to production support. Local or mocked conformance can
validate host behavior and request construction. Live qualification requires an
authorized disposable sandbox for each profile, with teardown and redacted
results recorded here.

| Provider | Profile | Live status |
| --- | --- | --- |
| Algolia | Scoped admin API key, optional query key | Pending sandbox |
| AWS OpenSearch | Managed domain with SigV4 | Pending sandbox |
| AWS OpenSearch | Serverless collection with SigV4 | Pending sandbox |
| Azure AI Search | Shared or per-tenant index with Entra ID or API-key access | Pending sandbox |
| GCP Vertex AI Search | Shared or mapped per-tenant data store with ADC | Pending sandbox |

Validate index creation or existing schema discovery, indexing and delete
acknowledgment, filtered query and lookup, complete ID enumeration, tenant and
organization isolation, scoped maintenance, health failures and credential
redaction. Keep fixture namespaces unique and remove them after each run.
