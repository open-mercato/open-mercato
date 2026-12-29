import { createHash, randomBytes } from 'node:crypto'

const TOKEN_ENTROPY_BYTES = 32

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

export type GeneratedCheckoutSessionToken = {
  /** Returned to the buyer exactly once; never persisted or logged (C4). */
  token: string
  /** SHA-256 hex of `token`, the only form stored in `checkout_sessions.token_hash`. */
  tokenHash: string
}

/** A new opaque session token: 32 bytes of CSPRNG output, base64url-encoded. */
export function generateCheckoutSessionToken(): GeneratedCheckoutSessionToken {
  const token = randomBytes(TOKEN_ENTROPY_BYTES).toString('base64url')
  return { token, tokenHash: sha256Hex(token) }
}

export function hashCheckoutSessionToken(token: string): string {
  return sha256Hex(token)
}
