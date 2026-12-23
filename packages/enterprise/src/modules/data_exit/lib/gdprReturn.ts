import { isRotationCiphertextShape } from '@open-mercato/shared/lib/encryption/aes'
import { parseDecryptedFieldValue } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import {
  projectGdprReturnRecord,
  type DataExitGdprReturnEntityPolicy,
  type DataExitProfile,
  type DataExitScope,
} from '@open-mercato/shared/modules/data-exit'
import type { AttachmentFileRow } from './fileStreamer'
import { isSafeAttachmentId } from './fileStreamer'
import type { DataExitManifest, ManifestUnresolvedSource } from './manifest'
import { isColumnDenied, partitionColumns } from './secretsDenylist'

export const REQUIRED_EXTERNAL_OBJECT_KINDS: Readonly<Record<string, string>> = {
  'attachments:attachment': 'attachment',
  'agent_orchestrator:agent_run_artifact': 'artifact',
}

export const REQUIRED_EXTERNAL_OBJECT_ENTITIES: ReadonlySet<string> = new Set(
  Object.keys(REQUIRED_EXTERNAL_OBJECT_KINDS),
)

const INTERNAL_DECRYPTION_COLUMNS = ['organization_id', 'entity_id', 'field_key', 'entity_type'] as const
const SAFE_PARTITION_CODE = /^[a-zA-Z0-9_-]{1,64}$/
const SAFE_EXTERNAL_OBJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const CONTROL_CHARS = /[\x00-\x1f\x7f]/
const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/
const TENANT_SEGMENT = /^tenant_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
const ORG_SEGMENT = /^org_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

export type DataExitGdprReturnSummary = {
  profile: 'gdpr_return'
  coveredModules: number
  policyExemptionsCount: number
  unresolvedCount: number
  unresolvedSources: ManifestUnresolvedSource[]
  omittedColumnsCount: number
  omittedNestedPathsCount: number
  externalObjectsOk: number
  externalObjectsFailed: number
}

export function runProfile(
  run: { checkpoint?: { profile?: DataExitProfile } | null } | null | undefined,
): DataExitProfile {
  return run?.checkpoint?.profile === 'gdpr_return' ? 'gdpr_return' : 'standard'
}

export type SanitizedGdprReturnPolicyResult = {
  policy: DataExitGdprReturnEntityPolicy
  exportedColumns: string[]
  internalReadColumns: string[]
  omittedColumns: string[]
  omittedNestedPaths: string[]
}

