# Enterprise Google Cloud Storage Provider

`@open-mercato/enterprise-storage-gcs` (`open-mercato/gcs`, `driverKey: 'gcs'`) is an independently installable Open Mercato Enterprise storage provider for Google Cloud Storage usable across Attachments, Documents, Sales, Catalog, Data Exit Kit, and any custom module via `storageProviderService` and `/api/storage-providers/*`.

Part of the [Open Mercato Enterprise Edition](https://github.com/open-mercato/open-mercato/blob/main/packages/enterprise/README.md).

## Highlights

- **Native GCP identity & custody-checked key files**: follows strict precedence — superadmin/allowlisted `{PREFIX}_KEY_FILE` (`0600` non-symlink) → `OM_STORAGE_GCS_KEY_FILE` (`0600` non-symlink) → native GCP Application Default Credentials (Workload Identity / GKE / Cloud Run / GCE metadata).
- **Atomic create-only & resumable streaming**: enforces `preconditionOpts: { ifGenerationMatch: 0 }` on both `store()` and resumable `storeStream()` (destroying/aborting the resumable session on stream error), maps HTTP `404` to `object_not_found` and `412` to `object_already_exists`, and generates V4 signed URLs via `file.getSignedUrl()`.
- **Fail-closed security**: gated on `OM_ENABLE_ENTERPRISE_MODULES=true` (`edition_unavailable`), SSRF-checked deployment-env `OM_STORAGE_GCS_ENDPOINT`, strict tenant+organization+namespace key isolation, `0600`/`0700` temp-file materialization via `toLocalPathFromStream()`, and secret-scrubbed errors.

## Registration

Register `@open-mercato/enterprise-storage-gcs` in `src/providers/storage.ts` and run `yarn generate`:

```ts
import gcsPkg from '@open-mercato/enterprise-storage-gcs/package.json' with { type: 'json' }
import { readGcsSettingsFromEnv } from '@open-mercato/enterprise-storage-gcs'
import { defineStorageProviderRegistration } from '@open-mercato/shared/lib/storage/storage-driver'

export const storageProviders = [
  defineStorageProviderRegistration({
    packageMetadata: gcsPkg,
    load: () => import('@open-mercato/enterprise-storage-gcs').then((m) => m.default),
    settings: (env = process.env) => readGcsSettingsFromEnv(env),
  }),
]
```

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `OM_ENABLE_ENTERPRISE_MODULES` | Yes | Must be `true` to enable Enterprise storage providers |
| `OM_STORAGE_GCS_BUCKET` | Yes (unless set per partition/config) | Default Google Cloud Storage bucket name |
| `OM_STORAGE_GCS_PROJECT_ID` | No | Optional GCP project ID |
| `OM_STORAGE_GCS_KEY_FILE` | No | Optional `0600` non-symlink service-account key file path; omitted falls back to GCP ADC / Workload Identity |
| `OM_STORAGE_GCS_PATH_PREFIX` | No | Default object key prefix inside bucket |
| `OM_STORAGE_GCS_ENDPOINT` | No | Custom `apiEndpoint` override (deployment env only; SSRF-checked) |
| `OM_STORAGE_GCS_ALLOWED_CREDENTIAL_PREFIXES` | No | Comma-separated allowlist for non-superadmin `credentialsEnvPrefix` |
| `OM_STORAGE_GCS_TIMEOUT_MS` | No | Request timeout in ms (default `30000`) |

## License

Commercial software — see [LICENSE.md](LICENSE.md) and the [Enterprise README](https://github.com/open-mercato/open-mercato/blob/main/packages/enterprise/README.md).
