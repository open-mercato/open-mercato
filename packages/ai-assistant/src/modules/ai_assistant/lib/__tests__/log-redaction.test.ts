import { createHash } from 'node:crypto'
import { redactSecretForLog, deriveApiKeySessionId, apiKeySessionId } from '../log-redaction'

const SESSION_ID_DIGEST_HEX = 16

describe('redactSecretForLog', () => {
  it('never emits the full session token', () => {
    const token = `sess_${'a'.repeat(32)}`
    const redacted = redactSecretForLog(token)
    expect(redacted).not.toBe(token)
    expect(redacted).not.toContain(token)
    expect(redacted).toBe('sess_<redacted>')
  })

  it('reveals only the public key prefix and no arbitrary secret bytes', () => {
    expect(redactSecretForLog('omk_a1b2c3d4.' + 'e'.repeat(48))).toBe('omk_a1b2c3d4...')
    expect(redactSecretForLog('abcd')).toBe('<redacted>')
  })

  it('returns a placeholder for empty or non-string input', () => {
    expect(redactSecretForLog('')).toBe('<redacted>')
    expect(redactSecretForLog(undefined)).toBe('<redacted>')
    expect(redactSecretForLog(null)).toBe('<redacted>')
    expect(redactSecretForLog(12345)).toBe('<redacted>')
  })
})

describe('deriveApiKeySessionId', () => {
  it('does not embed any slice of the secret', () => {
    const secret = 'omk_publicprefix_secretbodythatmustnotleak'
    const sessionId = deriveApiKeySessionId(secret)
    expect(sessionId.startsWith('apikey_')).toBe(true)
    expect(sessionId).not.toContain(secret.slice(0, 16))
    expect(sessionId).not.toContain('secretbody')
    const digestPart = sessionId.slice('apikey_'.length)
    expect(secret).not.toContain(digestPart)
  })

  it('is stable within a process and shaped as a truncated hex digest', () => {
    const secret = 'omk_test_secret_value'
    const sessionId = deriveApiKeySessionId(secret)
    expect(sessionId).toBe(deriveApiKeySessionId(secret))
    const digestPart = sessionId.slice('apikey_'.length)
    expect(digestPart).toMatch(new RegExp(`^[0-9a-f]{${SESSION_ID_DIGEST_HEX}}$`))
  })

  it('is keyed, not a recomputable unkeyed sha-256 of the secret', () => {
    const secret = 'omk_test_secret_value'
    const unkeyed = `apikey_${createHash('sha256').update(secret).digest('hex').slice(0, SESSION_ID_DIGEST_HEX)}`
    expect(deriveApiKeySessionId(secret)).not.toBe(unkeyed)
  })

  it('separates keys with one public prefix and isolates the next cache lifetime', () => {
    const key = 'omk_cafe1234.' + '1'.repeat(48)
    const other = 'omk_cafe1234.' + '2'.repeat(48)
    const id = deriveApiKeySessionId(key)
    expect(deriveApiKeySessionId(other)).not.toBe(id)
    jest.isolateModules(() => {
      const fresh = jest.requireActual<typeof import('../log-redaction')>('../log-redaction')
      expect(fresh.deriveApiKeySessionId(key)).not.toBe(id)
    })
  })

  it('maps distinct secrets to distinct ids', () => {
    expect(deriveApiKeySessionId('secret-one')).not.toBe(deriveApiKeySessionId('secret-two'))
  })
})

describe('apiKeySessionId', () => {
  it('is namespaced by the API key record id and never shares the session-token namespace', () => {
    const keyId = '0b8f3d0e-7a51-4c8e-9c1f-2f4a6b8d0e13'
    expect(apiKeySessionId(keyId)).toBe(`apikey_${keyId}`)
    expect(apiKeySessionId(keyId).startsWith('sess_')).toBe(false)
  })

  it('maps distinct keys to distinct ids and one key to one id', () => {
    expect(apiKeySessionId('key-one')).toBe(apiKeySessionId('key-one'))
    expect(apiKeySessionId('key-one')).not.toBe(apiKeySessionId('key-two'))
  })
})
