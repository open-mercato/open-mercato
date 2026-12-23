import { probeOptionalKmsDatabaseBinding } from '@open-mercato/shared/lib/encryption/kms-driver'

export type BackupCustodySqlClient = {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<{ rows: Row[]; rowCount: number | null }>
}

export type BackupKmsCustodyInventory = {
  schemaVersion: 1
  deploymentNamespace: string
  bindingEpoch: number
  activeDriverId: string
  activeProfileId: string | null
  drivers: string[]
  wrapFormats: string[]
  kekRefs: string[]
  scopeCount: number
  envelopeCount: number
  /** SHA-256 hex digest over canonical binding + sorted envelope metadata and wrapped-blob hashes (ZERO plaintext DEKs). */
  inventoryDigest: string
}

export type BackupKmsCustodyProvider = {
  capture(connection: BackupCustodySqlClient): Promise<BackupKmsCustodyInventory | null>
  verify(connection: BackupCustodySqlClient, expected: BackupKmsCustodyInventory): Promise<{ status: 'passed'; verifiedScopes: number; verifiedEnvelopes: number }>
}

export async function resolveBackupKmsCustodyProvider(
  connection: BackupCustodySqlClient,
): Promise<BackupKmsCustodyProvider | null> {
  const table = await connection.query<{ present: boolean }>(
    "SELECT to_regclass('public.enterprise_kms_bindings') IS NOT NULL AS present",
  )
  if (!table.rows[0]?.present) return null
  const binding = await probeOptionalKmsDatabaseBinding(async (sql, params) => (await connection.query(sql, params)).rows)
  if (binding.status === 'absent' || binding.status === 'unadopted') return null
  return (await import('../modules/encryption_keys/lib/backup-custody-provider')).backupKmsCustodyProvider
}
