import {
  decryptEntityFieldWithAesGcm,
  decryptWithAesGcm,
  encryptWithAesGcm,
  isRotationCiphertextShape,
  type AesGcmAadContext,
} from '@open-mercato/shared/lib/encryption/aes'
import { parseRotationFieldValue } from '@open-mercato/shared/lib/encryption/rotationJson'
import { ENCRYPTED_CREDENTIALS_BLOB_KEY } from '@open-mercato/shared/lib/encryption/integrationCredentialsEnvelope'

type CredentialRotationResult =
  | { kind: 'unhandled' | 'unchanged' | 'unreadable' | 'preview' }
  | { kind: 'rotated'; ciphertext: string }

function openWithKey(ciphertext: string, key: string | undefined, aadContext?: AesGcmAadContext): string | null {
  if (!key) return null
  if (aadContext) return decryptEntityFieldWithAesGcm(ciphertext, key, aadContext, { requireValidUtf8: true })
  return decryptWithAesGcm(ciphertext, key, { requireValidUtf8: true })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export async function rotateIntegrationCredentialEnvelope(
  value: unknown,
  currentKey: string | undefined,
  previousKey: string | undefined,
  getTargetKey?: () => Promise<string>,
  aadContext?: AesGcmAadContext,
): Promise<CredentialRotationResult> {
  const sealed = typeof value === 'string' && isRotationCiphertextShape(value)
  const currentOuter = sealed ? openWithKey(value, currentKey, aadContext) : null
  const outer = sealed ? currentOuter ?? openWithKey(value, previousKey, aadContext) : value
  const wrapper = typeof outer === 'string' ? parseRotationFieldValue(outer.trimStart()) : outer
  if (!isRecord(wrapper) || !Object.hasOwn(wrapper, ENCRYPTED_CREDENTIALS_BLOB_KEY)) return { kind: 'unhandled' }

  const envelope = wrapper[ENCRYPTED_CREDENTIALS_BLOB_KEY]
  if (typeof envelope !== 'string' || !isRotationCiphertextShape(envelope)) return { kind: 'unreadable' }
  const currentInner = openWithKey(envelope, currentKey)
  const plaintext = currentInner ?? openWithKey(envelope, previousKey)
  if (plaintext === null || !isRecord(parseRotationFieldValue(plaintext.trimStart()))) return { kind: 'unreadable' }
  if (currentOuter !== null && currentInner !== null) return { kind: 'unchanged' }
  if (!getTargetKey) return { kind: 'preview' }

  const key = await getTargetKey()
  const targetEnvelope = currentInner !== null && currentKey === key ? envelope : encryptWithAesGcm(plaintext, key).raw
  const targetWrapper = { ...wrapper, [ENCRYPTED_CREDENTIALS_BLOB_KEY]: targetEnvelope }
  const serializedWrapper = JSON.stringify(targetWrapper)
  const outerCiphertext = aadContext
    ? encryptWithAesGcm(serializedWrapper, key, { version: 'v2', aad: aadContext }).raw
    : encryptWithAesGcm(serializedWrapper, key).raw
  return { kind: 'rotated', ciphertext: outerCiphertext }
}
