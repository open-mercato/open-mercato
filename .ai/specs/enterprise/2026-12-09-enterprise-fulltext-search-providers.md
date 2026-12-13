# Enterprise full-text search provider packages (Algolia, AWS, Azure, GCP)

Extends: `.ai/specs/2026-12-07-fulltext-search-providers.md`

## 📝 TLDR

Ship four independently installable commercial Enterprise full-text search adapters — **Algolia Search**, **Amazon OpenSearch Service** (Managed Domains and OpenSearch Serverless), **Azure AI Search**, and **Google Cloud Vertex AI Search** (Discovery Engine) — plus a shared private Enterprise kit (`@open-mercato/enterprise-search-kit`) on top of the OSS app-owned full-text provider contract. Each adapter ships as its own `packages/enterprise-search-*` workspace package under the Open Mercato Enterprise License (`SEE LICENSE IN LICENSE.md`, `private: true`, `publishConfig.access: "restricted"`), requires explicit Enterprise activation before module evaluation, and keeps cloud SDKs completely out of the OSS install and public npm publish graph.

## 📝 Overview

Enterprise deployments running Open Mercato in SaaS or cloud-native environments often standardize on an existing managed search service rather than operating self-hosted Meilisearch. Using the shared registration contract defined in [`.ai/specs/2026-12-07-fulltext-search-providers.md`](../2026-12-07-fulltext-search-providers.md), operators install only the single `enterprise-search-*` package matching their cloud or vendor, register it in `<app-root>/src/providers/fulltext.ts`, enable Enterprise search providers, and select its ID through `FULLTEXT_DRIVER`.

Application modules, `search.ts` entity configs, `SearchService`, `SearchIndexer`, row-level visibility hooks (`aclFeatures`, `filterResults`), tenant Cmd+K strategy preferences, and PostgreSQL `search_tokens` remain unchanged. Vector embeddings, conversational/RAG answers (e.g., Vertex AI Search generative answers or Azure semantic/vector rerankers), and per-tenant provider selection are outside this specification.

## 📝 Problem Statement

The OSS full-text provider contract establishes registration, selection, diagnostics, and the extracted stock `@open-mercato/fulltext-meilisearch` package, but Enterprise operators targeting Algolia, AWS, Azure, or GCP face four backend-specific gaps that a generic HTTP wrapper cannot paper over:

1. **Incompatible identity and transport models:** AWS OpenSearch Service requires SigV4 signing (`es` for Managed Domains vs mandatory `aoss` for OpenSearch Serverless) with IAM credential refresh; Azure AI Search prefers Microsoft Entra ID (`DefaultAzureCredential` + RBAC roles) over static admin keys; GCP Vertex AI Search authenticates via Application Default Credentials / Workload Identity Federation; Algolia v5 uses app/API key pairs with optional separate read-only search keys.
2. **Incompatible tenancy and quota ceilings:** Meilisearch scales cheaply with one index per tenant, whereas Azure AI Search enforces strict per-service index caps (15 on Basic, 50 on S1) and GCP Discovery Engine data stores are heavy control-plane resources — forcing one physical index/data store per tenant would exhaust cloud quotas in multi-tenant SaaS deployments.
3. **Incompatible schema, key, and custom-field constraints:** Mercato entities carry arbitrary tenant-defined `cf:*` custom fields. Unbounded dynamic fields cause mapping explosion in OpenSearch (1,000-field default ceiling), fail static schemas in Azure AI Search and GCP Discovery Engine, and risk breaching Algolia's 10 KB / 100 KB per-record size limits. Azure disallows leading `_` in keys and restricts key characters to `[a-zA-Z0-9_-=]`; GCP requires RFC-1034 document IDs (`<= 128` chars).
4. **Incompatible maintenance and pagination semantics:** Amazon OpenSearch Serverless rejects `_delete_by_query`; Azure AI Search caps `$skip` at 100,000 and lacks native delete-by-query; GCP Discovery Engine `purgeDocuments` accepts only `filter: "*"` (which would wipe every tenant if called on a shared data store!) and `listDocuments` does not filter on arbitrary structured fields; Algolia caps ranked search pagination (`paginationLimitedTo`) and requires cursor-based `browseObjects` for uncapped `listDocumentIds`.

## 📝 Proposed Solution

Deliver a private shared Enterprise kit and four independent `enterprise-search-*` workspace packages implementing `@open-mercato/search/fulltext/provider` contract version `1`, following the commercial packaging pattern of `packages/enterprise-queue-*` and the dual-flag Enterprise activation pattern of managed cloud cache providers (`packages/cache-provider-managed-kit`):

- **Shared Enterprise Kit (`@open-mercato/enterprise-search-kit`):** Owns the fail-closed dual-flag activation gate (`requireEnterpriseSearch`), URL/header/key secret scrubbing, bounded timeout/retry/`AbortSignal` helpers, custom-field-safe flat document projection (preventing schema/mapping explosion), deterministic collision-free key/index naming helpers, and the reusable conformance + live-sandbox qualification harness.
- **Four Independently Installable Commercial Packages:**
  1. `@open-mercato/enterprise-search-algolia` (`open-mercato/algolia`) — Algolia Search (`algoliasearch` v5).
  2. `@open-mercato/enterprise-search-aws-opensearch` (`open-mercato/aws-opensearch`) — Amazon OpenSearch Service (Managed Domains `es` and OpenSearch Serverless `aoss`).
  3. `@open-mercato/enterprise-search-azure-ai-search` (`open-mercato/azure-ai-search`) — Azure AI Search (`@azure/search-documents` + `@azure/identity`).
  4. `@open-mercato/enterprise-search-gcp-vertex-ai-search` (`open-mercato/gcp-vertex-ai-search`) — Google Cloud Vertex AI Search / Discovery Engine (`@google-cloud/discoveryengine`).

### Domain research & alternatives considered

- **AWS — Amazon OpenSearch Service vs Amazon CloudSearch:** Amazon CloudSearch is legacy and no longer recommended for new cloud workloads; Amazon OpenSearch Service (Managed Domains and OpenSearch Serverless) is AWS's strategic search platform and supports IAM SigV4, PIT + `search_after`, and fine-grained access control. Supporting both Managed (`es`) and Serverless (`aoss`) via a discriminated `mode` field avoids forcing operators into one pricing/ops model while explicitly fencing Serverless API gaps (`_delete_by_query`).
- **GCP — Vertex AI Search (Discovery Engine) vs self-hosted on GKE:** GCP has no native standalone Elastic/Meilisearch managed service; Vertex AI Search structured data stores (`@google-cloud/discoveryengine`) are Google Cloud's first-party managed search offering with native Workload Identity Federation and structured JSON filtering. Because Discovery Engine optimizes for structured schemas and restricts `purgeDocuments` to `filter: "*"`, the adapter models Mercato documents onto a fixed structured schema and fences cross-tenant purges explicitly rather than pretending Discovery Engine behaves like Meilisearch.
- **Azure — Shared-index default vs per-tenant-index only:** Azure AI Search's Basic/S1 tiers cap index counts at 15–50. Defaulting to `tenancyMode: 'shared-index'` (with mandatory `tenantId` OData filter + composite key) supports arbitrary tenant counts out of the box, while offering opt-in `tenancyMode: 'per-tenant-index'` for single-tenant or regulated dedicated deployments.
- **Intentionally skipped in v1:** Cross-provider dual-write migration, vendor-specific semantic/vector rerankers (vector search stays owned by `VectorSearchStrategy`), and automatic cloud control-plane provisioning of AWS domains, Azure services, or GCP data stores (operators provision cloud resources via IaC and pass least-privilege runtime credentials).

