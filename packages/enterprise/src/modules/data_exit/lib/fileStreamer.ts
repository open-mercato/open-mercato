import { Readable } from 'node:stream'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { quoteIdentifier } from './scope'
import type { SqlExecutor } from './tableJsonExporter'

const logger = createLogger('data_exit.files')

export type AttachmentFileRow = {
  id: string
  tenant_id: string | null
  organization_id: string | null
  partition_code: string
  file_name: string
  mime_type: string | null
  file_size: number
  storage_driver: string | null
  storage_path: string
  entity_id: string | null
  record_id: string | null
  created_at: string | null
}

type StreamingDriver = {
  read(partitionCode: string, storagePath: string): Promise<{ buffer: Buffer }>
  readStream?: (partitionCode: string, storagePath: string) => Promise<Readable>
}

type DriverFactoryLike = {
  resolveForPartition(
    partitionCode: string,
    scope?: { tenantId?: string | null; organizationId?: string | null },
  ): Promise<StreamingDriver>
  resolveForAttachmentRecord?(
    record: { partitionCode: string; storageDriver?: string | null },
    scope?: { tenantId?: string | null; organizationId?: string | null },
  ): Promise<StreamingDriver>
}

export type AttachmentFileReader = (row: AttachmentFileRow) => Promise<Readable>

export type ExternalObjectReaderInput = {
  partitionCode: string
  storagePath: string
  scope: { tenantId: string; organizationId: string | null }
  moduleId?: string
  sourceId?: string
  kind?: string
  objectId?: string
}

export type ExternalObjectReader = (input: ExternalObjectReaderInput) => Promise<Readable>

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const STORED_MIME_PREFIXES = ['image/', 'video/', 'audio/']
const STORED_MIME_TYPES = new Set([
  'application/pdf',
  'application/zip',
  'application/gzip',
  'application/x-7z-compressed',
  'application/x-rar-compressed',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
])

export function isAlreadyCompressedMime(mimeType: string | null | undefined): boolean {
  if (!mimeType) return false
  const normalized = mimeType.toLowerCase().split(';')[0].trim()
  if (normalized === 'image/svg+xml') return false
  return STORED_MIME_TYPES.has(normalized) || STORED_MIME_PREFIXES.some((prefix) => normalized.startsWith(prefix))
}

export function isSafeAttachmentId(id: string): boolean {
  return UUID.test(id)
}

export async function loadAttachmentRows(
  exec: SqlExecutor,
  ids: readonly string[],
  tenantId: string,
  organizationId: string | null = null,
): Promise<AttachmentFileRow[]> {
  const safeIds = ids.filter(isSafeAttachmentId)
  if (safeIds.length === 0) return []
  const placeholders = safeIds.map(() => '?').join(', ')
  const sql = `select "id", "tenant_id", "organization_id", "partition_code", "file_name", "mime_type", "file_size", "storage_driver", "storage_path", "entity_id", "record_id", "created_at" from ${quoteIdentifier('attachments')} where "tenant_id" = ?${organizationId ? ' and "organization_id" = ?' : ''} and "id" in (${placeholders})`
  const rows = await exec(sql, organizationId ? [tenantId, organizationId, ...safeIds] : [tenantId, ...safeIds])
  return rows.map((row) => ({
    ...(row as unknown as AttachmentFileRow),
    file_size: Number(row.file_size ?? 0),
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : (row.created_at as string | null),
  }))
}

let missingStreamWarned = false

export function createAttachmentFileReader(factory: DriverFactoryLike): AttachmentFileReader {
  return async (row) => {
    const scope = {
      tenantId: row.tenant_id,
      organizationId: row.organization_id,
    }
    const driver = typeof factory.resolveForAttachmentRecord === 'function'
      ? await factory.resolveForAttachmentRecord(
          { partitionCode: row.partition_code, storageDriver: row.storage_driver },
          scope,
        )
      : await factory.resolveForPartition(row.partition_code, scope)
    if (typeof driver.readStream === 'function') return driver.readStream(row.partition_code, row.storage_path)
    if (!missingStreamWarned) {
      missingStreamWarned = true
      logger.warn('Storage driver has no readStream; falling back to buffered reads per file')
    }
    const { buffer } = await driver.read(row.partition_code, row.storage_path)
    return Readable.from([buffer])
  }
}

export function createExternalObjectFileReader(factory: DriverFactoryLike): ExternalObjectReader {
  return async ({ partitionCode, storagePath, scope }) => {
    if (
      !partitionCode ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(partitionCode) ||
      partitionCode === 'data_exit' ||
      !storagePath ||
      storagePath.startsWith('/') ||
      storagePath.includes('\\') ||
      /[\x00-\x1f\x7f]/.test(storagePath) ||
      storagePath.split('/').some((segment) => segment.length === 0 || segment === '.' || segment === '..')
    ) {
      throw new Error('[internal] Unsafe external object storage path')
    }
    const driver = await factory.resolveForPartition(partitionCode, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
    if (typeof driver.readStream === 'function') return driver.readStream(partitionCode, storagePath)
    if (!missingStreamWarned) {
      missingStreamWarned = true
      logger.warn('Storage driver has no readStream; falling back to buffered reads per file')
    }
    const { buffer } = await driver.read(partitionCode, storagePath)
    return Readable.from([buffer])
  }
}
