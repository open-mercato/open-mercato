/** @jest-environment node */
import crypto from 'node:crypto'
import { decryptWithAesGcm, encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import {
  ENCRYPTED_CREDENTIALS_BLOB_KEY,
  rotateIntegrationCredentialEnvelope,
} from '../lib/credentials-envelope'

const previous = Buffer.alloc(32, 1).toString('base64')
const current = Buffer.alloc(32, 2).toString('base64')
const unrelated = Buffer.alloc(32, 3).toString('base64')
const exactFixture = '{"synthetic":9007199254740993,"decimal":0.123456789012345678901234567890}'

function encryptBytes(bytes: Buffer, keyBase64: string): string {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(keyBase64, 'base64'), iv)
  const ct = Buffer.concat([cipher.update(bytes), cipher.final()])
  const tag = cipher.getAuthTag()
  return [iv.toString('base64'), ct.toString('base64'), tag.toString('base64'), 'v1'].join(':')
}

function sealCredentials(innerKey: string, outerKey: string | null, innerText = exactFixture, extraOuter = ''): string {
  const inner = encryptWithAesGcm(innerText, innerKey).raw
  const wrapper = extraOuter
    ? `{"${ENCRYPTED_CREDENTIALS_BLOB_KEY}":${JSON.stringify(inner)},${extraOuter}}`
    : JSON.stringify({ [ENCRYPTED_CREDENTIALS_BLOB_KEY]: inner })
  return outerKey ? encryptWithAesGcm(wrapper, outerKey).raw : wrapper
}