## 📝 Delta

### Capability: enterprise-fulltext-search-providers

#### ADDED Requirement: Commercial package isolation and Enterprise activation gate

The platform SHALL ship each commercial full-text search provider as an independently installable, Enterprise-licensed (`private: true`, `SEE LICENSE IN LICENSE.md`, `publishConfig.access: "restricted"`) package under `packages/enterprise-search-*`, excluded from OSS installs and public npm publishing, and activatable only when both `OM_ENABLE_ENTERPRISE_MODULES=true` and `OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS=true`.

##### Scenario: Enterprise provider selected with activation enabled

- WHEN an Enterprise deployment installs one `@open-mercato/enterprise-search-*` package, registers it in `src/providers/fulltext.ts`, sets `OM_ENABLE_ENTERPRISE_MODULES=true` and `OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS=true`, supplies valid provider settings, and sets `FULLTEXT_DRIVER` to its ID
- THEN web requests, queue workers, and search CLI load only that provider, serve search/indexing/diagnostics through the shared host boundary, and require none of the other three commercial packages or SDKs.

##### Scenario: Enterprise provider selected without Enterprise activation

- WHEN a deployment registers an `@open-mercato/enterprise-search-*` package and selects it while either `OM_ENABLE_ENTERPRISE_MODULES` or `OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS` is false or unset
- THEN startup fails closed with a sanitized `enterprise_required` error before evaluating `load()`, calling `settings()`, importing any cloud SDK, or opening any network connection, and never falls back to Meilisearch.

#### ADDED Requirement: Four Enterprise full-text search adapters with explicit capability declarations

Open Mercato SHALL provide four commercial adapters implementing the v1 `FullTextSearchDriver` contract — Algolia (`open-mercato/algolia`), Amazon OpenSearch Service (`open-mercato/aws-opensearch`), Azure AI Search (`open-mercato/azure-ai-search`), and Google Cloud Vertex AI Search (`open-mercato/gcp-vertex-ai-search`) — each enforcing tenant, organization, and entity scoping before ranking, respecting `SEARCH_EXCLUDE_ENCRYPTED_FIELDS` and `fieldPolicy`, declaring accurate maintenance capabilities, and refusing unsafe cross-tenant destructive operations.

##### Scenario: Scoped search, lookup, and uncapped ID enumeration

- WHEN a deployment runs against any of the four qualified Enterprise providers with two tenants and two organizations
- THEN `search`, `getDocuments`, `listDocumentIdsPage` (cursor-paginated), and `purge` return or mutate only documents matching the requested `tenantId`, `organizationId`/`organizationIds`, and `entityTypes`, and `listDocumentIdsPage` enumerates IDs beyond the backend's ranked-search hit cap without truncation.

##### Scenario: Shared-datastore GCP provider protects against cross-tenant purge

- WHEN `open-mercato/gcp-vertex-ai-search` runs in `shared-datastore` mode and an operator invokes `action: 'recreate'` (`supportsRecreateIndex: false`) or unscoped bulk purge
- THEN the adapter NEVER issues `purgeDocuments({ filter: "*" })` against the shared data store; `action: 'recreate'` returns HTTP `409` via host capability checks, tenant-wide `action: 'reindex'` falls back to scoped `supportsClearIndex` / `supportsPurge` deletion of verified tenant-owned document names, and no other tenant's documents are touched.

##### Scenario: OpenSearch Serverless handles absent `_delete_by_query`

- WHEN `open-mercato/aws-opensearch` runs with `mode: 'serverless'` (`aoss`) and receives a scoped `purge(entityId, tenantId, organizationId)`
- THEN the adapter avoids `_delete_by_query` (unsupported on AOSS) and executes PIT + `search_after` ID enumeration followed by bounded `_bulk` deletes (or declines via capability config when disabled by operator policy), reporting partial or timeout failures loudly.

#### ADDED Requirement: Per-profile live cloud qualification gate

Every advertised cloud engine, deployment mode, tenancy mode, and authentication profile SHALL require redacted live verification evidence from an owner-approved non-production sandbox before being marked supported.

##### Scenario: Profile has only unit or container preflight tests

- WHEN a cloud profile has passed unit/mock or container preflight tests but has not executed against an authorized live service with its real IAM/Entra/ADC/API-key auth and TLS configuration
- THEN its release record marks the profile as `blocked`/`unverified` and excludes it from the supported production matrix.

## 📝 Architecture

### Commercial packaging and Enterprise licensing boundary

Every Enterprise search workspace follows the commercial packaging layout of `packages/enterprise-queue-*` and the dual-flag activation convention of `packages/cache-provider-managed-kit` (unlike `enterprise-queue-kit`, which checks only `OM_ENABLE_ENTERPRISE_MODULES`, Enterprise search providers deliberately require both the top-level Enterprise flag and the dedicated search-providers flag):

| Workspace | npm package name | Provider ID | Edition & License | Primary runtime SDK(s) |
| --- | --- | --- | --- | --- |
| `packages/enterprise-search-kit` | `@open-mercato/enterprise-search-kit` | _(shared kit)_ | Enterprise (`private: true`, `SEE LICENSE IN LICENSE.md`) | `@open-mercato/shared`, `zod` |
| `packages/enterprise-search-algolia` | `@open-mercato/enterprise-search-algolia` | `open-mercato/algolia` | Enterprise (`private: true`, `SEE LICENSE IN LICENSE.md`) | `algoliasearch` (v5) |
| `packages/enterprise-search-aws-opensearch` | `@open-mercato/enterprise-search-aws-opensearch` | `open-mercato/aws-opensearch` | Enterprise (`private: true`, `SEE LICENSE IN LICENSE.md`) | `@opensearch-project/opensearch`, `@aws-sdk/credential-provider-node` |
| `packages/enterprise-search-azure-ai-search` | `@open-mercato/enterprise-search-azure-ai-search` | `open-mercato/azure-ai-search` | Enterprise (`private: true`, `SEE LICENSE IN LICENSE.md`) | `@azure/search-documents`, `@azure/identity` |
| `packages/enterprise-search-gcp-vertex-ai-search` | `@open-mercato/enterprise-search-gcp-vertex-ai-search` | `open-mercato/gcp-vertex-ai-search` | Enterprise (`private: true`, `SEE LICENSE IN LICENSE.md`) | `@google-cloud/discoveryengine` |

- **Per-package licensing & manifest:** Every package includes a commercial `LICENSE.md` matching [`packages/enterprise/LICENSE.md`](../../../packages/enterprise/LICENSE.md) (referencing [`packages/enterprise/README.md`](../../../packages/enterprise/README.md)), `"private": true`, `"license": "SEE LICENSE IN LICENSE.md"`, `"publishConfig": { "access": "restricted" }`, `"peerDependencies": { "@open-mercato/search": "^0.11.0" }` (matching the current release line), and static metadata exposed via `"./package.json": "./package.json"`:
  ```json
  "openMercato": {
    "fulltextDriver": {
      "contractVersion": 1,
      "id": "open-mercato/<provider>",
      "edition": "enterprise"
    }
  }
  ```
