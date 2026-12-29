# Enterprise Azure Blob Storage Provider

`@open-mercato/enterprise-storage-azure-blob` (`open-mercato/azure-blob`, `driverKey: 'azure-blob'`) is an independently installable Open Mercato Enterprise storage provider for Azure Blob Storage usable across Attachments, Documents, Sales, Catalog, Data Exit Kit, and any custom module via `storageProviderService` and `/api/storage-providers/*`.

Part of the [Open Mercato Enterprise Edition](https://github.com/open-mercato/open-mercato/blob/main/packages/enterprise/README.md).

## Highlights

- **Native Azure authentication**: supports Azure Managed Identity / Entra Workload Identity (`DefaultAzureCredential`), connection strings, SAS tokens, and shared account keys with strict mutual-exclusion validation.
- **Streaming and conditional create-only**: `BlockBlobClient.uploadData` and 8 MiB / concurrency-4 `uploadStream` with `conditions: { ifNoneMatch: '*' }`, mapping `BlobNotFound`/404 to `object_not_found` and `BlobAlreadyExists`/412 to `object_already_exists`.
- **Signed URLs**: generates User Delegation SAS URLs for Managed Identity and Account/Service SAS URLs for `account_key` or `connection_string` with `AccountKey`.
- **Fail-closed security**: gated on `OM_ENABLE_ENTERPRISE_MODULES=true` (`edition_unavailable`), SSRF-validated deployment-env `OM_STORAGE_AZURE_ENDPOINT`, strict tenant+organization+namespace key isolation, secret-scrubbed errors, and superadmin/allowlist-restricted `container` overrides and `credentialsEnvPrefix`.

## Registration

Register `@open-mercato/enterprise-storage-azure-blob` in `src/providers/storage.ts` and run `yarn generate`:

```ts
import azurePkg from '@open-mercato/enterprise-storage-azure-blob/package.json' with { type: 'json' }
import { readAzureBlobSettingsFromEnv } from '@open-mercato/enterprise-storage-azure-blob'
import { defineStorageProviderRegistration } from '@open-mercato/shared/lib/storage/storage-driver'

export const storageProviders = [
  defineStorageProviderRegistration({
    packageMetadata: azurePkg,
    load: () => import('@open-mercato/enterprise-storage-azure-blob').then((m) => m.default),
    settings: (env = process.env) => readAzureBlobSettingsFromEnv(env),
  }),
]
```

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `OM_ENABLE_ENTERPRISE_MODULES` | Yes | Must be `true` to enable Enterprise storage providers |
| `OM_STORAGE_AZURE_CONTAINER` | Yes (unless overridden per partition/caller by superadmin or allowlisted) | Default Azure Blob Storage container name |
| `OM_STORAGE_AZURE_AUTH_MODE` | No | `managed_identity`, `connection_string`, `sas`, or `account_key` |
| `OM_STORAGE_AZURE_ACCOUNT_NAME` | Conditional | Azure storage account name (required for `account_key`; required for `managed_identity`/`sas` unless `OM_STORAGE_AZURE_ENDPOINT` is set) |
| `OM_STORAGE_AZURE_ACCOUNT_KEY` | Conditional | Shared storage account key (mutually exclusive with SAS and connection string) |
| `OM_STORAGE_AZURE_SAS_TOKEN` | Conditional | Account/container SAS token (mutually exclusive with account key and connection string) |
| `OM_STORAGE_AZURE_CONNECTION_STRING` | Conditional | Azure Storage connection string (mutually exclusive with account key and SAS token) |
| `OM_STORAGE_AZURE_ENDPOINT` | No | Custom Blob endpoint / Azurite URL (deployment env only; SSRF-checked) |
| `OM_STORAGE_AZURE_PATH_PREFIX` | No | Default object key prefix |
| `OM_STORAGE_AZURE_ALLOWED_CONTAINERS` | No | Comma-separated allowlist for non-superadmin `container` overrides (`OM_STORAGE_AZURE_BLOB_ALLOWED_CONTAINERS` alias supported) |
| `OM_STORAGE_AZURE_ALLOWED_CREDENTIAL_PREFIXES` | No | Comma-separated allowlist for non-superadmin `credentialsEnvPrefix` |
| `OM_STORAGE_AZURE_TIMEOUT_MS` | No | Request timeout in ms (default `30000`) |

## License

Commercial software — see [LICENSE.md](LICENSE.md) and the [Enterprise README](https://github.com/open-mercato/open-mercato/blob/main/packages/enterprise/README.md).
