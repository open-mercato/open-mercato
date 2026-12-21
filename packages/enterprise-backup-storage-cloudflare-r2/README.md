# Enterprise Cloudflare R2 Backup Storage Provider

`@open-mercato/enterprise-backup-storage-cloudflare-r2` (`open-mercato/cloudflare-r2`) is an independently installable Open Mercato Enterprise backup storage driver that streams gzip-compressed, age-X25519-encrypted PostgreSQL backups directly to Cloudflare R2 from both the **Settings → System → Backups** admin panel/workers and the standalone `mercato-backup` CLI.

Part of the [Open Mercato Enterprise Edition](https://github.com/open-mercato/open-mercato/blob/main/packages/enterprise/README.md).

## Highlights

- Zero external cloud SDK dependencies — native SigV4 streaming (`region: 'auto'`), path-style endpoints, and 8 MiB multipart uploads.
- Jurisdiction support (`eu`, `fedramp`) via `r2.cloudflarestorage.com` endpoints.
- Manifest-last publication, SHA-256 chunk verification, and orphaned multipart upload cleanup on delete.
- Credentials stay strictly in host environment variables (never stored in PostgreSQL or exposed in the Admin UI).

## Registration

Install `@open-mercato/enterprise-backup-storage-cloudflare-r2`, register it in `src/providers/backup-storage.ts`, and run `yarn generate`:

```ts
import r2Pkg from '@open-mercato/enterprise-backup-storage-cloudflare-r2/package.json'
import { defineBackupStorageProviderRegistration } from '@open-mercato/shared/lib/backups/storage-driver'

export const backupStorageProviders = [
  defineBackupStorageProviderRegistration({
    packageMetadata: r2Pkg,
    load: () => import('@open-mercato/enterprise-backup-storage-cloudflare-r2').then((m) => m.default),
    settings: (env = process.env) => ({
      accountId: env.OM_BACKUP_R2_ACCOUNT_ID?.trim() ?? '',
      bucket: env.OM_BACKUP_R2_BUCKET?.trim() ?? '',
      accessKeyId: env.OM_BACKUP_R2_ACCESS_KEY_ID?.trim() ?? '',
      secretAccessKey: env.OM_BACKUP_R2_SECRET_ACCESS_KEY?.trim() ?? '',
      prefix: env.OM_BACKUP_R2_PREFIX?.trim() || 'backups',
      jurisdiction: env.OM_BACKUP_R2_JURISDICTION?.trim().toLowerCase() || undefined,
      endpoint: env.OM_BACKUP_R2_ENDPOINT?.trim() || undefined,
      timeoutMs: env.OM_BACKUP_R2_TIMEOUT_MS?.trim() || undefined,
    }),
  }),
]
```

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `OM_ENABLE_ENTERPRISE_MODULES` | Yes | Set to `true` to enable Enterprise modules |
| `OM_ENABLE_ENTERPRISE_MODULES_BACKUPS` | Yes | Set to `true` to enable Enterprise Backups |
| `OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED` | CLI / engine | Set to `true` by licensed operators |
| `OM_BACKUP_STORAGE_PROVIDER` | Yes | `open-mercato/cloudflare-r2` |
| `OM_BACKUP_R2_ACCOUNT_ID` | Yes | Cloudflare account ID |
| `OM_BACKUP_R2_BUCKET` | Yes | Target R2 bucket name |
| `OM_BACKUP_R2_ACCESS_KEY_ID` | Yes | R2 S3-API access key ID |
| `OM_BACKUP_R2_SECRET_ACCESS_KEY` | Yes | R2 S3-API secret access key |
| `OM_BACKUP_R2_PREFIX` | No | Object key prefix (default `backups`) |
| `OM_BACKUP_R2_JURISDICTION` | No | Optional `eu` or `fedramp` jurisdiction |
| `OM_BACKUP_R2_ENDPOINT` | No | Custom R2 endpoint override |
| `OM_BACKUP_R2_TIMEOUT_MS` | No | Request timeout in ms (default `3600000`) |

## Documentation & License

- [Open Mercato Enterprise Edition & Subscription](https://github.com/open-mercato/open-mercato/blob/main/packages/enterprise/README.md)
- [Enterprise Backup and Recovery Operator Guide](../../apps/docs/docs/deployment/enterprise-backup-recovery.mdx#pluggable-backup-storage-providers-cloudflare-r2-gcs-azure-blob-sshsftp)
- License: Commercial software — see [LICENSE.md](LICENSE.md).
