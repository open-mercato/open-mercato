# Enterprise Azure Blob Storage Backup Provider

`@open-mercato/enterprise-backup-storage-azure-blob` (`open-mercato/azure-blob`) is an independently installable Open Mercato Enterprise backup storage driver that streams gzip-compressed, age-X25519-encrypted PostgreSQL backups directly to Azure Blob Storage from both the **Settings → System → Backups** admin panel/workers and the standalone `mercato-backup` CLI.

Part of the [Open Mercato Enterprise Edition](https://github.com/open-mercato/open-mercato/blob/main/packages/enterprise/README.md).

## Highlights

- Lazy `@azure/storage-blob` and `@azure/identity` loading with 8 MiB staged block uploads (`stageBlock` + `commitBlockList`).
- Supports Managed Identity (`DefaultAzureCredential`), SAS token, scrubbed connection string, or account key authentication.
- Automatic secret scrubbing of SAS `sig=`, `AccountKey=`, and `SharedAccessSignature=` values in error output and diagnostics.
- Manifest-last publication, bounded download staging (`maxDownloadBytes` + disk reserve), and prefix-scoped blob cleanup on delete.

## Registration

Install `@open-mercato/enterprise-backup-storage-azure-blob`, register it in `src/providers/backup-storage.ts`, and run `yarn generate`:

```ts
import azurePkg from '@open-mercato/enterprise-backup-storage-azure-blob/package.json'
import { defineBackupStorageProviderRegistration } from '@open-mercato/shared/lib/backups/storage-driver'

export const backupStorageProviders = [
  defineBackupStorageProviderRegistration({
    packageMetadata: azurePkg,
    load: () => import('@open-mercato/enterprise-backup-storage-azure-blob').then((m) => m.default),
    settings: (env = process.env) => ({
      container: env.OM_BACKUP_AZURE_CONTAINER?.trim() ?? '',
      account: env.OM_BACKUP_AZURE_ACCOUNT?.trim() || undefined,
      connectionString: env.OM_BACKUP_AZURE_CONNECTION_STRING?.trim() || undefined,
      accountKey: env.OM_BACKUP_AZURE_ACCOUNT_KEY?.trim() || undefined,
      sasToken: env.OM_BACKUP_AZURE_SAS_TOKEN?.trim() || undefined,
      prefix: env.OM_BACKUP_AZURE_PREFIX?.trim() || 'backups',
      endpoint: env.OM_BACKUP_AZURE_ENDPOINT?.trim() || undefined,
      timeoutMs: env.OM_BACKUP_AZURE_TIMEOUT_MS?.trim() || undefined,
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
| `OM_BACKUP_STORAGE_PROVIDER` | Yes | `open-mercato/azure-blob` |
| `OM_BACKUP_AZURE_CONTAINER` | Yes | Target Azure Blob container name |
| `OM_BACKUP_AZURE_ACCOUNT` | Yes* | Azure storage account name (*or provide `OM_BACKUP_AZURE_CONNECTION_STRING`) |
| `OM_BACKUP_AZURE_CONNECTION_STRING` | No | Full storage connection string (alternative to account + key/identity) |
| `OM_BACKUP_AZURE_ACCOUNT_KEY` | No | Static storage account key (omit to use Managed Identity) |
| `OM_BACKUP_AZURE_SAS_TOKEN` | No | Optional SAS token |
| `OM_BACKUP_AZURE_PREFIX` | No | Blob prefix (default `backups`) |
| `OM_BACKUP_AZURE_ENDPOINT` | No | Optional custom Blob endpoint |
| `OM_BACKUP_AZURE_TIMEOUT_MS` | No | Request timeout in ms (default `3600000`) |

## Documentation & License

- [Open Mercato Enterprise Edition & Subscription](https://github.com/open-mercato/open-mercato/blob/main/packages/enterprise/README.md)
- [Enterprise Backup and Recovery Operator Guide](../../apps/docs/docs/deployment/enterprise-backup-recovery.mdx#pluggable-backup-storage-providers-cloudflare-r2-gcs-azure-blob-sshsftp)
- License: Commercial software — see [LICENSE.md](LICENSE.md).
