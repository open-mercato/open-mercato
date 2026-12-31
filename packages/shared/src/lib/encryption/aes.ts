import crypto from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import { isEncryptionDebugEnabled } from './toggles'
import { readSecretEnv } from '../env/secretEnv'
import { createLogger } from '../logger'

const logger = createLogger('shared').child({ component: 'encryption' })

export type EncryptionPayload = {
  value: string | null
  raw: string
  version: string
}

export enum TenantDataEncryptionErrorCode {
  AUTH_FAILED = 'AUTH_FAILED',
  MALFORMED_PAYLOAD = 'MALFORMED_PAYLOAD',
  KMS_UNAVAILABLE = 'KMS_UNAVAILABLE',
  WRONG_KEY = 'WRONG_KEY',
  DECRYPT_INTERNAL = 'DECRYPT_INTERNAL',
}

export class TenantDataEncryptionError extends Error {
  code: TenantDataEncryptionErrorCode
  constructor(code: TenantDataEncryptionErrorCode, message: string) {
    super(message)
    this.name = 'TenantDataEncryptionError'
    this.code = code
  }
}

const BASE64_PART = /^[A-Za-z0-9+/]+={0,2}$/

/**
 * Keyless structural check for the `base64(iv):base64(ciphertext):base64(tag):v1` envelope
 * {@link encryptWithAesGcm} emits.
 *
 * Answers "is this column holding ciphertext?" without a DEK, which is the only question
 * available once encryption has been switched off — the KMS is a noop by then, so
 * {@link decryptWithAesGcm} cannot distinguish ciphertext from plaintext. A 12-byte IV and a
 * 16-byte tag encode to exactly 16 and 24 base64 characters, so the shape is specific enough
 * that plaintext colliding with it by accident is not a practical concern.
 *
 * Deliberate collision is, though: writing `<16 b64>:<b64>:<24 b64>:v1` is trivial, and
 * `TenantDataEncryptionService` dropped a structural check of exactly this shape for that
 * reason (#2720). So this is only safe on values the SERVER wrote — never as a test applied to
 * attacker-supplied input while a DEK is reachable, where `isEncryptedWithDek` is the test to use.
 * Callers that must run it over user-controlled data are responsible for confirming first that no
 * DEK is reachable, which is what makes forgery pointless: there is nothing to impersonate.
 *
 * See also {@link isEncryptedPayloadShape}, which answers the stricter "would the decrypt path
 * accept this?" question by decoded byte length instead of encoded character length. The two
 * agree on anything the server actually wrote; use this one for offline detection with no DEK
 * reachable, and that one to predict whether a decrypt attempt will succeed.
 */
const SUPPORTED_ENCRYPTION_VERSIONS = new Set(['v1', 'v2'])

export type EncryptionAadContext = {
  keyId?: string | null
  tenantId?: string | null
  entityId: string
  field: string
}

/**
 * Canonical Additional Authenticated Data (AAD) for v2 AES-GCM envelopes.
 * Binds ciphertext to the owning key scope, entity ID, and snake_case field name
 * so ciphertext copied into another entity or field cannot be decrypted under the
 * same tenant DEK.
 */
export function buildEncryptionAad(ctx: EncryptionAadContext): string {
  const scope = ctx.keyId ?? ctx.tenantId ?? 'system'
  return `om:enc:v2:${scope}:${ctx.entityId}:${ctx.field}`
}

export function looksLikeEncryptedPayload(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const parts = value.split(':')
  if (parts.length !== 4 || !SUPPORTED_ENCRYPTION_VERSIONS.has(parts[3] ?? '')) return false
  const [iv, ciphertext, tag] = parts as [string, string, string, string]
  return iv.length === 16
    && tag.length === 24
    && BASE64_PART.test(iv)
    && (ciphertext === '' || BASE64_PART.test(ciphertext))
    && BASE64_PART.test(tag)
}

