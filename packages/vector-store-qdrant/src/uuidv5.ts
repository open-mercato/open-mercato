import { createHash } from 'node:crypto'

// Fixed RFC 4122 namespace UUID for Open Mercato Qdrant vector point keys.
const QDRANT_POINT_NAMESPACE_BYTES = Buffer.from('7e3b9f501c4f5a8b9f122d0f6e5c4a11', 'hex')

function formatUuid(bytes: Buffer): string {
  const hex = bytes.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/**
 * Computes a deterministic RFC 4122 UUIDv5 point identifier from the composite
 * Open Mercato vector record identity `(tenantId, entityId, recordId)`.
 */
export function computeQdrantPointId(
  tenantId: string,
  entityId: string,
  recordId: string,
): string {
  const name = JSON.stringify([tenantId, entityId, recordId])
  const hash = createHash('sha1')
    .update(QDRANT_POINT_NAMESPACE_BYTES)
    .update(name, 'utf8')
    .digest()
  const bytes = Buffer.from(hash.subarray(0, 16))
  // Set version 5 (0101)
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  // Set RFC 4122 variant (10xx)
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  return formatUuid(bytes)
}