- **Zero OSS contamination:** `@open-mercato/search`, `@open-mercato/fulltext-meilisearch`, `@open-mercato/cli`, `@open-mercato/enterprise`, `apps/mercato` default dependencies, and `packages/create-app/template` MUST NOT depend on any `@open-mercato/enterprise-search-*` package or any cloud search SDK. Installing one provider package MUST NOT install any other provider package.
- **Dual-layer activation gate:**
  1. **Host pre-load gate (OSS):** Before calling `settings()` or `load()`, the OSS host checks `packageMetadata.openMercato.fulltextDriver.edition === 'enterprise'` and verifies `OM_ENABLE_ENTERPRISE_MODULES` is truthy; otherwise it throws `FulltextProviderError('enterprise_required', { retryable: false })`.
  2. **Adapter registration & factory gate (Enterprise):** Each commercial package exports a gated registration helper and invokes `requireEnterpriseSearch(env)` from `@open-mercato/enterprise-search-kit`, enforcing BOTH `OM_ENABLE_ENTERPRISE_MODULES=true` AND `OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS=true` before `settings()`, `load()`, SDK import, or client construction (so neither app registration nor direct programmatic invocation can bypass either flag).
- **Shared kit (`@open-mercato/enterprise-search-kit`):** Provides:
  - `requireEnterpriseSearch(env?)` dual-flag gate (`OM_ENABLE_ENTERPRISE_MODULES` + `OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS`).
  - `scrubSearchProviderError(err)` redacting API keys, bearer/Entra/GCP tokens, SigV4 headers/signatures, basic-auth URLs, and connection strings before wrapping in `FulltextProviderError` (from `@open-mercato/shared/lib/search/fulltext-provider`).
  - `projectSearchDocument(doc, options)` consuming **host-redacted** documents (from which the host has already stripped `fieldPolicy.excluded`, `fieldPolicy.hashOnly`, and encrypted fields under `SEARCH_EXCLUDE_ENCRYPTED_FIELDS`) and projecting remaining searchable fields into structured attributes and bounded flat `searchText` with deterministic byte/char truncation caps. `fieldPolicy.hashOnly` PII fields (`email`, `phone`, `tax_id`) NEVER leave PostgreSQL for any cloud search provider.
  - Deterministic key/index/namespace helpers (`sanitizeIndexSegment`, `encodeAzureKey`, `encodeRfc1034DocumentId`, `decodeRecordId`).
  - `describeFulltextProviderContract()` reusable Jest conformance harness (exercising cursor `listDocumentIdsPage`, two-tenant/two-org isolation, capability enforcement, and secret redaction) + redacted live-sandbox runner utilities (never exported into public OSS artifacts).

### Cross-provider capability and design matrix

| Dimension | Algolia (`open-mercato/algolia`) | AWS OpenSearch (`open-mercato/aws-opensearch`) | Azure AI Search (`open-mercato/azure-ai-search`) | GCP Vertex AI Search (`open-mercato/gcp-vertex-ai-search`) |
| --- | --- | --- | --- | --- |
| **Auth profiles** | Admin API key (`OM_SEARCH_ALGOLIA_API_KEY`, fallback `ALGOLIA_API_KEY`) + optional read-only search key (`OM_SEARCH_ALGOLIA_SEARCH_API_KEY`) | IAM SigV4 via AWS SDK v3 default chain (`es` or `aoss`); optional basic auth on Managed Domains only | Microsoft Entra ID (`DefaultAzureCredential` / Managed Identity) preferred; optional `AzureKeyCredential` (admin + optional query key) | Google ADC / Workload Identity Federation preferred; optional `0600` non-symlink key file |
| **Tenancy model** | Per-tenant index (`${prefix}_${tenant}`) | Per-tenant index (`${prefix}_${tenant}`, lowercase) | `shared-index` default (`${prefix}-documents` + mandatory `tenantId` filter); optional `per-tenant-index` | `shared-datastore` default (mandatory `tenant_id` filter); optional operator-mapped `per-tenant-datastore` |
| **Document ID / Key** | `objectID = recordId` (<= 512 B UTF-8) | `_id = recordId` | `k-<base64url(tenantId + ':' + recordId)>` (shared) or `k-<base64url(recordId)>` (per-tenant); guaranteed never to start with `_`; exact `recordId` stored | Deterministic RFC-1034 key (`<= 128` chars, `d-<sha256_prefix_24>-<slug>`); exact `record_id` stored in `structData` |
| **Custom-field (`cf:*`) schema strategy** | Flat host-filtered searchable attributes + configurable record byte cap (default 9 KB / 90 KB per plan) | Fixed system keywords + `search_text` + flattened `fields` object (`enabled: false` on `_presenter`/`_links`) to avoid mapping explosion | Fixed static index schema (`searchText`, `entityId`, `organizationId`, `tenantId`, `presenterJson`, `url`, `linksJson`, `indexedAt`) | Fixed Discovery Engine structured schema in `structData` (`record_id`, `tenant_id`, `entity_id`, `organization_id`, `search_text`, `presenter_json`, `url`, `links_json`, `indexed_at`) |
| **Uncapped `listDocumentIdsPage`** (`supportsListDocumentIdsPage: true`) | `client.browseObjects` cursor pagination (`attributesToRetrieve: ['objectID']`) | PIT + `search_after` ordered by `_id` (no slicing on AOSS) | Keyset pagination (`$orderby=id asc` + `id gt '<cursor>'`) bypassing 100k `$skip` limit | `DocumentServiceClient.listDocuments` cursor pagination (`pageSize`/`pageToken`) with in-adapter scope filtering |
| **Scoped `purge`** (`supportsPurge`) | `client.deleteBy` with facet filter (`_entityId` + optional `_organizationId`) (`true`) | Managed: `_delete_by_query` (`true`); Serverless (`aoss`): PIT + `search_after` + batched `_bulk` delete (`true` when scan-purge enabled, else `false`) | Keyset pagination + batched `deleteDocuments` (up to 1,000/batch) (`true`) | Enumerated `deleteDocument` batches for verified tenant/entity/org doc names (`true` when scan-purge enabled, else `false`; NEVER `purgeDocuments('*')` in shared mode) |
| **`clearIndex` / `recreateIndex`** (`supportsClearIndex` / `supportsRecreateIndex`) | `clearObjects` (`true`) / `deleteIndex` + `setSettings` (`true`) | Managed & Serverless: delete + recreate tenant index (`supportsClearIndex: true`, `supportsRecreateIndex: true`) | Per-tenant: `supportsClearIndex: true`, `supportsRecreateIndex: true`; Shared: `supportsClearIndex: true` (batched tenant delete), `supportsRecreateIndex: false` (`409` on `action: 'recreate'`, `action: 'reindex'` falls back to `clearIndex`) | Per-tenant: `purgeDocuments('*')` LRO (`supportsClearIndex: true`, `supportsRecreateIndex: false`); Shared: `supportsRecreateIndex: false`, `supportsClearIndex: true` via scoped batch delete (or `false` when scan-purge disabled) |
| **`getIndexStats`** (`supportsIndexStats`) | `listIndices` entry metadata (`true`) | `_count` / `_stats` (`true`) | `getDocumentsCount()` on `per-tenant-index` or filtered count on `shared-index` (`true`) | `supportsIndexStats: false` (returns `null`; Settings UI gates actions on `activeDriver.capabilities`, not `fulltextStats`) |
| **`getEntityCounts`** (`supportsEntityCounts`) | `searchSingleIndex` with `hitsPerPage: 0`, `facets: ['_entityId']` (`true`) | `terms` aggregation on `_entityId` (`true`) | `search('*', { top: 0, facets: ['entityId,count:1000'], filter })` (`true`) | `SearchServiceClient.search` facet spec on `entity_id` (`true`, or `null` when serving config lacks facet support) |
| **Consistency / task completion** | Async tasks; bounded `waitForTask`/`waitForTasks` for maintenance and optional write wait | Managed: configurable `refresh` (`false` \| `'wait_for'`); AOSS: eventual (~1–10s), no `_refresh` | Near-real-time batch acceptance (`mergeOrUploadDocuments` checks per-item `succeeded` status) | Async LROs for `importDocuments`/`purgeDocuments`; bounded LRO polling for maintenance |