export function generateDek(): string {
  return crypto.randomBytes(32).toString('base64')
}

function logDebug(event: string, payload: Record<string, unknown>) {
  if (!isEncryptionDebugEnabled()) return
  try {
    logger.debug(event, payload)
  } catch {
    // ignore
  }
}

export function encryptWithAesGcm(
  value: string,
  dekBase64: string,
  options?: { aad?: string },
): EncryptionPayload {
  const dek = Buffer.from(dekBase64, 'base64')
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', dek, iv)
  const aad = options?.aad
  const version = aad ? 'v2' : 'v1'
  if (aad) {
    cipher.setAAD(Buffer.from(aad, 'utf8'))
  }
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  const payload = [
    iv.toString('base64'),
    ciphertext.toString('base64'),
    tag.toString('base64'),
    version,
  ].join(':')
  if (isEncryptionDebugEnabled()) logDebug('encrypt', { length: ciphertext.length, version })
  return { value: payload, raw: payload, version }
}

const AES_GCM_IV_BYTES = 12
const AES_GCM_TAG_BYTES = 16

/**
 * Reports whether a value is a **structurally** well-formed `<iv>:<ct>:<tag>:v1` envelope —
 * the same shape validation {@link decryptWithAesGcmStrict} performs before it attempts a
 * decrypt, without needing a key.
 *
 * This is deliberately NOT an "is this encrypted" oracle: the shape is forgeable, so a caller
 * deciding whether a value is already sealed MUST still bind that decision to a successful
 * authenticated decrypt (issue #2720). Its purpose is to separate "ciphertext we cannot open
 * with the key we hold" from "plaintext that happens to contain colons", so a write path can
 * fail loudly on the former instead of silently wrapping it a second time (issue #5951).
 *
 * The byte-length checks matter: `Buffer.from(value, 'base64')` is lenient, so a loose
 * four-segment check matches strings like `aaaa:bbbb:cccc:v1` that no AES-GCM payload could be.
 *
 * See also {@link looksLikeEncryptedPayload}, the pre-existing looser check by encoded character
 * length. Use that one when no DEK is reachable at all (it needs none); use this one whenever the
 * question is "will the encrypt/decrypt path accept this?", since it matches the same byte-length
 * validation {@link decryptWithAesGcmStrict} performs.
 */
export function isEncryptedPayloadShape(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const parts = value.split(':')
  if (parts.length !== 4 || !SUPPORTED_ENCRYPTION_VERSIONS.has(parts[3] ?? '')) return false
  const [ivB64, ciphertextB64, tagB64] = parts as [string, string, string, string]
  try {
    return (
      Buffer.from(ivB64, 'base64').length === AES_GCM_IV_BYTES
      && Buffer.from(tagB64, 'base64').length === AES_GCM_TAG_BYTES
      && (ciphertextB64 === '' || Buffer.from(ciphertextB64, 'base64').length > 0)
    )
  } catch {
    return false
  }
}

function runAesGcmDecrypt(
  dek: Buffer,
  iv: Buffer,
  ciphertext: Buffer,
  tag: Buffer,
  requireValidUtf8 = false,
  aad?: string,
): string {
  const decipher = crypto.createDecipheriv('aes-256-gcm', dek, iv, { authTagLength: AES_GCM_TAG_BYTES })
  if (aad !== undefined) {
    decipher.setAAD(Buffer.from(aad, 'utf8'))
  }
  decipher.setAuthTag(tag)
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  if (requireValidUtf8 && !isUtf8(plaintext)) throw new Error('Invalid encrypted UTF-8 text')
  return plaintext.toString('utf8')
}

/** Maintenance shape includes empty ciphertext; callers must still authenticate with the DEK. */
export function isRotationCiphertextShape(value: unknown): value is string {
  return isEncryptedPayloadShape(value) || (typeof value === 'string' && /^[A-Za-z0-9+/]{16}::[A-Za-z0-9+/]{22}==:v[12]$/.test(value))
}

