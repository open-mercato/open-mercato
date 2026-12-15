import { createHash } from 'node:crypto'
import { generateCheckoutSessionToken, hashCheckoutSessionToken } from '../sessionToken'

describe('checkout session token', () => {
  it('generates 32 bytes of base64url entropy and returns its SHA-256 hex hash', () => {
    const { token, tokenHash } = generateCheckoutSessionToken()

    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(Buffer.from(token, 'base64url')).toHaveLength(32)
    expect(tokenHash).toBe(createHash('sha256').update(token, 'utf8').digest('hex'))
    expect(tokenHash).not.toContain(token)
  })

  it('hashes a presented token the same way and never repeats a token', () => {
    const first = generateCheckoutSessionToken()
    const second = generateCheckoutSessionToken()

    expect(hashCheckoutSessionToken(first.token)).toBe(first.tokenHash)
    expect(second.token).not.toBe(first.token)
    expect(second.tokenHash).not.toBe(first.tokenHash)
  })
})
