import { isBackupStorageDriverError } from '@open-mercato/shared/lib/backups/storage-driver'
import { BackupError } from './engine/errors'
import { BackupStorageError } from './storage'

const SIXTY_FIVE_MIB = 65n * 1024n * 1024n

export function mapDriverErrorToBackupError(error: unknown): BackupError {
  if (error instanceof BackupError) return error
  if (isBackupStorageDriverError(error)) {
    switch (error.code) {
      case 'enterprise_required':
        return new BackupError('BACKUP_ENTERPRISE_RIGHTS_REQUIRED', 3)
      case 'not_registered':
      case 'incompatible_driver':
      case 'invalid_settings':
      case 'custody_permissions_unsafe':
      case 'unsupported_server_extension':
        return new BackupError('BACKUP_STORAGE_CONFIG_INVALID', 3)
      case 'host_key_mismatch':
      case 'auth_failed':
      case 'permission_denied':
        return new BackupError('BACKUP_STORAGE_AUTH_FAILED', 3)
      case 'artifact_not_found':
      case 'manifest_not_found':
        return new BackupError('BACKUP_ARTIFACT_INTEGRITY_FAILED', 4)
      case 'staging_limit_exceeded':
        return new BackupError('BACKUP_STORAGE_DOWNLOAD_LIMIT', 4)
      case 'upload_failed':
      case 'download_failed':
      case 'delete_failed':
      case 'timeout':
      case 'probe_failed':
        return new BackupError('BACKUP_STORAGE_TRANSPORT_FAILED', 5, true)
    }
  }
  if (error instanceof BackupStorageError) {
    if (error.code === 'artifact_not_found' || error.code === 'manifest_not_found') {
      return new BackupError('BACKUP_ARTIFACT_INTEGRITY_FAILED', 4)
    }
    if (error.code === 'staging_limit_exceeded') {
      return new BackupError('BACKUP_STORAGE_DOWNLOAD_LIMIT', 4)
    }
    return new BackupError('BACKUP_STORAGE_TRANSPORT_FAILED', 5, true)
  }
  return new BackupError('BACKUP_STORAGE_TRANSPORT_FAILED', 5, true)
}

export function computeDefaultMaxDownloadBytes(totalCipherBytes: string | bigint): bigint {
  const total = typeof totalCipherBytes === 'bigint' ? totalCipherBytes : BigInt(totalCipherBytes)
  const withHeadroom = (total * 105n + 99n) / 100n
  return withHeadroom + SIXTY_FIVE_MIB
}