---

### Provider 1: Algolia Search (`@open-mercato/enterprise-search-algolia`)

- **Provider ID:** `open-mercato/algolia` (selected explicitly by its canonical `scope/name` ID via `FULLTEXT_DRIVER=open-mercato/algolia`; bare `'algolia'` in `FullTextSearchDriverId` is retained solely as a TypeScript union member for backward compatibility and is NOT auto-aliased).
- **SDK:** `algoliasearch` v5 (`algoliasearch(appId, apiKey)` client-level calls; no deprecated v4 `initIndex` API).
- **Settings & environment variables:**
  - Required: `OM_SEARCH_ALGOLIA_APP_ID` (fallback `ALGOLIA_APP_ID`), `OM_SEARCH_ALGOLIA_API_KEY` (fallback `ALGOLIA_API_KEY` — indexing/admin key scoped to the deployment index prefix with ACLs `search`, `browse`, `addObject`, `deleteObject`, `deleteIndex`, `settings`, `listIndexes`).
  - Optional: `OM_SEARCH_ALGOLIA_SEARCH_API_KEY` (read-only search key for query paths), `OM_SEARCH_ALGOLIA_INDEX_PREFIX` (default `om`), `OM_SEARCH_ALGOLIA_MAX_RECORD_BYTES` (default `9000` for 10 KB tiers; configurable up to `95000` for 100 KB Elevate/Enterprise tiers), `OM_SEARCH_ALGOLIA_WAIT_FOR_TASKS` (`false` default for single/bulk indexing; always `true` with bounded timeout on `recreateIndex`/`clearIndex`/`purge`/settings initialization), `OM_SEARCH_ALGOLIA_TIMEOUT_MS` (default `30000`).
- **Index configuration (`ensureIndex`):** Lazily configures `attributesForFaceting: ['_entityId', 'filterOnly(_organizationId)']` (`_entityId` remains facetable for `getEntityCounts`; `_organizationId` is `filterOnly` so org IDs are never exposed via facet enumeration), `unretrievableAttributes: []`, and `customRanking` / typo tolerance defaults.
- **Filter construction:** Uses Algolia boolean filter syntax (`_entityId:"customers:person" AND (_organizationId:"org1" OR _organizationId:"org2")`) with strict quoting and escaping; empty `organizationIds: []` injects an unsatisfiable sentinel filter identically to Meilisearch.
- **Record size guard:** Before calling `saveObjects`, `projectSearchDocument` enforces `maxRecordBytes` by deterministically truncating long searchable text fields while preserving `_id`/`objectID`, `_entityId`, `_organizationId`, `_presenter`, `_url`, and `_links` so a single oversized description never fails an entire bulk batch.
- **Health probe (`isHealthy`):** Non-mutating `client.getApiKey` / scoped `listIndices` (bounded timeout) verifying credentials and connectivity without creating indexes.

### Provider 2: Amazon OpenSearch Service (`@open-mercato/enterprise-search-aws-opensearch`)

- **Provider ID:** `open-mercato/aws-opensearch`.
- **SDK:** `@opensearch-project/opensearch` with `@opensearch-project/opensearch/aws-v3` (`AwsSigv4Signer`) and `@aws-sdk/credential-provider-node` (`defaultProvider()`).
- **Discriminated settings & environment variables:**
  - Required: `OM_SEARCH_AWS_OPENSEARCH_ENDPOINT` (HTTPS URL, validated strictly with TLS hostname verification), `OM_SEARCH_AWS_OPENSEARCH_REGION`, `OM_SEARCH_AWS_OPENSEARCH_MODE` (`'managed' | 'serverless'`).
  - Auth: `OM_SEARCH_AWS_OPENSEARCH_AUTH` (`'iam'` default for both modes, mandatory for `'serverless'`; `'basic'` permitted only when `mode === 'managed'` with `OM_SEARCH_AWS_OPENSEARCH_USERNAME` + `OM_SEARCH_AWS_OPENSEARCH_PASSWORD`).
  - Optional: `OM_SEARCH_AWS_OPENSEARCH_INDEX_PREFIX` (default `om`, validated lowercase), `OM_SEARCH_AWS_OPENSEARCH_REFRESH` (`'false' | 'wait_for'` on Managed Domains; rejected/ignored on Serverless), `OM_SEARCH_AWS_OPENSEARCH_ALLOW_SERVERLESS_SCAN_PURGE` (default `true`, bounded batch delete via PIT+`search_after`), `OM_SEARCH_AWS_OPENSEARCH_TIMEOUT_MS` (default `30000`), `OM_SEARCH_AWS_OPENSEARCH_SHARDS` / `OM_SEARCH_AWS_OPENSEARCH_REPLICAS` (Managed Domains only).
- **Index mapping (mapping-explosion defense):** Creates per-tenant lowercase index `${prefix}_${sanitizedTenant}` with explicit mappings:
  - System keywords: `_entityId` (`keyword`), `_organizationId` (`keyword`), `_indexedAt` (`date`).
  - Searchable text: `search_text` (`text`, standard analyzer + optional edge-ngram/fuzzy query support) plus `fields` mapped as `flattened` (on Managed Domains supporting `flattened`, or `search_text`-only fallback on Serverless where `flattened` support differs) so arbitrary tenant `cf:*` custom fields NEVER trigger OpenSearch's 1,000-field mapping limit (`fieldPolicy.excluded` and `fieldPolicy.hashOnly` are stripped host-side before indexing).
  - Stored-only presentation: `_presenter`, `_url`, `_links` with `enabled: false` (stored in `_source`, zero index overhead).
- **Querying & pagination:**
  - `search`: `bool.filter` on `_entityId` (`terms`) and `_organizationId` (`term`/`terms`), `bool.must` with `multi_match` (`fuzziness: 'AUTO'`, `prefix_length: 1`) over `search_text` and `fields`. Normalizes OpenSearch unbounded BM25 `_score` into `(0, 1]` using `score / (score + 1)` (preserving rank order for `SearchService` hybrid score merging!).
  - `listDocumentIdsPage`: Creates a short-lived Point in Time (`POST /<index>/_search/point_in_time?keep_alive=1m`), iterates with `search_after` sorted by `_id: 'asc'` (passing opaque cursor tokens across pages and closing expired/terminal PITs cleanly), and works identically on both Managed Domains and OpenSearch Serverless without slicing.
  - `getDocuments`: `_mget` (Managed) or batched `ids` filter query (Serverless when `_mget` is restricted by policy).
  - `purge`: `_delete_by_query` on Managed Domains; PIT + `search_after` + batched `_bulk` delete on Serverless (`aoss`).