export function sanitizeGdprReturnPolicy(
  columns: readonly string[],
  policy: DataExitGdprReturnEntityPolicy,
  extraDenied: ReadonlySet<string> = new Set(),
): SanitizedGdprReturnPolicyResult {
  const { exported: nonDeniedColumns } = partitionColumns(columns, extraDenied)
  const nonDeniedSet = new Set(nonDeniedColumns)

  const allowFields: string[] = []
  const seenAllow = new Set<string>()
  for (const field of policy.allowFields) {
    if (!nonDeniedSet.has(field) || isColumnDenied(field, extraDenied) || seenAllow.has(field)) continue
    seenAllow.add(field)
    allowFields.push(field)
  }

  const allowNestedPaths: Record<string, string[]> = {}
  const omittedNestedPaths: string[] = []
  for (const [column, paths] of Object.entries(policy.allowNestedPaths ?? {})) {
    if (!nonDeniedSet.has(column) || isColumnDenied(column, extraDenied)) continue
    const safePaths: string[] = []
    const seenPaths = new Set<string>()
    for (const pathExpr of paths) {
      if (seenPaths.has(pathExpr)) continue
      const segments = pathExpr.split('.')
      if (segments.some((segment) => isColumnDenied(segment, extraDenied))) {
        omittedNestedPaths.push(`${column}.${pathExpr}`)
        continue
      }
      seenPaths.add(pathExpr)
      safePaths.push(pathExpr)
    }
    if (safePaths.length > 0) {
      allowNestedPaths[column] = safePaths
    }
  }

  const dynamicNestedColumns: string[] = []
  const seenDynamicCols = new Set<string>()
  for (const column of policy.dynamicNestedColumns ?? []) {
    if (!nonDeniedSet.has(column) || isColumnDenied(column, extraDenied) || seenDynamicCols.has(column)) continue
    seenDynamicCols.add(column)
    dynamicNestedColumns.push(column)
  }

  const exportedSet = new Set<string>([...allowFields, ...Object.keys(allowNestedPaths)])
  const exportedColumns = columns.filter((column) => exportedSet.has(column))
  const omittedColumns = columns
    .filter((column) => !exportedSet.has(column) && !(policy.resolveDynamicNestedPaths && seenDynamicCols.has(column)))
    .sort((left, right) => left.localeCompare(right))
  const internalReadColumns = Array.from(
    new Set([
      ...INTERNAL_DECRYPTION_COLUMNS.filter(
        (column) => nonDeniedSet.has(column) && !exportedSet.has(column),
      ),
      ...dynamicNestedColumns.filter((column) => !exportedSet.has(column)),
    ]),
  )

  return {
    policy: {
      allowFields,
      ...(Object.keys(allowNestedPaths).length > 0 ? { allowNestedPaths } : {}),
      ...(dynamicNestedColumns.length > 0 ? { dynamicNestedColumns } : {}),
      ...(policy.resolveDynamicNestedPaths ? { resolveDynamicNestedPaths: policy.resolveDynamicNestedPaths } : {}),
    },
    exportedColumns,
    internalReadColumns,
    omittedColumns,
    omittedNestedPaths: Array.from(new Set(omittedNestedPaths)).sort((left, right) => left.localeCompare(right)),
  }
}

export function sanitizeDynamicGdprNestedPaths(
  dynamicAllowNestedPaths: Readonly<Record<string, readonly string[]>> | undefined,
  allowedDynamicColumns: readonly string[] | undefined,
  extraDenied: ReadonlySet<string> = new Set(),
): Record<string, string[]> {
  if (!dynamicAllowNestedPaths || !allowedDynamicColumns?.length) return {}
  const allowedColSet = new Set(allowedDynamicColumns)
  const sanitized: Record<string, string[]> = {}
  for (const [column, paths] of Object.entries(dynamicAllowNestedPaths)) {
    if (!allowedColSet.has(column) || isColumnDenied(column, extraDenied)) continue
    const safePaths: string[] = []
    const seen = new Set<string>()
    for (const pathExpr of paths) {
      if (typeof pathExpr !== 'string' || pathExpr.length === 0 || seen.has(pathExpr)) continue
      const segments = pathExpr.split('.')
      if (
        segments.some((segment) => {
          if (!/^(?:cf:)?[a-zA-Z_][a-zA-Z0-9_]*$/.test(segment)) return true
          const bareSegment = segment.replace(/^cf[:_]/, '')
          return isColumnDenied(segment, extraDenied) || isColumnDenied(bareSegment, extraDenied)
        })
      ) {
        continue
      }
      seen.add(pathExpr)
      safePaths.push(pathExpr)
    }
    if (safePaths.length > 0) {
      sanitized[column] = safePaths
    }
  }
  return sanitized
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !(value instanceof Date) && !Array.isArray(value) && !Buffer.isBuffer(value)
}

function arrayContainsOpaqueObject(value: unknown): boolean {
  if (!Array.isArray(value)) return false
  return value.some((entry) => isPlainObject(entry) || arrayContainsOpaqueObject(entry))
}

function deleteNestedPath(target: Record<string, unknown>, segments: string[]): void {
  if (segments.length === 0) return
  if (segments.length === 1) {
    delete target[segments[0]]
    return
  }
  const child = target[segments[0]]
  if (!isPlainObject(child)) return
  deleteNestedPath(child, segments.slice(1))
  if (Object.keys(child).length === 0) delete target[segments[0]]
}

