# Enterprise Cloudflare R2 Storage Provider

`@open-mercato/enterprise-storage-cloudflare-r2` (`open-mercato/cloudflare-r2`, `driverKey: 'cloudflare-r2'`) is an independently installable Open Mercato Enterprise storage provider for Cloudflare R2 usable across Attachments, Documents, Sales, Catalog, Data Exit Kit, and any custom module via `storageProviderService` and `/api/storage-providers/*`.

Part of the [Open Mercato Enterprise Edition](https://github.com/open-mercato/open-mercato/blob/main/packages/enterprise/README.md).

## Highlights

- **Zero AWS SDK dependency**: native AWS Signature Version 4 streaming (`region: 'auto'`), path-style addressing, `If-None-Match: *` conditional create-only safety, and 8 MiB multipart streaming with automatic `AbortMultipartUpload` on error.
- **Jurisdiction-aware endpoints**: supports `default` (`https://<accountId>.r2.cloudflarestorage.com`), `eu` (`https://<accountId>.eu.r2.cloudflarestorage.com`), and `fedramp` (`https://<accountId>.fedramp.r2.cloudflarestorage.com`), plus deployment-env-only SSRF-checked `OM_STORAGE_R2_ENDPOINT` overrides.
- **Fail-closed security**: gated on `OM_ENABLE_ENTERPRISE_MODULES=true` (`edition_unavailable`), strict tenant+organization+namespace key isolation, secret-scrubbed errors, and superadmin/allowlist-restricted `credentialsEnvPrefix`.

## Registration

Register `@open-mercato/enterprise-storage-cloudflare-r2` in `src/providers/storage.ts` and run `yarn generate`:

```ts
import r2Pkg from '@open-mercato/enterprise-storage-cloudflare-r2/package.json'
import { readCloudflareR2SettingsFromEnv } from '@open-mercato/enterprise-storage-cloudflare-r2'
import { defineStorageProviderRegistration } from '@open-mercato/shared/lib/storage/storage-driver'

export const storageProviders = [
  defineStorageProviderRegistration({
    packageMetadata: r2Pkg,
    load: () => import('@open-mercato/enterprise-storage-cloudflare-r2').then((m) => m.default),
    settings: (env = process.env) => readCloudflareR2SettingsFromEnv(env),
  }),
]
```

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `OM_ENABLE_ENTERPRISE_MODULES` | Yes | Must be `true` to enable Enterprise storage providers |
| `OM_STORAGE_R2_ACCOUNT_ID` | Yes (unless `OM_STORAGE_R2_ENDPOINT` is set) | 32-hex Cloudflare account ID |
| `OM_STORAGE_R2_BUCKET` | Optional | Default R2 bucket (overridable per partition or caller config) |
| `OM_STORAGE_R2_ACCESS_KEY_ID` | Yes (unless `credentialsEnvPrefix` is used) | R2 S3-API access key ID |
| `OM_STORAGE_R2_SECRET_ACCESS_KEY` | Yes (unless `credentialsEnvPrefix` is used) | R2 S3-API secret access key |
| `OM_STORAGE_R2_JURISDICTION` | No | `default`, `eu`, or `fedramp` |
| `OM_STORAGE_R2_PATH_PREFIX` | No | Default object key prefix |
| `OM_STORAGE_R2_ENDPOINT` | No | Custom R2 endpoint override (deployment env only; SSRF-checked) |
| `OM_STORAGE_R2_ALLOWED_CREDENTIAL_PREFIXES` | No | Comma-separated allowlist for non-superadmin `credentialsEnvPrefix` |
| `OM_STORAGE_R2_TIMEOUT_MS` | No | Request timeout in ms (default `30000`) |

## License

Commercial software — see [LICENSE.md](LICENSE.md) and the [Enterprise README](https://github.com/open-mercato/open-mercato/blob/main/packages/enterprise/README.md).