- **Least-privilege IAM policy:** Managed Domains require `es:ESHttpGet`, `es:ESHttpPost`, `es:ESHttpPut`, `es:ESHttpDelete`, `es:ESHttpHead` scoped to `arn:aws:es:<region>:<account>:domain/<domain>/${prefix}_*`. OpenSearch Serverless requires `aoss:APIAccessAll` plus a Data Access Policy granting `aoss:ReadDocument`, `aoss:WriteDocument`, `aoss:CreateIndex`, `aoss:UpdateIndex`, `aoss:DeleteIndex`, `aoss:DescribeIndex` scoped strictly to `index/<collection>/${prefix}_*`.
- **Health probe (`isHealthy`):** Managed: `GET /_cluster/health` (or `HEAD /`); Serverless: non-mutating `GET /_cat/indices/${prefix}_*` or scoped search probe with bounded timeout (AOSS does not expose `/_cluster/health`).

### Provider 3: Azure AI Search (`@open-mercato/enterprise-search-azure-ai-search`)

- **Provider ID:** `open-mercato/azure-ai-search`.
- **SDK:** `@azure/search-documents` (`SearchClient`, `SearchIndexClient`, `AzureKeyCredential`) + `@azure/identity` (`DefaultAzureCredential` / Managed Identity / Workload Identity).
- **Settings & environment variables:**
  - Required: `OM_SEARCH_AZURE_ENDPOINT` (`https://<service>.search.windows.net`), `OM_SEARCH_AZURE_AUTH` (`'entra'` default | `'api-key'`).
  - Auth (when `api-key`): `OM_SEARCH_AZURE_API_KEY` (admin key; optional `OM_SEARCH_AZURE_QUERY_API_KEY` for query-only calls). When `entra`: uses `DefaultAzureCredential` (optional `OM_SEARCH_AZURE_MANAGED_IDENTITY_CLIENT_ID` for user-assigned Managed Identity).
  - Optional: `OM_SEARCH_AZURE_TENANCY_MODE` (`'shared-index'` default | `'per-tenant-index'`), `OM_SEARCH_AZURE_INDEX_PREFIX` (default `om`, lowercase `[a-z0-9-]`), `OM_SEARCH_AZURE_AUTO_CREATE_INDEX` (default `true`; set `false` when the runtime principal only holds data-plane RBAC roles and indexes are provisioned via IaC), `OM_SEARCH_AZURE_TIMEOUT_MS` (default `30000`).
- **Index schema & key encoding:**
  - Static index schema: `id` (`Edm.String`, `key: true`, `filterable: true`, `sortable: true`), `tenantId` (`Edm.String`, `filterable: true`), `recordId` (`Edm.String`, `filterable: true`, `retrievable: true`), `entityId` (`Edm.String`, `filterable: true`, `facetable: true`, `retrievable: true`), `organizationId` (`Edm.String`, `filterable: true`, `retrievable: true`), `searchText` (`Edm.String`, `searchable: true`, populated only from host-filtered non-PII fields), `presenterJson` (`Edm.String`, `retrievable: true`, `searchable: false`), `url` (`Edm.String`, `retrievable: true`, `searchable: false`), `linksJson` (`Edm.String`, `retrievable: true`, `searchable: false`), `indexedAt` (`Edm.DateTimeOffset`, `sortable: true`, `filterable: true`).
  - Key encoding: Azure AI Search forbids keys starting with `_` and restricts characters to `[a-zA-Z0-9_-=]`. Keys are encoded as `k-<base64url(tenantId + ':' + recordId)>` in `shared-index` mode and `k-<base64url(recordId)>` in `per-tenant-index` mode, guaranteeing valid syntax and zero leading underscores; `recordId` is always read back from the stored `recordId` field.
- **Querying, filtering & uncapped pagination:**
  - Every OData `$filter` starts with `tenantId eq '<escaped>'` in `shared-index` mode, combined with `search.in(entityId, '...', ',')` and `organizationId eq '...'` / `search.in(organizationId, '...', ',')` (escaping `'` as `''`; using a non-comma delimiter such as `|` if any value contains `,`).
  - Score normalization: Azure BM25 `@search.score` is normalized into `(0, 1]` via `score / (score + 1)`.
  - `listDocumentIdsPage`: Uses keyset pagination (`filter` + `orderBy: ['id asc']` + `id gt '<cursor>'`, `select: ['id', 'recordId']`, `top: limit`) to enumerate beyond Azure's 100,000 `$skip` ceiling.
  - `bulkIndex` & `delete`: Batches `mergeOrUploadDocuments` / `deleteDocuments` in chunks of `<= 1000` actions and inspects every `IndexingResult.succeeded` entry — failing loudly with `FulltextProviderError('partial_failure', { retryable: true })` if any document fails (Azure returns HTTP `207` on partial batch failures!).
  - `purge` & `clearIndex`: Enumerates matching keys via keyset pagination and issues batched `deleteDocuments`. In `shared-index` mode, `capabilities.supportsRecreateIndex = false` so `POST /api/search/reindex` rejects `action: 'recreate'` with `409` while tenant-wide `action: 'reindex'` falls back cleanly to `clearIndex` without affecting other tenants.
- **Least-privilege Entra ID RBAC roles:** Query-only: `Search Index Data Reader`; Indexing/Purge: `Search Index Data Contributor`; Auto-create/recreate index: `Search Service Contributor` (not needed when `OM_SEARCH_AZURE_AUTO_CREATE_INDEX=false`).
- **Health probe (`isHealthy`):** Non-mutating `getDocumentsCount()` (data-plane) or `getIndex()` (when `Search Service Contributor` is granted) with bounded timeout.

### Provider 4: Google Cloud Vertex AI Search (`@open-mercato/enterprise-search-gcp-vertex-ai-search`)

- **Provider ID:** `open-mercato/gcp-vertex-ai-search`.
- **SDK:** `@google-cloud/discoveryengine` v1 (`SearchServiceClient`, `DocumentServiceClient`, `DataStoreServiceClient`) using Google Application Default Credentials (Workload Identity Federation / GKE / Cloud Run service account) or an optional `0600` non-symlink service-account key file.
- **Settings & environment variables:**
  - Required: `OM_SEARCH_GCP_PROJECT_ID`, `OM_SEARCH_GCP_LOCATION` (`'global' | 'us' | 'eu'`), `OM_SEARCH_GCP_COLLECTION` (default `'default_collection'`), `OM_SEARCH_GCP_TENANCY_MODE` (`'shared-datastore'` default | `'per-tenant-datastore'`), `OM_SEARCH_GCP_DATA_STORE_ID` (required in `shared-datastore` mode) OR `OM_SEARCH_GCP_TENANT_DATA_STORES` (JSON map `{ "<tenantId>": "<dataStoreId>" }` in `per-tenant-datastore` mode — never silently creates billed GCP data stores at runtime).
  - Optional: `OM_SEARCH_GCP_BRANCH_ID` (default `'default_branch'`), `OM_SEARCH_GCP_SERVING_CONFIG` (default `'default_search'`), `OM_SEARCH_GCP_KEY_FILE` (must pass `0600` non-symlink custody check if set; prefer ADC/Workload Identity), `OM_SEARCH_GCP_ALLOW_SHARED_SCAN_PURGE` (default `true` for bounded per-document purge; set `false` to decline purge via `409`), `OM_SEARCH_GCP_TIMEOUT_MS` (default `30000`).