/** Protected maintenance can reject lossy text decoding without changing legacy callers. */
export function decryptWithAesGcm(
  payload: string,
  dekBase64: string,
  options?: { requireValidUtf8?: boolean; aad?: string },
): string | null {
  if (!payload) return null
  const parts = payload.split(':')
  if (parts.length !== 4) return null
  const [ivB64, ciphertextB64, tagB64, version] = parts
  if (!SUPPORTED_ENCRYPTION_VERSIONS.has(version ?? '')) return null
  if (version === 'v2' && !options?.aad) return null
  const dek = Buffer.from(dekBase64, 'base64')
  const iv = Buffer.from(ivB64, 'base64')
  const ciphertext = Buffer.from(ciphertextB64, 'base64')
  const tag = Buffer.from(tagB64, 'base64')
  try {
    const result = runAesGcmDecrypt(
      dek,
      iv,
      ciphertext,
      tag,
      options?.requireValidUtf8,
      version === 'v2' ? options?.aad : undefined,
    )
    if (isEncryptionDebugEnabled()) logDebug('decrypt', { iv: ivB64, tag: tagB64, version })
    return result
  } catch (err) {
    if (isEncryptionDebugEnabled()) logDebug('decrypt_error', { message: (err as Error)?.message || String(err) })
    return null
  }
}

const LOOKUP_HASH_V2_PREFIX = 'v2:'

function normalizeLookupValue(value: string): string {
  return value.toLowerCase().trim()
}

