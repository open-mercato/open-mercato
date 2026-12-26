import { hkdfSync, randomBytes } from 'node:crypto'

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

// Legacy cache IDs are local to the process that owns the session-memory map.
const sessionIdSalt = randomBytes(32)
const sessionIdInfo = 'open-mercato:ai-assistant:session-memory:v1'

/**
 * Session-memory id for tool calls authenticated by an API key: all calls made with one key share
 * a memory cache. Keyed by the key's record id, so no secret is hashed on the tool-call path; the
 * `apikey_` namespace cannot collide with a session token (`sess_…`), the other session-id source.
 */
export function apiKeySessionId(apiKeyId: string): string {
  return `apikey_${apiKeyId}`
}

/**
 * Derive a process-local cache ID from a generated API key. The 8-byte ID
 * preserves the legacy 16-hex-character format. Never use it to authenticate
 * requests, store passwords or validate credentials.
 *
 * @deprecated earliest-removal=0.14.0 Use {@link apiKeySessionId}
 * with the API key's record id instead.
 */
export function deriveApiKeySessionId(apiKeySecret: string): string {
  const id = hkdfSync('sha256', apiKeySecret, sessionIdSalt, sessionIdInfo, 8)
  return `apikey_${Buffer.from(id).toString('hex')}`
}
