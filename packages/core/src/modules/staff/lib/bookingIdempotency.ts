import { createHash } from 'node:crypto'

const BOOKING_NAMESPACE = 'b7a0b1f4-4c38-5d2e-9f0e-8f1c2d3e4a5b'

function uuidToBytes(uuid: string): Buffer {
  return Buffer.from(uuid.replace(/-/g, ''), 'hex')
}

function bytesToUuid(bytes: Buffer): string {
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/** RFC 4122 version 5 (SHA-1, name-based) UUID. */
export function uuidV5(name: string, namespace: string = BOOKING_NAMESPACE): string {
  const hash = createHash('sha1').update(uuidToBytes(namespace)).update(name, 'utf8').digest()
  const bytes = Buffer.from(hash.subarray(0, 16))
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  return bytesToUuid(bytes)
}

export type BookingIdentity = {
  tenantId: string
  organizationId: string
  idempotencyKey?: string | null
  personId: string
  userId: string
  start: Date
  source: string
}

/**
 * Deterministic interaction id for a booking. An explicit idempotency key wins; without
 * one the natural key (person, staff user, start instant, source) is used so an external
 * runtime that retries the same booking never creates a duplicate. The tenant and
 * organization are part of the name, so ids never collide across scopes.
 */
export function resolveBookingInteractionId(identity: BookingIdentity): { id: string; explicit: boolean } {
  const explicitKey = identity.idempotencyKey?.trim()
  const key = explicitKey
    ? `key:${explicitKey}`
    : `natural:${identity.personId}:${identity.userId}:${identity.start.toISOString()}:${identity.source}`
  return {
    id: uuidV5(`${identity.tenantId}:${identity.organizationId}:${key}`),
    explicit: Boolean(explicitKey),
  }
}
