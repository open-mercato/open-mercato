# Azure AI Search full-text provider

The Enterprise provider `open-mercato/azure-ai-search` stores the host's filtered full-text projection in Azure AI Search. It supports a shared physical index with mandatory tenant filtering and opt-in per-tenant indexes. The first release profile is **shared index with Microsoft Entra ID**, pending live qualification. See [EVIDENCE.md](./EVIDENCE.md) for all profile statuses and [LICENSE.md](./LICENSE.md) for commercial terms.

## Enable the provider

1. Provision an Azure AI Search service in the public Azure cloud. Enable role-based data-plane access for Microsoft Entra ID.
2. Install `@open-mercato/enterprise-search-azure-ai-search` in the host and add its lazy registration to `src/providers/fulltext.ts` alongside any existing registrations.

   ```ts
   import { createAzureAiSearchFulltextRegistration } from '@open-mercato/enterprise-search-azure-ai-search/registration'

   export const fulltextProviders = [
     createAzureAiSearchFulltextRegistration(),
   ]
   ```

3. Set the following in the web, worker, and search CLI environments. Supply secrets through your runtime secret manager.

   ```dotenv
   OM_ENABLE_ENTERPRISE_MODULES=true
   OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS=true
   FULLTEXT_DRIVER=open-mercato/azure-ai-search
   OM_SEARCH_AZURE_ENDPOINT=https://<service>.search.windows.net
   ```

4. Verify provider status in Search Settings or using `mercato search status`. Reindex your tenant from authoritative Mercato records after changing providers, tenancy modes, or index prefixes.

| Setting | Default | Description |
| --- | --- | --- |
| `OM_SEARCH_AZURE_ENDPOINT` | Required | Service origin, `https://<service>.search.windows.net`. |
| `OM_SEARCH_AZURE_AUTH` | `entra` | `entra` uses SDK `DefaultAzureCredential` for workload or managed identity. Use `api-key` for key authentication. |
| `OM_SEARCH_AZURE_MANAGED_IDENTITY_CLIENT_ID` | Unset | Optional user-assigned managed identity client ID. |
| `OM_SEARCH_AZURE_API_KEY` | Unset | Required admin key when `auth=api-key`. |
| `OM_SEARCH_AZURE_QUERY_API_KEY` | Unset | Optional query-only key for ranked search, lookups, enumeration, stats, and data-plane health probes. |
| `OM_SEARCH_AZURE_TENANCY_MODE` | `shared-index` | Accepts `shared-index` or `per-tenant-index`. |
| `OM_SEARCH_AZURE_INDEX_PREFIX` | `om` | Lowercase letters, digits, and single hyphens between segments, up to 74 characters. Give each deployment its own prefix if sharing a service. |
| `OM_SEARCH_AZURE_AUTO_CREATE_INDEX` | `true` | Set `false` for IaC-managed indexes and data-plane-only Entra permissions. |
| `OM_SEARCH_AZURE_TIMEOUT_MS` | `30000` | Request timeout in milliseconds, including SDK retry time, up to 300,000 ms. |

The Entra principal needs **Search Index Data Reader** for query-only access or **Search Index Data Contributor** for indexing and deletion. Automatic index creation and dedicated index recreation also need **Search Service Contributor**. Scope access to the Azure search service or indexes as appropriate. [Microsoft's Azure AI Search SDK guide](https://learn.microsoft.com/en-us/javascript/api/overview/azure/search-documents-readme)

## Provision indexes

- **Shared index.** Name it `<prefix>-documents`. Every query, lookup, count, and maintenance scan adds a tenant filter. The composite document key encodes tenant and record IDs.
- **Per-tenant indexes.** Name each index `<prefix>-<sanitized tenant ID>` using the kit's `sanitizeIndexSegment(tenantId)` and collapse repeated hyphens. The suffix combines a lowercase slug with the first 20 hexadecimal digits of SHA-256 over the tenant ID. Provision one additional empty `<prefix>-health` index when auto-create is off so the provider can probe the service without a tenant context. With auto-create on, the dedicated profile probes index-list access.

For IaC-managed indexes, configure this schema. Only `searchText` is searchable, and all fields except `searchText` are retrievable.

| Field | Type | Other attributes |
| --- | --- | --- |
| `id` | `Edm.String` | Key, filterable, sortable |
| `tenantId` | `Edm.String` | Filterable |
| `recordId` | `Edm.String` | Filterable |
| `entityId` | `Edm.String` | Filterable, facetable |
| `organizationId` | `Edm.String` | Filterable |
| `searchText` | `Edm.String` | Searchable, non-retrievable |
| `presenterJson` | `Edm.String` | |
| `url` | `Edm.String` | |
| `linksJson` | `Edm.String` | |
| `indexedAt` | `Edm.DateTimeOffset` | Filterable, sortable |

## Maintenance and recovery

- Use scoped purge or tenant clear to remove documents in a shared index. Shared recreation is disabled. Dedicated recreation requires auto-create and the index lifecycle role. Pause writes during a destructive rebuild so a concurrent write cannot land between scan, deletion, and reindex.
- Uploads and deletes check each indexing response entry. A `partial_failure` means some actions may have succeeded. Retrying the same upserts or deletes uses deterministic keys. An accepted mutation becomes visible asynchronously in search. [Azure indexing batch behavior](https://learn.microsoft.com/en-us/azure/search/search-how-to-load-search-index)
- For `auth_failed`, check the role assignments or key type and the service's authentication mode. For `timeout` or `unavailable`, check service health, private endpoint DNS, throttling, and whether the required index exists. Use the filtered host projection and a fresh rebuild when moving to a different index schema. Rollback is a provider configuration change followed by a rebuild of the target provider from Mercato data.

## Sandbox qualification

On an approved non-production search service, start with shared + Entra ID and run each other profile separately using distinct disposable prefixes. Index fixtures in two tenants and at least two organizations, including duplicate record IDs across tenants and IDs beginning with `_` or containing punctuation. Check scope before ranking, exact ID recovery, escaped organization lists, batched clear and purge isolation, and one partial batch response. Walk at least 100,001 IDs through keyset pagination. Verify Search Settings and CLI status and the host's shared recreation refusal and reindex fallback. Check credential refresh for workload identity and read-only query key access when using API keys. Delete sandbox fixtures and record the service tier, SDK version, commit, identity profile, and sanitized command results in [EVIDENCE.md](./EVIDENCE.md).
