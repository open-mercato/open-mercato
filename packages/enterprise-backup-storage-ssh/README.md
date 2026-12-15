# Enterprise SSH / SFTP Backup Storage Provider

`@open-mercato/enterprise-backup-storage-ssh` (`open-mercato/ssh`) is an independently installable Open Mercato Enterprise backup storage driver that streams gzip-compressed, age-X25519-encrypted PostgreSQL backups over SFTP to any OpenSSH-compatible backup host from both the **Settings → System → Backups** admin panel/workers and the standalone `mercato-backup` CLI.

Part of the [Open Mercato Enterprise Edition](https://github.com/open-mercato/open-mercato/blob/main/packages/enterprise/README.md).

## Highlights

- **SFTP-only (`ssh2`) with zero remote shell execution** — works cleanly with `ForceCommand internal-sftp`.
- **Fail-closed host-key verification** — requires an owner-only (`0600`) non-symlink `known_hosts` file with constant-time raw wire-key matching, `[host]:port` and `|1|` hashed host support, and deny-first `@revoked` handling.
- **Atomic writes** — verifies `posix-rename@openssh.com` in `probe()`, writes `.tmp.<uuid>` (`0600`), and atomically renames into place; enforces full intermediate non-symlink remote path containment.
- **Reproducible Docker OpenSSH E2E QA harness** — run `./packages/enterprise-backup-storage-ssh/scripts/run-ssh-docker-qa.sh` (see [scripts/README.md](scripts/README.md)).

## Registration

Install `@open-mercato/enterprise-backup-storage-ssh`, register it in `src/providers/backup-storage.ts`, and run `yarn generate`:

```ts
import sshPkg from '@open-mercato/enterprise-backup-storage-ssh/package.json'
import { defineBackupStorageProviderRegistration } from '@open-mercato/shared/lib/backups/storage-driver'

export const backupStorageProviders = [
  defineBackupStorageProviderRegistration({
    packageMetadata: sshPkg,
    load: () => import('@open-mercato/enterprise-backup-storage-ssh').then((m) => m.default),
    settings: (env = process.env) => ({
      host: env.OM_BACKUP_SSH_HOST?.trim() ?? '',
      port: env.OM_BACKUP_SSH_PORT?.trim() || 22,
      username: env.OM_BACKUP_SSH_USER?.trim() ?? '',
      remoteDir: env.OM_BACKUP_SSH_REMOTE_DIR?.trim() ?? '',
      privateKeyFile: env.OM_BACKUP_SSH_PRIVATE_KEY_FILE?.trim() ?? '',
      knownHostsFile: env.OM_BACKUP_SSH_KNOWN_HOSTS_FILE?.trim() ?? '',
      passphraseFile: env.OM_BACKUP_SSH_PASSPHRASE_FILE?.trim() || undefined,
      timeoutMs: env.OM_BACKUP_SSH_TIMEOUT_MS?.trim() || undefined,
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
| `OM_BACKUP_STORAGE_PROVIDER` | Yes | `open-mercato/ssh` |
| `OM_BACKUP_SSH_HOST` | Yes | SSH/SFTP target hostname or IP address |
| `OM_BACKUP_SSH_PORT` | No | SSH port (default `22`) |
| `OM_BACKUP_SSH_USER` | Yes | SSH username on the backup storage host |
| `OM_BACKUP_SSH_REMOTE_DIR` | Yes | Absolute non-symlink remote POSIX directory for backups |
| `OM_BACKUP_SSH_PRIVATE_KEY_FILE` | Yes | Path to `0600` non-symlink SSH private key file |
| `OM_BACKUP_SSH_KNOWN_HOSTS_FILE` | Yes | Path to `0600` dedicated OpenSSH `known_hosts` file pinning the server host key |
| `OM_BACKUP_SSH_PASSPHRASE_FILE` | No | Optional `0600` private-key passphrase file |
| `OM_BACKUP_SSH_TIMEOUT_MS` | No | Request timeout in ms (default `3600000`) |

## Documentation & License

- [Open Mercato Enterprise Edition & Subscription](https://github.com/open-mercato/open-mercato/blob/main/packages/enterprise/README.md)
- [Enterprise Backup and Recovery Operator Guide](../../apps/docs/docs/deployment/enterprise-backup-recovery.mdx#pluggable-backup-storage-providers-cloudflare-r2-gcs-azure-blob-sshsftp)
- [Docker OpenSSH E2E QA & Restore Guide](scripts/README.md)
- License: Commercial software — see [LICENSE.md](LICENSE.md).