describe('rotateIntegrationCredentialEnvelope', () => {
  it('rotates old-outer / old-inner credentials so both layers open with the target key alone', async () => {
    const input = sealCredentials(previous, previous)
    const getTarget = jest.fn(async () => current)

    await expect(rotateIntegrationCredentialEnvelope(input, current, previous)).resolves.toEqual({ kind: 'preview' })
    expect(getTarget).not.toHaveBeenCalled()

    const result = await rotateIntegrationCredentialEnvelope(input, current, previous, getTarget)
    expect(result.kind).toBe('rotated')
    if (result.kind !== 'rotated') return

    expect(decryptWithAesGcm(result.ciphertext, previous)).toBeNull()
    const wrapper = JSON.parse(decryptWithAesGcm(result.ciphertext, current)!)
    expect(decryptWithAesGcm(wrapper[ENCRYPTED_CREDENTIALS_BLOB_KEY], current)).toBe(exactFixture)
    expect(decryptWithAesGcm(wrapper[ENCRYPTED_CREDENTIALS_BLOB_KEY], previous)).toBeNull()

    await expect(rotateIntegrationCredentialEnvelope(result.ciphertext, current, previous, getTarget))
      .resolves.toEqual({ kind: 'unchanged' })
    expect(getTarget).toHaveBeenCalledTimes(1)
  })

  it('rotates mixed current-outer / old-inner credentials without rounding JSON numbers', async () => {
    const input = sealCredentials(previous, current)
    const getTarget = jest.fn(async () => current)

    await expect(rotateIntegrationCredentialEnvelope(input, current, previous)).resolves.toEqual({ kind: 'preview' })
    const result = await rotateIntegrationCredentialEnvelope(input, current, previous, getTarget)
    expect(result.kind).toBe('rotated')
    if (result.kind !== 'rotated') return

    const wrapper = JSON.parse(decryptWithAesGcm(result.ciphertext, current)!)
    expect(decryptWithAesGcm(wrapper[ENCRYPTED_CREDENTIALS_BLOB_KEY], current)).toBe(exactFixture)
    expect(decryptWithAesGcm(wrapper[ENCRYPTED_CREDENTIALS_BLOB_KEY], previous)).toBeNull()
    await expect(rotateIntegrationCredentialEnvelope(result.ciphertext, current, previous, getTarget))
      .resolves.toEqual({ kind: 'unchanged' })
    expect(getTarget).toHaveBeenCalledTimes(1)
  })

  it('rotates mixed old-outer / current-inner credentials and keeps both layers on the target key', async () => {
    const input = sealCredentials(current, previous)
    const getTarget = jest.fn(async () => current)

    const result = await rotateIntegrationCredentialEnvelope(input, current, previous, getTarget)
    expect(result.kind).toBe('rotated')
    if (result.kind !== 'rotated') return

    expect(decryptWithAesGcm(result.ciphertext, previous)).toBeNull()
    const wrapper = JSON.parse(decryptWithAesGcm(result.ciphertext, current)!)
    expect(decryptWithAesGcm(wrapper[ENCRYPTED_CREDENTIALS_BLOB_KEY], current)).toBe(exactFixture)
    await expect(rotateIntegrationCredentialEnvelope(result.ciphertext, current, previous, getTarget))
      .resolves.toEqual({ kind: 'unchanged' })
  })

  it('rotates inner-only credentials (old inner, unencrypted outer) and preserves exact sibling JSON', async () => {
    const input = sealCredentials(previous, null, exactFixture, '"meta":9007199254740993')
    const getTarget = jest.fn(async () => current)

    await expect(rotateIntegrationCredentialEnvelope(input, current, previous)).resolves.toEqual({ kind: 'preview' })
    const result = await rotateIntegrationCredentialEnvelope(input, current, previous, getTarget)
    expect(result.kind).toBe('rotated')
    if (result.kind !== 'rotated') return

    const outerText = decryptWithAesGcm(result.ciphertext, current)!
    expect(outerText).toContain('"meta":9007199254740993')
    const wrapper = JSON.parse(outerText)
    expect(decryptWithAesGcm(wrapper[ENCRYPTED_CREDENTIALS_BLOB_KEY], current)).toBe(exactFixture)
    expect(decryptWithAesGcm(wrapper[ENCRYPTED_CREDENTIALS_BLOB_KEY], previous)).toBeNull()
  })

  it('seals inner-only credentials whose inner blob already uses the current key', async () => {
    const input = sealCredentials(current, null)
    const getTarget = jest.fn(async () => current)

    const result = await rotateIntegrationCredentialEnvelope(input, current, previous, getTarget)
    expect(result.kind).toBe('rotated')
    if (result.kind !== 'rotated') return

    const wrapper = JSON.parse(decryptWithAesGcm(result.ciphertext, current)!)
    expect(decryptWithAesGcm(wrapper[ENCRYPTED_CREDENTIALS_BLOB_KEY], current)).toBe(exactFixture)
    await expect(rotateIntegrationCredentialEnvelope(result.ciphertext, current, previous, getTarget))
      .resolves.toEqual({ kind: 'unchanged' })
  })

  it('reports preview without target key when currentKey is absent (dry-run with no DEK yet)', async () => {
    const input = sealCredentials(previous, previous)
    const innerOnly = sealCredentials(previous, null)

    await expect(rotateIntegrationCredentialEnvelope(input, undefined, previous)).resolves.toEqual({ kind: 'preview' })
    await expect(rotateIntegrationCredentialEnvelope(innerOnly, undefined, previous)).resolves.toEqual({ kind: 'preview' })
  })

  it('reports unreadable without invoking getTargetKey for undecryptable, malformed, or non-object inner blobs', async () => {
    const getTarget = jest.fn(async () => current)

    await expect(
      rotateIntegrationCredentialEnvelope(sealCredentials(unrelated, previous), current, previous, getTarget),
    ).resolves.toEqual({ kind: 'unreadable' })

    const malformedWrapper = encryptWithAesGcm(JSON.stringify({ [ENCRYPTED_CREDENTIALS_BLOB_KEY]: 'not-a-ciphertext' }), current).raw
    await expect(
      rotateIntegrationCredentialEnvelope(malformedWrapper, current, previous, getTarget),
    ).resolves.toEqual({ kind: 'unreadable' })

    const nonObjectInner = sealCredentials(previous, current, '["not","an","object"]')
    await expect(
      rotateIntegrationCredentialEnvelope(nonObjectInner, current, previous, getTarget),
    ).resolves.toEqual({ kind: 'unreadable' })

    const invalidUtf8Inner = encryptBytes(Buffer.from([0xff, 0xfe, 0xfd]), previous)
    const badUtf8Wrapper = encryptWithAesGcm(JSON.stringify({ [ENCRYPTED_CREDENTIALS_BLOB_KEY]: invalidUtf8Inner }), current).raw
    await expect(
      rotateIntegrationCredentialEnvelope(badUtf8Wrapper, current, previous, getTarget),
    ).resolves.toEqual({ kind: 'unreadable' })

    expect(getTarget).not.toHaveBeenCalled()
  })

  it('rejects invalid UTF-8 inside otherwise parseable inner and outer JSON as unreadable before writes', async () => {
    const getTarget = jest.fn(async () => current)
    const invalidInner = encryptBytes(Buffer.concat([Buffer.from('{"secret":"'), Buffer.from([0xff]), Buffer.from('"}')]), previous)
    const wrapper = JSON.stringify({ [ENCRYPTED_CREDENTIALS_BLOB_KEY]: invalidInner })
    await expect(rotateIntegrationCredentialEnvelope(wrapper, current, previous, getTarget))
      .resolves.toEqual({ kind: 'unreadable' })

    const validWrapper = sealCredentials(previous, null)
    const invalidOuterBytes = Buffer.concat([
      Buffer.from(validWrapper.slice(0, -1) + ',"meta":"'), Buffer.from([0xff]), Buffer.from('"}'),
    ])
    const invalidOuterPrev = encryptBytes(invalidOuterBytes, previous)
    await expect(rotateIntegrationCredentialEnvelope(invalidOuterPrev, current, previous, getTarget))
      .resolves.toEqual({ kind: 'unreadable' })

    const invalidOuterCur = encryptBytes(invalidOuterBytes, current)
    await expect(rotateIntegrationCredentialEnvelope(invalidOuterCur, current, previous, getTarget))
      .resolves.toEqual({ kind: 'unreadable' })
    expect(getTarget).not.toHaveBeenCalled()
  })

  it('returns unhandled for plain JSON without wrapper key and for unopenable outer ciphertext', async () => {
    const getTarget = jest.fn(async () => current)

    await expect(
      rotateIntegrationCredentialEnvelope('{"apiKey":"plain"}', current, previous, getTarget),
    ).resolves.toEqual({ kind: 'unhandled' })

    await expect(
      rotateIntegrationCredentialEnvelope(sealCredentials(unrelated, unrelated), current, previous, getTarget),
    ).resolves.toEqual({ kind: 'unhandled' })

    expect(getTarget).not.toHaveBeenCalled()
  })
})
