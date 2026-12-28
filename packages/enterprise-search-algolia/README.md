# Algolia full-text search for Open Mercato Enterprise

Register this private workspace package in the app's `src/providers/fulltext.ts`:

```ts
import { createAlgoliaFulltextRegistration } from '@open-mercato/enterprise-search-algolia/registration'

export const fulltextProviders = [
  createAlgoliaFulltextRegistration(),
]
```

Add the registration to the existing list if the app already registers other providers. Set `FULLTEXT_DRIVER=open-mercato/algolia`, `OM_ENABLE_ENTERPRISE_MODULES=true` and `OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS=true` uniformly on web, indexing workers and CLI. Both flags must be on before settings are read or the SDK is loaded. Supply secrets through your deployment's secret store.

| Setting | Purpose |
| --- | --- |
| `OM_SEARCH_ALGOLIA_APP_ID` | Required application ID. Falls back to `ALGOLIA_APP_ID`. |
| `OM_SEARCH_ALGOLIA_API_KEY` | Required maintenance key. Falls back to `ALGOLIA_API_KEY`. |
| `OM_SEARCH_ALGOLIA_SEARCH_API_KEY` | Optional read-only key for search, entity counts and document lookups. |
| `OM_SEARCH_ALGOLIA_INDEX_PREFIX` | Deployment namespace, default `om`. Use a distinct prefix per environment. |
| `OM_SEARCH_ALGOLIA_MAX_RECORD_BYTES` | Serialized record budget, default `9000`, maximum `95000`. Select a budget for your plan. |
| `OM_SEARCH_ALGOLIA_WAIT_FOR_TASKS` | Wait for ordinary indexing tasks, default `false`. Settings initialization and maintenance always wait. |
| `OM_SEARCH_ALGOLIA_TIMEOUT_MS` | Deadline for a request or polling one task, default `30000`. |

Use a maintenance key restricted to the deployment indexes (`<prefix>_*`) with `search`, `browse`, `addObject`, `deleteObject`, `deleteIndex`, `editSettings` and `listIndexes`. The optional server-side search key needs `search` access for the same prefix. See [Algolia API key ACLs](https://www.algolia.com/doc/guides/security/api-keys). Verify both keys separately with synthetic data before cutover. Each tenant has its own physical index. Fixed searchable text uses the fields supplied by the host after its field policy and encryption filtering. The adapter trims searchable text to fit the byte budget and reports a typed error if required identity and presentation data alone exceed that budget.

Reconciliation uses the SDK's single-page Browse API, which preserves Algolia cursors beyond the ranked query limit. Use a cursor with the same tenant, entity, organization and page size as the initial request. Exact scope tags constrain search and maintenance. Wait-required operations return only after Algolia publishes the associated tasks. After a timeout, check the task and index state before retrying destructive maintenance.

## Qualification, cutover and rollback

1. Use an owner-approved non-production Algolia app and a disposable prefix. Run the package mock tests first, then verify both keys, tenant and organization isolation, scoped purge, tenant clear and recreate, record size, and Browse past 1,000 records. Use synthetic records and remove the disposable indexes afterwards. Record the sanitized results in `EVIDENCE.md`. This profile is currently unverified.
2. After qualification, prepare a fresh deployment prefix. In a maintenance window, pause writes and drain full-text workers. Switch web, workers and CLI together, reindex each tenant from PostgreSQL, and verify expected counts and tenant/org isolation before resuming.
3. Keep the previous index until cutover is accepted. For rollback, pause writes, drain workers, restore the previous provider configuration across all processes, and reconcile from PostgreSQL.