function readNestedAt(target: Record<string, unknown>, segments: string[]): { found: boolean; value: unknown } {
  let cursor: unknown = target
  for (const seg of segments) {
    if (!isPlainObject(cursor) || !(seg in cursor)) return { found: false, value: undefined }
    cursor = cursor[seg]
  }
  return { found: true, value: cursor }
}

/**
 * Verifies decryption on declared GDPR return fields and parses decrypted JSON strings
 * for `allowNestedPaths` columns via `parseDecryptedFieldValue`.
 *
 * Only strings that were transformed by decryption and parse into plain objects are
 * structured for leaf projection; unencrypted raw strings, JSON arrays, scalars, and
 * malformed JSON remain unparsed so `projectGdprReturnRow` fails closed and omits them.
 */
export function parseDecryptedGdprNestedPaths(
  raw: Record<string, unknown>,
  decryptedRow: Record<string, unknown>,
  policy: DataExitGdprReturnEntityPolicy,
  assertDecrypted?: (value: unknown) => void,
): Record<string, unknown> {
  const nestedMap = policy.allowNestedPaths
  if (assertDecrypted) {
    for (const field of policy.allowFields) {
      if (field in decryptedRow) assertDecrypted(decryptedRow[field])
    }
    if (nestedMap) {
      for (const column of Object.keys(nestedMap)) {
        const value = decryptedRow[column]
        // Only check whole-column ciphertext strings here; plain objects (including
        // custom_entities_storage.doc) are checked AFTER allowlist projection so
        // non-allowlisted legacy ciphertext fields never abort gdpr_return.
        if (typeof value === 'string') {
          assertDecrypted(value)
        }
      }
    }
  }
  if (!nestedMap) return decryptedRow

  let next: Record<string, unknown> | null = null
  for (const column of Object.keys(nestedMap)) {
    const value = decryptedRow[column]
    if (typeof value !== 'string') continue
    if (raw[column] === value) continue
    if (isRotationCiphertextShape(value)) continue
    const parsed = parseDecryptedFieldValue(value)
    if (isPlainObject(parsed)) {
      next ??= { ...decryptedRow }
      next[column] = parsed
    }
  }
  return next ?? decryptedRow
}

/**
 * Applies the shared default-deny field/leaf allowlist projection after decryption,
 * additionally blocking opaque non-leaf objects at nested path endpoints or opaque object arrays.
 */
export function projectGdprReturnRow(
  row: Record<string, unknown>,
  policy: DataExitGdprReturnEntityPolicy,
): { projected: Record<string, unknown>; omittedFields: string[]; omittedNestedPaths: string[] } {
  const result = projectGdprReturnRecord(row, policy)
  const projected = { ...result.projected }
  const omittedFields = new Set(result.omittedFields)
  const omittedNestedPaths = new Set(result.omittedNestedPaths)
  const nestedMap = policy.allowNestedPaths ?? {}

  for (const key of Object.keys(projected)) {
    const val = projected[key]
    if (key in nestedMap) {
      if (isPlainObject(val)) {
        for (const pathExpr of nestedMap[key]) {
          const segments = pathExpr.split('.')
          const found = readNestedAt(val, segments)
          if (found.found && (isPlainObject(found.value) || arrayContainsOpaqueObject(found.value))) {
            deleteNestedPath(val, segments)
            omittedNestedPaths.add(`${key}.${pathExpr}`)
          }
        }
      }
      continue
    }
    if (arrayContainsOpaqueObject(val)) {
      delete projected[key]
      omittedFields.add(key)
    }
  }

  return {
    projected,
    omittedFields: Array.from(omittedFields).sort((left, right) => left.localeCompare(right)),
    omittedNestedPaths: Array.from(omittedNestedPaths).sort((left, right) => left.localeCompare(right)),
  }
}

export function validateSafePartitionCode(code: string | null | undefined): boolean {
  if (typeof code !== 'string' || code.length === 0) return false
  return SAFE_PARTITION_CODE.test(code)
}

