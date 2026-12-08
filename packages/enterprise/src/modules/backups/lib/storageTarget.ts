import { createHash } from 'node:crypto'
import type { BackupStorageMode } from '@open-mercato/shared/lib/backups/storage-driver'
import type { BackupTargetConfig } from './config'
import { BUILTIN_DIRECTORY_PROVIDER_ID, BUILTIN_S3_PROVIDER_ID } from './storageHost'

/**
 * Computes the canonical target fingerprint for a resolved backup target.
 *
 * Built-in `directory` and `s3` targets (whether selected implicitly via legacy env vars or
 * explicitly via `OM_BACKUP_STORAGE_PROVIDER=open-mercato/directory|open-mercato/s3`) produce
 * the exact byte-for-byte legacy SHA-256 fingerprint for zero-friction backward compatibility.
 */
export function backupTargetFingerprint(target: BackupTargetConfig): string {
  if (target.kind === 'directory' && 'outputDir' in target) {
    return createHash('sha256').update(JSON.stringify([target.kind, target.outputDir])).digest('hex')
  }
  if (target.kind === 's3' && 'bucket' in target) {
    return createHash('sha256')
      .update(
        JSON.stringify([
          target.kind,
          target.bucket,
          target.region,
          target.endpoint,
          target.prefix,
          target.forcePathStyle,
        ]),
      )
      .digest('hex')
  }
  return target.fingerprint
}

export function getBackupTargetMode(target: BackupTargetConfig | null | undefined): BackupStorageMode | null {
  if (!target) return null
  if ('mode' in target && target.mode) return target.mode
  return target.kind === 'directory' ? 'local' : 'remote'
}

export function isRemoteBackupTarget(target: BackupTargetConfig | null | undefined): boolean {
  return getBackupTargetMode(target) === 'remote'
}

export function getBackupTargetProviderId(target: BackupTargetConfig | null | undefined): string | null {
  if (!target) return null
  if ('providerId' in target && target.providerId) return target.providerId
  if (target.kind === 'directory') return BUILTIN_DIRECTORY_PROVIDER_ID
  if (target.kind === 's3') return BUILTIN_S3_PROVIDER_ID
  return null
}

export function getBackupTargetTimeoutMs(target: BackupTargetConfig | null | undefined): number {
  if (!target) return 0
  if ('timeoutMs' in target && typeof target.timeoutMs === 'number') return target.timeoutMs
  return 0
}
