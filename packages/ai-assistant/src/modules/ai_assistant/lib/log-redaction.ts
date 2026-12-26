import { createHmac, randomBytes } from 'node:crypto'

const SAFE_OMK_PREFIX_PATTERN = /^(omk_[0-9a-f]{8})\.[0-9a-f]{48}$/i

/**
 * Redact a bearer-style secret (session token, API key) for safe logging.
 * Only reveals the non-secret public prefix of `omk_<8hex>.<48hex>` API keys;
 * session tokens (`sess_*`) and arbitrary secrets never expose secret entropy
 * into durable logs (`AI-33`).
 */
export function redactSecretForLog(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return '<redacted>'
  const omkMatch = SAFE_OMK_PREFIX_PATTERN.exec(value)
  if (omkMatch) return `${omkMatch[1]}...`
  if (value.startsWith('sess_')) return 'sess_<redacted>'
  return '<redacted>'
}

// Per-process random key so the API key secret is fingerprinted through a keyed
// HMAC rather than a fast, unkeyed digest. The session id is only an in-process
// grouping key for the session-memory cache (a process-local Map), so a key that
// lives for the process lifetime keeps the same-secret-maps-to-same-id guarantee
// within an MCP connection while ensuring the digest is not derivable from the
// secret alone. Mirrors the secret fingerprinter in apiKeyAuthCache.ts.
const sessionIdHmacKey = randomBytes(32)

/**
 * Session-memory id for tool calls authenticated by an API key: all calls made with one key share
 * a memory cache. Keyed by the key's record id, so no secret is hashed on the tool-call path; the
 * `apikey_` namespace cannot collide with a session token (`sess_…`), the other session-id source.
 */
export function apiKeySessionId(apiKeyId: string): string {
  return `apikey_${apiKeyId}`
}

/**
 * Derive a stable, non-reversible session-memory id from an API key secret.
 * The same secret always maps to the same id within a process (so tool calls on
 * one MCP connection share a memory cache), but no secret material is exposed:
 * the id is derived using a per-process HMAC key.
 *
 * @deprecated earliest-removal=0.14.0 Use {@link apiKeySessionId}
 * with the API key's record id instead.
 */
export function deriveApiKeySessionId(apiKeySecret: string): string {
  const digest = createHmac('sha256', sessionIdHmacKey).update(apiKeySecret).digest('hex').slice(0, 16)
  return `apikey_${digest}`
}
