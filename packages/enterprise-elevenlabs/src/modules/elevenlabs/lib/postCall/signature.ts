import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * ElevenLabs post-call webhook signature (`ElevenLabs-Signature: t=<unix seconds>,v0=<hex>`), where the
 * hex value is HMAC-SHA256 over `"<t>.<raw body>"` keyed with the webhook secret. Format taken from the
 * official SDK `webhooks.constructEvent`
 * (https://github.com/elevenlabs/elevenlabs-js/blob/main/src/wrapper/webhooks.ts) and the post-call webhook
 * guide (https://elevenlabs.io/docs/agents-platform/workflows/post-call-webhooks). The SDK only rejects
 * timestamps older than 30 minutes; OM also rejects timestamps more than 5 minutes in the future and
 * compares in constant time.
 */
export const ELEVENLABS_SIGNATURE_HEADER = 'elevenlabs-signature'
export const POST_CALL_SIGNATURE_TOLERANCE_SECONDS = 30 * 60
export const POST_CALL_SIGNATURE_FUTURE_SKEW_SECONDS = 5 * 60

export type PostCallSignatureFailure = 'missing' | 'malformed' | 'stale' | 'future' | 'no_secret' | 'mismatch'

export type PostCallSignatureResult =
  | { ok: true; timestamp: number; secretIndex: number }
  | { ok: false; reason: PostCallSignatureFailure }

export type ParsedSignatureHeader = { timestamp: number; signatures: string[] }

export function parseSignatureHeader(header: string | null | undefined): ParsedSignatureHeader | null {
  if (!header || !header.trim()) return null
  let timestamp: number | null = null
  const signatures: string[] = []
  for (const part of header.split(',')) {
    const trimmed = part.trim()
    if (trimmed.startsWith('t=')) {
      const value = trimmed.slice(2)
      if (!/^\d{1,12}$/.test(value)) return null
      timestamp = Number(value)
    } else if (trimmed.startsWith('v0=')) {
      const value = trimmed.slice(3).toLowerCase()
      if (/^[0-9a-f]{64}$/.test(value)) signatures.push(value)
    }
  }
  if (timestamp === null || signatures.length === 0) return null
  return { timestamp, signatures }
}

export function isPostCallSignatureHeaderPlausible(
  header: string | null | undefined,
  now: Date = new Date(),
  toleranceSeconds: number = POST_CALL_SIGNATURE_TOLERANCE_SECONDS,
): boolean {
  const parsed = parseSignatureHeader(header)
  if (!parsed) return false
  const nowSeconds = Math.floor(now.getTime() / 1000)
  if (parsed.timestamp < nowSeconds - toleranceSeconds) return false
  if (parsed.timestamp > nowSeconds + POST_CALL_SIGNATURE_FUTURE_SKEW_SECONDS) return false
  return true
}

export function computePostCallSignature(secret: string, timestamp: number, rawBody: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${rawBody}`, 'utf8').digest('hex')
}

/** Builds a header value the way ElevenLabs does. Used by tests and the integration fake. */
export function signPostCallPayload(secret: string, rawBody: string, timestamp = Math.floor(Date.now() / 1000)): string {
  return `t=${timestamp},v0=${computePostCallSignature(secret, timestamp, rawBody)}`
}

function hexEquals(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left, 'hex')
  const rightBuffer = Buffer.from(right, 'hex')
  if (leftBuffer.length !== rightBuffer.length || leftBuffer.length === 0) return false
  return timingSafeEqual(leftBuffer, rightBuffer)
}

/**
 * Verifies the raw body against every accepted secret (current, then the previous one inside its
 * rotation grace window). Every secret is checked, so timing does not reveal which one matched.
 */
export function verifyPostCallSignature(params: {
  rawBody: string
  header: string | null | undefined
  secrets: string[]
  now?: Date
  toleranceSeconds?: number
}): PostCallSignatureResult {
  if (!params.header || !params.header.trim()) return { ok: false, reason: 'missing' }
  const parsed = parseSignatureHeader(params.header)
  if (!parsed) return { ok: false, reason: 'malformed' }
  const nowSeconds = Math.floor((params.now ?? new Date()).getTime() / 1000)
  const tolerance = params.toleranceSeconds ?? POST_CALL_SIGNATURE_TOLERANCE_SECONDS
  if (parsed.timestamp < nowSeconds - tolerance) return { ok: false, reason: 'stale' }
  if (parsed.timestamp > nowSeconds + POST_CALL_SIGNATURE_FUTURE_SKEW_SECONDS) return { ok: false, reason: 'future' }
  const secrets = params.secrets.filter((secret) => secret.length > 0)
  if (secrets.length === 0) return { ok: false, reason: 'no_secret' }
  let matchedIndex = -1
  secrets.forEach((secret, index) => {
    const expected = computePostCallSignature(secret, parsed.timestamp, params.rawBody)
    for (const candidate of parsed.signatures) {
      if (hexEquals(expected, candidate) && matchedIndex === -1) matchedIndex = index
    }
  })
  if (matchedIndex === -1) return { ok: false, reason: 'mismatch' }
  return { ok: true, timestamp: parsed.timestamp, secretIndex: matchedIndex }
}
