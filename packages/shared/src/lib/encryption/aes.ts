import crypto from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import { isEncryptionDebugEnabled } from './toggles'
import { createLogger } from '../logger'

const logger = createLogger('shared').child({ component: 'encryption' })

export type EncryptionPayload = {
  value: string | null
  raw: string
  version: string
}

export type AesGcmAadContext = {
  tenantId?: string | null
  entityId?: string | null
  field?: string | null
  recordId?: string | null
}

export type AesGcmAadInput = string | Buffer | AesGcmAadContext

export type EncryptAesGcmOptions = {
  /** Envelope version. Defaults to `'v2'` when `aad` or `keyId` is supplied, otherwise `'v1'`. */
  version?: 'v1' | 'v2'
  /** Optional short key identifier carried in the v2 envelope (shared with #13080). Defaults to `'-'`. */
  keyId?: string | null
  /** Additional authenticated data bound into the v2 AES-GCM tag. */
  aad?: AesGcmAadInput | null
}

export type DecryptAesGcmOptions = {
  requireValidUtf8?: boolean
  /** Additional authenticated data expected by a v2 envelope (ignored for legacy v1 envelopes). */
  aad?: AesGcmAadInput | null
}

export type ParsedEncryptedPayload =
  | { version: 'v1'; keyId: null; ivB64: string; ciphertextB64: string; tagB64: string }
  | { version: 'v2'; keyId: string; ivB64: string; ciphertextB64: string; tagB64: string }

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
const KEY_ID_PART = /^[A-Za-z0-9._-]{1,32}$/
export const DEFAULT_ENVELOPE_V2_KEY_ID = '-'

const toAadSnakeCase = (value: string): string =>
  value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .toLowerCase()

function normalizeAadSegment(value: string | null | undefined, lowercase = false): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return lowercase ? trimmed.toLowerCase() : trimmed
}

function normalizeAadField(value: string | null | undefined): string | null {
  const normalized = normalizeAadSegment(value)
  if (!normalized) return null
  return toAadSnakeCase(normalized)
}

function normalizeAadInput(aad: AesGcmAadInput | null | undefined): unknown {
  if (aad === null || aad === undefined) return null
  if (typeof aad === 'string') return ['raw', aad]
  if (Buffer.isBuffer(aad)) return ['buf', aad.toString('base64')]
  return [
    'ctx',
    normalizeAadSegment(aad.tenantId, true),
    normalizeAadSegment(aad.entityId, true),
    normalizeAadField(aad.field),
    normalizeAadSegment(aad.recordId, false),
  ]
}

/**
 * Canonical string representation of structured encryption AAD context.
 * Field names are normalized to snake_case so camelCase and snake_case callers
 * bind the same authenticated context.
 */
export function buildEncryptionAad(context: AesGcmAadContext): string {
  return JSON.stringify(normalizeAadInput(context))
}

function resolveV2GcmAad(keyId: string, aad: AesGcmAadInput | null | undefined): Buffer {
  return Buffer.from(JSON.stringify(['v2', keyId, normalizeAadInput(aad)]), 'utf8')
}

/**
 * Parse a `v1` (`iv:ct:tag:v1`) or `v2` (`keyId:iv:ct:tag:v2`) envelope into its parts.
 * Does not decode or authenticate the ciphertext.
 */
export function parseEncryptedPayload(value: unknown): ParsedEncryptedPayload | null {
  if (typeof value !== 'string') return null
  const parts = value.split(':')
  if (parts.length === 4 && parts[3] === 'v1') {
    const [ivB64, ciphertextB64, tagB64] = parts as [string, string, string, string]
    return { version: 'v1', keyId: null, ivB64, ciphertextB64, tagB64 }
  }
  if (parts.length === 5 && parts[4] === 'v2') {
    const [keyId, ivB64, ciphertextB64, tagB64] = parts as [string, string, string, string, string]
    if (!KEY_ID_PART.test(keyId)) return null
    return { version: 'v2', keyId, ivB64, ciphertextB64, tagB64 }
  }
  return null
}

/**
 * Returns the non-default key identifier carried by a `v2` envelope (or `null` for `v1`
 * and unversioned `v2` envelopes). Shared with versioned DEK rotation (#13080).
 */
export function extractEncryptedPayloadKeyId(value: unknown): string | null {
  const parsed = parseEncryptedPayload(value)
  if (!parsed || parsed.version !== 'v2') return null
  return parsed.keyId === DEFAULT_ENVELOPE_V2_KEY_ID ? null : parsed.keyId
}

