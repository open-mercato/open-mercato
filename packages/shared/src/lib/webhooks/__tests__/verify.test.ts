import { createHmac } from 'node:crypto'
import { signWebhookPayload } from '../sign'
import { isWebhookTimestampWithinTolerance, verifyWebhookSignature } from '../verify'
import { generateWebhookSecret } from '../secrets'

describe('isWebhookTimestampWithinTolerance', () => {
  it('accepts timestamps inside the configured tolerance', () => {
    expect(isWebhookTimestampWithinTolerance('1700000000', 300, 1700000299)).toBe(true)
  })

  it('rejects stale timestamps outside the configured tolerance', () => {
    expect(isWebhookTimestampWithinTolerance('1700000000', 300, 1700000301)).toBe(false)
  })

  it('rejects timestamps too far in the future', () => {
    expect(isWebhookTimestampWithinTolerance('1700000601', 300, 1700000000)).toBe(false)
  })

  it('rejects malformed timestamps', () => {
    expect(isWebhookTimestampWithinTolerance('not-a-timestamp', 300, 1700000000)).toBe(false)
    expect(isWebhookTimestampWithinTolerance('1700000000abc', 300, 1700000000)).toBe(false)
  })
})

describe('verifyWebhookSignature', () => {
  const msgId = 'msg_test123'
  const body = '{"type":"test.event","data":{}}'

  it('verifies a valid signature', () => {
    const secret = generateWebhookSecret()
    const now = Math.floor(Date.now() / 1000)
    const sig = signWebhookPayload(msgId, now, body, secret)
    const result = verifyWebhookSignature(msgId, String(now), body, sig, [secret])
    expect(result.valid).toBe(true)
    expect(result.matchedKeyIndex).toBe(0)
  })

  it('rejects an invalid signature', () => {
    const secret = generateWebhookSecret()
    const otherSecret = generateWebhookSecret()
    const now = Math.floor(Date.now() / 1000)
    const sig = signWebhookPayload(msgId, now, body, secret)
    const result = verifyWebhookSignature(msgId, String(now), body, sig, [otherSecret])
    expect(result.valid).toBe(false)
  })

  it('rejects expired timestamps', () => {
    const secret = generateWebhookSecret()
    const oldTimestamp = Math.floor(Date.now() / 1000) - 600
    const sig = signWebhookPayload(msgId, oldTimestamp, body, secret)
    const result = verifyWebhookSignature(msgId, String(oldTimestamp), body, sig, [secret])
    expect(result.valid).toBe(false)
  })

  it('matches the correct key during rotation', () => {
    const oldSecret = generateWebhookSecret()
    const newSecret = generateWebhookSecret()
    const now = Math.floor(Date.now() / 1000)
    const sig = signWebhookPayload(msgId, now, body, oldSecret)
    const result = verifyWebhookSignature(msgId, String(now), body, sig, [newSecret, oldSecret])
    expect(result.valid).toBe(true)
    expect(result.matchedKeyIndex).toBe(1)
  })

  it.each(['', '   ', 'whsec_', 'whsec_!!!'])('fails closed for empty or zero-byte parsed secret %j (WHK-04)', (emptySecret) => {
    const now = Math.floor(Date.now() / 1000)
    const forgedZeroKeySig = `v1,${createHmac('sha256', Buffer.alloc(0)).update(`${msgId}.${now}.${body}`).digest('base64')}`

    const result = verifyWebhookSignature(msgId, String(now), body, forgedZeroKeySig, [emptySecret])

    expect(result).toEqual({ valid: false })
  })

  it('skips blank secrets while still matching a valid subsequent key', () => {
    const validSecret = generateWebhookSecret()
    const now = Math.floor(Date.now() / 1000)
    const sig = signWebhookPayload(msgId, now, body, validSecret)

    const result = verifyWebhookSignature(msgId, String(now), body, sig, ['', 'whsec_', validSecret])

    expect(result).toEqual({ valid: true, matchedKeyIndex: 2 })
  })
})
