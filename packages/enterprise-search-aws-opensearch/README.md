# Amazon OpenSearch full-text provider

The Enterprise provider `open-mercato/aws-opensearch` uses one index per tenant. It implements Amazon OpenSearch Service Managed Domains and OpenSearch Serverless search collections. See [EVIDENCE.md](EVIDENCE.md) for qualification status.

## Register and configure

Install `@open-mercato/enterprise-search-aws-opensearch` in the deployment and add the registration to its `src/providers/fulltext.ts` manifest.

```ts
import { createAwsOpenSearchFulltextRegistration } from '@open-mercato/enterprise-search-aws-opensearch'

export const fulltextProviders = [createAwsOpenSearchFulltextRegistration()]
```

Set `FULLTEXT_DRIVER=open-mercato/aws-opensearch`, `OM_ENABLE_ENTERPRISE_MODULES=true`, and `OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS=true` consistently for web, workers, and CLI.

The following setting names share the `OM_SEARCH_AWS_OPENSEARCH_` prefix.

| Suffix | Values |
| --- | --- |
| `ENDPOINT` | Required HTTPS origin for the domain or collection. Use a valid TLS certificate for the endpoint hostname. |
| `REGION` | Required AWS Region. |
| `MODE` | Required `managed` or `serverless`. Use a Serverless **Search** collection, which supports caller-defined document IDs. |
| `AUTH` | `iam` (default) or `basic` (Managed Domains). IAM uses the AWS SDK credential chain with SigV4 signing for `es` or `aoss`. |
| `USERNAME`, `PASSWORD` | Required for Managed basic auth. Supply through deployment secrets. |
| `INDEX_PREFIX` | Default `om`. Use 1–63 lowercase letters, digits, underscores, or hyphens, starting with a letter or digit. Reserve this namespace exclusively for the adapter. |
| `REFRESH` | Managed only. `false` (default) or `wait_for` for write visibility. Serverless visibility is eventual. |
| `TIMEOUT_MS` | Default 30,000, in milliseconds. Also bounds the main Serverless scan-purge work. |
| `ALLOW_SERVERLESS_SCAN_PURGE` | Default `true`. When false, the registration advertises purge as unavailable on Serverless. |
| `SHARDS`, `REPLICAS` | Optional Managed-only counts used when creating tenant indexes. |

## Provision access

- Managed IAM needs `es:ESHttpGet`, `es:ESHttpPost`, `es:ESHttpPut`, `es:ESHttpDelete`, and `es:ESHttpHead` for `arn:aws:es:<region>:<account>:domain/<domain>/<prefix>_*`. Authorize the exact domain-level routes for `HEAD /`, `POST /_search` (PIT search), and `DELETE /_search/point_in_time`. Apply OpenSearch fine-grained index permissions for the prefix, including PIT create, read, and delete. Use OpenSearch 2.7 or later for the Managed `flat_object` mapping. [Managed PIT permissions](https://docs.aws.amazon.com/opensearch-service/latest/developerguide/pit.html)
- Serverless IAM needs `aoss:APIAccessAll` scoped to the collection ARN. Grant `aoss:ReadDocument`, `aoss:WriteDocument`, `aoss:DescribeIndex`, `aoss:CreateIndex`, `aoss:UpdateIndex`, and `aoss:DeleteIndex` through a data access policy scoped to `index/<collection>/<prefix>_*`. Configure the network policy for the application's network. [Serverless operation permissions](https://docs.aws.amazon.com/opensearch-service/latest/developerguide/serverless-genref.html)

## Operate and recover

1. Choose a fresh index prefix and verify the provider with `mercato search status`. Health checks are read-only.
2. Quiesce application writes and drain full-text workers before switching providers or replacing tenant indexes. Set the same provider on all entry points, run a scoped reindex, and compare counts and tenant/org isolation with PostgreSQL before resuming.
3. Keep the former provider's indexes through sign-off. To roll back, quiesce writes again, return all entry points to the former provider, and reconcile from PostgreSQL.
4. Search ranks the bounded, host-filtered `search_text` projection. Managed stores custom fields under a single `flat_object` mapping. Serverless stores the text projection with fixed system and presentation fields.
5. Process each reconciliation scan on one driver instance. The adapter signs cursors with a process-local key, binds them to the tenant/entity/organization, and refreshes the PIT for one minute on each request. Restart a scan after process replacement or PIT expiry. Pagination sorts the keyword copy of the exact document ID, which has doc values.
6. Managed scoped purge issues delete-by-query. Serverless uses the scoped PIT snapshot and conditional bulk deletes, so a concurrent write can fail the purge with a conflict. Quiesce writes, let indexed changes become visible, and retry or reindex when needed. A timeout or partial failure can leave completed deletions in place. Tenant-wide clear removes documents while keeping index settings. Recreate replaces the tenant index. Disabling serverless scan purge also disables tenant-wide clear.

## Preflight

After the workspace install and dependency build, run `yarn workspace @open-mercato/enterprise-search-aws-opensearch build` and `yarn workspace @open-mercato/enterprise-search-aws-opensearch test`. For container preflight, start an isolated OpenSearch 2.19.3 container bound to loopback with security disabled and set `OM_OPENSEARCH_LOCAL_PREFLIGHT_URL=http://127.0.0.1:<port>` for the test command. The container test creates two synthetic tenant indexes and cleans them up.