/**
 * Keyless structural check for the `v1` (`base64(iv):base64(ciphertext):base64(tag):v1`) and
 * `v2` (`keyId:base64(iv):base64(ciphertext):base64(tag):v2`) envelopes {@link encryptWithAesGcm} emits.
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
export function looksLikeEncryptedPayload(value: unknown): boolean {
  const parsed = parseEncryptedPayload(value)
  if (!parsed) return false
  return parsed.ivB64.length === 16
    && parsed.tagB64.length === 24
    && BASE64_PART.test(parsed.ivB64)
    && (parsed.ciphertextB64 === '' || BASE64_PART.test(parsed.ciphertextB64))
    && BASE64_PART.test(parsed.tagB64)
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
  options?: EncryptAesGcmOptions,
): EncryptionPayload {
  const wantsV2 = options?.version === 'v2' || options?.aad !== undefined || options?.keyId !== undefined
  if (options?.version === 'v1' && (options?.aad !== undefined || options?.keyId !== undefined)) {
    throw new TenantDataEncryptionError(
      TenantDataEncryptionErrorCode.MALFORMED_PAYLOAD,
      '[internal] AES-GCM v1 envelopes do not support AAD or keyId options',
    )
  }
  const dek = Buffer.from(dekBase64, 'base64')
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', dek, iv)
  if (wantsV2) {
    const keyId = options?.keyId === undefined || options?.keyId === null || options.keyId === ''
      ? DEFAULT_ENVELOPE_V2_KEY_ID
      : options.keyId
    if (!KEY_ID_PART.test(keyId)) {
      throw new TenantDataEncryptionError(
        TenantDataEncryptionErrorCode.MALFORMED_PAYLOAD,
        '[internal] Invalid v2 encryption envelope keyId',
      )
    }
    cipher.setAAD(resolveV2GcmAad(keyId, options?.aad))
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    const payload = [
      keyId,
      iv.toString('base64'),
      ciphertext.toString('base64'),
      tag.toString('base64'),
      'v2',
    ].join(':')
    if (isEncryptionDebugEnabled()) logDebug('encrypt', { version: 'v2', length: ciphertext.length })
    return { value: payload, raw: payload, version: 'v2' }
  }
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  const payload = [
    iv.toString('base64'),
    ciphertext.toString('base64'),
    tag.toString('base64'),
    'v1',
  ].join(':')
  if (isEncryptionDebugEnabled()) logDebug('encrypt', { version: 'v1', length: ciphertext.length })
  return { value: payload, raw: payload, version: 'v1' }
}

const AES_GCM_IV_BYTES = 12
const AES_GCM_TAG_BYTES = 16

/**
 * Reports whether a value is a **structurally** well-formed `v1` (`<iv>:<ct>:<tag>:v1`) or
 * `v2` (`<keyId>:<iv>:<ct>:<tag>:v2`) envelope — the same shape validation
 * {@link decryptWithAesGcmStrict} performs before it attempts a decrypt, without needing a key.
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
function isValidEnvelopeBase64Parts(parsed: ParsedEncryptedPayload): boolean {
  if (
    parsed.ivB64.length !== 16
    || !BASE64_PART.test(parsed.ivB64)
    || parsed.tagB64.length !== 24
    || !parsed.tagB64.endsWith('==')
    || !BASE64_PART.test(parsed.tagB64)
  ) {
    return false
  }
  if (parsed.ciphertextB64 !== '' && !BASE64_PART.test(parsed.ciphertextB64)) {
    return false
  }
  return true
}

export function isEncryptedPayloadShape(value: unknown): value is string {
  const parsed = parseEncryptedPayload(value)
  if (!parsed || !isValidEnvelopeBase64Parts(parsed)) return false
  try {
    return (
      Buffer.from(parsed.ivB64, 'base64').length === AES_GCM_IV_BYTES
      && Buffer.from(parsed.tagB64, 'base64').length === AES_GCM_TAG_BYTES
      && (parsed.ciphertextB64 === '' || Buffer.from(parsed.ciphertextB64, 'base64').length > 0)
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
  aad?: Buffer,
): string {
  const decipher = crypto.createDecipheriv('aes-256-gcm', dek, iv, { authTagLength: AES_GCM_TAG_BYTES })
  if (aad) decipher.setAAD(aad)
  decipher.setAuthTag(tag)
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  if (requireValidUtf8 && !isUtf8(plaintext)) throw new Error('Invalid encrypted UTF-8 text')
  return plaintext.toString('utf8')
}

/** Maintenance shape includes empty ciphertext; callers must still authenticate with the DEK. */
export function isRotationCiphertextShape(value: unknown): value is string {
  return (
    isEncryptedPayloadShape(value)
    || (typeof value === 'string' && (
      /^[A-Za-z0-9+/]{16}::[A-Za-z0-9+/]{22}==:v1$/.test(value)
      || /^[A-Za-z0-9._-]{1,32}:[A-Za-z0-9+/]{16}::[A-Za-z0-9+/]{22}==:v2$/.test(value)
    ))
  )
}

