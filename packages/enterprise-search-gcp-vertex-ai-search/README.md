# Google Cloud Vertex AI Search

Commercial full-text provider for Open Mercato. See [license terms](LICENSE.md) and [profile qualification](EVIDENCE.md).

## Provision and enable

1. Enable the Discovery Engine API. Provision a structured search data store, branch, and search serving configuration in the same location. Apply [the schema](structured-schema.json) to each data store. Confirm the search serving configuration returns the retrievable scope and presentation fields. [Google Cloud schema documentation](https://docs.cloud.google.com/generative-ai-app-builder/docs/provide-schema)
2. Configure Application Default Credentials via the workload identity of the web and indexing worker processes. Give search-only workloads Discovery Engine Viewer and indexing workloads Discovery Engine Editor at the narrowest supported scope. For a custom worker role, include document get, list, create, update, import, and delete, operations get, and data store get. Dedicated wildcard clear also requires document purge. [Discovery Engine permissions](https://docs.cloud.google.com/iam/docs/roles-permissions/discoveryengine)
3. Add the commercial package dependency to the application. Export its registration from the app-owned `src/providers/fulltext.ts`, retaining any other registrations the app uses.

   ```ts
   import { createGcpVertexAiSearchFulltextRegistration } from '@open-mercato/enterprise-search-gcp-vertex-ai-search/registration'

   export const fulltextProviders = [createGcpVertexAiSearchFulltextRegistration()]
   ```

4. Set `OM_ENABLE_ENTERPRISE_MODULES=true`, `OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS=true`, and `FULLTEXT_DRIVER=open-mercato/gcp-vertex-ai-search` on both web and worker processes. Set the profile below, restart, check search health, and reindex authoritative records for each tenant.

All suffixes in this table use the prefix `OM_SEARCH_GCP_`.

| Suffix | Value |
| --- | --- |
| `PROJECT_ID` | Google Cloud project ID |
| `LOCATION` | `global`, `us`, or `eu` |
| `COLLECTION` | Defaults to `default_collection` |
| `TENANCY_MODE` | `shared-datastore` by default, or `per-tenant-datastore` |
| `DATA_STORE_ID` | Pre-provisioned data store ID for shared mode |
| `TENANT_DATA_STORES` | JSON mapping of each Mercato tenant ID to its own unique, pre-provisioned data store ID in dedicated mode |
| `BRANCH_ID` | Defaults to `default_branch` |
| `SERVING_CONFIG` | Defaults to `default_search` |
| `KEY_FILE` | Optional regular service-account JSON file with exact mode `0600` and a nonsymlink final path component. Prefer workload identity |
| `ALLOW_SHARED_SCAN_PURGE` | Defaults to `true`. Set `false` to disable shared tenant clear, organization clear, and entity purge |
| `TIMEOUT_MS` | Defaults to `30000`. Applies to RPCs and the wait for each import or dedicated purge operation |

## Maintenance and recovery

- Shared mode scans every branch page for reconciliation and purge. A page may contain zero scoped records and still have a continuation cursor. Clear and purge collect matching names before issuing deletes with bounded concurrency. Scan cost is proportional to the branch size, and memory for a purge is proportional to the number of matching names.
- Use each mapped dedicated data store exclusively for its assigned tenant. A dedicated tenant clear purges the entire configured branch. Shared clear uses per-document deletions. Schedule maintenance with indexing paused for the affected scope to avoid races with updates and organization moves.
- To migrate providers or tenancy modes, provision and configure the target data stores, switch the web and workers together, and reindex from Mercato's authoritative records. Data-store recreation is managed through infrastructure provisioning.
- A bulk import can succeed for some records and fail for others. A deadline also leaves the backend operation outcome uncertain. Check the Google Cloud operation and sanitized application status, then retry from authoritative records. Deterministic document IDs make incremental retries idempotent for the same document contents. Keep credentials and raw vendor errors out of shared logs and evidence.
- The readiness probe reads configured data-store metadata. Verify search visibility after indexing with deployment fixtures before switching traffic. Keep tenant, organization, and entity fields indexed and retrievable so query filters and result checks can enforce scope.