- **Structured schema & RFC-1034 document IDs:**
  - Data store is pre-provisioned as a **Structured Data Store** (custom JSON schema) with `structData` fields: `record_id`, `tenant_id` (indexable, retrievable), `entity_id` (indexable, retrievable, dynamic facetable), `organization_id` (indexable, retrievable), `search_text` (searchable, indexable — populated only from host-filtered non-PII fields), `presenter_json`, `url`, `links_json`, `indexed_at`.
  - Document ID encoding: RFC-1034 (`[a-z0-9-]`, max 128 chars, starts with letter) via `d-<sha256_prefix_24>-<sanitized_record_prefix>` (incorporating `tenantId` in `shared-datastore` mode so two tenants sharing a record ID never collide). Exact `record_id` is always read back from `structData.record_id`.
- **Querying, mutations & safety fences:**
  - `search`: `SearchServiceClient.search` against `servingConfig`, passing mandatory Discovery Engine filter `tenant_id: ANY("<tenant>") AND entity_id: ANY(...) AND organization_id: ANY(...)` (with strict string escaping; unsatisfiable sentinel on empty `organizationIds: []`). Assigns monotonic normalized rank score `(limit - rank) / limit` when Discovery Engine omits raw float scores.
  - `index` / `bulkIndex`: Single writes use `updateDocument({ document, allowMissing: true })`; bulk writes chunk `<= 100` documents per `importDocuments({ inlineSource, reconciliationMode: 'INCREMENTAL' })` LRO (bounded polling when configured, surfacing per-document `errorSamples` loudly on failure).
  - `delete`: `deleteDocument({ name })` (ignoring `NOT_FOUND` idempotently).
  - `getDocuments`: Bounded parallel `getDocument` calls (or filtered lookup) returning only documents whose `structData.tenant_id === tenantId`.
  - `listDocumentIdsPage`: Cursor-paginated `DocumentServiceClient.listDocuments({ parent, pageSize, pageToken })` filtering `structData` in-adapter by `tenant_id`, `entity_id`, and optional `organization_id` (independent of search result caps; documented O(branch-size) scan cost in shared mode).
  - **`purge` / `clearIndex` / `recreateIndex` safety fence:** Discovery Engine's `purgeDocuments` ONLY supports `filter: "*"` (purging the entire branch). Therefore:
    - In `shared-datastore` mode, `purgeDocuments` MUST NEVER be invoked. `capabilities.supportsRecreateIndex = false`. Scoped `purge` and `clearIndex` enumerate verified tenant-matching document names via `listDocuments` and issue bounded `deleteDocument` batches (`supportsPurge: true`, `supportsClearIndex: true`, allowing tenant-wide `action: 'reindex'` to fall back to `clearIndex`), or declare `supportsPurge: false` and `supportsClearIndex: false` when `OM_SEARCH_GCP_ALLOW_SHARED_SCAN_PURGE=false` (causing `POST /api/search/reindex` to return `409`).
    - In `per-tenant-datastore` mode, `clearIndex(tenantId)` MAY invoke `purgeDocuments({ parent, filter: '*', force: true })` (awaiting the LRO within timeout) ONLY against that tenant's explicitly mapped data store (`supportsClearIndex: true`, `supportsRecreateIndex: false` — data-store recreation is an IaC operation, and `action: 'reindex'` falls back cleanly to `clearIndex`).
- **Least-privilege IAM roles:** `roles/discoveryengine.viewer` for search-only instances; `roles/discoveryengine.editor` scoped to the specific data store(s) for indexing workers and maintenance CLI.
- **Health probe (`isHealthy`):** Non-mutating `DataStoreServiceClient.getDataStore` (or `listDocuments` with `pageSize: 1`) with bounded timeout.

### App registration example (`apps/mercato/src/providers/fulltext.ts`)

Operators install only the package they adopt and add one explicit lazy registration alongside the stock Meilisearch registration:

```typescript
import { defineFulltextProviderRegistration } from '@open-mercato/search/fulltext/provider'
import meilisearchMetadata from '@open-mercato/fulltext-meilisearch/package.json' with { type: 'json' }
import { createAlgoliaFulltextRegistration } from '@open-mercato/enterprise-search-algolia/registration'

export const fulltextProviders = [
  defineFulltextProviderRegistration({
    packageMetadata: meilisearchMetadata,
    load: () =>
      import('@open-mercato/fulltext-meilisearch').then(({ fulltextProvider }) => fulltextProvider),
    settings: () => ({
      host: process.env.MEILISEARCH_HOST,
      apiKey: process.env.MEILISEARCH_API_KEY,
      indexPrefix: process.env.MEILISEARCH_INDEX_PREFIX,
      timeoutMs: process.env.MEILISEARCH_REQUEST_TIMEOUT_MS,
    }),
  }),
  createAlgoliaFulltextRegistration({
    settings: () => ({
      appId: process.env.OM_SEARCH_ALGOLIA_APP_ID ?? process.env.ALGOLIA_APP_ID,
      apiKey: process.env.OM_SEARCH_ALGOLIA_API_KEY ?? process.env.ALGOLIA_API_KEY,
      searchApiKey: process.env.OM_SEARCH_ALGOLIA_SEARCH_API_KEY,
      indexPrefix: process.env.OM_SEARCH_ALGOLIA_INDEX_PREFIX,
    }),
  }),
]
```

Setting `FULLTEXT_DRIVER=open-mercato/algolia`, `OM_ENABLE_ENTERPRISE_MODULES=true`, and `OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS=true` activates Algolia uniformly across web, queue workers, and search CLI while keeping the other three Enterprise packages uninstalled and unloaded.

## 📝 Data Model

No Mercato PostgreSQL entities, migrations, or credential tables are added. All search indexes and data stores are derived projections rebuilt from authoritative Mercato records.

- **Sensitive data & PII:** Host-side `fieldPolicy.excluded`, `fieldPolicy.hashOnly`, and `SEARCH_EXCLUDE_ENCRYPTED_FIELDS` filtering runs before any document reaches a cloud SDK. When `SEARCH_EXCLUDE_ENCRYPTED_FIELDS=true`, presenter titles/subtitles and link labels are stripped identically to stock Meilisearch and enriched from PostgreSQL at query time after authoritative row-level `filterResults` checks.
- **Credential hygiene:** Cloud credentials, Entra/GCP tokens, SigV4 signatures, and API keys exist strictly in process memory via environment variables or cloud workload identity providers. Never persist secrets in PostgreSQL, Settings DTOs, OpenAPI responses, telemetry, or test artifacts.

## 📝 API Contracts

All four commercial providers reuse the host API contracts defined in [`.ai/specs/2026-12-07-fulltext-search-providers.md`](../2026-12-07-fulltext-search-providers.md) with zero new HTTP routes or ACL features:

- `GET /api/search/settings/fulltext` and `mercato search status` display the active commercial provider's safe label, `id`, `status` (`ready` | `unavailable` | `checking`), runtime reachability `reasonCode` (`unavailable`, `timeout`, `auth_failed`, or `null` when ready), allowlisted non-secret setting presence flags, and declared `capabilities` (`supports*`). Missing Enterprise activation (`enterprise_required`), unknown IDs, and invalid settings fail process/CLI bootstrap closed before the web route serves requests.
- `POST /api/search/reindex` respects each provider's declared capabilities: `action: 'recreate'` returns HTTP `409` on providers with `supportsRecreateIndex: false` (e.g., Azure `shared-index` and GCP); `action: 'clear'` requires `supportsClearIndex: true`; tenant-wide `action: 'reindex'` falls back `supportsRecreateIndex` → `supportsClearIndex` → per-entity `supportsPurge` (returning `409` only when none is supported); an unreachable cloud service returns HTTP `503`.
- `GET /api/search/search`, `GET /api/search/search/global`, and AI search tools continue running `SearchService` authoritative `aclFeatures` + `filterResults` checks on every hit returned by any commercial provider.