export function validateSafeRelativeStoragePath(rawPath: string | null | undefined): boolean {
  if (typeof rawPath !== 'string' || rawPath.length === 0) return false
  if (CONTROL_CHARS.test(rawPath)) return false
  if (rawPath.startsWith('/') || rawPath.endsWith('/') || rawPath.includes('\\')) return false
  if (WINDOWS_DRIVE_PREFIX.test(rawPath)) return false
  const segments = rawPath.split('/')
  if (segments.length === 0) return false
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') return false
  }
  return true
}

export function parseExternalStoragePath(
  rawPath: string | null | undefined,
): { partitionCode: string; storagePath: string } | null {
  if (!validateSafeRelativeStoragePath(rawPath)) return null
  const segments = rawPath!.split('/')
  if (segments.length < 2) return null
  const [partitionCode, ...rest] = segments
  if (!validateSafePartitionCode(partitionCode)) return null
  if (partitionCode === 'data_exit') return null
  const storagePath = rest.join('/')
  if (!validateSafeRelativeStoragePath(storagePath)) return null
  return { partitionCode, storagePath }
}

export function validateExternalObjectPathScope(
  rawPath: string,
  scope: DataExitScope,
): boolean {
  const segments = rawPath.split('/')
  for (const segment of segments) {
    const tenantMatch = TENANT_SEGMENT.exec(segment)
    if (tenantMatch && tenantMatch[1].toLowerCase() !== scope.tenantId.toLowerCase()) {
      return false
    }
    if (scope.organizationId) {
      const orgMatch = ORG_SEGMENT.exec(segment)
      if (orgMatch && orgMatch[1].toLowerCase() !== scope.organizationId.toLowerCase()) {
        return false
      }
    }
  }
  return true
}

export function validateExternalObjectId(id: unknown, kind: string): string | null {
  if (typeof id !== 'string' || id.length === 0) return null
  if (kind === 'attachment') {
    return isSafeAttachmentId(id) ? id : null
  }
  return isSafeAttachmentId(id) || SAFE_EXTERNAL_OBJECT_ID.test(id) ? id : null
}

export function externalObjectArchiveBasePath(
  moduleId: string,
  sourceId: string,
  safeObjectId: string,
): string {
  const prefix = `${moduleId}.`
  const suffix = sourceId.startsWith(prefix) ? sourceId.slice(prefix.length) : sourceId.replace(/[^a-zA-Z0-9_-]/g, '_')
  return `external/${moduleId}/${suffix}/${safeObjectId}`
}

export function buildSafeAttachmentMetadata(row: AttachmentFileRow): Record<string, unknown> {
  return {
    id: row.id,
    file_name: row.file_name,
    mime_type: row.mime_type,
    file_size: row.file_size,
    entity_id: row.entity_id,
    record_id: row.record_id,
    created_at: row.created_at,
  }
}

export function buildGdprReturnSummary(manifest: DataExitManifest | null | undefined): DataExitGdprReturnSummary | null {
  if (!manifest || manifest.profile !== 'gdpr_return') return null
  const externalObjects = manifest.externalObjects ?? []
  const externalObjectsOk = externalObjects.reduce((sum, entry) => sum + entry.ok, 0)
  const externalObjectsFailed = externalObjects.reduce((sum, entry) => sum + entry.failed.length, 0)
  const omittedColumnsCount = Object.values(manifest.omittedColumns ?? {}).reduce((sum, cols) => sum + cols.length, 0)
  const omittedNestedPathsCount = Object.values(manifest.omittedNestedPaths ?? {}).reduce((sum, paths) => sum + paths.length, 0)
  const unresolvedSources = manifest.unresolvedSources ?? []
  return {
    profile: 'gdpr_return',
    coveredModules: new Set(manifest.modules.map((entry) => entry.moduleId)).size,
    policyExemptionsCount: (manifest.policyExemptions ?? []).length,
    unresolvedCount: unresolvedSources.length,
    unresolvedSources,
    omittedColumnsCount,
    omittedNestedPathsCount,
    externalObjectsOk,
    externalObjectsFailed,
  }
}
