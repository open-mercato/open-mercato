import crypto from 'node:crypto'
import {
  decryptWithAesGcm,
  decryptWithAesGcmStrict,
  encryptWithAesGcm,
  isEncryptedPayloadShape,
  looksLikeEncryptedPayload,
  TenantDataEncryptionErrorCode,
} from '../aes'

const key = Buffer.alloc(32, 17).toString('base64')

describe('AES-GCM empty plaintext (#10849)', () => {
  it.each(['', 'text', 'Zażółć gęślą jaźń'])('round-trips %j with the existing v1 envelope', (plaintext) => {
    const { raw: payload, version } = encryptWithAesGcm(plaintext, key)

    expect(version).toBe('v1')
    expect(isEncryptedPayloadShape(payload)).toBe(true)
    expect(looksLikeEncryptedPayload(payload)).toBe(true)
    expect(decryptWithAesGcmStrict(payload, key)).toBe(plaintext)
    expect(decryptWithAesGcm(payload, key)).toBe(plaintext)
  })

  it('authenticates an empty envelope before returning plaintext', () => {
    const { raw: payload } = encryptWithAesGcm('', key)
    const [iv, ciphertext, tag] = payload.split(':')
    expect(ciphertext).toBe('')
    const modifiedTag = Buffer.from(tag, 'base64')
    modifiedTag[0] ^= 1
    const tampered = `${iv}:${ciphertext}:${modifiedTag.toString('base64')}:v1`
    const otherKey = Buffer.alloc(32, 29).toString('base64')

    expect(() => decryptWithAesGcmStrict(payload, otherKey)).toThrow(expect.objectContaining({ code: TenantDataEncryptionErrorCode.AUTH_FAILED }))
    expect(() => decryptWithAesGcmStrict(tampered, key)).toThrow(expect.objectContaining({ code: TenantDataEncryptionErrorCode.AUTH_FAILED }))
  })

  it.each(['$', '=', ' ', '!!!'])('rejects malformed ciphertext %j even with an empty-message tag', (ciphertext) => {
    const { raw: payload } = encryptWithAesGcm('', key)
    const [iv, , tag] = payload.split(':')
    const malformed = `${iv}:${ciphertext}:${tag}:v1`

    expect(isEncryptedPayloadShape(malformed)).toBe(false)
    expect(looksLikeEncryptedPayload(malformed)).toBe(false)
    expect(() => decryptWithAesGcmStrict(malformed, key)).toThrow(expect.objectContaining({ code: TenantDataEncryptionErrorCode.MALFORMED_PAYLOAD }))
  })

  it.each(['missing-iv', 'missing-tag', 'short-iv', 'short-tag', 'wrong-version', 'extra-part'])('rejects an empty envelope with %s', (mutation) => {
    const { raw: payload } = encryptWithAesGcm('', key)
    const [iv, , tag] = payload.split(':')
    const malformed = {
      'missing-iv': `::${tag}:v1`,
      'missing-tag': `${iv}:::v1`,
      'short-iv': `YQ==::${tag}:v1`,
      'short-tag': `${iv}::YQ==:v1`,
      'wrong-version': `${iv}::${tag}:v2`,
      'extra-part': `${payload}:extra`,
    }[mutation]!

    expect(isEncryptedPayloadShape(malformed)).toBe(false)
    expect(looksLikeEncryptedPayload(malformed)).toBe(false)
    expect(() => decryptWithAesGcmStrict(malformed, key)).toThrow()
  })
})


describe('optional UTF-8 validation for maintenance', () => {
  it.each(['', 'text', 'Zażółć 😀', '{"number":9007199254740993}'])('preserves valid plaintext %j', (plaintext) => {
    const { raw } = encryptWithAesGcm(plaintext, key)
    expect(decryptWithAesGcm(raw, key, { requireValidUtf8: true })).toBe(plaintext)
  })

  it.each([[0xff], [0xc3], [0xc0, 0xaf], [0xed, 0xa0, 0x80]])('rejects invalid UTF-8 bytes %j only when requested', (...bytes) => {
    const plaintext = Buffer.from(bytes)
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(key, 'base64'), iv)
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
    const payload = [iv.toString('base64'), ciphertext.toString('base64'), cipher.getAuthTag().toString('base64'), 'v1'].join(':')

    expect(decryptWithAesGcm(payload, key)).toBe(plaintext.toString('utf8'))
    expect(decryptWithAesGcm(payload, key, {})).toBe(plaintext.toString('utf8'))
    expect(decryptWithAesGcm(payload, key, { requireValidUtf8: false })).toBe(plaintext.toString('utf8'))
    expect(decryptWithAesGcmStrict(payload, key)).toBe(plaintext.toString('utf8'))
    expect(decryptWithAesGcm(payload, key, { requireValidUtf8: true })).toBeNull()
  })

  it('keeps null failures for malformed envelopes and wrong keys with the option enabled', () => {
    const { raw } = encryptWithAesGcm('text', key)
    for (const payload of ['', 'bad', raw + ':extra', raw.replace(/:v1$/, ':v2')]) {
      expect(decryptWithAesGcm(payload, key, { requireValidUtf8: true })).toBeNull()
    }
    expect(decryptWithAesGcm(raw, Buffer.alloc(32, 29).toString('base64'), { requireValidUtf8: true })).toBeNull()
  })
})