## 📝 Implementation-Time Live Verification

Because cloud IAM, Entra ID, Workload Identity, TLS, quota, and API dialect behaviors cannot be fully verified by mocks alone, every commercial profile follows the same two-tier qualification policy as `.ai/specs/enterprise/2026-11-24-managed-cloud-cache-providers.md`:

1. **Preflight (PR / local CI):** Unit tests with mocked SDK transports + Docker container preflight where an official compatible image exists (e.g., `opensearchproject/opensearch` for AWS OpenSearch Managed Domain query/mapping/PIT verification). Preflight tests verify schema projection, key encoding, filter escaping, error scrubbing, partial-failure handling, and dual-flag Enterprise gating without cloud secrets.
2. **Live sandbox promotion (protected runner):** An environment owner provides an approved **non-production** sandbox instance, isolated index/data-store namespace, least-privilege test identity (via CI secret store or OIDC workload identity — never in Git, PRs, or logs), and synthetic fixtures:
   - **Algolia:** Dedicated non-production Algolia app/prefix exercising `saveObjects`, `searchSingleIndex`, `browseObjects` past 1,000 hits, `deleteBy`, `clearObjects`, `recreateIndex`, record-size cap truncation, and separate search-only key.
   - **AWS OpenSearch:** Separate live runs for **Managed Domain (`es`, IAM SigV4)** and **OpenSearch Serverless (`aoss`, IAM SigV4)** verifying SigV4 signing/refresh, mapping stability with dynamic `cf:*` fields, PIT + `search_after` past 10,000 docs, scoped purge (including Serverless bulk-delete fallback), and cross-tenant isolation.
   - **Azure AI Search:** Separate live runs for **`shared-index` + Microsoft Entra ID** (first release profile) and optional **`per-tenant-index` / API key**, verifying key encoding (including IDs with leading `_` or non-alphanumeric chars), OData `search.in` filtering, HTTP `207` partial-batch failure detection, keyset pagination past `$skip` caps, and shared-index `409` protection on `recreateIndex`.
   - **GCP Vertex AI Search:** Live run against a non-production structured data store with **ADC / Workload Identity (`shared-datastore` first release profile)** and optional **`per-tenant-datastore`**, verifying RFC-1034 ID round-tripping, `structData` tenant/org/entity filtering, inline `importDocuments` LRO handling, `listDocuments` pagination, and strict verification that `purgeDocuments('*')` is never called in shared mode.
3. **Evidence record:** Each package records its `EVIDENCE.md` (matching `packages/enterprise-queue-sqs/EVIDENCE.md`) with package version, target service/profile, auth mode, verification date, runner reference, per-test pass/fail totals, and sanitized cleanup confirmation. Profiles lacking live evidence stay marked `unverified` and are excluded from the supported production matrix.

## 📝 Migration & Backward Compatibility

- **Zero impact on OSS or stock Meilisearch:** Existing OSS and Enterprise installations remain on `@open-mercato/fulltext-meilisearch` (or unconfigured) unless an operator explicitly installs an `@open-mercato/enterprise-search-*` package, registers it in `src/providers/fulltext.ts`, sets both Enterprise activation flags, and switches `FULLTEXT_DRIVER`.
- **Cutover & rollback:** Follow the coordinated maintenance-window cutover from [`.ai/specs/2026-12-07-fulltext-search-providers.md`](../2026-12-07-fulltext-search-providers.md): provision the target cloud index/data store with a fresh prefix/namespace, verify connectivity and IAM/RBAC in dry-run/status checks, quiesce write traffic and drain `fulltext-indexing` workers, switch `FULLTEXT_DRIVER` uniformly across web/workers/CLI, run scoped reindex per tenant, verify counts and tenant/org isolation probes, and keep the previous store intact until cutover is signed off. Roll back by quiescing, restoring the previous `FULLTEXT_DRIVER`, and reconciling from PostgreSQL.

## 📝 Risks & Impact Review

| Failure scenario | Severity & affected area | Mitigation | Residual risk |
| --- | --- | --- | --- |
| Shared-index/datastore query omits `tenantId` filter or runs global `purgeDocuments('*')` | Critical · multi-tenant isolation (Azure, GCP) | Mandatory tenant filter wrapper in adapter + `supportsRecreateIndex: false` in shared modes + `describeFulltextProviderContract` two-tenant isolation and negative purge tests + host `SearchService` authoritative visibility checks | Shared physical stores still share throughput/rate-limit blast radius across tenants; offer `per-tenant-*` modes for strict physical isolation |
| Arbitrary `cf:*` custom fields cause OpenSearch mapping explosion or exceed Algolia 10 KB record limit | High · indexing reliability (AWS, Algolia) | Project host-filtered non-PII searchable fields into fixed `search_text` + flattened/non-indexed metadata in `enterprise-search-kit`; enforce deterministic byte truncation before Algolia `saveObjects` | Very large custom-field blobs may truncate tail terms from full-text matching (PostgreSQL tokens remain authoritative) |
| Partial batch failure silently drops documents (Azure HTTP `207`, OpenSearch `_bulk` item errors, GCP `importDocuments` `errorSamples`) | High · index completeness | Inspect per-item response status on every bulk call, throw typed retryable/non-retryable `FulltextProviderError`, and surface count in worker telemetry | Repeatedly failing poison records still require worker dead-lettering and operator inspection |
| Commercial package or cloud SDK leaks into OSS installs or public npm tarballs | High · Enterprise licensing & bundle footprint | `private: true`, `SEE LICENSE IN LICENSE.md`, `publishConfig.access: "restricted"`, zero dependency from OSS/`create-app`/`@open-mercato/enterprise`, and CI tarball/dependency-graph verification | Release tooling must maintain the private commercial publish channel separately from public npm releases |
| Short-lived cloud credentials (IAM/Entra/ADC) expire in long-lived queue workers | Medium · worker availability | Rely on official SDK credential providers (`defaultProvider`, `DefaultAzureCredential`, Google Auth ADC) that auto-refresh tokens; test token refresh and bounded timeout/retry in live qualification | Identity-provider outages still degrade full-text availability until resolved (hybrid search falls back to Postgres tokens) |
| Cloud sandbox unavailability blocks live verification of a profile | Medium · delivery schedule | Decouple the four providers into independent workstreams (Phases 2A–2D); merge container/mock preflight cleanly while tracking live profile status explicitly in `EVIDENCE.md` | Unverified profiles remain gated out of the supported production matrix until live evidence is recorded |

## 📋 Phasing

