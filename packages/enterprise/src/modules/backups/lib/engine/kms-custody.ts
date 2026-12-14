import { resolveBackupKmsCustodyProvider, type BackupCustodySqlClient } from '../../../../lib/backup-kms-custody'
import { BackupError } from './errors'
import type { Manifest } from './schemas'

export async function captureSnapshotKmsCustody(connection: BackupCustodySqlClient) {
  try {
    const provider = await resolveBackupKmsCustodyProvider(connection)
    return provider ? await provider.capture(connection) : null
  } catch {
    throw new BackupError('BACKUP_KMS_CUSTODY_CAPTURE_FAILED', 3)
  }
}

export async function verifyPostgresKmsCustody(connection: BackupCustodySqlClient, expected: Manifest['kmsCustody']) {
  try {
    const provider = await resolveBackupKmsCustodyProvider(connection)
    if (!expected && !provider) return
    if (expected && provider) return await provider.verify(connection, expected)
  } catch {
    throw new BackupError('BACKUP_KMS_CUSTODY_FAILED', 6)
  }
  throw new BackupError('BACKUP_KMS_CUSTODY_FAILED', 6)
}
