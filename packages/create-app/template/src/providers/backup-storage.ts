import type { BackupStorageProviderRegistration } from '@open-mercato/shared/lib/backups/storage-driver'

/**
 * Optional Enterprise backup storage providers.
 *
 * Install the driver package you need, import `defineBackupStorageProviderRegistration`
 * from `@open-mercato/shared/lib/backups/storage-driver`, add its entry below,
 * run `yarn generate`, and set `OM_BACKUP_STORAGE_PROVIDER=<id>` on web, worker, and CLI hosts.
 *
 * Example (Cloudflare R2):
 *   import r2Pkg from '@open-mercato/enterprise-backup-storage-cloudflare-r2/package.json'
 *   defineBackupStorageProviderRegistration({
 *     packageMetadata: r2Pkg,
 *     load: () => import('@open-mercato/enterprise-backup-storage-cloudflare-r2').then((m) => m.default),
 *     settings: (env = process.env) => ({
 *       accountId: env.OM_BACKUP_R2_ACCOUNT_ID?.trim() ?? '',
 *       bucket: env.OM_BACKUP_R2_BUCKET?.trim() ?? '',
 *       accessKeyId: env.OM_BACKUP_R2_ACCESS_KEY_ID?.trim() ?? '',
 *       secretAccessKey: env.OM_BACKUP_R2_SECRET_ACCESS_KEY?.trim() ?? '',
 *       prefix: env.OM_BACKUP_R2_PREFIX?.trim() || 'backups',
 *       jurisdiction: env.OM_BACKUP_R2_JURISDICTION?.trim().toLowerCase() || undefined,
 *       endpoint: env.OM_BACKUP_R2_ENDPOINT?.trim() || undefined,
 *       timeoutMs: env.OM_BACKUP_R2_TIMEOUT_MS?.trim() || undefined,
 *     }),
 *   })
 */
export const backupStorageProviders: readonly BackupStorageProviderRegistration[] = []