function normalizeLookupPepper(value: string | undefined): string | null {
  return value?.trim().replace(/(?:^['"]|['"]$)/g, '') || null
}

function keyedLookupHash(value: string, pepper: string, context?: string): string {
  const normalized = normalizeLookupValue(value)
  const message = context ? `${context}:${normalized}` : normalized
  const digest = crypto.createHmac('sha256', pepper).update(message).digest('hex')
  return `${LOOKUP_HASH_V2_PREFIX}${digest}`
}

/**
 * Legacy, unkeyed lookup digest (`sha256(lower(trim(value)))`).
 *
 * @deprecated Unkeyed digests are vulnerable to offline rainbow-table attacks and
 * cross-installation correlation (issue #2718). New writes use {@link hashForLookup},
 * which emits a keyed `v2:` HMAC when a lookup pepper is configured. This helper is
 * retained only so existing `*_hash` columns written before the keyed format can still
 * be matched (see {@link lookupHashCandidates}) until a backfill migration recomputes them.
 */
export function legacyHashForLookup(value: string): string {
  return crypto.createHash('sha256').update(normalizeLookupValue(value)).digest('hex')
}

/**
 * Resolve the installation-wide lookup pepper used to key lookup hashes.
 *
 * Order of precedence (never `AUTH_SECRET`, per issue #2718):
 * 1. `LOOKUP_HASH_PEPPER` — dedicated secret for lookup hashing
 * 2. `TENANT_DATA_ENCRYPTION_FALLBACK_KEY` — existing encryption fallback secret
 * 3. `TENANT_DATA_ENCRYPTION_KEY` — existing encryption secret
 *
 * Returns `null` when no secret is configured, in which case {@link hashForLookup}
 * falls back to the legacy unkeyed digest so deployments without any configured key
 * keep working unchanged.
 */
function resolveLookupPepper(): string | null {
  const candidates = [
    readSecretEnv('LOOKUP_HASH_PEPPER'),
    readSecretEnv('TENANT_DATA_ENCRYPTION_FALLBACK_KEY'),
    readSecretEnv('TENANT_DATA_ENCRYPTION_KEY'),
  ]
  for (const candidate of candidates) {
    const normalized = normalizeLookupPepper(candidate)
    if (normalized) return normalized
  }
  return null
}

/**
 * Compute a deterministic lookup hash for a low-entropy PII value (email, phone, …).
 *
 * When a lookup pepper is configured the result is a keyed HMAC-SHA-256 prefixed with
 * `v2:` and bound to the optional `context` (entity/field) so digests are not portable
 * across columns, installations, or tenants without the secret. When no pepper is
 * configured it falls back to the legacy unkeyed digest for backward compatibility.
 *
 * The `context` MUST be supplied identically on both the write and the read side for a
 * given column; callers that do not pass one stay mutually consistent.
 */
export function hashForLookup(value: string, context?: string): string {
  const pepper = resolveLookupPepper()
  return pepper ? keyedLookupHash(value, pepper, context) : legacyHashForLookup(value)
}

/**
 * Match the current keyed digest, an optional digest under `LOOKUP_HASH_OLD_PEPPER`,
 * and the legacy unkeyed digest. Writes always use {@link hashForLookup}.
 */
export function lookupHashCandidates(value: string, context?: string): string[] {
  const pepper = resolveLookupPepper()
  const previousPepper = normalizeLookupPepper(readSecretEnv('LOOKUP_HASH_OLD_PEPPER'))
  const legacy = legacyHashForLookup(value)
  const candidates = pepper ? [keyedLookupHash(value, pepper, context), legacy] : [legacy]
  if (previousPepper && previousPepper !== pepper) {
    candidates.splice(1, 0, keyedLookupHash(value, previousPepper, context))
  }
  return candidates
}

/**
 * Strict variant of decryptWithAesGcm that throws typed TenantDataEncryptionError.
 * - Format mismatch (not iv:ct:tag:v1): throws AUTH_FAILED (treat as plaintext).
 * - Valid format but invalid buffer sizes (bad base64): throws MALFORMED_PAYLOAD.
 * - AES-GCM auth tag failure: throws AUTH_FAILED.
 * - Unexpected crypto error: throws DECRYPT_INTERNAL.
 */
export function decryptWithAesGcmStrict(
  payload: string,
  dekBase64: string,
  options?: { aad?: string },
): string {
  const parts = payload.split(':')
  if (parts.length !== 4 || !SUPPORTED_ENCRYPTION_VERSIONS.has(parts[3] ?? '')) {
    throw new TenantDataEncryptionError(
      TenantDataEncryptionErrorCode.AUTH_FAILED,
      'Value is not an encrypted payload (format mismatch)',
    )
  }
  const [ivB64, ciphertextB64, tagB64, version] = parts as [string, string, string, string]
  if (version === 'v2' && !options?.aad) {
    throw new TenantDataEncryptionError(
      TenantDataEncryptionErrorCode.AUTH_FAILED,
      'Encrypted v2 payload requires matching AAD context',
    )
  }
  let dek: Buffer, iv: Buffer, ciphertext: Buffer, tag: Buffer
  try {
    dek = Buffer.from(dekBase64, 'base64')
    iv = Buffer.from(ivB64, 'base64')
    ciphertext = Buffer.from(ciphertextB64, 'base64')
    tag = Buffer.from(tagB64, 'base64')
  } catch {
    throw new TenantDataEncryptionError(
      TenantDataEncryptionErrorCode.MALFORMED_PAYLOAD,
      'Failed to decode base64 components',
    )
  }
  if (iv.length !== AES_GCM_IV_BYTES || tag.length !== AES_GCM_TAG_BYTES || (ciphertext.length === 0 && ciphertextB64 !== '')) {
    throw new TenantDataEncryptionError(
      TenantDataEncryptionErrorCode.MALFORMED_PAYLOAD,
      'Invalid AES-GCM payload: unexpected IV, tag, or ciphertext size',
    )
  }
  try {
    return runAesGcmDecrypt(dek, iv, ciphertext, tag, false, version === 'v2' ? options?.aad : undefined)
  } catch {
    throw new TenantDataEncryptionError(
      TenantDataEncryptionErrorCode.AUTH_FAILED,
      'AES-GCM authentication tag verification failed',
    )
  }
}