/** Protected maintenance can reject lossy text decoding without changing legacy callers. */
export function decryptWithAesGcm(
  payload: string,
  dekBase64: string,
  options?: DecryptAesGcmOptions,
): string | null {
  if (!payload) return null
  const parsed = parseEncryptedPayload(payload)
  if (!parsed || !isValidEnvelopeBase64Parts(parsed)) return null
  const dek = Buffer.from(dekBase64, 'base64')
  const iv = Buffer.from(parsed.ivB64, 'base64')
  const ciphertext = Buffer.from(parsed.ciphertextB64, 'base64')
  const tag = Buffer.from(parsed.tagB64, 'base64')
  if (iv.length !== AES_GCM_IV_BYTES || tag.length !== AES_GCM_TAG_BYTES || (ciphertext.length === 0 && parsed.ciphertextB64 !== '')) return null
  const aad = parsed.version === 'v2' ? resolveV2GcmAad(parsed.keyId, options?.aad) : undefined
  try {
    const result = runAesGcmDecrypt(dek, iv, ciphertext, tag, options?.requireValidUtf8, aad)
    if (isEncryptionDebugEnabled()) logDebug('decrypt', { version: parsed.version, iv: parsed.ivB64, tag: parsed.tagB64 })
    return result
  } catch (err) {
    if (isEncryptionDebugEnabled()) logDebug('decrypt_error', { message: (err as Error)?.message || String(err) })
    return null
  }
}

/**
 * Decrypt a value bound to an entity field context: opens legacy `v1` payloads directly,
 * and for `v2` payloads authenticates against `(tenantId, entityId, field, recordId)`,
 * falling back to `recordId: null` only for envelopes originally sealed without a record ID.
 */
export function decryptEntityFieldWithAesGcm(
  payload: string,
  dekBase64: string,
  context: AesGcmAadContext,
  options?: { requireValidUtf8?: boolean },
): string | null {
  const parsed = parseEncryptedPayload(payload)
  if (!parsed) return null
  if (parsed.version === 'v1') {
    return decryptWithAesGcm(payload, dekBase64, options)
  }
  const exact = decryptWithAesGcm(payload, dekBase64, { ...options, aad: context })
  if (exact !== null) return exact
  if (context.recordId != null && String(context.recordId).trim() !== '') {
    return decryptWithAesGcm(payload, dekBase64, { ...options, aad: { ...context, recordId: null } })
  }
  return null
}

/**
 * Strict variant of {@link decryptEntityFieldWithAesGcm} throwing typed
 * `TenantDataEncryptionError` on malformed payloads or authentication failure.
 */
export function decryptEntityFieldWithAesGcmStrict(
  payload: string,
  dekBase64: string,
  context: AesGcmAadContext,
  options?: { requireValidUtf8?: boolean },
): string {
  const parsed = parseEncryptedPayload(payload)
  if (!parsed || parsed.version === 'v1') {
    return decryptWithAesGcmStrict(payload, dekBase64, options)
  }
  try {
    return decryptWithAesGcmStrict(payload, dekBase64, { ...options, aad: context })
  } catch (err) {
    if (
      err instanceof TenantDataEncryptionError
      && err.code === TenantDataEncryptionErrorCode.AUTH_FAILED
      && context.recordId != null
      && String(context.recordId).trim() !== ''
    ) {
      return decryptWithAesGcmStrict(payload, dekBase64, { ...options, aad: { ...context, recordId: null } })
    }
    throw err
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
    process.env.LOOKUP_HASH_PEPPER,
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY,
    process.env.TENANT_DATA_ENCRYPTION_KEY,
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
  const previousPepper = normalizeLookupPepper(process.env.LOOKUP_HASH_OLD_PEPPER)
  const legacy = legacyHashForLookup(value)
  const candidates = pepper ? [keyedLookupHash(value, pepper, context), legacy] : [legacy]
  if (previousPepper && previousPepper !== pepper) {
    candidates.splice(1, 0, keyedLookupHash(value, previousPepper, context))
  }
  return candidates
}

/**
 * Strict variant of decryptWithAesGcm that throws typed TenantDataEncryptionError.
 * - Format mismatch (not v1/v2 envelope): throws AUTH_FAILED (treat as plaintext).
 * - Valid format but invalid buffer sizes (bad base64): throws MALFORMED_PAYLOAD.
 * - AES-GCM auth tag failure (including AAD mismatch on v2): throws AUTH_FAILED.
 * - Unexpected crypto error: throws DECRYPT_INTERNAL.
 */
export function decryptWithAesGcmStrict(
  payload: string,
  dekBase64: string,
  options?: DecryptAesGcmOptions,
): string {
  const parsed = parseEncryptedPayload(payload)
  if (!parsed) {
    throw new TenantDataEncryptionError(
      TenantDataEncryptionErrorCode.AUTH_FAILED,
      'Value is not an encrypted payload (format mismatch)',
    )
  }
  const { ivB64, ciphertextB64, tagB64 } = parsed
  if (!isValidEnvelopeBase64Parts(parsed)) {
    throw new TenantDataEncryptionError(
      TenantDataEncryptionErrorCode.MALFORMED_PAYLOAD,
      'Invalid AES-GCM payload: non-base64 or malformed envelope component',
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
  const aad = parsed.version === 'v2' ? resolveV2GcmAad(parsed.keyId, options?.aad) : undefined
  try {
    return runAesGcmDecrypt(dek, iv, ciphertext, tag, options?.requireValidUtf8, aad)
  } catch {
    throw new TenantDataEncryptionError(
      TenantDataEncryptionErrorCode.AUTH_FAILED,
      'AES-GCM authentication tag verification failed',
    )
  }
}
