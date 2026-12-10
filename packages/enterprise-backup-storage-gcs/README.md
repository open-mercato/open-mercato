# Enterprise Google Cloud Storage (GCS) Backup Storage Provider

`@open-mercato/enterprise-backup-storage-gcs` (`open-mercato/gcs`) is an independently installable Open Mercato Enterprise backup storage driver that streams gzip-compressed, age-X25519-encrypted PostgreSQL backups directly to Google Cloud Storage from both the **Settings → System → Backups** admin panel/workers and the standalone `mercato-backup` CLI.

Part of the [Open Mercato Enterprise Edition](https://github.com/open-mercato/open-mercato/blob/main/packages/enterprise/README.md).

## Highlights

- Lazy `@google-cloud/storage` loading with resumable uploads for large database chunks.
- Supports Application Default Credentials (ADC) / GKE Workload Identity out of the box, or an explicit owner-only (`0600`) non-symlink service-account key file.
- Manifest-last publication, bounded download staging (`maxDownloadBytes` + disk reserve), and prefix-scoped cleanup on delete.
- Credentials stay strictly in host environment variables or `0600` custody files (never stored in PostgreSQL or exposed in the Admin UI).

## Registration

Install `@open-mercato/enterprise-backup-storage-gcs`, register it in `src/providers/backup-storage.ts`, and run `yarn generate`:

```ts
import gcsPkg from '@open-mercato/enterprise-backup-storage-gcs/package.json'
import { defineBackupStorageProviderRegistration } from '@open-mercato/shared/lib/backups/storage-driver'

export const backupStorageProviders = [
  defineBackupStorageProviderRegistration({
    packageMetadata: gcsPkg,
    load: () => import('@open-mercato/enterprise-backup-storage-gcs').then((m) => m.default),
    settings: (env = process.env) => ({
      bucket: env.OM_BACKUP_GCS_BUCKET?.trim() ?? '',
      prefix: env.OM_BACKUP_GCS_PREFIX?.trim() || 'backups',
      projectId: env.OM_BACKUP_GCS_PROJECT_ID?.trim() || undefined,
      keyFilename: env.OM_BACKUP_GCS_KEY_FILE?.trim() || undefined,
      endpoint: env.OM_BACKUP_GCS_ENDPOINT?.trim() || undefined,
      timeoutMs: env.OM_BACKUP_GCS_TIMEOUT_MS?.trim() || undefined,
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
| `OM_BACKUP_STORAGE_PROVIDER` | Yes | `open-mercato/gcs` |
| `OM_BACKUP_GCS_BUCKET` | Yes | Target GCS bucket name |
| `OM_BACKUP_GCS_PREFIX` | No | Object key prefix (default `backups`) |
| `OM_BACKUP_GCS_PROJECT_ID` | No | Optional GCP project ID |
| `OM_BACKUP_GCS_KEY_FILE` | No | Optional `0600` non-symlink service-account JSON key file (omit for ADC / Workload Identity) |
| `OM_BACKUP_GCS_ENDPOINT` | No | Optional custom GCS endpoint |
| `OM_BACKUP_GCS_TIMEOUT_MS` | No | Request timeout in ms (default `3600000`) |

## Documentation & License

- [Open Mercato Enterprise Edition & Subscription](https://github.com/open-mercato/open-mercato/blob/main/packages/enterprise/README.md)
- [Enterprise Backup and Recovery Operator Guide](../../apps/docs/docs/deployment/enterprise-backup-recovery.mdx#pluggable-backup-storage-providers-cloudflare-r2-gcs-azure-blob-sshsftp)
- License: Commercial software — see [LICENSE.md](LICENSE.md).
