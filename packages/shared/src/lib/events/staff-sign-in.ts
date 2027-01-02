import { createHash } from 'node:crypto'

const attemptIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const ATTEMPT_ID_DOMAIN = 'open-mercato:staff-sign-in-attempt:v1:'

/**
 * Derive a deterministic, non-reversible UUIDv5-shaped correlation identifier from a
 * live session ID so sign-in events and `sign_in_activity` / `mfa_challenges` rows can
 * correlate an attempt without ever exposing the live `Session.id` in event payloads or
 * webhook deliveries.
 */
export function deriveStaffSignInAttemptId(sessionId: string): string {
  const digest = createHash('sha256')
    .update(`${ATTEMPT_ID_DOMAIN}${sessionId}`)
    .digest()
  // Format the first 16 bytes as RFC 4122 version 5 / variant 1 UUID.
  digest[6] = (digest[6] & 0x0f) | 0x50
  digest[8] = (digest[8] & 0x3f) | 0x80
  const hex = digest.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export function readStaffSignInAttemptId(eventName: string, payload: unknown): string | null {
  if (eventName !== 'auth.login.success' && eventName !== 'auth.login.failed') return null
  if (!payload || typeof payload !== 'object' || !('attemptId' in payload)) return null
  return typeof payload.attemptId === 'string' && attemptIdPattern.test(payload.attemptId)
    ? payload.attemptId
    : null
}
