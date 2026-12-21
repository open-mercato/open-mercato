import crypto from 'node:crypto'
import { encryptWithAesGcm, isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'

export const ENCRYPTED_CREDENTIALS_BLOB_KEY = '__om_encrypted_credentials_blob_v1'

const AES_GCM_IV_BYTES = 12
const AES_GCM_TAG_BYTES = 16
const AES_KEY_BYTES = 32
const MAX_JSON_BYTES = 1024 * 1024
const MAX_JSON_DEPTH = 64
const MAX_JSON_NODES = 10000
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

export type CredentialRotationResult =
  | { kind: 'unhandled' | 'unchanged' | 'unreadable' | 'preview' }
  | { kind: 'rotated'; ciphertext: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function decryptStrictUtf8(payload: string, keyBase64: string | undefined): string | null {
  if (!keyBase64 || !isEncryptedPayloadShape(payload)) return null
  const parts = payload.split(':')
  if (parts.length !== 4 || parts[3] !== 'v1') return null
  const [ivB64, ciphertextB64, tagB64] = parts as [string, string, string, string]
  const dek = Buffer.from(keyBase64, 'base64')
  const iv = Buffer.from(ivB64, 'base64')
  const ciphertext = Buffer.from(ciphertextB64, 'base64')
  const tag = Buffer.from(tagB64, 'base64')
  if (dek.length !== AES_KEY_BYTES || iv.length !== AES_GCM_IV_BYTES || tag.length !== AES_GCM_TAG_BYTES) {
    return null
  }
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', dek, iv, { authTagLength: AES_GCM_TAG_BYTES })
    decipher.setAuthTag(tag)
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    return utf8Decoder.decode(decrypted)
  } catch {
    return null
  }
}

/** Bounded JSON decoding for rotation: numeric tokens must not pass through IEEE-754. */
function parseRotationJson(text: string): unknown {
  const unsupported = () => new Error('[internal] ROTATION_COVERAGE_UNSUPPORTED')
  if (text.length > Math.floor(MAX_JSON_BYTES / 3) && Buffer.byteLength(text) > MAX_JSON_BYTES) {
    throw unsupported()
  }
  let depth = 0
  let nodes = 0
  let hasNumber = false
  for (let offset = 0; offset < text.length; offset++) {
    const token = text[offset]
    if (token === '"') {
      for (;;) {
        const end = text.indexOf('"', offset + 1)
        if (end < 0) throw new SyntaxError('Invalid JSON string')
        let escaped = 0
        for (let previous = end - 1; text[previous] === '\\'; previous--) escaped++
        offset = end
        if (escaped % 2 === 0) break
      }
    } else if (token === '[' || token === '{') {
      if (++depth > MAX_JSON_DEPTH || ++nodes > MAX_JSON_NODES) throw unsupported()
    } else if (token === ']' || token === '}') {
      if (--depth < 0) throw new SyntaxError('Invalid JSON structure')
    } else if ((token === ',' || token === ':') && ++nodes > MAX_JSON_NODES) {
      throw unsupported()
    } else if (token === '-' || (token >= '0' && token <= '9')) {
      hasNumber = true
    }
  }
  if (!hasNumber) return JSON.parse(text)
  const rawJson = (JSON as unknown as { rawJSON?: (source: string) => unknown }).rawJSON
  return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) => {
    if (typeof value !== 'number') return value
    if (!context?.source || !rawJson) throw unsupported()
    return rawJson(context.source)
  })
}

function parseRotationFieldValue(text: string): unknown {
  if (text[0] !== '{' && text[0] !== '[') return text
  try {
    return parseRotationJson(text)
  } catch (error) {
    if (error instanceof SyntaxError) return text
    throw error
  }
}

/**
 * Rotates both the outer field-encryption layer and the inner integration credential blob
 * (`__om_encrypted_credentials_blob_v1`) so both layers are readable with the target key alone.
 *
 * Returns:
 * - `'unhandled'` when `value` is not a supported integration credential envelope wrapper
 *   (or when a ciphertext-shaped outer layer cannot be opened by either key, letting the
 *   caller's standard unrecoverable-ciphertext handling report it).
 * - `'unreadable'` when a recognized wrapper holds a malformed or undecryptable inner blob,
 *   or an inner payload that does not decode to a JSON object.
 * - `'unchanged'` when both outer and inner layers already open with `currentKey`.
 * - `'preview'` when rotation is needed and `getTargetKey` is omitted (dry-run).
 * - `'rotated'` with the new outer ciphertext when `getTargetKey` supplies the target key.
 */
export async function rotateIntegrationCredentialEnvelope(
  value: unknown,
  currentKey: string | undefined,
  previousKey: string | undefined,
  getTargetKey?: () => Promise<string>,
): Promise<CredentialRotationResult> {
  const sealed = typeof value === 'string' && isEncryptedPayloadShape(value)
  const currentOuter = sealed ? decryptStrictUtf8(value, currentKey) : null
  const outer = sealed ? currentOuter ?? decryptStrictUtf8(value, previousKey) : value
  const wrapper = typeof outer === 'string' ? parseRotationFieldValue(outer.trimStart()) : outer
  if (!isRecord(wrapper) || !Object.hasOwn(wrapper, ENCRYPTED_CREDENTIALS_BLOB_KEY)) {
    return { kind: 'unhandled' }
  }

  const envelope = wrapper[ENCRYPTED_CREDENTIALS_BLOB_KEY]
  if (typeof envelope !== 'string' || !isEncryptedPayloadShape(envelope)) {
    return { kind: 'unreadable' }
  }
  const currentInner = decryptStrictUtf8(envelope, currentKey)
  const plaintext = currentInner ?? decryptStrictUtf8(envelope, previousKey)
  if (plaintext === null || !isRecord(parseRotationFieldValue(plaintext.trimStart()))) {
    return { kind: 'unreadable' }
  }
  if (currentOuter !== null && currentInner !== null) return { kind: 'unchanged' }
  if (!getTargetKey) return { kind: 'preview' }

  const key = await getTargetKey()
  const targetEnvelope = currentInner !== null && currentKey === key
    ? envelope
    : encryptWithAesGcm(plaintext, key).raw
  const targetWrapper = { ...wrapper, [ENCRYPTED_CREDENTIALS_BLOB_KEY]: targetEnvelope }
  return { kind: 'rotated', ciphertext: encryptWithAesGcm(JSON.stringify(targetWrapper), key).raw }
}