1. **Phase 1 — Enterprise Search Kit, activation gate, and qualification harness:** Deliver `@open-mercato/enterprise-search-kit`, dual-flag activation enforcement (`OM_ENABLE_ENTERPRISE_MODULES` + `OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS`), shared document projection/scrubbing helpers, `describeFulltextProviderContract()` conformance suite, packaging/tarball isolation checks, and live-harness scaffolding.
2. **Phase 2A — Algolia (`@open-mercato/enterprise-search-algolia`):** Independent package delivery, unit/conformance tests, record-size cap and `browseObjects` pagination tests, live sandbox qualification, and operator runbook.
3. **Phase 2B — Amazon OpenSearch Service (`@open-mercato/enterprise-search-aws-opensearch`):** Independent package delivery for Managed Domain (`es`, IAM SigV4 — first release profile) and OpenSearch Serverless (`aoss`, IAM SigV4 — second profile), OpenSearch container preflight, live qualification, and operator runbook.
4. **Phase 2C — Azure AI Search (`@open-mercato/enterprise-search-azure-ai-search`):** Independent package delivery for `shared-index` + Microsoft Entra ID (first release profile) and `per-tenant-index` / API key profiles, unit/conformance tests, live qualification, and operator runbook.
5. **Phase 2D — Google Cloud Vertex AI Search (`@open-mercato/enterprise-search-gcp-vertex-ai-search`):** Independent package delivery for `shared-datastore` + ADC / Workload Identity (first release profile) and `per-tenant-datastore` profile, unit/conformance tests, shared-purge safety tests, live qualification, and operator runbook.

Phases 2A–2D depend only on Phase 1 (and the OSS contract in `.ai/specs/2026-12-07-fulltext-search-providers.md`); each provider releases independently without blocking the others.

## 📋 Implementation Plan

### Phase 1 — `@open-mercato/enterprise-search-kit` & commercial boundary

1. **Create `packages/enterprise-search-kit`** with `private: true`, `license: "SEE LICENSE IN LICENSE.md"`, commercial `LICENSE.md`, `publishConfig.access: "restricted"`, `requireEnterpriseSearch()`, `scrubSearchProviderError()`, `projectSearchDocument()`, key/index sanitizers, and `describeFulltextProviderContract()`. Verify zero runtime dependency from `@open-mercato/search`, `@open-mercato/fulltext-meilisearch`, `@open-mercato/enterprise`, or `packages/create-app/template`.
2. **Gate and packaging characterization tests:** Verify in a packed standalone fixture that selecting an `edition: 'enterprise'` provider fails closed with `enterprise_required` before `load()` when either activation flag is off (web, worker, CLI), succeeds when both are on, and never leaks secrets in errors or Settings DTOs.

### Phase 2A — `@open-mercato/enterprise-search-algolia`

1. **Scaffold `packages/enterprise-search-algolia`** (`private: true`, Enterprise `LICENSE.md`, `openMercato.fulltextDriver` metadata, `algoliasearch` v5 dependency) implementing `FullTextSearchDriver` (`searchSingleIndex`, `saveObjects`, `deleteObject`, `deleteBy`, `clearObjects`, `deleteIndex` + `setSettings`, `getObjects`, `browseObjects`, `getEntityCounts`, bounded `waitForTask`, record-size cap).
2. **Conformance, integration, and live qualification:** Pass `describeFulltextProviderContract()`, add self-contained Settings/search integration coverage using a mock/stub transport and clean up fixtures, run live sandbox verification against an approved non-production Algolia app, and publish `README.md` + `EVIDENCE.md`.

### Phase 2B — `@open-mercato/enterprise-search-aws-opensearch`

1. **Scaffold `packages/enterprise-search-aws-opensearch`** (`private: true`, Enterprise `LICENSE.md`, `@opensearch-project/opensearch` + `@aws-sdk/credential-provider-node`) implementing discriminated `managed` (`es`) and `serverless` (`aoss`) profiles, explicit mapping-explosion-safe index templates, BM25 score normalization, PIT + `search_after` `listDocumentIdsPage`, `_bulk` per-item error checking, and Serverless bulk-delete `purge`.
2. **Container preflight, integration, and live qualification:** Run `test:containers` against a real `opensearchproject/opensearch` container covering multi-tenant/org scoping, dynamic `cf:*` fields, and `listDocumentIdsPage` past 10k docs; run live sandbox qualification on Managed Domain (`es`) and Serverless (`aoss`) profiles; publish `README.md` + `EVIDENCE.md`.

### Phase 2C — `@open-mercato/enterprise-search-azure-ai-search`

1. **Scaffold `packages/enterprise-search-azure-ai-search`** (`private: true`, Enterprise `LICENSE.md`, `@azure/search-documents` + `@azure/identity`) implementing `shared-index` (default) and `per-tenant-index` modes, Entra ID and API key auth, `k-<base64url>` key encoding, OData `search.in` filter escaping, HTTP `207` partial-batch failure detection, keyset pagination `listDocumentIdsPage`, and `supportsRecreateIndex: false` in `shared-index` mode.
2. **Conformance, integration, and live qualification:** Pass `describeFulltextProviderContract()` including cross-tenant isolation, `409` on `action: 'recreate'`, and `action: 'reindex'` fallback to `clearIndex`, run live sandbox qualification on `shared-index` + Entra ID first (then `per-tenant-index` / API key), and publish `README.md` + `EVIDENCE.md`.

### Phase 2D — `@open-mercato/enterprise-search-gcp-vertex-ai-search`

1. **Scaffold `packages/enterprise-search-gcp-vertex-ai-search`** (`private: true`, Enterprise `LICENSE.md`, `@google-cloud/discoveryengine`) implementing `shared-datastore` (default) and `per-tenant-datastore` modes, ADC / Workload Identity (plus `0600` non-symlink key-file validation), RFC-1034 key encoding, `structData` filtering, inline `importDocuments` LRO handling, `listDocuments` cursor pagination (`listDocumentIdsPage`), and the `purgeDocuments('*')` shared-datastore fence.
2. **Conformance, integration, and live qualification:** Pass `describeFulltextProviderContract()` including negative tests asserting `purgeDocuments` is never called in `shared-datastore` mode, run live sandbox qualification on `shared-datastore` + Workload Identity first (then `per-tenant-datastore`), and publish `README.md` + `EVIDENCE.md`.

### Archive

- After Phase 1 and each Phase 2 workstream ships, archive the implemented requirements and qualified profile matrix in `.ai/specs/enterprise/capabilities/enterprise-fulltext-search-providers.md` and update `packages/enterprise/README.md` under Enterprise Scalability Toolkit.

## Final Compliance Report

- **Spec & Enterprise boundaries:** Commercial packages live strictly under `.ai/specs/enterprise/` and `packages/enterprise-search-*` with Enterprise `LICENSE.md`, `private: true`, `publishConfig.access: "restricted"`, and dual-flag activation before module load. The OSS host contract and extracted `@open-mercato/fulltext-meilisearch` remain cleanly in `.ai/specs/2026-12-07-fulltext-search-providers.md`.
- **Search & Security contracts:** Preserves `SearchService` DI tokens, `aclFeatures` + `filterResults` row visibility, `SEARCH_EXCLUDE_ENCRYPTED_FIELDS`, `fieldPolicy.excluded` / `hashOnly`, tenant/organization isolation, and PostgreSQL token search.
- **Backward Compatibility & QA:** Zero breaking changes to OSS or stock Meilisearch; every provider has explicit preflight conformance, self-contained integration coverage, and per-profile live sandbox promotion gates.

## Changelog

- 2026-12-09 — Initial Enterprise specification for `@open-mercato/enterprise-search-kit`, `@open-mercato/enterprise-search-algolia`, `@open-mercato/enterprise-search-aws-opensearch`, `@open-mercato/enterprise-search-azure-ai-search`, and `@open-mercato/enterprise-search-gcp-vertex-ai-search` extending `.ai/specs/2026-12-07-fulltext-search-providers.md`.
